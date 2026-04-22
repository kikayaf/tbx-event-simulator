// ---------------------------------------------------------------------------
// AT&T TBX Event API
// ---------------------------------------------------------------------------
// Aligned to production order-status-notifications-api v1.1.3
//
// Production endpoints:
//   POST   /sales-order-update                        — batch process DATE_CHANGE events
//   POST   /sales-order-update/customer-ready         — customer-ready notification
//   GET    /export-order-changes/:batchId             — Excel export for a batch
//   POST   /export-order                              — trigger export email delivery
//   GET    /caches/stores/:partnerGroupId             — retrieve partner store cache
//   GET    /caches/storesByOrder/:headerId            — stores by order header ID
//   DELETE /caches                                    — clear all caches
//   DELETE /caches/stores/:partnerGroupId             — clear specific partner cache
//   POST   /test-notifications/notifications/:id      — test milestone notifications
//
// Simulator debug endpoints (kept for local inspection):
//   GET /health
//   GET /api/events
//   GET /api/events/:eventId
//   GET /api/orders
//   GET /api/orders/:orderId
//   GET /api/orders/:orderId/events
//   GET /api/stats
// ---------------------------------------------------------------------------

import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import ExcelJS from "exceljs";
import { v4 as uuid } from "uuid";
import { connect, subscribe, publishEvent, disconnect } from "./rabbitmq";
import {
  connectDB,
  disconnectDB,
  EventModel,
  OrderDetailModel,
  SubscriberModel,
  WwtCacheModel,
} from "./db";
import {
  OrderEvent,
  Order,
  OrderStatus,
  MilestoneCode,
  EXCEPTION_STATUSES,
  QUEUE_ALL,
  MILESTONE_TO_STAGE,
  buildRoutingKey,
  EventsApiOrderChangeMessage,
  EventsApiStatusMessage,
  EventsApiCustomerReadyMessage,
  EventsApiExportMessage,
} from "./types";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const PORT               = parseInt(process.env.API_PORT           ?? "3001",        10);
const WEBHOOK_URL        = process.env.POWER_AUTOMATE_WEBHOOK_URL  ?? "";
const API_KEY            = process.env.API_KEY                     ?? "";
const SELLER_NAME        = process.env.SELLER_NAME                 ?? "AT&T TBX";
const SELLER_BRAND       = process.env.SELLER_BRAND                ?? "telcobuy";
const API_FORWARD_URL    = process.env.API_FORWARD_URL             ?? `http://localhost:${PORT}`;
const MANAGE_SUBS_URL    = process.env.MANAGE_SUBSCRIPTIONS_URL    ?? "";
const CACHE_PREFIX       = "partner-group-id-";
const WEBHOOK_TIMEOUT_MS = 5_000;
const WEBHOOK_MAX_RETRIES = 3;

// ---------------------------------------------------------------------------
// In-memory order cache (rebuilt from MongoDB on startup)
// ---------------------------------------------------------------------------

const orders: Map<string, Order> = new Map();

// ---------------------------------------------------------------------------
// Webhook — sends production Events API payload shape to Power Automate
// ---------------------------------------------------------------------------

/**
 * Fire a webhook payload to Power Automate with retry logic.
 *
 * Retry behaviour:
 *   - Any 2xx response is treated as success (PA returns 202 Accepted).
 *   - 4xx responses are NOT retried — the payload is rejected by the consumer.
 *   - 5xx responses and network errors ARE retried with exponential back-off.
 *
 * Returns true if the payload was accepted, false otherwise.
 */
async function fireWebhook(payload: object): Promise<boolean> {
  if (!WEBHOOK_URL) return false;
  const delays = [1_000, 5_000, 15_000];
  for (let attempt = 1; attempt <= WEBHOOK_MAX_RETRIES; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await fetch(WEBHOOK_URL, {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify(payload),
        signal:  controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        console.log(`[webhook] POST -> Power Automate  ${res.status}  (attempt ${attempt})`);
        return true;
      }
      // 4xx = payload rejected by consumer — do not retry
      if (res.status >= 400 && res.status < 500) {
        console.error(`[webhook] Payload rejected (${res.status}) — will not retry.`);
        return false;
      }
      // 5xx = server-side error — fall through to retry
      console.warn(`[webhook] Server error (${res.status}) on attempt ${attempt}/${WEBHOOK_MAX_RETRIES}`);
    } catch (err) {
      clearTimeout(timer);
      console.warn(`[webhook] Attempt ${attempt}/${WEBHOOK_MAX_RETRIES} failed:`, (err as Error).message);
    }
    if (attempt < WEBHOOK_MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, delays[attempt - 1]));
    }
  }
  console.error("[webhook] All retry attempts exhausted — payload not delivered.");
  return false;
}

/**
 * Build and fire an EventsApiStatusMessage for a milestone event.
 * Mirrors eventsApiService.publishSalesOrderStageNameChange().
 */
async function notifyMilestone(event: OrderEvent): Promise<boolean> {
  const orderStatus = MILESTONE_TO_STAGE[event.milestoneCode] ?? event.milestoneCode;
  const payload: EventsApiStatusMessage = {
    id:                event.orderId,
    customerPoNumber:  event.poNumber ?? "",
    sourceSystemEvent: event.milestoneCode,
    orderStatus,
    storeId:      event.storeId,
    sellerName:        SELLER_NAME,
    emailSettings: {
      brand:                  SELLER_BRAND,
      manageSubscriptionsUrl: MANAGE_SUBS_URL || undefined,
    },
    targetUsers: { restrictToProfiles: [] },
    eventId:     event.eventId,   // idempotency key for consumer-side deduplication
    customerId:   event.customerId,
    customerName: event.customerName,
    lineItems:    event.lineItems,
  };
  return fireWebhook(payload);
}

/**
 * Build and fire an EventsApiOrderChangeMessage for a DATE_CHANGE batch.
 * Mirrors eventsApiService.publishDataToEventsApi().
 */
async function notifyOrderChange(batchId: string, recipientId: number): Promise<void> {
  const payload: EventsApiOrderChangeMessage = {
    sellerName: SELLER_NAME,
    link:       `${API_FORWARD_URL}/export-order-changes/${batchId}`,
    targetUsers: { recipientIds: [recipientId] },
    emailSettings: {
      brand:                  SELLER_BRAND,
      manageSubscriptionsUrl: MANAGE_SUBS_URL || undefined,
    },
  };
  await fireWebhook(payload);
}

// ---------------------------------------------------------------------------
// API key middleware
// ---------------------------------------------------------------------------

function requireApiKey(req: Request, res: Response, next: NextFunction): void {
  if (!API_KEY) { next(); return; }
  if (req.headers["x-api-key"] !== API_KEY) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

// ---------------------------------------------------------------------------
// Event ingestion (from RabbitMQ)
// ---------------------------------------------------------------------------

function updateOrderCache(event: OrderEvent): void {
  let order = orders.get(event.orderId);
  if (!order) {
    order = {
      orderId:       event.orderId,
      customerId:    event.customerId,
      customerName:  event.customerName,
      storeId:       event.storeId,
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
  // Persist with upsert — $setOnInsert ensures duplicate eventIds are ignored.
  // upsertedCount === 1 means this is a genuinely new event.
  // upsertedCount === 0 means RabbitMQ redelivered a message we already processed
  // (e.g. API crashed after processing but before acking) — skip webhook to avoid
  // duplicate notifications.
  const result = await EventModel.updateOne(
    { eventId: event.eventId },
    { $setOnInsert: { ...event, webhookSent: false } },
    { upsert: true }
  );

  if (result.upsertedCount === 0) {
    console.log(`[api] Duplicate event ${event.eventId} skipped (already processed)`);
    return;
  }

  updateOrderCache(event);

  // Notify Power Automate with production-shaped payload.
  // DATE_CHANGE events are batched via POST /sales-order-update — not individually notified.
  if (event.status !== OrderStatus.DATE_CHANGE) {
    const delivered = await notifyMilestone(event);
    if (delivered) {
      await EventModel.updateOne(
        { eventId: event.eventId },
        { $set: { webhookSent: true } }
      );
    } else {
      console.warn(`[api] Webhook not delivered for event ${event.eventId} (${event.status}) — webhookSent remains false`);
    }
  }
}

// ---------------------------------------------------------------------------
// Express application
// ---------------------------------------------------------------------------

const app = express();
app.use(express.json());
app.use("/api", requireApiKey);

// ===========================================================================
// SIMULATOR DEBUG ENDPOINTS
// ===========================================================================

// GET /health
app.get("/health", async (_req: Request, res: Response) => {
  const eventCount = await EventModel.countDocuments();
  res.json({
    status:     "ok",
    uptime:     process.uptime(),
    eventCount,
    orderCount: orders.size,
  });
});

// GET /api/events
app.get("/api/events", async (req: Request, res: Response) => {
  const { status, orderId, customerId } = req.query;
  const filter: Record<string, unknown> = {};
  if (status)     filter.status     = status;
  if (orderId)    filter.orderId    = orderId;
  if (customerId) filter.customerId = customerId;

  const limit  = Math.min(parseInt(String(req.query.limit  ?? "50"), 10) || 50, 500);
  const offset = parseInt(String(req.query.offset ?? "0"),  10) || 0;

  const [total, data] = await Promise.all([
    EventModel.countDocuments(filter),
    EventModel.find(filter, { _id: 0 })
      .sort({ timestamp: -1 })
      .skip(offset)
      .limit(limit)
      .lean(),
  ]);
  res.json({ total, limit, offset, data });
});

// GET /api/events/:eventId
app.get("/api/events/:eventId", async (req: Request, res: Response) => {
  const event = await EventModel.findOne({ eventId: req.params.eventId }, { _id: 0 }).lean();
  if (!event) { res.status(404).json({ error: "Event not found" }); return; }
  res.json(event);
});

// GET /api/orders
app.get("/api/orders", (req: Request, res: Response) => {
  let result = Array.from(orders.values());
  const { status, customerId } = req.query;
  if (status)     result = result.filter((o) => o.currentStatus === String(status));
  if (customerId) result = result.filter((o) => o.customerId   === String(customerId));

  result.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  const limit  = Math.min(parseInt(String(req.query.limit  ?? "50"), 10) || 50, 500);
  const offset = parseInt(String(req.query.offset ?? "0"),  10) || 0;
  res.json({ total: result.length, limit, offset, data: result.slice(offset, offset + limit) });
});

// GET /api/orders/:orderId
app.get("/api/orders/:orderId", (req: Request, res: Response) => {
  const order = orders.get(String(req.params.orderId));
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.json(order);
});

// GET /api/orders/:orderId/events
app.get("/api/orders/:orderId/events", (req: Request, res: Response) => {
  const order = orders.get(String(req.params.orderId));
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  res.json({ orderId: order.orderId, total: order.events.length, data: order.events });
});

// GET /api/stats
app.get("/api/stats", async (_req: Request, res: Response) => {
  const statusCounts: Record<string, number> = {};
  for (const o of orders.values()) {
    statusCounts[o.currentStatus] = (statusCounts[o.currentStatus] || 0) + 1;
  }
  const receivedOrders = Array.from(orders.values()).filter(
    (o) =>
      o.currentStatus === OrderStatus.RECEIVED ||
      o.currentStatus === OrderStatus.PARTIALLY_RECEIVED
  );
  let avgLifecycleMs = 0;
  if (receivedOrders.length > 0) {
    avgLifecycleMs =
      receivedOrders.reduce(
        (sum, o) => sum + (new Date(o.updatedAt).getTime() - new Date(o.createdAt).getTime()),
        0
      ) / receivedOrders.length;
  }
  const [totalEvents, exceptionCount, oldest, newest] = await Promise.all([
    EventModel.countDocuments(),
    EventModel.countDocuments({ status: { $in: EXCEPTION_STATUSES } }),
    EventModel.findOne({}, { timestamp: 1, _id: 0 }).sort({ timestamp:  1 }).lean(),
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
});

// ===========================================================================
// PRODUCTION ENDPOINTS — sales-order-update
// Mirrors salesOrderUpdateController from order-status-notifications-api
// ===========================================================================

/**
 * POST /sales-order-update
 *
 * Batch-processes all unprocessed DATE_CHANGE events (those without a batchId).
 * Creates OrderDetail records in MongoDB, generates simulated Subscriber records,
 * fires an EventsApiOrderChangeMessage webhook for each subscriber, and returns
 * the batch summary — mirroring processStagedUpdates() from production.
 */
app.post("/sales-order-update", async (_req: Request, res: Response) => {
  try {
    const batchId = uuid();

    // Find unprocessed DATE_CHANGE events (no batchId assigned yet)
    const unprocessed = await EventModel.find({
      status:  OrderStatus.DATE_CHANGE,
      batchId: null,
    }).lean();

    if (unprocessed.length === 0) {
      res.json({ batchId, subscribedOrders: [], subscribers: {} });
      return;
    }

    // Mark events with batchId
    await EventModel.updateMany(
      { status: OrderStatus.DATE_CHANGE, batchId: null },
      { $set: { batchId } }
    );

    // Build simulated OrderDetail records per unique orderId
    const orderMap = new Map<string, OrderEvent>();
    for (const evt of unprocessed as OrderEvent[]) {
      if (!orderMap.has(evt.orderId)) orderMap.set(evt.orderId, evt);
    }

    const now = new Date();
    const subscribedOrders: number[] = [];
    const subscribers: Record<string, { fullName: string; orderNumbers: number[] }> = {};

    for (const evt of orderMap.values()) {
      // Use a numeric hash of orderId as orderNumber (production uses Oracle-assigned numbers)
      const orderNumber =
        parseInt(evt.orderId.replace(/\D/g, "").slice(-8) || "1", 10) || 1;
      subscribedOrders.push(orderNumber);

      // Build OrderDetail
      await OrderDetailModel.findOneAndUpdate(
        { batchId, orderNumber },
        {
          $setOnInsert: {
            batchId,
            orderNumber,
            headerId:              orderNumber,
            source:                "simulator",
            intlSourcingOrderFlag: false,
            orderLines:            evt.lineItems.map((item, idx) => ({
              concatenatedLineNumber: `${orderNumber}.${idx + 1}`,
              customerLineNumber:     String(idx + 1),
              customerPartNumber:     item.sku,
              customerPoNumber:       evt.poNumber ?? "",
              lineCustomerPoNumber:   evt.poNumber ?? "",
              lineId:                 idx + 1,
              mfgPartNumber:          item.sku,
              orderedQuantity:        item.quantity,
              origEstShipDate:
                evt.previousEstimatedShipDate ? new Date(evt.previousEstimatedShipDate) : undefined,
              newEstShipDate:
                evt.newEstimatedShipDate ? new Date(evt.newEstimatedShipDate) : undefined,
              origEstArrivalDate:
                evt.previousEstimatedArrivalDate ? new Date(evt.previousEstimatedArrivalDate) : undefined,
              newEstArrivalDate:
                evt.newEstimatedArrivalDate ? new Date(evt.newEstimatedArrivalDate) : undefined,
            })),
            creationDate:   now,
            lastUpdateDate: now,
          },
        },
        { upsert: true }
      );

      // Simulated subscriber — use customerId as wwtUserId
      if (!subscribers[evt.customerId]) {
        subscribers[evt.customerId] = {
          fullName:     evt.customerName,
          orderNumbers: [],
        };
        await SubscriberModel.findOneAndUpdate(
          { batchId, wwtUserId: evt.customerId },
          {
            $setOnInsert: {
              batchId,
              wwtUserId:      evt.customerId,
              fullName:       evt.customerName,
              orderNumbers:   [],
              creationDate:   now,
              lastUpdateDate: now,
            },
          },
          { upsert: true }
        );
      }
      subscribers[evt.customerId].orderNumbers.push(orderNumber);

      // Update subscriber's orderNumbers
      await SubscriberModel.updateOne(
        { batchId, wwtUserId: evt.customerId },
        { $addToSet: { orderNumbers: orderNumber } }
      );
    }

    // Fire webhook for each subscriber (mirrors publishDataToEventsApi)
    for (const [userId] of Object.entries(subscribers)) {
      const recipientId = parseInt(userId.replace(/\D/g, "") || "1", 10) || 1;
      await notifyOrderChange(batchId, recipientId);
    }

    // Cleanup: delete subscriber/order records older than 30 days
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000);
    await Promise.all([
      SubscriberModel.deleteMany({ creationDate: { $lt: cutoff } }),
      OrderDetailModel.deleteMany({ creationDate: { $lt: cutoff } }),
    ]);

    console.log(
      `[sales-order-update] batch=${batchId}  orders=${subscribedOrders.length}  subscribers=${Object.keys(subscribers).length}`
    );
    res.json({ batchId, subscribedOrders, subscribers });
  } catch (err) {
    console.error("[sales-order-update] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /sales-order-update/customer-ready
 *
 * Processes a customer-ready status update.
 * Mirrors processCustomerReadyOrder() from production.
 *
 * Body: { woHeaderId: number, headerId: number, status: string, source?: string }
 */
app.post("/sales-order-update/customer-ready", async (req: Request, res: Response) => {
  const { woHeaderId, headerId, status, source = "legacy" } = req.body ?? {};

  if (!woHeaderId || !headerId || !status) {
    res.status(400).json({ error: "woHeaderId, headerId, and status are required" });
    return;
  }

  try {
    // Find the order by headerId (matched against derived numeric orderNumber)
    const matchedEvent = await EventModel.findOne({
      orderId: { $regex: String(headerId) },
    }).lean() as OrderEvent | null;

    const orderId      = matchedEvent?.orderId     ?? `ORD-${headerId}`;
    const poNumber     = matchedEvent?.poNumber    ?? "";
    const customerName = matchedEvent?.customerName ?? "Unknown Customer";
    const storeId      = matchedEvent?.storeId     ?? 1;

    // Publish to RabbitMQ
    const routingKey = buildRoutingKey(MilestoneCode.CUSTOMER_READY, orderId);
    const rmqPayload = {
      id:              orderId,
      customerPoNumber: poNumber,
      headerId,
      woHeaderId,
      status,
      source,
      milestoneCode:   MilestoneCode.CUSTOMER_READY,
      timestamp:       new Date().toISOString(),
    };
    await publishEvent(routingKey, rmqPayload);

    // Fire webhook with production EventsApiCustomerReadyMessage shape
    const webhookPayload: EventsApiCustomerReadyMessage = {
      id:               orderId,
      customerPoNumber: poNumber,
      headerId,
      woHeaderId,
      status,
      storeId,
      emailSettings: {
        brand:                  SELLER_BRAND,
        manageSubscriptionsUrl: MANAGE_SUBS_URL || undefined,
      },
      targetUsers: { restrictToProfiles: [] },
    };
    await fireWebhook(webhookPayload);

    console.log(`[customer-ready] orderId=${orderId}  headerId=${headerId}  status=${status}`);
    res.json("Success");
  } catch (err) {
    console.error("[customer-ready] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ===========================================================================
// PRODUCTION ENDPOINTS — Excel export
// Mirrors excelExportController from order-status-notifications-api
// ===========================================================================

/**
 * GET /export-order-changes/:batchId
 *
 * Generates and returns an Excel workbook for all order line changes
 * in the given batch.  Mirrors processExcelExport() from production.
 */
app.get("/export-order-changes/:batchId", async (req: Request, res: Response) => {
  try {
    const { batchId } = req.params;
    const orderDetails = await OrderDetailModel.find({ batchId }).lean();

    if (orderDetails.length === 0) {
      res.status(404).json({ error: `No order details found for batch ${batchId}` });
      return;
    }

    const workbook  = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Order Changes");

    // Column headers — aligned to production excelExportService
    worksheet.columns = [
      { header: "Purchase Order",                key: "customerPoNumber",       width: 22 },
      { header: "Order Number",                  key: "orderNumber",             width: 15 },
      { header: "Line #",                        key: "concatenatedLineNumber",  width: 10 },
      { header: "Customer Line #",               key: "customerLineNumber",      width: 15 },
      { header: "Line Purchase Order",           key: "lineCustomerPoNumber",    width: 22 },
      { header: "MFG Part #",                    key: "mfgPartNumber",           width: 18 },
      { header: "Customer Part #",               key: "customerPartNumber",      width: 18 },
      { header: "Qty",                           key: "orderedQuantity",         width: 8  },
      { header: "Previous Estimated Ship Date",  key: "origEstShipDate",         width: 28 },
      { header: "New Estimated Ship Date",       key: "newEstShipDate",          width: 25 },
      { header: "Previous Estimated Arrival Date", key: "origEstArrivalDate",    width: 30 },
      { header: "New Estimated Arrival Date",    key: "newEstArrivalDate",       width: 26 },
    ];

    // Style header row
    worksheet.getRow(1).font = { bold: true };

    const formatDate = (d?: Date | null): string => {
      if (!d) return "--";
      const dt = new Date(d);
      return `${String(dt.getMonth() + 1).padStart(2, "0")}/${String(dt.getDate()).padStart(2, "0")}/${dt.getFullYear()}`;
    };

    for (const detail of orderDetails) {
      for (const line of detail.orderLines ?? []) {
        worksheet.addRow({
          customerPoNumber:       line.customerPoNumber      ?? "",
          orderNumber:            detail.orderNumber,
          concatenatedLineNumber: line.concatenatedLineNumber ?? "",
          customerLineNumber:     line.customerLineNumber     ?? "",
          lineCustomerPoNumber:   line.lineCustomerPoNumber   ?? "",
          mfgPartNumber:          detail.intlSourcingOrderFlag ? "--" : (line.mfgPartNumber ?? ""),
          customerPartNumber:     line.customerPartNumber     ?? "",
          orderedQuantity:        line.orderedQuantity        ?? 0,
          origEstShipDate:        formatDate(line.origEstShipDate),
          newEstShipDate:         formatDate(line.newEstShipDate),
          origEstArrivalDate:     formatDate(line.origEstArrivalDate),
          newEstArrivalDate:      formatDate(line.newEstArrivalDate),
        });
      }
    }

    const now       = new Date();
    const timestamp = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}-${now.getFullYear()} ${String(now.getHours()).padStart(2, "0")}.${String(now.getMinutes()).padStart(2, "0")}.${String(now.getSeconds()).padStart(2, "0")}`;
    const filename  = `Date-Change-Order-Details-${timestamp}.xlsx`;

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("[export-order-changes] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * POST /export-order
 *
 * Triggers an export email delivery via webhook.
 * Mirrors sendExportEmail() from production.
 *
 * Body: { userId: number, attachmentId?: string, storeBrand?: string }
 */
app.post("/export-order", async (req: Request, res: Response) => {
  const { userId, attachmentId, storeBrand } = req.body ?? {};

  if (!userId) {
    res.status(400).json({ error: "userId is required" });
    return;
  }

  try {
    const payload: EventsApiExportMessage = {
      userId:       Number(userId),
      attachmentId: attachmentId ?? undefined,
      storeBrand:   storeBrand   ?? SELLER_BRAND,
    };
    await fireWebhook(payload);
    console.log(`[export-order] userId=${userId}`);
    res.json("Success");
  } catch (err) {
    console.error("[export-order] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ===========================================================================
// PRODUCTION ENDPOINTS — Cache
// Mirrors cacheController from order-status-notifications-api
// ===========================================================================

/**
 * GET /caches/stores/:partnerGroupId
 *
 * Returns cached store list for a partner group.
 * Cache key pattern: partner-group-id-{partnerGroupId}
 */
app.get("/caches/stores/:partnerGroupId", async (req: Request, res: Response) => {
  try {
    const key    = `${CACHE_PREFIX}${req.params.partnerGroupId}`;
    const cached = await WwtCacheModel.findOne({ key }).lean();
    res.json(cached?.body ?? []);
  } catch (err) {
    console.error("[caches/stores] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /caches/storesByOrder/:headerId
 *
 * Returns store information for a specific order header ID.
 * In the simulator, looks up the matching event and returns
 * a simulated store structure.
 */
app.get("/caches/storesByOrder/:headerId", async (req: Request, res: Response) => {
  try {
    const headerId = parseInt(String(req.params.headerId), 10);
    const event    = await EventModel.findOne({
      orderId: { $regex: String(headerId) },
    }).lean() as OrderEvent | null;

    if (!event) {
      res.json({ stores: [], salesOrder: null });
      return;
    }

    const cacheKey   = `${CACHE_PREFIX}${event.customerId}`;
    const cached     = await WwtCacheModel.findOne({ key: cacheKey }).lean();
    const stores     = cached?.body ?? [
      {
        id:         1,
        seller:     { domain: "telcobuy.com" },
        profileIds: [],
        orderStatusInfo: { brand: SELLER_BRAND },
      },
    ];

    res.json({
      stores,
      salesOrder: {
        orderId:     event.orderId,
        customerId:  event.customerId,
        poNumber:    event.poNumber,
        orderTotal:  event.orderTotal,
      },
    });
  } catch (err) {
    console.error("[caches/storesByOrder] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * DELETE /caches
 *
 * Clears all WwtCache documents.
 */
app.delete("/caches", async (_req: Request, res: Response) => {
  try {
    const result = await WwtCacheModel.deleteMany({});
    console.log(`[caches] Deleted ${result.deletedCount} cache entries`);
    res.json({ deleted: result.deletedCount });
  } catch (err) {
    console.error("[caches] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * DELETE /caches/stores/:partnerGroupId
 *
 * Deletes cache entry (or entries by prefix) for the given partner group.
 * Supports prefix matching — mirrors removeStores() from production.
 */
app.delete("/caches/stores/:partnerGroupId", async (req: Request, res: Response) => {
  try {
    const prefix = `${CACHE_PREFIX}${String(req.params.partnerGroupId)}`;
    const result = await WwtCacheModel.deleteMany({
      key: { $regex: `^${prefix}` },
    });
    console.log(`[caches/stores] Deleted ${result.deletedCount} entries for prefix "${prefix}"`);
    res.json({ deleted: result.deletedCount });
  } catch (err) {
    console.error("[caches/stores] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ===========================================================================
// PRODUCTION ENDPOINTS — Test notifications
// Mirrors notificationsTestController from order-status-notifications-api
// ===========================================================================

/**
 * POST /test-notifications/notifications/:id
 *
 * Sends a test order status notification for the given milestone type.
 * id: "PO_PARTIAL" | "PO_RECEIVED" | "SHIPPED"
 * Body: { headerId: number }  (default: 27194455)
 *
 * Mirrors testOrderStatusNotifications() from production.
 */
app.post("/test-notifications/notifications/:id", async (req: Request, res: Response) => {
  const validIds = ["PO_PARTIAL", "PO_RECEIVED", "SHIPPED"];
  const id       = String(req.params.id).toUpperCase();

  if (!validIds.includes(id)) {
    res.status(400).json({
      error: `Invalid notification type. Must be one of: ${validIds.join(", ")}`,
    });
    return;
  }

  try {
    const headerId      = Number(req.body?.headerId ?? 27194455);
    const milestoneCode = id as MilestoneCode;
    const orderStatus   = MILESTONE_TO_STAGE[milestoneCode] ?? milestoneCode.toLowerCase();

    // Find a matching order in the simulator for realistic data
    const existingEvent = await EventModel.findOne().sort({ timestamp: -1 }).lean() as OrderEvent | null;
    const orderId       = existingEvent?.orderId     ?? `ORD-TEST-${headerId}`;
    const poNumber      = existingEvent?.poNumber    ?? `PO-TEST-${headerId}`;
    const customerName  = existingEvent?.customerName ?? "AT&T Test Customer";
    const storeId       = existingEvent?.storeId     ?? 1;

    // Publish test message to RabbitMQ
    const testMessage = {
      sourceSystemEvent: milestoneCode,
      headerId,
      type:              "SO_LINE",
      id:                orderId,
      customerPoNumber:  poNumber,
      timestamp:         new Date().toISOString(),
    };
    const routingKey = buildRoutingKey(milestoneCode, orderId);
    await publishEvent(routingKey, testMessage);

    // Fire webhook with production status message shape
    const webhookPayload: EventsApiStatusMessage = {
      id:                orderId,
      customerPoNumber:  poNumber,
      sourceSystemEvent: milestoneCode,
      orderStatus,
      storeId,
      sellerName:        SELLER_NAME,
      emailSettings: {
        brand:                  SELLER_BRAND,
        manageSubscriptionsUrl: MANAGE_SUBS_URL || undefined,
      },
      targetUsers: { restrictToProfiles: [] },
      eventId:           uuid(),
    };
    await fireWebhook(webhookPayload);

    console.log(
      `[test-notifications] id=${id}  headerId=${headerId}  orderId=${orderId}  routingKey=${routingKey}`
    );
    res.json({
      success:       true,
      milestoneCode,
      orderStatus,
      orderId,
      headerId,
      routingKey,
    });
  } catch (err) {
    console.error("[test-notifications] Error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ===========================================================================
// Startup
// ===========================================================================

async function start(): Promise<void> {
  console.log("==============================================");
  console.log("  AT&T TBX Event API (Production-Aligned)");
  console.log(`  Port      : ${PORT}`);
  console.log(`  Seller    : ${SELLER_NAME}  (brand: ${SELLER_BRAND})`);
  console.log(`  Webhook   : ${WEBHOOK_URL || "disabled"}`);
  console.log(`  API Key   : ${API_KEY ? "enabled" : "disabled"}`);
  console.log("==============================================\n");

  await connectDB();

  // Rebuild in-memory order cache from persisted events
  const persisted = await EventModel.find({}, { _id: 0 }).sort({ timestamp: 1 }).lean();
  for (const event of persisted as OrderEvent[]) {
    updateOrderCache(event);
  }
  console.log(`[api] Restored ${persisted.length} events from MongoDB`);

  // Connect to RabbitMQ and subscribe to all events
  await connect();
  await subscribe(QUEUE_ALL, async (raw) => {
    const event = raw as OrderEvent;
    await ingestEvent(event);
    console.log(
      `[api] Ingested  orderId=${event.orderId}  status=${event.status}  milestone=${event.milestoneCode}`
    );
  });

  app.listen(PORT, () => {
    console.log(`\n[api] Listening on http://0.0.0.0:${PORT}`);
    console.log("[api] Production endpoints:");
    console.log("  POST   /sales-order-update");
    console.log("  POST   /sales-order-update/customer-ready");
    console.log("  GET    /export-order-changes/:batchId");
    console.log("  POST   /export-order");
    console.log("  GET    /caches/stores/:partnerGroupId");
    console.log("  GET    /caches/storesByOrder/:headerId");
    console.log("  DELETE /caches");
    console.log("  DELETE /caches/stores/:partnerGroupId");
    console.log("  POST   /test-notifications/notifications/:id");
    console.log("[api] Debug endpoints:");
    console.log("  GET    /health");
    console.log("  GET    /api/events");
    console.log("  GET    /api/orders");
    console.log("  GET    /api/stats");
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

start().catch((err) => {
  console.error("[api] Fatal error:", err);
  process.exit(1);
});
