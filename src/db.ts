// ---------------------------------------------------------------------------
// AT&T TBX Event Simulator - MongoDB Connection & Schema
// ---------------------------------------------------------------------------
// Provides persistent storage for order events using MongoDB.
// Replaces the in-memory store in api.ts so events survive API restarts.
// ---------------------------------------------------------------------------

import mongoose, { Schema, Document, Model } from "mongoose";
import { OrderEvent, OrderStatus, DatabaseError, ErrorCode } from "./types";

// --- Configuration ---------------------------------------------------------

const DB_CONNECT_TIMEOUT_MS = 10_000;  // 10 s per connection attempt
const DB_MAX_RETRIES        = 5;
const DB_RETRY_BASE_MS      = 2_000;   // exponential back-off base

// --- Connection ------------------------------------------------------------

/**
 * Connect to MongoDB with retry logic and exponential back-off.
 * Throws a `DatabaseError` after all retries are exhausted.
 */
export async function connectDB(): Promise<void> {
  const url = process.env.MONGODB_URL ?? "mongodb://localhost:27017/tbx";

  // Register persistent connection-level event listeners (once only)
  if (mongoose.connection.listenerCount("connected") === 0) {
    mongoose.connection.on("connected", () =>
      console.log(`[db] Connected to MongoDB at ${url}`)
    );
    mongoose.connection.on("disconnected", () =>
      console.warn("[db] MongoDB connection lost")
    );
    mongoose.connection.on("reconnected", () =>
      console.log("[db] MongoDB reconnected")
    );
    mongoose.connection.on("error", (err: Error) =>
      console.error("[db] MongoDB connection error:", err.message)
    );
  }

  for (let attempt = 1; attempt <= DB_MAX_RETRIES; attempt++) {
    try {
      console.log(`[db] Connecting to MongoDB (attempt ${attempt}/${DB_MAX_RETRIES})...`);

      await mongoose.connect(url, {
        serverSelectionTimeoutMS: DB_CONNECT_TIMEOUT_MS,
        connectTimeoutMS:         DB_CONNECT_TIMEOUT_MS,
      });

      // Verify the connection is truly usable
      if (mongoose.connection.readyState !== 1) {
        throw new DatabaseError(
          `MongoDB connection in unexpected state: ${mongoose.connection.readyState}`,
          ErrorCode.DB_CONNECTION_FAILED,
          { url, readyState: mongoose.connection.readyState }
        );
      }

      console.log("[db] MongoDB connection established successfully.");
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[db] Connection attempt ${attempt}/${DB_MAX_RETRIES} failed: ${message}`);

      if (attempt === DB_MAX_RETRIES) {
        throw new DatabaseError(
          `Failed to connect to MongoDB after ${DB_MAX_RETRIES} attempts: ${message}`,
          ErrorCode.DB_CONNECTION_FAILED,
          { url, attempts: DB_MAX_RETRIES }
        );
      }

      const delay = Math.min(DB_RETRY_BASE_MS * 2 ** (attempt - 1), 30_000);
      console.log(`[db] Retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export async function disconnectDB(): Promise<void> {
  try {
    await mongoose.disconnect();
    console.log("[db] Disconnected from MongoDB");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[db] Error during MongoDB disconnect:", message);
    // Do not re-throw — disconnect errors should not crash shutdown
  }
}

// --- Event Schema ----------------------------------------------------------

export interface OrderEventDocument extends OrderEvent, Document {}

const LineItemSchema = new Schema(
  {
    sku:         { type: String, required: true },
    description: { type: String, required: true },
    quantity:    { type: Number, required: true, min: 0 },
    unitPrice:   { type: Number, required: true, min: 0 },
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
