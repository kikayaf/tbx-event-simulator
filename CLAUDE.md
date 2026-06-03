# TBX Order Event Simulator

## Product Context

This simulator is the development and testing infrastructure for the **AT&T TBX Order Management Automation** Power Platform solution. Full product documentation (problem statement, personas, user stories, features) lives in the companion repo:

`/home/adminuser/projects/att_tbx_power_platform/product/`

Key files:
- `product/OVERVIEW.md` — Full product summary and architecture
- `product/FEATURES.md` — Feature list with release status
- `product/USER_STORIES.md` — User stories the simulator helps enable

The simulator's role in the product: generates realistic AT&T TBX order events that flow through RabbitMQ and trigger the Power Automate notification flow via webhook — enabling end-to-end development and testing without connecting to real AT&T systems.

---

## What This Is
A proof-of-concept that simulates TBX Oracle order events streaming through **Kafka → RabbitMQ** and exposed via a REST API aligned to production **order-status-notifications-api v1.1.3**. This is NOT connected to any real AT&T systems. The simulator generates fake but realistic order lifecycle events using production-matching Kafka topics, RabbitMQ topology, routing keys, MongoDB collections, and webhook payload shapes.

## Architecture
- **Event Simulator** (`src/simulator.ts`) — Generates order events, maps statuses to production milestone codes, publishes to Kafka topic `tbx.order.events` (keyed by `orderId`), and runs an internal Kafka→RabbitMQ bridge consumer
- **Kafka** (`src/kafka.ts`) — Single-node KRaft broker (no Zookeeper); topic `tbx.order.events`; Admin client pre-creates topic on startup; simulator consumes and forwards to RabbitMQ
- **RabbitMQ** — Topic exchange `wwt.order.milestone.change` with quorum queue; routing keys `SO_LINE.#` and `SO_LINE_ID.#`; receives events from the simulator bridge
- **REST API** (`src/api.ts`) — Express server that consumes events from RabbitMQ, persists to MongoDB, serves production + debug endpoints, and fires production-shaped Events API webhook payloads to Power Automate
- **MongoDB** (`src/db.ts`) — Database `orderStatusNotifications`; four collections: `orderEvents`, `orderDetail`, `subscriber`, `wwtCache`
- **Shared types** (`src/types.ts`) — OrderStatus enum, MilestoneCode enum, STATUS_TO_MILESTONE map, Events API payload interfaces, RabbitMQ constants
- **RabbitMQ client** (`src/rabbitmq.ts`) — Connection manager with retry logic, production topology setup, publish/subscribe helpers
- **Power Automate** — Downstream consumer triggered by webhook; receives production Events API shaped payloads; branches on `orderStatus` to send emails and write to SharePoint

## Tech Stack
- TypeScript, Node.js 20+
- Express (REST API)
- KafkaJS (Kafka producer, consumer, Admin client)
- amqplib (RabbitMQ client)
- ExcelJS (Excel export for `/export-order-changes/:batchId`)
- Mongoose (MongoDB ODM)
- dotenv (environment variable loading from `.env`)
- Docker Compose (Kafka + RabbitMQ + MongoDB + app containers)

## Running
```bash
# Full stack via Docker
docker compose up --build

# Local dev (Kafka + RabbitMQ + MongoDB in Docker, app code native)
cp .env.example .env          # configure API_PORT, SELLER_NAME, etc.
docker compose up kafka rabbitmq mongodb -d
npm install
npm run dev:all
```

## Key Commands
- `npm run build` — Compile TypeScript to `dist/`
- `npm run dev:simulator` — Run simulator with ts-node
- `npm run dev:api` — Run API with ts-node
- `npm run dev:all` — Run both concurrently
- `npm run start:simulator` — Run compiled simulator
- `npm run start:api` — Run compiled API
- `npm run start:all` — Run both compiled concurrently

## API Endpoints

### Production (aligned to order-status-notifications-api)
- `POST /sales-order-update` — Batch-process unprocessed DATE_CHANGE events; creates OrderDetail + Subscriber docs; fires EventsApiOrderChangeMessage webhook
- `POST /sales-order-update/customer-ready` — Customer-ready notification (body: `woHeaderId`, `headerId`, `status`, `source`)
- `GET /export-order-changes/:batchId` — Download Excel (.xlsx) of order line date changes for a batch
- `POST /export-order` — Trigger export email delivery (body: `userId`, `attachmentId?`, `storeBrand?`)
- `GET /caches/stores/:partnerGroupId` — Retrieve cached store list (cache key: `partner-group-id-{id}`)
- `GET /caches/storesByOrder/:headerId` — Retrieve store and order details by header ID
- `DELETE /caches` — Clear all WwtCache documents
- `DELETE /caches/stores/:partnerGroupId` — Clear cache by partner group prefix
- `POST /test-notifications/notifications/:id` — Fire test webhook for `PO_PARTIAL`, `PO_RECEIVED`, or `SHIPPED`

### Simulator Debug
- `GET /health` — Service health
- `GET /api/events` — List events (`?status=`, `?orderId=`, `?customerId=`, `?limit=`, `?offset=`)
- `GET /api/events/:eventId` — Single event
- `GET /api/orders` — List orders (`?status=`, `?customerId=`, `?limit=`, `?offset=`)
- `GET /api/orders/:orderId` — Single order with event history
- `GET /api/orders/:orderId/events` — Events for an order
- `GET /api/stats` — Aggregate statistics

## Order Lifecycle
Core milestone events (real-time): BOOKED → SHIPPED → RECEIVED
Branch events: PARTIALLY_RECEIVED (partial fulfilment, branch from RECEIVED)
Digest batch event (6-hour): DATE_CHANGE (fires before SHIPPED; batched via POST /sales-order-update)
Exception events (terminal): PAYMENT_FAILED | OUT_OF_STOCK | SHIPPING_DELAYED | ADDRESS_INVALID | SYSTEM_ERROR

## Milestone Code Mapping
| Simulator Status    | Production Milestone Code | Customer Stage Name  |
|---------------------|--------------------------|----------------------|
| BOOKED              | BOOKED                   | booked               |
| SHIPPED             | SHIPPED                  | shipped              |
| RECEIVED            | PO_RECEIVED              | fully-received       |
| PARTIALLY_RECEIVED  | PO_PARTIAL               | partially-received   |
| DATE_CHANGE         | DATE_CHANGE              | date-change          |
| Exceptions          | (same as status name)    | —                    |

## Kafka Topology
- Broker: single-node KRaft (no Zookeeper), port `9092`
- Topic: `tbx.order.events` (1 partition, RF 1; auto-created by Admin client on simulator startup)
- Message key: `orderId` (preserves per-order event ordering)
- Consumer group: `tbx-simulator-bridge` (simulator's internal Kafka→RabbitMQ bridge)

## RabbitMQ Topology (aligned to production)
- Exchange: `wwt.order.milestone.change` (topic, durable)
- Queue: `wwt.order-status-notifications-api.order.status.change` (quorum, durable)
- Bindings: `SO_LINE.#` and `SO_LINE_ID.#`
- Exceptions queue (debug): `wwt.order.status.exceptions`
- DLX: `wwt.order.milestone.change.dlx` (fanout)
- DLQ: `wwt.order.milestone.change.dead`
- Routing key format: `SO_LINE.<MILESTONE_CODE>.<orderId>`
  - e.g. `SO_LINE.PO_RECEIVED.ORD-1234`, `SO_LINE.PO_PARTIAL.ORD-1234`, `SO_LINE.SHIPPED.ORD-1234`

## Webhook Payload Shapes (Events API)
The webhook now sends production-shaped Events API payloads, not raw OrderEvent objects.

- **Milestone events** → `EventsApiStatusMessage` (`id`, `customerPoNumber`, `sourceSystemEvent`, `orderStatus`, `storeId`, `sellerName`, `emailSettings`, `targetUsers`, `eventId`, `customerId`, `customerName`, `lineItems`)
- **DATE_CHANGE batch** → `EventsApiOrderChangeMessage` (`sellerName`, `link`, `targetUsers.recipientIds`, `emailSettings`)
- **Customer-ready** → `EventsApiCustomerReadyMessage` (`id`, `customerPoNumber`, `headerId`, `woHeaderId`, `status`, `storeId`, `emailSettings`, `targetUsers`)
- **Export** → `EventsApiExportMessage` (`userId`, `attachmentId?`, `storeBrand?`)

`customerId` and `customerName` are used by Power Automate to look up the `atttbx_ISRAssignment` record in Dataverse and route event notifications to the assigned ISR's email. `lineItems` provides order detail for the ISR notification email body. `storeId` matches the `atttbx_StoreID` field on the Dataverse `atttbx_Customer` record (per-customer values: 1001–1008).

## Environment Variables
See `.env.example` for all configurable values. Key ones:
- `KAFKA_BROKERS` — Comma-separated Kafka broker addresses (default: `localhost:9092`; Docker: `kafka:9092`)
- `KAFKA_TOPIC` — Kafka topic name (default: `tbx.order.events`)
- `RABBITMQ_URL` — AMQP connection string
- `MONGODB_URL` — MongoDB connection (default database: `orderStatusNotifications`)
- `SIMULATOR_ORDER_COUNT`, `SIMULATOR_INTERVAL_MS`, `SIMULATOR_EXCEPTION_RATE`, `SIMULATOR_DATE_CHANGE_RATE`, `SIMULATOR_PARTIAL_RECEIVE_RATE`
- `API_PORT` — REST API port (default: 3001)
- `SELLER_NAME` — Seller name in webhook payloads (default: `AT&T TBX`)
- `SELLER_BRAND` — Brand identifier in webhook payloads: `telcobuy` or `wwt` (default: `telcobuy`)
- `API_FORWARD_URL` — Base URL for export links in webhook payloads
- `MANAGE_SUBSCRIPTIONS_URL` — Optional URL included in `emailSettings` of webhook payloads
- `API_KEY` — Optional; if set, requires `x-api-key` header on all `/api/*` requests
- `POWER_AUTOMATE_WEBHOOK_URL` — Power Automate HTTP trigger URL; leave blank to disable

## Power Automate Integration
The API fires webhook payloads shaped to match the production Events API contract:
1. Milestone event ingested from RabbitMQ → API POSTs `EventsApiStatusMessage` to `POWER_AUTOMATE_WEBHOOK_URL`
2. Power Automate branches on `triggerBody()?['orderStatus']` (e.g. `"fully-received"`, `"shipped"`)
3. Flow sends email notifications and writes to SharePoint
4. DATE_CHANGE batches are triggered separately via `POST /sales-order-update`

Set `POWER_AUTOMATE_WEBHOOK_URL` in `.env` to the HTTP POST URL from the Power Automate HTTP Request trigger.
Leave blank to disable webhook notifications (API still works normally).

## MongoDB
- Container: `tbx-mongodb`, port `27017`, database `orderStatusNotifications`
- Collections:
  - `orderEvents` — simulator OrderEvent records; upserted on `eventId` (deduplication safe)
  - `orderDetail` — production OrderDetail documents created by `POST /sales-order-update`
  - `subscriber` — simulated subscriber records per batch; auto-deleted after 30 days
  - `wwtCache` — partner/store cache entries with 24-hour TTL
- On API startup, all `orderEvents` are loaded from MongoDB to rebuild the in-memory order cache
- Query via mongosh: `docker exec -it tbx-mongodb mongosh` then `use orderStatusNotifications`
- Or use MongoDB Compass (GUI): https://www.mongodb.com/try/download/compass → connect to `mongodb://localhost:27017`

## RabbitMQ Notes
- Queues appear empty during normal operation — the API consumes messages instantly (expected)
- To see messages mid-flight: stop the API, run simulator only (`npm run dev:simulator`), then check http://localhost:15672
- Monitor live message rates via the RabbitMQ management UI → Queues → Message rates graph
- If upgrading from a previous version: delete old queues (`tbx.events.all`, `tbx.events.exceptions`) via the management UI before restarting — queue type changes (durable → quorum) require deletion and recreation

## Conventions
- All source in `src/`, compiled output in `dist/`
- Single source system: `TBX-Oracle`
- Events persisted to MongoDB — survive API restarts
- Events are stored newest-first in API responses
- Routing keys follow production pattern: `SO_LINE.<MILESTONE_CODE>.<orderId>`
