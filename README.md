# AT&T TBX Order Event Simulator

Proof-of-concept simulation of the TBX order lifecycle event pipeline. Generates
realistic order events, streams them through **Apache Kafka**, bridges them into
**RabbitMQ**, and exposes them via a REST API aligned to the production
**order-status-notifications-api v1.1.3** — allowing downstream consumers such as
Power Automate to integrate against the simulator exactly as they would against
the real system.

See [CHANGELOG.md](CHANGELOG.md) for version history and release notes.

## Architecture

<p align="center">
  <img src="architecture.svg" alt="TBX Event Simulator Architecture" width="100%" style="max-width:900px;" />
</p>

> **Event flow:** Simulator → Kafka (`tbx.order.events`) → RabbitMQ (`wwt.order.milestone.change`) → API → Power Automate
>
> Events are persisted to **MongoDB** and survive API restarts.

## Order Lifecycle Events

Event types are aligned with the AT&T TBX Oracle system as confirmed by
Barry Hammon and the AT&T discovery docs, architecture files, and technical spec.

### Core Milestone Events (real-time)

| Simulator Status    | Production Milestone Code | Customer Stage Name  | Payload Highlights |
|---------------------|--------------------------|----------------------|--------------------|
| `BOOKED`            | `BOOKED`                 | `booked`             | PO number, quote number, customer info, line items, order total |
| `SHIPPED`           | `SHIPPED`                | `shipped`            | Tracking number, carrier, serial numbers, estimated ship/delivery dates |
| `RECEIVED`          | `PO_RECEIVED`            | `fully-received`     | Receipt date, received quantity, confirmed quantity |
| `PARTIALLY_RECEIVED`| `PO_PARTIAL`             | `partially-received` | Receipt date, partial received quantity vs confirmed total |

### Digest Batch Event (6-hour intervals)

| Simulator Status | Production Milestone Code | Customer Stage Name | Payload Highlights |
|------------------|--------------------------|---------------------|--------------------|
| `DATE_CHANGE`    | `DATE_CHANGE`            | `date-change`       | Previous/new estimated ship date, previous/new estimated arrival date |

> DATE_CHANGE events are **batched** — they are not pushed to Power Automate individually.
> Call `POST /sales-order-update` to process any accumulated DATE_CHANGE events as a batch.

### Exception Events

| Event | Context |
|---|---|
| `PAYMENT_FAILED` | Payment processing error |
| `OUT_OF_STOCK` | Inventory sync mismatch |
| `SHIPPING_DELAYED` | Carrier or fulfillment delay |
| `ADDRESS_INVALID` | Customer address validation failure |
| `SYSTEM_ERROR` | Integration or gateway failure |

### Simulation Flow

```
BOOKED ──[DATE_CHANGE?]──> SHIPPED ──> RECEIVED
   │                          │            └─> PARTIALLY_RECEIVED (15% branch)
   └─> Exception (10% chance per step):
       PAYMENT_FAILED | ADDRESS_INVALID | OUT_OF_STOCK | SHIPPING_DELAYED | SYSTEM_ERROR
```

## Prerequisites

- Docker and Docker Compose
- (Optional) Node.js 20+ and npm for local development

## Quick Start (Docker)

```bash
# Clone or navigate to this directory
cd tbx-event-simulator

# Start everything (Kafka + RabbitMQ + MongoDB + Simulator + API)
docker compose up --build

# In another terminal, query the API
curl http://localhost:3001/health
curl http://localhost:3001/api/orders
curl http://localhost:3001/api/events
curl http://localhost:3001/api/stats
```

## Local Development (without Docker for app code)

```bash
# Start Kafka, RabbitMQ, and MongoDB
docker compose up kafka rabbitmq mongodb -d

# Install dependencies
npm install

# Copy and configure environment
cp .env.example .env

# Run simulator and API concurrently
npm run dev:all

# Or run them separately
npm run dev:simulator
npm run dev:api
```

---

## API Endpoints

### Production Endpoints
Aligned to `order-status-notifications-api v1.1.3`.

| Method | Path | Description |
|--------|------|-------------|
| `POST`   | `/sales-order-update`                        | Batch-process all unprocessed `DATE_CHANGE` events; creates `OrderDetail` and `Subscriber` records; fires `EventsApiOrderChangeMessage` webhook per subscriber |
| `POST`   | `/sales-order-update/customer-ready`         | Process a customer-ready status update; publishes to RabbitMQ and fires `EventsApiCustomerReadyMessage` webhook |
| `GET`    | `/export-order-changes/:batchId`             | Download an Excel workbook (`.xlsx`) of all order line date changes for the given batch |
| `POST`   | `/export-order`                              | Trigger export email delivery via webhook (`EventsApiExportMessage`) |
| `GET`    | `/caches/stores/:partnerGroupId`             | Retrieve cached store list for a partner group |
| `GET`    | `/caches/storesByOrder/:headerId`            | Retrieve store and order details by order header ID |
| `DELETE` | `/caches`                                    | Clear all partner/store caches |
| `DELETE` | `/caches/stores/:partnerGroupId`             | Clear cache for a specific partner group (supports prefix matching) |
| `POST`   | `/test-notifications/notifications/:id`      | Fire a test notification — `:id` is `PO_PARTIAL`, `PO_RECEIVED`, or `SHIPPED` |

**`POST /sales-order-update/customer-ready` body:**
```json
{
  "woHeaderId": 12345,
  "headerId":   67890,
  "status":     "Customer Ready",
  "source":     "legacy"
}
```

**`POST /export-order` body:**
```json
{ "userId": 1001, "attachmentId": "abc-123", "storeBrand": "telcobuy" }
```

**`POST /test-notifications/notifications/:id` body:**
```json
{ "headerId": 27194455 }
```

---

### Simulator Debug Endpoints

| Method | Path                           | Description                          |
|--------|--------------------------------|--------------------------------------|
| `GET`  | `/health`                      | Service health and event/order counts |
| `GET`  | `/api/events`                  | List events (filterable, paginated)  |
| `GET`  | `/api/events/:eventId`         | Single event by ID                   |
| `GET`  | `/api/orders`                  | List orders (filterable, paginated)  |
| `GET`  | `/api/orders/:orderId`         | Single order with full event history |
| `GET`  | `/api/orders/:orderId/events`  | All events for a specific order      |
| `GET`  | `/api/stats`                   | Aggregate statistics                 |

### Query Parameters (debug endpoints)

- `?status=BOOKED` — filter by simulator status
- `?customerId=CUST-1001` — filter by customer
- `?orderId=ORD-...` — filter events by order (events endpoint only)
- `?limit=50&offset=0` — pagination (max limit: 500)

---

## Webhook Payload Shapes

The API pushes different payload shapes to Power Automate depending on the trigger,
mirroring the production Events API message contract.

### Milestone event (BOOKED, SHIPPED, RECEIVED, PARTIALLY_RECEIVED, exceptions)
Fired immediately on RabbitMQ ingestion.
```json
{
  "id":                "ORD-1234",
  "customerPoNumber":  "PO-ATT-482910",
  "sourceSystemEvent": "PO_RECEIVED",
  "orderStatus":       "fully-received",
  "storeId":           1001,
  "sellerName":        "AT&T TBX",
  "emailSettings":     { "brand": "telcobuy" },
  "targetUsers":       { "restrictToProfiles": [] },
  "eventId":           "a1b2c3d4-...",
  "customerId":        "CUST-1001",
  "customerName":      "AT&T Corporate HQ",
  "lineItems": [
    { "sku": "CSC-C9300-48P", "description": "Cisco Catalyst 9300 48-port PoE+", "quantity": 1, "unitPrice": 8750.00 }
  ]
}
```

### Date-change batch (via `POST /sales-order-update`)
Fired once per subscriber per batch.
```json
{
  "sellerName":    "AT&T TBX",
  "link":          "http://localhost:3001/export-order-changes/<batchId>",
  "targetUsers":   { "recipientIds": [1001] },
  "emailSettings": { "brand": "telcobuy" }
}
```

### Customer-ready (via `POST /sales-order-update/customer-ready`)
```json
{
  "id":               "ORD-1234",
  "customerPoNumber": "PO-ATT-482910",
  "headerId":         67890,
  "woHeaderId":       12345,
  "status":           "Customer Ready",
  "storeId":          1,
  "emailSettings":    { "brand": "telcobuy" },
  "targetUsers":      { "restrictToProfiles": [] }
}
```

---

## Kafka

Events enter the pipeline via the Kafka topic `tbx.order.events`. The simulator
publishes each generated `OrderEvent` as a JSON message keyed by `orderId` — this
preserves per-order event ordering within the single partition. The simulator also
runs an internal Kafka consumer that reads from the same topic and forwards each
message into RabbitMQ with the production routing key format.

In a production deployment, the TBX Oracle ERP system would be the Kafka producer;
in this simulator the event generator plays that role.

### Connection

| Setting | Value |
|---------|-------|
| Bootstrap server | `localhost:9092` (host) · `kafka:9092` (Docker internal) |
| Topic | `tbx.order.events` |
| Partitions | 1 |
| Consumer group | `tbx-simulator-bridge` |

### Inspecting messages

```bash
# List topics
docker exec tbx-kafka kafka-topics --bootstrap-server localhost:9092 --list

# Check message count (latest offset)
docker exec tbx-kafka kafka-run-class kafka.tools.GetOffsetShell \
  --bootstrap-server localhost:9092 --topic tbx.order.events

# Consume messages from the beginning (read-only — does not affect simulator bridge)
docker exec tbx-kafka kafka-console-consumer \
  --bootstrap-server localhost:9092 \
  --topic tbx.order.events \
  --from-beginning \
  --max-messages 5
```

---

## RabbitMQ

### Management UI
- **URL:** http://localhost:15672
- **Username:** `tbx_user`  **Password:** `tbx_pass`

### Topology (aligned to production)

| Component | Value |
|-----------|-------|
| Exchange  | `wwt.order.milestone.change` (topic, durable) |
| Main queue | `wwt.order-status-notifications-api.order.status.change` (quorum) |
| Exceptions queue | `wwt.order.status.exceptions` (local debug) |
| DLX | `wwt.order.milestone.change.dlx` (fanout) |
| DLQ | `wwt.order.milestone.change.dead` |
| Queue bindings | `SO_LINE.#` and `SO_LINE_ID.#` |

### Routing key format

```
SO_LINE.<MILESTONE_CODE>.<orderId>
```

Examples:

| Simulator Status    | Routing Key |
|---------------------|-------------|
| `BOOKED`            | `SO_LINE.BOOKED.ORD-1234` |
| `SHIPPED`           | `SO_LINE.SHIPPED.ORD-1234` |
| `RECEIVED`          | `SO_LINE.PO_RECEIVED.ORD-1234` |
| `PARTIALLY_RECEIVED`| `SO_LINE.PO_PARTIAL.ORD-1234` |
| `DATE_CHANGE`       | `SO_LINE.DATE_CHANGE.ORD-1234` |
| `PAYMENT_FAILED`    | `SO_LINE.PAYMENT_FAILED.ORD-1234` |

### Why the queue appears empty

The API consumes and acknowledges messages instantly — queues will show as empty during
normal operation. This is expected. To inspect messages mid-flight:

1. Stop the API (`Ctrl+C` or stop the `tbx-api` container)
2. Run the simulator only: `npm run dev:simulator`
3. Open **http://localhost:15672** → **Queues** → select the queue → **Get Messages**

---

## MongoDB

Events are persisted to MongoDB so they survive API restarts.

- **Container:** `tbx-mongodb`
- **Port:** `27017`
- **Database:** `orderStatusNotifications`

### Collections

| Collection     | Contents |
|----------------|----------|
| `orderEvents`  | Simulator `OrderEvent` records (internal tracking) |
| `orderDetail`  | Production `OrderDetail` documents (batch processing) |
| `subscriber`   | Simulated subscriber records per batch |
| `wwtCache`     | Partner/store cache entries (TTL: 24 hours) |

### Querying with mongosh

```bash
# Connect to the MongoDB container
docker exec -it tbx-mongodb mongosh

# Switch to the simulator database
use orderStatusNotifications

# All order events
db.orderEvents.find().pretty()

# Filter by milestone code
db.orderEvents.find({ milestoneCode: "PO_RECEIVED" }).pretty()

# Filter by status
db.orderEvents.find({ status: "SHIPPED" }).pretty()

# All order detail batches
db.orderDetail.find().pretty()

# All subscriber records
db.subscriber.find().pretty()

# Cache entries
db.wwtCache.find().pretty()

exit
```

> **Tip:** Use **MongoDB Compass** (free GUI) to browse the data visually.
> Download at https://www.mongodb.com/try/download/compass and connect to `mongodb://localhost:27017`.

---

## Configuration

Copy `.env.example` to `.env` and configure as needed.

| Variable | Default | Description |
|----------|---------|-------------|
| `KAFKA_BROKERS` | `localhost:9092` | Comma-separated Kafka broker addresses |
| `KAFKA_TOPIC` | `tbx.order.events` | Kafka topic the simulator publishes to and consumes from |
| `RABBITMQ_URL` | `amqp://tbx_user:tbx_pass@localhost:5672/tbx` | AMQP connection string |
| `MONGODB_URL` | `mongodb://localhost:27017/orderStatusNotifications` | MongoDB connection string |
| `SIMULATOR_ORDER_COUNT` | `10` | Number of orders to simulate |
| `SIMULATOR_INTERVAL_MS` | `3000` | Delay between events (ms) |
| `SIMULATOR_EXCEPTION_RATE` | `0.10` | Probability of exception per step |
| `SIMULATOR_DATE_CHANGE_RATE` | `0.20` | Probability of DATE_CHANGE before SHIPPED |
| `SIMULATOR_PARTIAL_RECEIVE_RATE` | `0.15` | Probability of PARTIALLY_RECEIVED vs RECEIVED |
| `API_PORT` | `3001` | REST API listen port |
| `SELLER_NAME` | `AT&T TBX` | Seller name included in webhook payloads |
| `SELLER_BRAND` | `telcobuy` | Brand identifier — `telcobuy` or `wwt` |
| `API_FORWARD_URL` | `http://localhost:3001` | Base URL used to build export links in webhook payloads |
| `MANAGE_SUBSCRIPTIONS_URL` | (blank) | Optional link included in `emailSettings` of webhook payloads |
| `API_KEY` | (blank) | If set, all `/api/*` requests require `x-api-key: <value>` header |
| `POWER_AUTOMATE_WEBHOOK_URL` | (blank) | Power Automate HTTP trigger URL. Leave blank to disable. |

---

## Integrating with Power Automate

The API uses a **webhook push** pattern — on each qualifying event it POSTs a
production-shaped payload to your Power Automate HTTP trigger URL.

```
TBX Oracle → Kafka → Simulator bridges → RabbitMQ → API ──POST (Events API payload)──▶ Power Automate
                                                                                                │
                                                                                    branches on orderStatus
                                                                                                │
                                                                           ┌────────────────────┴────────────────────┐
                                                                           ▼                                         ▼
                                                                      SharePoint                                   Email
```

### Power Automate flow trigger

1. Open your flow and click the **HTTP Request** trigger
2. Set the request body JSON schema to match the milestone payload shape:

```json
{
  "type": "object",
  "properties": {
    "id":                { "type": "string" },
    "customerPoNumber":  { "type": "string" },
    "sourceSystemEvent": { "type": "string" },
    "orderStatus":       { "type": "string" },
    "storeId":           { "type": "integer" },
    "sellerName":        { "type": "string" },
    "eventId":           { "type": "string" },
    "customerId":        { "type": "string" },
    "customerName":      { "type": "string" },
    "emailSettings": {
      "type": "object",
      "properties": {
        "brand":                  { "type": "string" },
        "manageSubscriptionsUrl": { "type": "string" }
      }
    },
    "targetUsers": {
      "type": "object",
      "properties": {
        "restrictToProfiles": { "type": "array" }
      }
    },
    "lineItems": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "sku":         { "type": "string" },
          "description": { "type": "string" },
          "quantity":    { "type": "integer" },
          "unitPrice":   { "type": "number" }
        }
      }
    }
  }
}
```

3. Copy the **HTTP POST URL** and set it as `POWER_AUTOMATE_WEBHOOK_URL` in `.env`

### Branching on `orderStatus`

Use a **Switch** action on `triggerBody()?['orderStatus']` to route each milestone:

| `orderStatus`        | Action |
|----------------------|--------|
| `booked`             | Send order confirmation email |
| `shipped`            | Send shipment notification with tracking |
| `fully-received`     | Send receipt confirmation |
| `partially-received` | Send partial receipt update |
| `date-change`        | Fetch Excel export via `link` and email |

### Fresh Start — Reset All State

Before testing, wipe MongoDB and purge RabbitMQ queues to start from a clean slate:

```bash
# Clear all MongoDB collections
docker exec tbx-mongodb mongosh orderStatusNotifications --eval "
  db.orderEvents.deleteMany({});
  db.orderDetail.deleteMany({});
  db.subscriber.deleteMany({});
  db.wwtCache.deleteMany({});
  print('MongoDB cleared');
"

# Purge RabbitMQ queues
docker exec tbx-rabbitmq rabbitmqctl purge_queue "wwt.order-status-notifications-api.order.status.change" --vhost tbx
docker exec tbx-rabbitmq rabbitmqctl purge_queue "wwt.order.status.exceptions" --vhost tbx
docker exec tbx-rabbitmq rabbitmqctl purge_queue "wwt.order.milestone.change.dead" --vhost tbx
```

Then start the API only (no simulator) for controlled testing:

```bash
npm run dev:api
```

### Testing without the simulator

Use `POST /test-notifications/notifications/:id` to fire a single webhook instantly without running the full simulator. This avoids duplicate notifications and makes it easy to verify one event type at a time.

**Test each notification type:**

```bash
# Fully Received
curl -X POST http://localhost:3001/test-notifications/notifications/PO_RECEIVED \
  -H "Content-Type: application/json" \
  -d '{"headerId": 27194455}'

# Shipped
curl -X POST http://localhost:3001/test-notifications/notifications/SHIPPED \
  -H "Content-Type: application/json" \
  -d '{"headerId": 27194455}'

# Partially Received
curl -X POST http://localhost:3001/test-notifications/notifications/PO_PARTIAL \
  -H "Content-Type: application/json" \
  -d '{"headerId": 27194455}'
```

**Test date-change batch:**

```bash
curl -X POST http://localhost:3001/sales-order-update \
  -H "Content-Type: application/json"
```

### Verifying in Power Automate

After firing a test webhook:

1. Go to [make.powerautomate.com](https://make.powerautomate.com) → open the flow → **28 day run history**
2. A new run should appear within seconds — status should be `Succeeded`
3. Click the run to see which switch case was matched and confirm the correct email action fired
4. Check the recipient inbox for the notification email

> **Important:** If the simulator is running at the same time as manual curl tests, you will receive duplicate notifications. Stop the simulator (`Ctrl+C`) and run `npm run dev:api` only when doing manual testing.

---

## Project Structure

```
tbx-event-simulator/
  docker-compose.yml     — Kafka + RabbitMQ + MongoDB + Simulator + API containers
  Dockerfile             — Multi-stage Node build
  package.json
  tsconfig.json
  .env.example           — All configurable environment variables
  src/
    types.ts             — OrderStatus enum, MilestoneCode enum, STATUS_TO_MILESTONE
                           map, Events API payload interfaces, RabbitMQ constants
    kafka.ts             — Kafka Admin (topic provisioning), producer, consumer
    rabbitmq.ts          — Connection manager, production topology, publish/subscribe
    db.ts                — MongoDB models: orderEvents, orderDetail, subscriber, wwtCache
    simulator.ts         — Event generation engine; publishes to Kafka; bridges
                           Kafka → RabbitMQ with SO_LINE.* routing keys
    api.ts               — Express REST API: production + debug endpoints, webhook
```

---

## Tech Stack

- **TypeScript** / Node.js 20+
- **Express** — REST API
- **KafkaJS** — Kafka producer, consumer, and Admin client
- **amqplib** — RabbitMQ client
- **ExcelJS** — Excel workbook generation (`/export-order-changes/:batchId`)
- **Mongoose** — MongoDB ODM
- **dotenv** — Environment variable loading
- **Docker Compose** — Local infrastructure (Kafka + RabbitMQ + MongoDB)
