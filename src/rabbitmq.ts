// ---------------------------------------------------------------------------
// RabbitMQ Connection & Channel Manager
// ---------------------------------------------------------------------------

import amqplib from "amqplib";
import type { Channel } from "amqplib";
import {
  EXCHANGE_NAME,
  QUEUE_ALL,
  QUEUE_EXCEPTIONS,
  ROUTING_KEY_PREFIX,
  EXCEPTION_STATUSES,
  OrderEvent,
  AppError,
} from "./types";

const RABBITMQ_URL = process.env.RABBITMQ_URL ?? "amqp://tbx_user:tbx_pass@localhost:5672/tbx";
const DLX_NAME     = "tbx.events.dlx";
const DLQ_NAME     = "tbx.events.dead";

let connModel: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
let channel: Channel | null = null;

/**
 * Connect to RabbitMQ, declare the topic exchange, and bind queues.
 * Retries up to `maxRetries` times with exponential back-off.
 *
 * After a successful connection, connection-level "error" and "close" events
 * are listened to so a mid-run broker drop is detected and the module-level
 * references are nulled out — callers will then receive a clear error instead
 * of silently operating on a broken connection.
 */
export async function connect(maxRetries = 10): Promise<Channel> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[rabbitmq] Connecting (attempt ${attempt}/${maxRetries})...`);
      connModel = await amqplib.connect(RABBITMQ_URL);
      const ch = await connModel.createChannel();
      channel = ch;

      // --- Connection-level lifecycle listeners ----------------------------
      // Attach after a successful connect so we detect mid-run broker drops.
      connModel.on("error", (err: Error) => {
        console.error("[rabbitmq] Connection error:", err.message);
        // Null out references so subsequent publishEvent / subscribe calls
        // fail fast with a descriptive error rather than operating on a
        // broken connection.
        connModel = null;
        channel   = null;
      });

      connModel.on("close", () => {
        console.warn("[rabbitmq] Connection closed unexpectedly — channel is no longer available");
        connModel = null;
        channel   = null;
      });

      // Declare a topic exchange so consumers can filter by routing key
      await ch.assertExchange(EXCHANGE_NAME, "topic", { durable: true });

      // Dead-letter exchange and queue — receives messages rejected by nack
      await ch.assertExchange(DLX_NAME, "fanout", { durable: true });
      await ch.assertQueue(DLQ_NAME, { durable: true });
      await ch.bindQueue(DLQ_NAME, DLX_NAME, "");

      // Queue that receives ALL events (routes failures to DLX instead of dropping)
      await ch.assertQueue(QUEUE_ALL, {
        durable: true,
        arguments: { "x-dead-letter-exchange": DLX_NAME },
      });
      await ch.bindQueue(QUEUE_ALL, EXCHANGE_NAME, `${ROUTING_KEY_PREFIX}.#`);

      // Queue that receives exception events (one binding per exception status)
      await ch.assertQueue(QUEUE_EXCEPTIONS, { durable: true });
      for (const status of EXCEPTION_STATUSES) {
        await ch.bindQueue(QUEUE_EXCEPTIONS, EXCHANGE_NAME, `${ROUTING_KEY_PREFIX}.${status}`);
      }

      console.log("[rabbitmq] Connected and topology ready.");
      return ch;
    } catch (err) {
      console.error(`[rabbitmq] Attempt ${attempt} failed:`, (err as Error).message);
      if (attempt === maxRetries) throw err;
      const delay = Math.min(1000 * 2 ** attempt, 30_000);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw new Error("Unreachable");
}

/**
 * Publish an OrderEvent to the topic exchange.
 *
 * Throws an `AppError` (500) if the channel is null — either because
 * `connect()` was never called or because the connection was lost after a
 * broker-side close/error event.
 */
export async function publishEvent(event: OrderEvent): Promise<void> {
  if (!channel) {
    throw new AppError(
      "RabbitMQ channel is not available. Call connect() first or check broker connectivity.",
      500,
      false
    );
  }
  const routingKey = `${ROUTING_KEY_PREFIX}.${event.status}`;
  const payload = Buffer.from(JSON.stringify(event));
  channel.publish(EXCHANGE_NAME, routingKey, payload, {
    persistent:  true,
    contentType: "application/json",
    timestamp:   Date.now(),
    messageId:   event.eventId,
  });
}

/**
 * Subscribe to a queue, invoking `handler` for each message.
 *
 * If the handler throws, the message is nack'd (sent to the DLQ).
 * If the channel has been nulled out by a connection-close event between
 * the time the message was delivered and the time the nack is attempted,
 * the loss is logged rather than throwing a secondary error.
 */
export async function subscribe(
  queue: string,
  handler: (event: OrderEvent) => void | Promise<void>
): Promise<void> {
  if (!channel) {
    throw new AppError(
      "RabbitMQ channel is not available. Call connect() first.",
      500,
      false
    );
  }
  await channel.consume(queue, async (msg) => {
    if (!msg) return;
    try {
      const event: OrderEvent = JSON.parse(msg.content.toString());
      await handler(event);
      channel!.ack(msg);
    } catch (err) {
      console.error("[rabbitmq] Message processing failed:", err);
      // Guard against the channel being nulled by a concurrent close event.
      if (channel) {
        channel.nack(msg, false, false);
      } else {
        console.warn(
          "[rabbitmq] Channel is gone — could not nack message; message will be lost:",
          msg.properties.messageId ?? "(unknown)"
        );
      }
    }
  });
}

/**
 * Graceful shutdown.
 *
 * Logs a warning if already disconnected (channel or connection is null)
 * rather than silently doing nothing.
 */
export async function disconnect(): Promise<void> {
  if (!channel && !connModel) {
    console.warn("[rabbitmq] disconnect() called but already disconnected (channel and connection are null).");
    return;
  }
  if (!channel) {
    console.warn("[rabbitmq] disconnect() called but channel is already null.");
  }
  if (!connModel) {
    console.warn("[rabbitmq] disconnect() called but connection is already null.");
  }
  try {
    await channel?.close();
    await connModel?.close();
    console.log("[rabbitmq] Disconnected.");
  } catch {
    // Swallow errors during shutdown — the process is exiting anyway.
  } finally {
    channel   = null;
    connModel = null;
  }
}
