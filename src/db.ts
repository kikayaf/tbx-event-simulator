// ---------------------------------------------------------------------------
// MongoDB Connection & Schema Definitions
// ---------------------------------------------------------------------------
// Aligned to production order-status-notifications-api v1.1.3
//
// Collections:
//   orderEvents   — simulator OrderEvent tracking (internal)
//   orderDetail   — production OrderDetail documents (batch processing)
//   subscriber    — production Subscriber documents
//   wwtCache      — production WwtCache (partner/store cache, TTL 24 hrs)
// ---------------------------------------------------------------------------

import mongoose, { Schema, Document, Model } from "mongoose";
import {
  OrderEvent,
  OrderStatus,
  OrderDetailDoc,
  SubscriberDoc,
  WwtCacheDoc,
} from "./types";

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

export async function connectDB(): Promise<void> {
  const url =
    process.env.MONGODB_URL ?? "mongodb://localhost:27017/orderStatusNotifications";

  mongoose.connection.on("connected", () =>
    console.log(`[db] Connected to MongoDB at ${url}`)
  );
  mongoose.connection.on("error", (err) =>
    console.error("[db] MongoDB error:", err)
  );

  await mongoose.connect(url);
}

export async function disconnectDB(): Promise<void> {
  await mongoose.disconnect();
  console.log("[db] Disconnected from MongoDB");
}

// ---------------------------------------------------------------------------
// OrderEvent schema — internal simulator tracking
// ---------------------------------------------------------------------------

export interface OrderEventDocument extends OrderEvent, Document {
  webhookSent: boolean;
}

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
    eventId:       { type: String, required: true, unique: true, index: true },
    orderId:       { type: String, required: true, index: true },
    status:        { type: String, required: true, enum: Object.values(OrderStatus), index: true },
    milestoneCode: { type: String, required: true },
    timestamp:     { type: String, required: true },
    source:        { type: String, required: true },
    customerId:    { type: String, required: true, index: true },
    customerName:  { type: String, required: true },
    storeId:       { type: Number, required: true },
    lineItems:     { type: [LineItemSchema], default: [] },
    metadata:      { type: Map, of: String, default: {} },
    batchId:       { type: String, index: true, default: null },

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

    // Webhook delivery tracking
    // false = not yet sent (new event or failed delivery)
    // true  = successfully delivered to Power Automate
    webhookSent: { type: Boolean, default: false, index: true },
  },
  { timestamps: false, versionKey: false }
);

export const EventModel: Model<OrderEventDocument> =
  mongoose.models.OrderEvent ??
  mongoose.model<OrderEventDocument>("OrderEvent", OrderEventSchema, "orderEvents");

// ---------------------------------------------------------------------------
// OrderDetail schema — production collection
// Mirrors entities/mongo/OrderDetail.ts from order-status-notifications-api
// ---------------------------------------------------------------------------

const OrderLineDetailSchema = new Schema(
  {
    concatenatedLineNumber: { type: String, required: true },
    customerLineNumber:     { type: String, default: "" },
    customerPartNumber:     { type: String, default: "" },
    customerPoNumber:       { type: String, default: "" },
    lineCustomerPoNumber:   { type: String, default: "" },
    lineId:                 { type: Number, default: 0 },
    mfgPartNumber:          { type: String, default: "" },
    newEstArrivalDate:      Date,
    newEstShipDate:         Date,
    orderedQuantity:        { type: Number, default: 0 },
    origEstArrivalDate:     Date,
    origEstShipDate:        Date,
  },
  { _id: false }
);

const OrderDetailSchema = new Schema<OrderDetailDoc & Document>(
  {
    batchId:               { type: String, required: true, index: true },
    orderNumber:           { type: Number, required: true, index: true },
    headerId:              { type: Number, required: true },
    source:                { type: String, default: "simulator" },
    intlSourcingOrderFlag: { type: Boolean, default: false },
    orderLines:            { type: [OrderLineDetailSchema], default: [] },
    creationDate:          { type: Date, default: Date.now },
    lastUpdateDate:        { type: Date, default: Date.now },
  },
  { timestamps: false, versionKey: false }
);

export const OrderDetailModel: Model<OrderDetailDoc & Document> =
  mongoose.models.OrderDetail ??
  mongoose.model<OrderDetailDoc & Document>(
    "OrderDetail",
    OrderDetailSchema,
    "orderDetail"
  );

// ---------------------------------------------------------------------------
// Subscriber schema — production collection
// Mirrors entities/mongo/Subscriber.ts from order-status-notifications-api
// ---------------------------------------------------------------------------

const SubscriberSchema = new Schema<SubscriberDoc & Document>(
  {
    batchId:        { type: String, required: true, index: true },
    wwtUserId:      { type: String, required: true, index: true },
    fullName:       { type: String, default: "" },
    orderNumbers:   { type: [Number], default: [] },
    creationDate:   { type: Date, default: Date.now },
    lastUpdateDate: { type: Date, default: Date.now },
  },
  { timestamps: false, versionKey: false }
);

export const SubscriberModel: Model<SubscriberDoc & Document> =
  mongoose.models.Subscriber ??
  mongoose.model<SubscriberDoc & Document>(
    "Subscriber",
    SubscriberSchema,
    "subscriber"
  );

// ---------------------------------------------------------------------------
// WwtCache schema — production collection
// Mirrors entities/mongo/WwtCache.ts from order-status-notifications-api
// TTL: 24 hours (86400 seconds)
// ---------------------------------------------------------------------------

const WwtCacheSchema = new Schema<WwtCacheDoc & Document>(
  {
    key:       { type: String, required: true, unique: true, index: true },
    body:      { type: Schema.Types.Mixed },
    createdAt: { type: Date, default: Date.now, expires: 86400 },
  },
  { timestamps: false, versionKey: false }
);

export const WwtCacheModel: Model<WwtCacheDoc & Document> =
  mongoose.models.WwtCache ??
  mongoose.model<WwtCacheDoc & Document>(
    "WwtCache",
    WwtCacheSchema,
    "wwtCache"
  );
