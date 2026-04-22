// ---------------------------------------------------------------------------
// AT&T TBX Event Simulator — Type Definitions
// ---------------------------------------------------------------------------
// Aligned to production order-status-notifications-api v1.1.3
//
// Simulator statuses map to production milestone codes:
//   RECEIVED           → PO_RECEIVED  ("fully-received")
//   PARTIALLY_RECEIVED → PO_PARTIAL   ("partially-received")
//   SHIPPED            → SHIPPED      ("shipped")
//   BOOKED             → BOOKED       (TBX-specific, no prod equivalent)
//   DATE_CHANGE        → DATE_CHANGE  (6-hour digest batch)
//   Exceptions         → kept as-is   (PAYMENT_FAILED, OUT_OF_STOCK, etc.)
//
// RabbitMQ topology matches production:
//   Exchange : wwt.order.milestone.change  (topic, durable)
//   Queue    : wwt.order-status-notifications-api.order.status.change (quorum)
//   Routing  : SO_LINE.<MILESTONE_CODE>.<orderId>
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Simulator order statuses (internal)
// ---------------------------------------------------------------------------

export enum OrderStatus {
  // Happy-path milestones
  BOOKED             = "BOOKED",
  SHIPPED            = "SHIPPED",
  RECEIVED           = "RECEIVED",
  PARTIALLY_RECEIVED = "PARTIALLY_RECEIVED",

  // Digest batch (6-hour)
  DATE_CHANGE        = "DATE_CHANGE",

  // Exception events (terminal)
  PAYMENT_FAILED     = "PAYMENT_FAILED",
  OUT_OF_STOCK       = "OUT_OF_STOCK",
  SHIPPING_DELAYED   = "SHIPPING_DELAYED",
  ADDRESS_INVALID    = "ADDRESS_INVALID",
  SYSTEM_ERROR       = "SYSTEM_ERROR",
}

// ---------------------------------------------------------------------------
// Production milestone codes (order-status-notifications-api)
// ---------------------------------------------------------------------------

export enum MilestoneCode {
  PO_RECEIVED    = "PO_RECEIVED",
  PO_PARTIAL     = "PO_PARTIAL",
  SHIPPED        = "SHIPPED",
  CUSTOMER_READY = "customer-ready",
  DATE_CHANGE    = "DATE_CHANGE",
  BOOKED         = "BOOKED",
}

/**
 * Maps simulator OrderStatus to production milestone code.
 * Mirrors the milestone code logic in subscribersService from
 * order-status-notifications-api.
 */
export const STATUS_TO_MILESTONE: Record<OrderStatus, string> = {
  [OrderStatus.BOOKED]:             MilestoneCode.BOOKED,
  [OrderStatus.SHIPPED]:            MilestoneCode.SHIPPED,
  [OrderStatus.RECEIVED]:           MilestoneCode.PO_RECEIVED,
  [OrderStatus.PARTIALLY_RECEIVED]: MilestoneCode.PO_PARTIAL,
  [OrderStatus.DATE_CHANGE]:        MilestoneCode.DATE_CHANGE,
  [OrderStatus.PAYMENT_FAILED]:     "PAYMENT_FAILED",
  [OrderStatus.OUT_OF_STOCK]:       "OUT_OF_STOCK",
  [OrderStatus.SHIPPING_DELAYED]:   "SHIPPING_DELAYED",
  [OrderStatus.ADDRESS_INVALID]:    "ADDRESS_INVALID",
  [OrderStatus.SYSTEM_ERROR]:       "SYSTEM_ERROR",
};

/**
 * Maps production milestone codes to customer-facing stage names.
 * Mirrors subscribersService.getMilestoneCode() from
 * order-status-notifications-api.
 */
export const MILESTONE_TO_STAGE: Record<string, string> = {
  [MilestoneCode.PO_PARTIAL]:  "partially-received",
  [MilestoneCode.PO_RECEIVED]: "fully-received",
  [MilestoneCode.SHIPPED]:     "shipped",
  [MilestoneCode.BOOKED]:      "booked",
  [MilestoneCode.DATE_CHANGE]: "date-change",
  "customer-ready":            "customer-ready",
};

/** Happy-path milestone progression. */
export const HAPPY_PATH: OrderStatus[] = [
  OrderStatus.BOOKED,
  OrderStatus.SHIPPED,
  OrderStatus.RECEIVED,
];

/** All exception statuses. */
export const EXCEPTION_STATUSES: OrderStatus[] = [
  OrderStatus.PAYMENT_FAILED,
  OrderStatus.OUT_OF_STOCK,
  OrderStatus.SHIPPING_DELAYED,
  OrderStatus.ADDRESS_INVALID,
  OrderStatus.SYSTEM_ERROR,
];

// ---------------------------------------------------------------------------
// Simulator event schema
// ---------------------------------------------------------------------------

export interface LineItem {
  sku:         string;
  description: string;
  quantity:    number;
  unitPrice:   number;
}

export interface OrderEvent {
  eventId:       string;
  orderId:       string;
  status:        OrderStatus;
  milestoneCode: string;          // production milestone code (STATUS_TO_MILESTONE[status])
  timestamp:     string;          // ISO 8601
  source:        string;          // "TBX-Oracle"
  customerId:    string;
  customerName:  string;
  storeId:       number;
  lineItems:     LineItem[];
  metadata:      Record<string, string>;
  batchId?:      string;          // set when included in a sales-order-update batch

  // BOOKED fields
  poNumber?:    string;
  quoteNumber?: string;
  orderTotal?:  number;

  // SHIPPED fields
  trackingNumber?:        string;
  carrier?:               string;
  serialNumbers?:         string[];
  estimatedShipDate?:     string;
  estimatedDeliveryDate?: string;

  // RECEIVED / PARTIALLY_RECEIVED fields
  receiptDate?:       string;
  receivedQuantity?:  number;
  confirmedQuantity?: number;

  // DATE_CHANGE fields (6-hour digest batch)
  previousEstimatedShipDate?:    string;
  newEstimatedShipDate?:         string;
  previousEstimatedArrivalDate?: string;
  newEstimatedArrivalDate?:      string;

  // Exception fields
  exceptionDetail?: string;
  exceptionCode?:   string;
}

export interface Order {
  orderId:       string;
  customerId:    string;
  customerName:  string;
  storeId:       number;
  currentStatus: OrderStatus;
  lineItems:     LineItem[];
  events:        OrderEvent[];
  createdAt:     string;
  updatedAt:     string;
}

// ---------------------------------------------------------------------------
// Production Events API payload shapes
// Mirrors eventsApiService.ts from order-status-notifications-api
// ---------------------------------------------------------------------------

/** Sent to Events API (→ Power Automate) for date-change batch notifications. */
export interface EventsApiOrderChangeMessage {
  sellerName:    string;
  link:          string;
  targetUsers:   { recipientIds: number[] };
  emailSettings: { brand: string; manageSubscriptionsUrl?: string };
}

/** Sent to Events API for order status milestone changes (SHIPPED, PO_RECEIVED, PO_PARTIAL). */
export interface EventsApiStatusMessage {
  id:                string;    // order number / orderId
  customerPoNumber:  string;
  sourceSystemEvent: string;    // milestone code
  orderStatus:       string;    // customer stage name (MILESTONE_TO_STAGE)
  storeId:           number;
  sellerName:        string;
  emailSettings:     { brand: string; manageSubscriptionsUrl?: string };
  targetUsers:       { restrictToProfiles: any[] };
  eventId?:          string;    // idempotency key — allows consumers to deduplicate redeliveries
  customerId?:       string;    // AT&T customer ID — used by Power Automate to look up ISR assignment
  customerName?:     string;    // AT&T customer display name
  lineItems?:        LineItem[]; // order line items for ISR email detail
}

/** Sent to Events API for customer-ready status. */
export interface EventsApiCustomerReadyMessage {
  id:               string;
  customerPoNumber: string;
  headerId:         number;
  woHeaderId:       number;
  status:           string;
  storeId:          number;
  emailSettings:    { brand: string; manageSubscriptionsUrl?: string };
  targetUsers:      { restrictToProfiles: any[] };
}

/** Sent to Events API for export events. */
export interface EventsApiExportMessage {
  userId:        number;
  attachmentId?: string;
  storeBrand?:   string;
}

// ---------------------------------------------------------------------------
// Production MongoDB document shapes
// Mirrors entities/mongo/ from order-status-notifications-api
// ---------------------------------------------------------------------------

export interface OrderLineDetailDoc {
  concatenatedLineNumber: string;
  customerLineNumber:     string;
  customerPartNumber:     string;
  customerPoNumber:       string;
  lineCustomerPoNumber:   string;
  lineId:                 number;
  mfgPartNumber:          string;
  newEstArrivalDate?:     Date;
  newEstShipDate?:        Date;
  orderedQuantity:        number;
  origEstArrivalDate?:    Date;
  origEstShipDate?:       Date;
}

export interface OrderDetailDoc {
  batchId:               string;
  orderNumber:           number;
  headerId:              number;
  source:                string;
  intlSourcingOrderFlag: boolean;
  orderLines:            OrderLineDetailDoc[];
  creationDate:          Date;
  lastUpdateDate:        Date;
}

export interface SubscriberDoc {
  batchId:        string;
  wwtUserId:      string;
  fullName:       string;
  orderNumbers:   number[];
  creationDate:   Date;
  lastUpdateDate: Date;
}

export interface WwtCacheDoc {
  key:       string;
  body:      any;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// RabbitMQ topology constants — aligned to production
// ---------------------------------------------------------------------------

/** Production exchange (topic, durable). */
export const EXCHANGE_NAME = "wwt.order.milestone.change";

/** Production main queue (quorum, durable). */
export const QUEUE_ALL = "wwt.order-status-notifications-api.order.status.change";

/** Local debug queue for exception events. */
export const QUEUE_EXCEPTIONS = "wwt.order.status.exceptions";

/** Routing key prefix — matches production SO_LINE pattern. */
export const ROUTING_KEY_PREFIX = "SO_LINE";

/**
 * Build a production-style routing key.
 * e.g. SO_LINE.PO_RECEIVED.ORD-1234
 */
export function buildRoutingKey(milestoneCode: string, orderId: string): string {
  return `${ROUTING_KEY_PREFIX}.${milestoneCode}.${orderId}`;
}

