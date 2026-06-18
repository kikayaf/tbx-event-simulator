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
  AppError,
} from "./types";

const PORT                = parseInt(process.env.API_PORT ?? "3001", 10);
const WEBHOOK_URL         = process.env.POWER_AUTOMATE_WEBHOOK_URL ?? "";
const API_KEY             = process.env.API_KEY ?? "";
const WEBHOOK_TIMEOUT_MS  = 5_000;
const WEBHOOK_MAX_RETRIES = 3;

// --- In-memory order aggregation (rebuilt from MongoDB on startup) ----------
const orders: Map<string, Order> = new Map();

// ---------------------------------------------------------------------------
// asyncHandler — wraps async route callbacks so any thrown error is forwarded
// to Express's next(err) rather than causing an unhandled rejection that
// hangs the request or crashes the process.
// ---------------------------------------------------------------------------
function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res, next).catch(next);
  };
}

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

/**
 * Ingest a single event: persist to MongoDB, update the in-memory cache, and
 * optionally notify Power Automate.
 *
 * Error isolation strategy:
 *   - MongoDB upsert failure → log + re-throw so the RabbitMQ consumer's
 *     catch block nacks the message to the DLQ (the event is not lost).
 *   - notifyPowerAutomate failure → log but do NOT re-throw so the event is
 *     still acked (webhook delivery is best-effort; retries are internal).
 */
async function ingestEvent(event: OrderEvent): Promise<void> {
  // Persist to MongoDB (ignore duplicate eventIds via upsert).
  try {
    await EventModel.updateOne(
      { eventId: event.eventId },
      { $setOnInsert: event },
      { upsert: true }
    );
  } catch (err) {
    console.error(
      `[api] MongoDB upsert failed for event ${event.eventId} (${event.status} / ${event.orderId}):`,
      err
    );
    // Re-throw so the RabbitMQ consumer nacks the message to the DLQ.
    throw err;
  }

  // Update in-memory order cache (synchronous — cannot throw).
  updateOrderCache(event);

  // Notify Power Automate (best-effort — failure must not nack the message).
  try {
    await notifyPowerAutomate(event);
  } catch (err) {
    // notifyPowerAutomate already exhausts its own retries and logs; this
    // catch is a final safety net so the event is still acked.
    console.error(
      `[api] notifyPowerAutomate threw unexpectedly for event ${event.eventId}:`,
      err
    );
  }
}

// --- Express app -----------------------------------------------------------

const app = express();
app.use(express.json());
app.use("/api", requireApiKey);

// ---------------------------------------------------------------------------
// Healthcheck
// ---------------------------------------------------------------------------
app.get(
  "/health",
  asyncHandler(async (_req: Request, res: Response) => {
    const eventCount = await EventModel.countDocuments();
    res.json({
      status:     "ok",
      uptime:     process.uptime(),
      eventCount,
      orderCount: orders.size,
    });
  })
);

// ---------------------------------------------------------------------------
// GET /api/events - list all events with optional query filters
//   ?status=BOOKED
//   ?orderId=ORD-...
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
// ---------------------------------------------------------------------------
app.get(
  "/api/events",
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const { status, orderId, customerId } = req.query;

    const rawLimit  = parseInt(String(req.query.limit  ?? "50"), 10);
    const rawOffset = parseInt(String(req.query.offset ?? "0"),  10);

    if (isNaN(rawLimit) || rawLimit < 0 || isNaN(rawOffset) || rawOffset < 0) {
      return next(new AppError("Invalid pagination parameters: limit and offset must be non-negative integers", 400));
    }

    const limit  = Math.min(rawLimit || 50, 500);
    const offset = rawOffset;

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
  })
);

// ---------------------------------------------------------------------------
// GET /api/events/:eventId
// ---------------------------------------------------------------------------
app.get(
  "/api/events/:eventId",
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    // Use String() to coerce the param — @types/express v5 types params as
    // string | string[], but Express route params are always plain strings.
    const eventId = String(req.params.eventId);
    if (!eventId || eventId.trim() === "") {
      return next(new AppError("eventId must be a non-empty string", 400));
    }

    const event = await EventModel.findOne(
      { eventId },
      { _id: 0 }
    ).lean();

    if (!event) {
      return next(new AppError("Event not found", 404));
    }
    res.json(event);
  })
);

// ---------------------------------------------------------------------------
// GET /api/orders - list all orders
//   ?status=SHIPPED
//   ?customerId=CUST-1001
//   ?limit=50&offset=0
// ---------------------------------------------------------------------------
app.get(
  "/api/orders",
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const rawLimit  = parseInt(String(req.query.limit  ?? "50"), 10);
    const rawOffset = parseInt(String(req.query.offset ?? "0"),  10);

    if (isNaN(rawLimit) || rawLimit < 0 || isNaN(rawOffset) || rawOffset < 0) {
      return next(new AppError("Invalid pagination parameters: limit and offset must be non-negative integers", 400));
    }

    const limit  = Math.min(rawLimit || 50, 500);
    const offset = rawOffset;

    let result = Array.from(orders.values());

    const { status, customerId } = req.query;
    if (status)     result = result.filter((o) => o.currentStatus === String(status));
    if (customerId) result = result.filter((o) => o.customerId === String(customerId));

    result.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

    const paged = result.slice(offset, offset + limit);

    res.json({
      total: result.length,
      limit,
      offset,
      data: paged,
    });
  })
);

// ---------------------------------------------------------------------------
// GET /api/orders/:orderId
// ---------------------------------------------------------------------------
app.get(
  "/api/orders/:orderId",
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    // Use String() to coerce the param — @types/express v5 types params as
    // string | string[], but Express route params are always plain strings.
    const orderId = String(req.params.orderId);
    if (!orderId || orderId.trim() === "") {
      return next(new AppError("orderId must be a non-empty string", 400));
    }

    const order = orders.get(orderId);
    if (!order) {
      return next(new AppError("Order not found", 404));
    }
    res.json(order);
  })
);

// ---------------------------------------------------------------------------
// GET /api/orders/:orderId/events
// ---------------------------------------------------------------------------
app.get(
  "/api/orders/:orderId/events",
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    // Use String() to coerce the param — @types/express v5 types params as
    // string | string[], but Express route params are always plain strings.
    const orderId = String(req.params.orderId);
    if (!orderId || orderId.trim() === "") {
      return next(new AppError("orderId must be a non-empty string", 400));
    }

    const order = orders.get(orderId);
    if (!order) {
      return next(new AppError("Order not found", 404));
    }
    res.json({
      orderId: order.orderId,
      total:   order.events.length,
      data:    order.events,
    });
  })
);

// ---------------------------------------------------------------------------
// GET /api/stats - aggregated statistics
// ---------------------------------------------------------------------------
app.get(
  "/api/stats",
  asyncHandler(async (_req: Request, res: Response) => {
    const statusCounts: Record<string, number> = {};
    for (const order of orders.values()) {
      statusCounts[order.currentStatus] = (statusCounts[order.currentStatus] || 0) + 1;
    }

    const receivedOrders = Array.from(orders.values()).filter(
      (o) =>
        o.currentStatus === OrderStatus.RECEIVED ||
        o.currentStatus === OrderStatus.PARTIALLY_RECEIVED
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
  })
);

// ---------------------------------------------------------------------------
// 404 catch-all — must come after all real routes, before error middleware
// ---------------------------------------------------------------------------
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

// ---------------------------------------------------------------------------
// Centralised error-handling middleware
// ---------------------------------------------------------------------------
// Must be declared with exactly 4 parameters so Express recognises it as an
// error handler.  Operational AppErrors get their own status code; all other
// unexpected errors become 500.
// ---------------------------------------------------------------------------
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError && err.isOperational) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  // Unexpected / programmer error — log the full stack and return a generic message.
  console.error("[api] Unexpected error:", err);
  res.status(500).json({ error: "Internal server error" });
});

// --- Startup ---------------------------------------------------------------

async function start(): Promise<void> {
  console.log("==============================================");
  console.log("  AT&T TBX Event API");
  console.log(`  Port:    ${PORT}`);
  console.log(`  Webhook: ${WEBHOOK_URL || "disabled"}`);
  console.log(`  API Key: ${API_KEY ? "enabled" : "disabled (set API_KEY to enable)"}`);
  console.log("==============================================\n");

  // Connect to MongoDB (with built-in retry logic in connectDB).
  await connectDB();

  // Rebuild in-memory order cache from persisted events.
  // Each document is processed individually so a single corrupt document
  // does not abort the entire startup sequence.
  const persisted = await EventModel.find({}, { _id: 0 })
    .sort({ timestamp: 1 })
    .lean();

  let restored = 0;
  for (const raw of persisted) {
    try {
      updateOrderCache(raw as OrderEvent);
      restored++;
    } catch (err) {
      console.error(
        `[api] Skipping corrupt event document during cache rebuild (eventId: ${(raw as OrderEvent).eventId ?? "unknown"}):`,
        (err as Error).message
      );
    }
  }
  console.log(`[api] Restored ${restored} of ${persisted.length} events from MongoDB`);

  // Connect to RabbitMQ and subscribe to all events.
  await connect();
  await subscribe(QUEUE_ALL, async (event) => {
    try {
      await ingestEvent(event);
      console.log(`[api] Ingested ${event.status} for ${event.orderId}`);
    } catch (err) {
      // ingestEvent re-throws MongoDB failures so the RabbitMQ consumer's
      // catch block in rabbitmq.ts can nack the message to the DLQ.
      // We log here for visibility and then re-throw.
      console.error(
        `[api] ingestEvent failed for ${event.eventId} (${event.status} / ${event.orderId}):`,
        (err as Error).message
      );
      throw err;
    }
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
  process.on("SIGINT",  shutdown);
  process.on("SIGTERM", shutdown);
}

// ---------------------------------------------------------------------------
// Process-level guards
// ---------------------------------------------------------------------------
// These are registered before start() is called so they cover any error that
// escapes all other try/catch blocks, including errors thrown during startup.

process.on("unhandledRejection", (reason) => {
  console.error("[api] Unhandled promise rejection:", reason);
  // Do not exit — Express is still running and can serve other requests.
  // Logging is sufficient; the rejection is isolated.
});

process.on("uncaughtException", (err) => {
  console.error("[api] Uncaught exception:", err);
  // An uncaught synchronous exception leaves the process in an undefined
  // state — exit immediately.
  process.exit(1);
});

start().catch((err) => {
  console.error("[api] Fatal startup error:", err);
  process.exit(1);
});
