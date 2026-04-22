# TBX Event Simulator - TODO

## In Progress
- [ ] Test Phase 2 ISR flow end-to-end after Dataverse connection fix

## Pending
- [ ] Add single-order test scenario documentation to README (testing section)

## Completed
- [x] v1.0.0 - Initial release
- [x] v1.1.0 - Webhook retry logic, API key auth, dead-letter queue
- [x] v1.2.0 - Production RabbitMQ topology, production Events API webhook payloads
- [x] v1.3.0 - eventId in webhook payloads, webhookSent field, prefetch(1), fireWebhook boolean return, retry hardening, ingestEvent upsertedCount guard
- [x] v1.4.0 - Webhook URL updated to new Power Platform environment, default branch renamed to main, branch protection enabled
- [x] v1.5.0 - customerId, customerName, lineItems added to milestone webhook payload; per-customer storeId (1001–1008) replacing hardcoded 1; storeId added to OrderEvent
