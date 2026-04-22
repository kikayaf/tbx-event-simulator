# Changelog

All notable changes to the TBX Event Simulator are documented here.

---

## [1.5.0] — 2026-04-22

### Added

- **`customerId` and `customerName` in milestone webhook payload** — `EventsApiStatusMessage` now forwards `customerId` and `customerName` from the originating `OrderEvent`. Power Automate uses `customerId` to query Dataverse for the ISR assignment and route event notifications to the correct ISR email address.

- **`lineItems` in milestone webhook payload** — `EventsApiStatusMessage` now includes the full `lineItems` array (SKU, description, quantity, unit price). Power Automate can render an order detail table in the ISR notification email.

- **Per-customer `storeId`** — Each customer in the simulator pool now has a unique `storeId` (1001–1008). The webhook payload uses `event.storeId` instead of the previously hardcoded `1`, ensuring `storeId` in Power Automate matches the `atttbx_StoreID` field on the corresponding Dataverse `atttbx_Customer` record.

### Changed

- **`EventsApiStatusMessage` interface** (`src/types.ts`) — Added optional fields `customerId`, `customerName`, and `lineItems` to the interface.

- **`OrderEvent` interface** (`src/types.ts`) — Added required `storeId: number` field. All events now carry the customer's store ID.

- **`CUSTOMERS` pool** (`src/simulator.ts`) — Each customer entry now includes a `storeId`. Customer type signature updated across all builder functions (`baseEvent`, `buildMilestoneEvent`, `buildDateChangeEvent`, `buildExceptionEvent`) and `ActiveOrder`.

---

## [1.4.0] — 2026-04-07

### Changed

- **Webhook URL updated to new Power Platform environment** — `POWER_AUTOMATE_WEBHOOK_URL` in `.env` now points to `order-automation-dev` environment (`c8e16de1...`), replacing the previous NETFORT environment URL. Update `.env.example` when migrating to a new environment.

- **Default branch renamed `master` → `main`** — Aligns with GitHub convention. All local clones should run `git branch -m master main && git branch -u wwt/main main`.

### Added

- **Product context reference in `CLAUDE.md`** — Links to companion Power Platform repo (`att_tbx_power_platform/product/`) for persistent product context across development sessions.

- **Branch protection on `main`** — Requires pull request with 1 approving review before merging. Direct pushes to `main` are blocked. Applies to both `wwt/tbx-event-simulator` and `wwt/att_tbx_power-platform`.

### Notes

- Version bumped to **1.4.0** to align with Power Platform solution version `1.4.0.0`.

---

## [1.3.0] — 2026-04-02

### Added

- **`eventId` field in `EventsApiStatusMessage`** — Every milestone webhook payload now includes a UUID `eventId` field, generated at publish time. Used by Power Automate as an idempotency key to prevent duplicate email delivery on RabbitMQ redeliveries or Power Automate retries.

- **`eventId` in test-notifications endpoint** — `POST /test-notifications/notifications/:id` now includes `eventId: uuid()` in the webhook payload, making test runs fully traceable in the Power Automate `FlowAuditLog` SharePoint list.

- **`webhookSent` field on `OrderEvent`** — MongoDB `orderEvents` documents now store a `webhookSent: boolean` flag (default `false`). Set to `true` after a successful webhook delivery, preventing duplicate webhook dispatch on API restart.

### Changed

- **`fireWebhook` returns `boolean`** — Previously `void`; now returns `true` on HTTP 2xx, `false` on any failure. Callers can check delivery outcome and decide whether to mark the event as sent.

- **Retry logic hardened** — `fireWebhook` no longer retries on HTTP 4xx responses (bad payload, auth failure, etc.) since retrying will not fix a client error. Retries are reserved for 5xx and network-level failures only.

- **`notifyMilestone` returns `{ eventId, sent }`** — Previously `void`; now returns the generated `eventId` and a `sent` boolean so callers can log delivery outcomes and correlate events with downstream audit logs.

- **`ingestEvent` checks `upsertedCount`** — Uses MongoDB upsert result to detect genuinely new events vs. duplicate ingestion. Webhook is only dispatched for new events (`upsertedCount === 1`); successful delivery updates `webhookSent: true` on the document.

### Fixed

- **RabbitMQ burst flooding** — Added `channel.prefetch(1)` so the API processes one RabbitMQ message at a time. Previously, a burst of messages could be consumed simultaneously, leading to race conditions and out-of-order MongoDB writes.

- **Silent webhook failures** — `fireWebhook` now checks `res.ok` and throws on non-2xx responses. Previously any HTTP error response (e.g. 400, 500) was silently ignored and treated as a success.

---

## [1.2.0] — 2026-03-30

### Summary

Full alignment of the simulator API to **production order-status-notifications-api v1.1.3**.
The simulator can now serve as a drop-in stand-in for the production system, allowing
Power Automate flows to be built and tested against the simulator before connecting
to production.

### Added

- **Production RabbitMQ topology** — Exchange renamed to `wwt.order.milestone.change`
  (topic, durable). Main queue renamed to
  `wwt.order-status-notifications-api.order.status.change` (quorum type).
  DLX/DLQ renamed to `wwt.order.milestone.change.dlx` / `.dead`.
  Queue binds to `SO_LINE.#` and `SO_LINE_ID.#` — matching production bindings.

- **Production routing key format** — Simulator now publishes events with
  `SO_LINE.<MILESTONE_CODE>.<orderId>` routing keys
  (e.g. `SO_LINE.PO_RECEIVED.ORD-1234`) instead of the old `order.<STATUS>` format.

- **MilestoneCode enum and mapping** — `src/types.ts` now exports `MilestoneCode`,
  `STATUS_TO_MILESTONE`, `MILESTONE_TO_STAGE`, and `buildRoutingKey()`. Every event
  now carries a `milestoneCode` field alongside `status`.

- **`POST /sales-order-update`** — Batch-processes all unprocessed `DATE_CHANGE`
  events. Creates `OrderDetail` and `Subscriber` MongoDB documents. Fires an
  `EventsApiOrderChangeMessage` webhook per subscriber with an export link.
  Mirrors `processStagedUpdates()` from production.

- **`POST /sales-order-update/customer-ready`** — Processes a customer-ready status
  update. Publishes to RabbitMQ and fires an `EventsApiCustomerReadyMessage` webhook.
  Mirrors `processCustomerReadyOrder()` from production.

- **`GET /export-order-changes/:batchId`** — Generates and returns an Excel workbook
  (`.xlsx`) of all order line date changes for a given batch. Column layout matches
  production `excelExportService`. Powered by **ExcelJS**.

- **`POST /export-order`** — Triggers an export email delivery via
  `EventsApiExportMessage` webhook. Mirrors `sendExportEmail()` from production.

- **`GET /caches/stores/:partnerGroupId`** — Returns cached store list for a partner
  group from the `wwtCache` MongoDB collection.

- **`GET /caches/storesByOrder/:headerId`** — Returns store and order details by
  order header ID, with cache fallback.

- **`DELETE /caches`** — Clears all `wwtCache` documents.

- **`DELETE /caches/stores/:partnerGroupId`** — Clears cache by partner group prefix.
  Supports prefix matching — mirrors `removeStores()` from production.

- **`POST /test-notifications/notifications/:id`** — Fires a test milestone
  notification without requiring the simulator to be running.
  `:id` accepts `PO_PARTIAL`, `PO_RECEIVED`, or `SHIPPED`.
  Mirrors `testOrderStatusNotifications()` from production.

- **Production MongoDB collections** — Three new collections added alongside the
  existing `orderEvents`:
  - `orderDetail` — `OrderDetail` documents (batch processing)
  - `subscriber` — Subscriber records per batch (auto-deleted after 30 days)
  - `wwtCache` — Partner/store cache (TTL: 24 hours)

- **Production Events API webhook payloads** — Webhook no longer sends raw
  `OrderEvent` objects. Instead sends production-shaped payloads:
  - Milestone events → `EventsApiStatusMessage`
  - DATE_CHANGE batches → `EventsApiOrderChangeMessage`
  - Customer-ready → `EventsApiCustomerReadyMessage`
  - Export → `EventsApiExportMessage`

- **New environment variables** — `SELLER_NAME`, `SELLER_BRAND`, `API_FORWARD_URL`,
  `MANAGE_SUBSCRIPTIONS_URL` (see `.env.example` for details).

### Changed

- **MongoDB database name** — Default URL changed from
  `mongodb://localhost:27017/tbx` to
  `mongodb://localhost:27017/orderStatusNotifications` to match production.

- **`milestoneCode` field on events** — All simulator events now include
  `milestoneCode` (e.g. `"PO_RECEIVED"`) in addition to the simulator `status`
  (e.g. `"RECEIVED"`).

- **DATE_CHANGE webhook behaviour** — DATE_CHANGE events are no longer pushed
  individually to Power Automate on ingestion. They accumulate until
  `POST /sales-order-update` is called, which then sends a single batch
  `EventsApiOrderChangeMessage` per subscriber — matching production behaviour.

### Migration Note

The RabbitMQ queue type changed from `durable` to `quorum` and the queue/exchange
names changed. If you have existing queues from v1.1.x, delete them before restarting:

1. Open **http://localhost:15672**
2. Delete queues: `tbx.events.all`, `tbx.events.exceptions`
3. Delete exchange: `tbx.events`
4. Restart the API — it will recreate everything with the correct v1.2.0 configuration

The MongoDB database name also changed. Existing data in the `tbx` database will
not be migrated automatically. To preserve events, export them first:

```bash
docker exec tbx-mongodb mongodump --db tbx --out /tmp/tbx-backup
docker exec tbx-mongodb mongorestore --nsFrom "tbx.*" --nsTo "orderStatusNotifications.*" /tmp/tbx-backup
```

### Configuration

New environment variables added to `.env.example`:

| Variable | Default | Description |
|----------|---------|-------------|
| `SELLER_NAME` | `AT&T TBX` | Seller name included in all webhook payloads |
| `SELLER_BRAND` | `telcobuy` | Brand identifier — `telcobuy` or `wwt` |
| `API_FORWARD_URL` | `http://localhost:3001` | Base URL for export links in date-change webhook payloads. Set to your ngrok URL. |
| `MANAGE_SUBSCRIPTIONS_URL` | (blank) | Optional URL in `emailSettings` of webhook payloads |

---

## [1.1.0] — 2026-03-25

### Added

- **Webhook retry logic** — The API now retries failed Power Automate webhook
  calls up to 3 times with exponential back-off (1 s → 5 s → 15 s). Previously
  a single failure would silently drop the notification.

- **Webhook timeout** — Each webhook attempt is capped at 5 seconds via
  `AbortController`. Prevents a slow or unresponsive Power Automate endpoint
  from blocking event ingestion indefinitely.

- **API key authentication** — All `/api/*` endpoints now support an optional
  `x-api-key` header check. Set `API_KEY` in `.env` to enable. Leave blank to
  keep open access (default for POC use).

- **Dead-letter queue** — RabbitMQ is now configured with a dead-letter exchange
  (`tbx.events.dlx`) and dead-letter queue (`tbx.events.dead`). Messages that
  fail processing are routed there instead of being silently dropped.

### Fixed

- **Webhook ordering** — `notifyPowerAutomate()` is now `await`ed inside
  `ingestEvent()`, ensuring the webhook fires only after MongoDB has confirmed
  the write. Previously Power Automate could be triggered before the event was
  persisted and available via the API.

### Configuration

New environment variable added to `.env.example`:

| Variable  | Default | Description |
|-----------|---------|-------------|
| `API_KEY` | (blank) | Secret key required in `x-api-key` header for all `/api/*` requests. Leave blank to disable. |

### Migration Note

The dead-letter queue change modifies the `tbx.events.all` queue arguments. If
you have an existing queue running you must delete it before restarting:

1. Open **http://localhost:15672**
2. Go to **Queues** → `tbx.events.all`
3. Scroll to **Delete** and confirm
4. Restart the API — it will recreate the queue with the correct configuration

---

## [1.0.0] — 2026-03-25

### Initial Release

- Event Simulator generating TBX Oracle order lifecycle events
- RabbitMQ topic exchange (`tbx.events`) with routing keys per status
- REST API (Express) consuming events from RabbitMQ
- MongoDB persistence — events survive API restarts, order cache rebuilt on startup
- ngrok tunnel exposing `localhost:3001` publicly for Power Automate access
- Webhook push to Power Automate HTTP trigger URL on each new event
- Power Automate integration — writes events to SharePoint, sends email notifications
- Architecture aligned with AT&T TBX Oracle event specification confirmed by Barry Hammon

### Event Types (aligned with AT&T TBX Oracle specification)

**Core milestone events (real-time):**
`BOOKED` · `SHIPPED` · `RECEIVED` · `PARTIALLY_RECEIVED`

**Digest batch event (6-hour intervals):**
`DATE_CHANGE`

**Exception events:**
`PAYMENT_FAILED` · `OUT_OF_STOCK` · `SHIPPING_DELAYED` · `ADDRESS_INVALID` · `SYSTEM_ERROR`
