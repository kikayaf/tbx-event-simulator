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
  ValidationError,
  DatabaseError,
  ConnectionError,
  AppError,
} from "./types";

const PORT                = parseInt(process.env.API_PORT ?? "3001", 10);
const WEBHOOK_URL         = process.env.POWER_AUTOMATE_WEBHOOK_URL ?? "";
const API_KEY             = process.env.API_KEY ?? "";
const WEBHOOK_TIMEOUT_MS  = 5_000;
const WEBHOOK_MAX_RETRIES = 3;
const INGEST_TIMEOUT_MS   = 10_000;  // max time to wait for a single ingestEvent call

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
      console.warn(`[webhook] Attempt ${attempt}/${WEBHOOK_MAX_RETRIES} failed:`, (err as Error).message);
      if (attempt < WEBHOOK_MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, delays[attempt - 1]));
      }
    }
  }
  console.error("[webhook] All retry attempts exhausted — event not delivered to Power Automate");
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

// ---------------------------------------------------------------------------
// Input validation helpers
// ---------------------------------------------------------------------------

/**
 * Parse and validate a pagination `limit` query parameter.
 * Returns a clamped integer in [1, 500].
 * Throws `ValidationError` if the value is explicitly provided but invalid.
 */
function parseLimit(raw: unknown, defaultValue = 50): number {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const n = parseInt(String(raw), 10);
  if (isNaN(n) || n < 1) {
    throw new ValidationError(
      `Invalid "limit" parameter: must be a positive integer, got "${raw}"`,
      "limit"
    );
  }
  return Math.min(n, 500);
}

/**
 * Parse and validate a pagination `offset` query parameter.
 * Returns a non-negative integer.
 * Throws `ValidationError` if the value is explicitly provided but invalid.
 */
function parseOffset(raw: unknown, defaultValue = 0): number {
  if (raw === undefined || raw === null || raw === "") return defaultValue;
  const n = parseInt(String(raw), 10);
  if (isNaN(n) || n < 0) {
    throw new ValidationError(
      `Invalid "offset" parameter: must be a non-negative integer, got "${raw}"`,
      "offset"
    );
  }
  return n;
}

/**
 * Validate an `OrderStatus` filter value.
 * Throws `ValidationError` if the value is not a recognised status.
 */
function parseStatus(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw);
  if (!Object.values(OrderStatus).includes(value as OrderStatus)) {
    throw new ValidationError(
      `Invalid "status" parameter: "${value}" is not a recognised OrderStatus. ` +
      `Valid values: ${Object.values(OrderStatus).join(", ")}`,
      "status"
    );
  }
  return value;
}

/**
 * Validate a plain string ID parameter (orderId, customerId, eventId).
 * Throws `ValidationError` if the value contains characters that could
 * indicate injection attempts or is unreasonably long.
 */
function parseStringId(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = String(raw);
  if (value.length > 256) {
    throw new ValidationError(
      `Invalid "${fieldName}" parameter: value exceeds maximum length of 256 characters`,
      fieldName
    );
  }
  // Reject obvious injection patterns (MongoDB operators, null bytes)
  if (/[$\x00]/.test(value)) {
    throw new ValidationError(
      `Invalid "${fieldName}" parameter: value contains disallowed characters`,
      fieldName
    );
  }
  return value;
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
    const message = err instanceof Error ? err.message : String(err);
    throw new DatabaseError(
      `Failed to persist event ${event.eventId} to MongoDB: ${message}`,
      undefined,
      { eventId: event.eventId, orderId: event.orderId }
    );
  }

  // Update in-memory order cache
  updateOrderCache(event);

  // Notify Power Automate if webhook is configured (awaited — fires after MongoDB confirms)
  await notifyPowerAutomate(event);
}

/**
 * Wrap `ingestEvent` with a timeout so a slow MongoDB write or webhook call
 * cannot block the RabbitMQ consumer indefinitely.
 */
async function ingestEventWithTimeout(event: OrderEvent): Promise<void> {
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`ingestEvent timed out after ${INGEST_TIMEOUT_MS}ms for event ${event.eventId}`)),
      INGEST_TIMEOUT_MS
    )
  );
  await Promise.race([ingestEvent(event), timeout]);
}

// --- Express app -----------------------------------------------------------

const app = express();
app.use(express.json());
app.use("/api", requireApiKey);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Healthcheck
app.get("/health", async (_req: Request, res: Response) => {
  try {
    const eventCount = await EventModel.countDocuments();
    res.json({
      status:     "ok",
      uptime:     process.uptime(),
      eventCount,
      orderCount: orders.size,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api] /health — database error:", message);
    // Return a degraded status rather than a 500 so load-balancers can still
    // distinguish "process is alive" from "process is dead"
    res.status(503).json({
      status:     "degraded",
      uptime:     process.uptime(),
      orderCount: orders.size,
      error:      "Database unavailable",
    });
  }
});

// GET /api/events - list all events with optional query filters
//   ?status=BOOKED
//   ?orderId=ORD-...
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
app.get("/api/events", async (req: Request, res: Response) => {
  try {
    const status     = parseStatus(req.query.status);
    const orderId    = parseStringId(req.query.orderId, "orderId");
    const customerId = parseStringId(req.query.customerId, "customerId");
    const limit      = parseLimit(req.query.limit);
    const offset     = parseOffset(req.query.offset);

    const filter: Record<string, unknown> = {};
    if (status)     filter.status     = status;
    if (orderId)    filter.orderId    = orderId;
    if (customerId) filter.customerId = customerId;

    const [total, data] = await Promise.all([
      EventModel.countDocuments(filter),
      EventModel.find(filter, { _id: 0 })
        .sort({ timestamp: -1 })
        .skip(offset)
        .limit(limit)
        .lean(),
    ]);

    res.json({ total, limit, offset, data });
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message, field: err.field });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api] GET /api/events error:", message);
    res.status(500).json({ error: "Failed to retrieve events. Please try again later." });
  }
});

// GET /api/events/:eventId
app.get("/api/events/:eventId", async (req: Request, res: Response) => {
  try {
    const eventId = parseStringId(req.params.eventId, "eventId");
    if (!eventId) {
      res.status(400).json({ error: "eventId path parameter is required" });
      return;
    }

    const event = await EventModel.findOne(
      { eventId },
      { _id: 0 }
    ).lean();

    if (!event) {
      res.status(404).json({ error: `Event not found: ${eventId}` });
      return;
    }
    res.json(event);
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message, field: err.field });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[api] GET /api/events/${req.params.eventId} error:`, message);
    res.status(500).json({ error: "Failed to retrieve event. Please try again later." });
  }
});

// GET /api/orders - list all orders
//   ?status=SHIPPED
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
app.get("/api/orders", (req: Request, res: Response) => {
  try {
    const status     = parseStatus(req.query.status);
    const customerId = parseStringId(req.query.customerId, "customerId");
    const limit      = parseLimit(req.query.limit);
    const offset     = parseOffset(req.query.offset);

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
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message, field: err.field });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api] GET /api/orders error:", message);
    res.status(500).json({ error: "Failed to retrieve orders. Please try again later." });
  }
});

// GET /api/orders/:orderId
app.get("/api/orders/:orderId", (req: Request, res: Response) => {
  try {
    const orderId = parseStringId(req.params.orderId, "orderId");
    if (!orderId) {
      res.status(400).json({ error: "orderId path parameter is required" });
      return;
    }

    const order = orders.get(orderId);
    if (!order) {
      res.status(404).json({ error: `Order not found: ${orderId}` });
      return;
    }
    res.json(order);
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message, field: err.field });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[api] GET /api/orders/${req.params.orderId} error:`, message);
    res.status(500).json({ error: "Failed to retrieve order. Please try again later." });
  }
});

// GET /api/orders/:orderId/events
app.get("/api/orders/:orderId/events", (req: Request, res: Response) => {
  try {
    const orderId = parseStringId(req.params.orderId, "orderId");
    if (!orderId) {
      res.status(400).json({ error: "orderId path parameter is required" });
      return;
    }

    const order = orders.get(orderId);
    if (!order) {
      res.status(404).json({ error: `Order not found: ${orderId}` });
      return;
    }
    res.json({
      orderId: order.orderId,
      total:   order.events.length,
      data:    order.events,
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      res.status(400).json({ error: err.message, field: err.field });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[api] GET /api/orders/${req.params.orderId}/events error:`, message);
    res.status(500).json({ error: "Failed to retrieve order events. Please try again later." });
  }
});

// GET /api/stats - aggregated statistics
app.get("/api/stats", async (_req: Request, res: Response) => {
  try {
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

    const [totalEvents, exceptionCount, oldest, newest] = await Promise.all([
      EventModel.countDocuments(),
      EventModel.countDocuments({ status: { $in: EXCEPTION_STATUSES } }),
      EventModel.findOne({}, { timestamp: 1, _id: 0 }).sort({ timestamp: 1 }).lean(),
      EventModel.findOne({}, { timestamp: 1, _id: 0 }).sort({ timestamp: -1 }).lean(),
    ]);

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
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api] GET /api/stats error:", message);
    res.status(500).json({ error: "Failed to retrieve statistics. Please try again later." });
  }
});

// ---------------------------------------------------------------------------
// Global error handler — catches any unhandled errors thrown by route handlers
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: Error, _req: Request, res: Response, _next: NextFunction): void => {
  if (err instanceof ValidationError) {
    res.status(400).json({ error: err.message, field: err.field, code: err.code });
    return;
  }
  if (err instanceof DatabaseError) {
    console.error("[api] Unhandled database error:", err.message, err.context);
    res.status(503).json({ error: "Database operation failed. Please try again later.", code: err.code });
    return;
  }
  if (err instanceof ConnectionError) {
    console.error("[api] Unhandled connection error:", err.message, err.context);
    res.status(503).json({ error: "Service temporarily unavailable. Please try again later.", code: err.code });
    return;
  }
  if (err instanceof AppError) {
    console.error("[api] Unhandled application error:", err.message, err.context);
    res.status(500).json({ error: err.message, code: err.code });
    return;
  }
  // Unexpected / unknown errors
  console.error("[api] Unhandled error:", err);
  res.status(500).json({ error: "An unexpected error occurred. Please try again later." });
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
  try {
    await connectDB();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[api] Failed to connect to MongoDB:", message);
    process.exit(1);
  }

  // Rebuild in-memory order cache from persisted events
  try {
    const persisted = await EventModel.find({}, { _id: 0 })
      .sort({ timestamp: 1 })
      .lean();
    for (const event of persisted as OrderEvent[]) {
      updateOrderCache(event);
    }
    console.log(`[api] Restored ${persisted.length} events from MongoDB`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Non-fatal: the API can still serve requests with an empty cache
    console.error("[api] Failed to restore events from MongoDB — starting with empty cache:", message);
  }

  // Connect to RabbitMQ and subscribe to all events
  try {
    await connect();
    await subscribe(QUEUE_ALL, async (event) => {
      try {
        await ingestEventWithTimeout(event);
        console.log(`[api] Ingested ${event.status} for ${event.orderId}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[api] Failed to ingest event ${event.eventId}: ${message}`);
        // Re-throw so the RabbitMQ subscriber can nack the message
        throw err;
      }
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // RabbitMQ is not available — log and continue so the REST API still works
    console.error("[api] RabbitMQ subscription failed — API will serve persisted data only:", message);
  }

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
  const shutdown = async (signal: string) => {
    console.log(`\n[api] Received ${signal} — shutting down gracefully...`);
    try {
      await disconnect();
    } catch (err) {
      console.error("[api] Error disconnecting from RabbitMQ:", (err as Error).message);
    }
    try {
      await disconnectDB();
    } catch (err) {
      console.error("[api] Error disconnecting from MongoDB:", (err as Error).message);
    }
    process.exit(0);
  };

  process.on("SIGINT",  () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Catch any unhandled promise rejections to prevent silent failures
  process.on("unhandledRejection", (reason) => {
    console.error("[api] Unhandled promise rejection:", reason);
  });
}

start().catch((err) => {
  console.error("[api] Fatal startup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
