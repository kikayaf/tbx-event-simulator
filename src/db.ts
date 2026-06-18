// ---------------------------------------------------------------------------
// AT&T TBX Event Simulator - MongoDB Connection & Schema
// ---------------------------------------------------------------------------
// Provides persistent storage for order events using MongoDB.
// Replaces the in-memory store in api.ts so events survive API restarts.
// ---------------------------------------------------------------------------

import mongoose, { Schema, Document, Model } from "mongoose";
import { OrderEvent, OrderStatus } from "./types";

// --- Connection ------------------------------------------------------------

/**
 * Connect to MongoDB with exponential back-off retry.
 *
 * Attempts up to `maxRetries` times (default 10).  Each failed attempt waits
 * `min(1000 * 2^attempt, 30_000)` ms before the next try so transient startup
 * delays (e.g. the container not yet ready) don't cause an immediate fatal
 * crash.
 *
 * Lifecycle listeners are registered once so they survive reconnects:
 *   - "disconnected" — logs a warning; Mongoose will attempt to reconnect.
 *   - "reconnectFailed" — logs a critical warning; the process should exit.
 */
export async function connectDB(maxRetries = 10): Promise<void> {
  const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017/tbx";

  // Register connection-level lifecycle listeners exactly once.
  mongoose.connection.on("connected", () =>
    console.log(`[db] Connected to MongoDB at ${url}`)
  );
  mongoose.connection.on("error", (err) =>
    console.error("[db] MongoDB connection error:", err)
  );
  mongoose.connection.on("disconnected", () =>
    console.warn("[db] MongoDB disconnected — Mongoose will attempt to reconnect")
  );
  mongoose.connection.on("reconnectFailed", () =>
    console.error("[db] MongoDB reconnect failed — all retry attempts exhausted")
  );

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[db] Connecting to MongoDB (attempt ${attempt}/${maxRetries})...`);
      await mongoose.connect(url);
      // "connected" listener above will log success.
      return;
    } catch (err) {
      console.error(
        `[db] Connection attempt ${attempt}/${maxRetries} failed:`,
        (err as Error).message
      );
      if (attempt === maxRetries) {
        throw new Error(
          `[db] Could not connect to MongoDB after ${maxRetries} attempts: ${(err as Error).message}`
        );
      }
      const delayMs = Math.min(1_000 * 2 ** attempt, 30_000);
      console.log(`[db] Retrying in ${delayMs / 1_000}s...`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/**
 * Gracefully disconnect from MongoDB.
 * Errors are caught and logged rather than re-thrown so this is always safe
 * to call during shutdown sequences.
 */
export async function disconnectDB(): Promise<void> {
  try {
    await mongoose.disconnect();
    console.log("[db] Disconnected from MongoDB");
  } catch (err) {
    console.error("[db] Error while disconnecting from MongoDB:", (err as Error).message);
  }
}

// --- Event Schema ----------------------------------------------------------

export interface OrderEventDocument extends OrderEvent, Document {}

const LineItemSchema = new Schema(
  {
    sku:         { type: String, required: true },
    description: { type: String, required: true },
    quantity:    { type: Number, required: true },
    unitPrice:   { type: Number, required: true },
  },
  { _id: false }
);

const OrderEventSchema = new Schema<OrderEventDocument>(
  {
    eventId:      { type: String, required: true, unique: true, index: true },
    orderId:      { type: String, required: true, index: true },
    status:       { type: String, required: true, enum: Object.values(OrderStatus), index: true },
    timestamp:    { type: String, required: true },
    source:       { type: String, required: true },
    customerId:   { type: String, required: true, index: true },
    customerName: { type: String, required: true },
    lineItems:    { type: [LineItemSchema], default: [] },
    metadata:     { type: Map, of: String, default: {} },

    // BOOKED fields
    poNumber:    String,
    quoteNumber: String,
    orderTotal:  Number,

    // SHIPPED fields
    trackingNumber:        String,
    carrier:               String,
    serialNumbers:         [String],
    estimatedShipDate:     String,
    estimatedDeliveryDate: String,

    // RECEIVED / PARTIALLY_RECEIVED fields
    receiptDate:       String,
    receivedQuantity:  Number,
    confirmedQuantity: Number,

    // DATE_CHANGE fields
    previousEstimatedShipDate:    String,
    newEstimatedShipDate:         String,
    previousEstimatedArrivalDate: String,
    newEstimatedArrivalDate:      String,

    // Exception fields
    exceptionDetail: String,
    exceptionCode:   String,
  },
  {
    timestamps: false,
    versionKey: false,
  }
);

export const EventModel: Model<OrderEventDocument> =
  mongoose.models.OrderEvent ??
  mongoose.model<OrderEventDocument>("OrderEvent", OrderEventSchema);
