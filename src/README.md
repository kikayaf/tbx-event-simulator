# `src/` — Source Code Reference

This folder contains all five TypeScript modules that make up the simulator.
No module depends on anything above this folder — all shared state and contracts
flow through `types.ts`.

---

## Dependency Graph

```
types.ts
  ├── rabbitmq.ts   (imports constants + type helpers)
  ├── db.ts         (imports OrderEvent, OrderStatus, doc shapes)
  ├── simulator.ts  (imports enums, interfaces, routing helpers)
  └── api.ts        (imports everything above)
```

`types.ts` has no imports from this folder. Everything else imports from it.
`simulator.ts` and `api.ts` are the two entry points — they are never imported
by each other or by `rabbitmq.ts` / `db.ts`.

---

## File Responsibilities

### `types.ts` — Contracts & Constants

The single source of truth for all shared types, enums, and RabbitMQ topology
constants. Every other module imports from here — nothing imports into here.

Key exports:

| Export | Kind | Purpose |
|--------|------|---------|
| `OrderStatus` | enum | Simulator-internal status values (BOOKED, SHIPPED, …) |
| `MilestoneCode` | enum | Production milestone codes (PO_RECEIVED, PO_PARTIAL, …) |
| `STATUS_TO_MILESTONE` | map | Translates simulator status → production milestone code |
| `MILESTONE_TO_STAGE` | map | Translates milestone code → customer-facing stage name |
| `HAPPY_PATH` | array | Ordered milestone progression for the simulator loop |
| `EXCEPTION_STATUSES` | array | All terminal exception statuses |
| `OrderEvent` | interface | Full event payload — persisted to MongoDB + sent to RabbitMQ |
| `Order` | interface | Aggregated order view built from events (in-memory cache) |
| `LineItem` | interface | SKU, description, quantity, unit price |
| `EventsApiStatusMessage` | interface | Webhook payload shape for milestone events → Power Automate |
| `EventsApiOrderChangeMessage` | interface | Webhook payload for DATE_CHANGE batch |
| `EventsApiCustomerReadyMessage` | interface | Webhook payload for customer-ready status |
| `EventsApiExportMessage` | interface | Webhook payload for export email delivery |
| `EXCHANGE_NAME` | const | RabbitMQ topic exchange name |
| `QUEUE_ALL` | const | Production main queue name |
| `QUEUE_EXCEPTIONS` | const | Local debug exceptions queue name |
| `buildRoutingKey()` | function | Builds `SO_LINE.<MILESTONE>.<orderId>` routing keys |

---

### `rabbitmq.ts` — Message Broker Client

Manages the AMQP connection lifecycle and declares the full production topology
on startup. The simulator and API both call `connect()` independently — the
module holds a single shared channel in module scope.

Key exports:

| Export | Purpose |
|--------|---------|
| `connect()` | Connects to RabbitMQ, asserts exchange/queues/bindings, returns channel. Retries with exponential back-off (up to 10 attempts, max 30s delay). |
| `publishEvent(routingKey, payload)` | Serialises payload to JSON and publishes to the production exchange as a persistent message. |
| `subscribe(queue, handler)` | Consumes from the given queue with `prefetch(1)` — one message at a time. Acks on success, nacks to DLQ on error. |
| `disconnect()` | Closes channel and connection gracefully. |

**Topology declared on connect:**

```
Exchange : wwt.order.milestone.change        (topic, durable)
Queue    : wwt.order-status-notifications-   (quorum, durable)
           api.order.status.change
Bindings : SO_LINE.#  |  SO_LINE_ID.#
DLX      : wwt.order.milestone.change.dlx   (fanout)
DLQ      : wwt.order.milestone.change.dead
Debug Q  : wwt.order.status.exceptions      (bound to SO_LINE.<EXCEPTION>.#)
```

---

### `db.ts` — MongoDB Models

Declares Mongoose schemas and exports typed models for all four collections.
All schemas set `{ timestamps: false, versionKey: false }` to avoid Mongoose
adding fields that don't exist in production.

| Model | Collection | Contents |
|-------|-----------|---------|
| `EventModel` | `orderEvents` | Every `OrderEvent` the API ingests. Indexed on `eventId` (unique), `orderId`, `status`, `customerId`, `batchId`, `webhookSent`. Upserted on `eventId` for deduplication. |
| `OrderDetailModel` | `orderDetail` | Production `OrderDetail` documents. Created by `POST /sales-order-update` for DATE_CHANGE batches. |
| `SubscriberModel` | `subscriber` | One record per customer per batch. Used to build the DATE_CHANGE webhook recipient list. Auto-deleted after 30 days. |
| `WwtCacheModel` | `wwtCache` | Partner/store cache entries. TTL: 24 hours (MongoDB `expires` index). |

**`webhookSent` flag on `OrderEventDocument`:**
Added on top of `OrderEvent` by the Mongoose document interface. Set to `true`
after a successful webhook delivery so duplicate deliveries are never triggered
on API restart.

---

### `simulator.ts` — Event Generation Engine

Standalone entry point (`npm run dev:simulator`). Generates realistic AT&T TBX
order lifecycle events and publishes them to RabbitMQ. Does not connect to
MongoDB — it only writes to the message broker.

**Simulation loop:**

```
For each active order (up to SIMULATOR_ORDER_COUNT):
  1. Roll for exception  →  publish exception event, mark order finished
  2. Roll for DATE_CHANGE (before SHIPPED)  →  publish date-change event
  3. Roll for PARTIALLY_RECEIVED (instead of RECEIVED)  →  publish, mark finished
  4. Publish next happy-path milestone  →  advance stepIndex
  5. Sleep SIMULATOR_INTERVAL_MS, pick next active order, repeat
```

**Customer pool** (`CUSTOMERS`):
Eight hardcoded AT&T customer accounts, each with a stable `id`, `name`, and
`storeId` (1001–1008). Randomly assigned to each order at creation. All three
fields flow through `baseEvent()` into every `OrderEvent`.

**Event builders:**

| Function | Produces |
|----------|---------|
| `baseEvent()` | Common fields shared by all event types |
| `buildMilestoneEvent()` | Happy-path events — adds status-specific fields (PO number, tracking, receipt dates) |
| `buildDateChangeEvent()` | DATE_CHANGE digest event — adds previous/new ship and arrival dates |
| `buildExceptionEvent()` | Exception events — adds `exceptionDetail` and `exceptionCode` |

---

### `api.ts` — REST API & Webhook Dispatcher

Standalone entry point (`npm run dev:api`). Connects to both RabbitMQ and
MongoDB, rebuilds the in-memory order cache from persisted events on startup,
then subscribes to the main queue and serves HTTP endpoints.

**On startup:**
1. Connect to MongoDB → load all `orderEvents` → rebuild `orders` Map
2. Connect to RabbitMQ → subscribe to `QUEUE_ALL`
3. Start Express on `API_PORT`

**On each RabbitMQ message (`ingestEvent`):**
1. Upsert to MongoDB on `eventId` — skip if duplicate (`upsertedCount === 0`)
2. Update in-memory `orders` Map
3. If not DATE_CHANGE → call `notifyMilestone()` → POST webhook to Power Automate
4. On successful delivery → set `webhookSent: true` on the MongoDB document

**Webhook payload (`notifyMilestone`):**
Builds an `EventsApiStatusMessage` from the event and fires it to
`POWER_AUTOMATE_WEBHOOK_URL`. Includes `customerId`, `customerName`, `storeId`,
and `lineItems` so Power Automate can look up the ISR assignment in Dataverse
and render order detail in the notification email.

**Retry logic (`fireWebhook`):**
- 3 attempts with delays of 1s → 5s → 15s
- 2xx → success, return `true`
- 4xx → no retry (bad payload), return `false`
- 5xx / network error → retry

---

## Data Flow

```
simulator.ts
  │
  │  publishes OrderEvent JSON
  │  routing key: SO_LINE.<MILESTONE>.<orderId>
  ▼
RabbitMQ (wwt.order.milestone.change exchange)
  │
  │  delivers to main queue
  ▼
api.ts  ──ingestEvent()──►  MongoDB (orderEvents collection)
  │
  │  notifyMilestone()
  │  EventsApiStatusMessage {
  │    id, customerPoNumber, sourceSystemEvent, orderStatus,
  │    storeId, sellerName, emailSettings, targetUsers,
  │    eventId, customerId, customerName, lineItems
  │  }
  ▼
Power Automate HTTP trigger
  │
  │  branches on orderStatus
  │  looks up ISR assignment by customerId (Dataverse)
  ▼
ISR email notification
```
