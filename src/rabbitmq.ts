// ---------------------------------------------------------------------------
// RabbitMQ Connection & Channel Manager
// ---------------------------------------------------------------------------
// Topology aligned to production order-status-notifications-api v1.1.3
//
//   Exchange : wwt.order.milestone.change   (topic, durable)
//   Queue    : wwt.order-status-notifications-api.order.status.change
//              (quorum, durable)
//   DLX      : wwt.order.milestone.change.dlx  (fanout)
//   DLQ      : wwt.order.milestone.change.dead
//
// Routing keys (published by simulator):
//   SO_LINE.<MILESTONE_CODE>.<orderId>
//   e.g. SO_LINE.PO_RECEIVED.ORD-1234
// ---------------------------------------------------------------------------

import amqplib from "amqplib";
import type { Channel } from "amqplib";
import {
  EXCHANGE_NAME,
  QUEUE_ALL,
  QUEUE_EXCEPTIONS,
  EXCEPTION_STATUSES,
} from "./types";

const RABBITMQ_URL = process.env.RABBITMQ_URL ?? "amqp://tbx_user:tbx_pass@localhost:5672/tbx";
const DLX_NAME     = "wwt.order.milestone.change.dlx";
const DLQ_NAME     = "wwt.order.milestone.change.dead";

let connModel: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
let channel: Channel | null = null;

// ---------------------------------------------------------------------------
// Connect — exponential back-off retry
// ---------------------------------------------------------------------------

export async function connect(maxRetries = 10): Promise<Channel> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[rabbitmq] Connecting (attempt ${attempt}/${maxRetries})...`);
      connModel = await amqplib.connect(RABBITMQ_URL);
      const ch  = await connModel.createChannel();
      channel   = ch;
      await setupTopology(ch);
      console.log("[rabbitmq] Connected — production topology ready.");
      return ch;
    } catch (err) {
      console.error(`[rabbitmq] Attempt ${attempt} failed:`, (err as Error).message);
      if (attempt === maxRetries) throw err;
      const delay = Math.min(1_000 * 2 ** attempt, 30_000);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error("Unreachable");
}

// ---------------------------------------------------------------------------
// Topology — mirrors production order-status-notifications-api
// ---------------------------------------------------------------------------

async function setupTopology(ch: Channel): Promise<void> {
  // Dead-letter exchange and queue
  await ch.assertExchange(DLX_NAME, "fanout", { durable: true });
  await ch.assertQueue(DLQ_NAME, { durable: true });
  await ch.bindQueue(DLQ_NAME, DLX_NAME, "");

  // Production topic exchange
  await ch.assertExchange(EXCHANGE_NAME, "topic", { durable: true });

  // Production main queue — quorum type (RabbitMQ 3.8+)
  await ch.assertQueue(QUEUE_ALL, {
    durable: true,
    arguments: {
      "x-queue-type":           "quorum",
      "x-dead-letter-exchange": DLX_NAME,
    },
  });

  // Bind to all SO_LINE and SO_LINE_ID patterns.
  // Covers full simulator range and aligns with production bindings:
  //   SO_LINE.PO_RECEIVED.#  |  SO_LINE.PO_PARTIAL.#
  //   SO_LINE_ID.PO_PARTIAL.# | SO_LINE_ID.PO_RECEIVED.#
  await ch.bindQueue(QUEUE_ALL, EXCHANGE_NAME, "SO_LINE.#");
  await ch.bindQueue(QUEUE_ALL, EXCHANGE_NAME, "SO_LINE_ID.#");

  // Local debug queue for exception events
  await ch.assertQueue(QUEUE_EXCEPTIONS, { durable: true });
  for (const status of EXCEPTION_STATUSES) {
    await ch.bindQueue(QUEUE_EXCEPTIONS, EXCHANGE_NAME, `SO_LINE.${status}.#`);
  }

  console.log(`[rabbitmq] Exchange : ${EXCHANGE_NAME}`);
  console.log(`[rabbitmq] Queue    : ${QUEUE_ALL}`);
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

/**
 * Publish a payload to the production exchange with an explicit routing key.
 *
 * @param routingKey  Production-style key, e.g. "SO_LINE.PO_RECEIVED.ORD-1234"
 * @param payload     Serialisable object (OrderEvent or Events API message)
 */
export async function publishEvent(routingKey: string, payload: object): Promise<void> {
  if (!channel) throw new Error("[rabbitmq] Channel not initialised — call connect() first.");
  const body = Buffer.from(JSON.stringify(payload));
  channel.publish(EXCHANGE_NAME, routingKey, body, {
    persistent:  true,
    contentType: "application/json",
    messageId:   (payload as any).eventId,
    timestamp:   Date.now(),
  });
}

// ---------------------------------------------------------------------------
// Subscribe
// ---------------------------------------------------------------------------

export async function subscribe(
  queue: string,
  handler: (msg: object) => void | Promise<void>
): Promise<void> {
  if (!channel) throw new Error("[rabbitmq] Channel not initialised — call connect() first.");

  // Process one message at a time. RabbitMQ will not deliver the next message
  // until the current one is acked or nacked. This ensures ordering and prevents
  // the consumer from being flooded during bursts.
  await channel.prefetch(1);

  await channel.consume(queue, async (msg) => {
    if (!msg) return;
    try {
      const content = JSON.parse(msg.content.toString());
      await handler(content);
      channel!.ack(msg);
    } catch (err) {
      console.error("[rabbitmq] Message processing failed:", err);
      channel!.nack(msg, false, false); // route to DLQ
    }
  });
}

// ---------------------------------------------------------------------------
// Disconnect
// ---------------------------------------------------------------------------

export async function disconnect(): Promise<void> {
  try {
    await channel?.close();
    await connModel?.close();
    console.log("[rabbitmq] Disconnected.");
  } catch {
    // swallow errors during shutdown
  }
}
