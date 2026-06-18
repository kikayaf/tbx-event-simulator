// ---------------------------------------------------------------------------
// AT&T TBX Event API Layer
// ---------------------------------------------------------------------------
// REST API that consumes events from RabbitMQ and exposes them for querying.
// Stores events in-memory (suitable for POC / demo use).
//
// Endpoints:
//   GET  /health                     - Healthcheck
//   GET  /api/events                 - List all events (with optional filters)
//   GET  /api/events/:eventId        - Single event by ID
//   GET  /api/orders                 - List all orders (aggregated from events)
//   GET  /api/orders/:orderId        - Single order with full event history
//   GET  /api/orders/:orderId/events - Events for a specific order
//   GET  /api/stats                  - Summary statistics
// ---------------------------------------------------------------------------

import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import { connect, subscribe, disconnect } from "./rabbitmq";
import { connectDB, disconnectDB, EventModel } from "./db";
import {
  OrderEvent,
  Order,
  OrderStatus,
  EXCEPTION_STATUSES,
  QUEUE_ALL,
} from "./types";
import {
  AppError,
  ValidationError,
  NotFoundError,
  DatabaseError,
  WebhookError,
  asyncHandler,
} from "./errors";

const PORT                = parseInt(process.env.API_PORT ?? "3001", 10);
const WEBHOOK_URL         = process.env.POWER_AUTOMATE_WEBHOOK_URL ?? "";
const API_KEY             = process.env.API_KEY ?? "";
const WEBHOOK_TIMEOUT_MS  = 5_000;
const WEBHOOK_MAX_RETRIES = 3;

/** Valid OrderStatus values as a Set for O(1) lookup during validation. */
const VALID_STATUSES = new Set<string>(Object.values(OrderStatus));

// --- In-memory order aggregation (rebuilt from MongoDB on startup) ----------
const orders: Map<string, Order> = new Map();

// --- Power Automate webhook ------------------------------------------------

async function notifyPowerAutomate(event: OrderEvent): Promise<void> {
  if (!WEBHOOK_URL) return;

  const delays = [1_000, 5_000, 15_000];
  for (let attempt = 1; attempt <= WEBHOOK_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await fetch(WEBHOOK_URL, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ event }),
        signal:  controller.signal,
      });
      clearTimeout(timer);
      console.log(`[webhook] POST to Power Automate → ${res.status} (attempt ${attempt})`);
      return;
    } catch (err) {
      clearTimeout(timer);
      const ts = new Date().toISOString();
      const willRetry = attempt < WEBHOOK_MAX_RETRIES;
      console.warn(
        `[webhook] ${ts} — Attempt ${attempt}/${WEBHOOK_MAX_RETRIES} failed: ${(err as Error).message}` +
        (willRetry ? ` — retrying in ${delays[attempt - 1]}ms` : "")
      );
      if (willRetry) {
        await new Promise((r) => setTimeout(r, delays[attempt - 1]));
      }
    }
  }

  const ts = new Date().toISOString();
  console.error(
    `[webhook] ${ts} — All ${WEBHOOK_MAX_RETRIES} retry attempts exhausted for event ${event.eventId} ` +
    `(${event.status} / ${event.orderId}) — event not delivered to Power Automate`
  );
  // Surface as a structured error so callers can decide how to handle it
  throw new WebhookError(WEBHOOK_URL, WEBHOOK_MAX_RETRIES);
}

// --- API key authentication ------------------------------------------------

function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  if (!API_KEY) { next(); return; }
  if (req.headers["x-api-key"] !== API_KEY) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

// --- Event ingestion -------------------------------------------------------

function updateOrderCache(event: OrderEvent): void {
  let order = orders.get(event.orderId);
  if (!order) {
    order = {
      orderId:       event.orderId,
      customerId:    event.customerId,
      customerName:  event.customerName,
      currentStatus: event.status,
      lineItems:     event.lineItems,
      events:        [],
      createdAt:     event.timestamp,
      updatedAt:     event.timestamp,
    };
    orders.set(event.orderId, order);
  }
  order.currentStatus = event.status;
  order.updatedAt     = event.timestamp;
  order.events.push(event);
}

async function ingestEvent(event: OrderEvent): Promise<void> {
  // Persist to MongoDB (ignore duplicate eventIds)
  try {
    await EventModel.updateOne(
      { eventId: event.eventId },
      { $setOnInsert: event },
      { upsert: true }
    );
  } catch (err) {
    throw new DatabaseError(`Failed to persist event ${event.eventId}`, err);
  }

  // Update in-memory order cache
  updateOrderCache(event);

  // Notify Power Automate if webhook is configured.
  // WebhookError is caught here so a delivery failure never blocks ingestion.
  try {
    await notifyPowerAutomate(event);
  } catch (err) {
    if (err instanceof WebhookError) {
      // Already logged in detail inside notifyPowerAutomate — swallow so
      // the event is still considered successfully ingested.
      return;
    }
    throw err;
  }
}

// --- Input validation helpers ----------------------------------------------

/**
 * Parse and validate the shared pagination + filter query params used by
 * both /api/events and /api/orders.
 * Throws ValidationError if any value is out of range or malformed.
 */
function parsePaginationParams(query: Request["query"]): {
  limit: number;
  offset: number;
} {
  const rawLimit  = query.limit  !== undefined ? String(query.limit)  : undefined;
  const rawOffset = query.offset !== undefined ? String(query.offset) : undefined;

  const fields: Record<string, string> = {};

  let limit = 50;
  if (rawLimit !== undefined) {
    const parsed = parseInt(rawLimit, 10);
    if (isNaN(parsed) || parsed < 1) {
      fields.limit = "must be a positive integer";
    } else {
      limit = Math.min(parsed, 500);
    }
  }

  let offset = 0;
  if (rawOffset !== undefined) {
    const parsed = parseInt(rawOffset, 10);
    if (isNaN(parsed) || parsed < 0) {
      fields.offset = "must be a non-negative integer";
    } else {
      offset = parsed;
    }
  }

  if (Object.keys(fields).length > 0) {
    throw new ValidationError("Invalid pagination parameters", fields);
  }

  return { limit, offset };
}

/**
 * Validate an optional `status` query parameter against the OrderStatus enum.
 * Accepts the raw Express query value (string | string[] | …) and coerces it.
 * Throws ValidationError if the value is not a recognised status.
 */
function parseStatusParam(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw);
  if (!VALID_STATUSES.has(value)) {
    throw new ValidationError("Invalid status filter", {
      status: `must be one of: ${[...VALID_STATUSES].join(", ")}`,
    });
  }
  return value;
}

/**
 * Validate an optional `customerId` query parameter.
 * Accepts the raw Express query value and coerces it to string.
 * Throws ValidationError if the value is blank or contains only whitespace.
 */
function parseCustomerIdParam(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  if (value.length === 0) {
    throw new ValidationError("Invalid customerId filter", {
      customerId: "must not be blank",
    });
  }
  return value;
}

/**
 * Validate the :orderId route parameter.
 * Accepts string | string[] (as typed by @types/express v5) and coerces to string.
 * Throws ValidationError if the resulting value is blank.
 */
function parseOrderIdParam(raw: string | string[]): string {
  const value = (Array.isArray(raw) ? raw[0] : raw).trim();
  if (value.length === 0) {
    throw new ValidationError("Invalid orderId parameter", {
      orderId: "must not be blank",
    });
  }
  return value;
}

// --- Express app -----------------------------------------------------------

const app = express();
app.use(express.json());
app.use("/api", requireApiKey);

// Healthcheck
app.get("/health", asyncHandler(async (_req: Request, res: Response) => {
  const eventCount = await EventModel.countDocuments();
  res.json({
    status:     "ok",
    uptime:     process.uptime(),
    eventCount,
    orderCount: orders.size,
  });
}));

// GET /api/events - list all events with optional query filters
//   ?status=BOOKED
//   ?orderId=ORD-...
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
app.get("/api/events", asyncHandler(async (req: Request, res: Response) => {
  const { limit, offset } = parsePaginationParams(req.query);
  const status     = parseStatusParam(req.query.status);
  const customerId = parseCustomerIdParam(req.query.customerId);

  const { orderId } = req.query;

  const filter: Record<string, unknown> = {};
  if (status)     filter.status     = status;
  if (orderId)    filter.orderId    = String(orderId);
  if (customerId) filter.customerId = customerId;

  let total: number;
  let data: unknown[];
  try {
    [total, data] = await Promise.all([
      EventModel.countDocuments(filter),
      EventModel.find(filter, { _id: 0 })
        .sort({ timestamp: -1 })
        .skip(offset)
        .limit(limit)
        .lean(),
    ]);
  } catch (err) {
    throw new DatabaseError("Failed to query events", err);
  }

  res.json({ total, limit, offset, data });
}));

// GET /api/events/:eventId
app.get("/api/events/:eventId", asyncHandler(async (req: Request, res: Response) => {
  let event: unknown;
  try {
    event = await EventModel.findOne(
      { eventId: req.params.eventId },
      { _id: 0 }
    ).lean();
  } catch (err) {
    throw new DatabaseError(`Failed to query event ${req.params.eventId}`, err);
  }

  if (!event) {
    throw new NotFoundError("Event", String(req.params.eventId));
  }
  res.json(event);
}));

// GET /api/orders - list all orders
//   ?status=SHIPPED
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
app.get("/api/orders", asyncHandler(async (req: Request, res: Response) => {
  const { limit, offset } = parsePaginationParams(req.query);
  const status     = parseStatusParam(req.query.status);
  const customerId = parseCustomerIdParam(req.query.customerId);

  let result = Array.from(orders.values());
  if (status)     result = result.filter((o) => o.currentStatus === status);
  if (customerId) result = result.filter((o) => o.customerId === customerId);

  result.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const paged = result.slice(offset, offset + limit);

  res.json({
    total: result.length,
    limit,
    offset,
    data: paged,
  });
}));

// GET /api/orders/:orderId
app.get("/api/orders/:orderId", asyncHandler(async (req: Request, res: Response) => {
  const orderId = parseOrderIdParam(req.params.orderId);
  const order = orders.get(orderId);
  if (!order) {
    throw new NotFoundError("Order", orderId);
  }
  res.json(order);
}));

// GET /api/orders/:orderId/events
app.get("/api/orders/:orderId/events", asyncHandler(async (req: Request, res: Response) => {
  const orderId = parseOrderIdParam(req.params.orderId);
  const order = orders.get(orderId);
  if (!order) {
    throw new NotFoundError("Order", orderId);
  }
  res.json({
    orderId: order.orderId,
    total: order.events.length,
    data: order.events,
  });
}));

// GET /api/stats - aggregated statistics
app.get("/api/stats", asyncHandler(async (_req: Request, res: Response) => {
  const statusCounts: Record<string, number> = {};
  for (const order of orders.values()) {
    statusCounts[order.currentStatus] = (statusCounts[order.currentStatus] || 0) + 1;
  }

  const receivedOrders = Array.from(orders.values()).filter(
    (o) => o.currentStatus === OrderStatus.RECEIVED || o.currentStatus === OrderStatus.PARTIALLY_RECEIVED
  );

  let avgLifecycleMs = 0;
  if (receivedOrders.length > 0) {
    const totalMs = receivedOrders.reduce((sum, o) => {
      return sum + (new Date(o.updatedAt).getTime() - new Date(o.createdAt).getTime());
    }, 0);
    avgLifecycleMs = totalMs / receivedOrders.length;
  }

  let totalEvents: number;
  let exceptionCount: number;
  let oldest: { timestamp: string } | null;
  let newest: { timestamp: string } | null;

  try {
    [totalEvents, exceptionCount, oldest, newest] = await Promise.all([
      EventModel.countDocuments(),
      EventModel.countDocuments({ status: { $in: EXCEPTION_STATUSES } }),
      EventModel.findOne({}, { timestamp: 1, _id: 0 }).sort({ timestamp: 1 }).lean() as Promise<{ timestamp: string } | null>,
      EventModel.findOne({}, { timestamp: 1, _id: 0 }).sort({ timestamp: -1 }).lean() as Promise<{ timestamp: string } | null>,
    ]);
  } catch (err) {
    throw new DatabaseError("Failed to query statistics", err);
  }

  res.json({
    totalEvents,
    totalOrders:    orders.size,
    ordersByStatus: statusCounts,
    exceptionCount,
    receivedCount:  receivedOrders.length,
    avgLifecycleMs: Math.round(avgLifecycleMs),
    oldestEvent:    oldest?.timestamp ?? null,
    newestEvent:    newest?.timestamp ?? null,
  });
}));

// ---------------------------------------------------------------------------
// 404 handler – catches requests to undefined routes
// ---------------------------------------------------------------------------
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    error:   "Not Found",
    message: "The requested route does not exist",
  });
});

// ---------------------------------------------------------------------------
// Global error middleware – must be declared with 4 parameters so Express
// recognises it as an error handler.
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction): void => {
  // Operational errors (AppError subclasses) – safe to expose to the client
  if (err instanceof AppError) {
    const body: Record<string, unknown> = {
      error:   err.name,
      message: err.message,
    };

    // Include field-level details for validation errors
    if (err instanceof ValidationError && err.fields) {
      body.fields = err.fields;
    }

    if (!err.isOperational) {
      // Non-operational AppErrors (DatabaseError, WebhookError) – log the
      // full stack but still return a clean JSON response.
      console.error(`[api] ${err.name}:`, err.message, err.stack);
    }

    res.status(err.statusCode).json(body);
    return;
  }

  // Unexpected / programming errors – log everything, return generic 500
  console.error("[api] Unhandled error:", err);
  res.status(500).json({
    error:   "InternalServerError",
    message: "An unexpected error occurred",
  });
});

// --- Startup ---------------------------------------------------------------

async function start(): Promise<void> {
  console.log("==============================================");
  console.log("  AT&T TBX Event API");
  console.log(`  Port:    ${PORT}`);
  console.log(`  Webhook: ${WEBHOOK_URL || "disabled"}`);
  console.log(`  API Key: ${API_KEY ? "enabled" : "disabled (set API_KEY to enable)"}`);
  console.log("==============================================\n");

  // Connect to MongoDB
  await connectDB();

  // Rebuild in-memory order cache from persisted events
  const persisted = await EventModel.find({}, { _id: 0 })
    .sort({ timestamp: 1 })
    .lean();
  for (const event of persisted as OrderEvent[]) {
    updateOrderCache(event);
  }
  console.log(`[api] Restored ${persisted.length} events from MongoDB`);

  // Connect to RabbitMQ and subscribe to all events
  await connect();
  await subscribe(QUEUE_ALL, async (event) => {
    await ingestEvent(event);
    console.log(`[api] Ingested ${event.status} for ${event.orderId}`);
  });

  app.listen(PORT, () => {
    console.log(`[api] REST API listening on http://0.0.0.0:${PORT}`);
    console.log("[api] Endpoints:");
    console.log("  GET /health");
    console.log("  GET /api/events");
    console.log("  GET /api/events/:eventId");
    console.log("  GET /api/orders");
    console.log("  GET /api/orders/:orderId");
    console.log("  GET /api/orders/:orderId/events");
    console.log("  GET /api/stats");
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.log("\n[api] Shutting down...");
    await disconnect();
    await disconnectDB();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

start().catch((err) => {
  console.error("[api] Fatal error:", err);
  process.exit(1);
});
