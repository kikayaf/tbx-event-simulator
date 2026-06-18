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
  ConnectionError,
  PublishError,
  ValidationError,
  ErrorCode,
} from "./types";

const RABBITMQ_URL = process.env.RABBITMQ_URL ?? "amqp://tbx_user:tbx_pass@localhost:5672/tbx";
const DLX_NAME     = "tbx.events.dlx";
const DLQ_NAME     = "tbx.events.dead";

let connModel: Awaited<ReturnType<typeof amqplib.connect>> | null = null;
let channel: Channel | null = null;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Returns true when the channel exists and has not been closed. */
function isChannelOpen(): boolean {
  return channel !== null && (channel as unknown as { connection: unknown }).connection !== null;
}

/**
 * Validate that an OrderEvent has the minimum required fields before
 * attempting to publish it to the broker.
 */
function validateEvent(event: OrderEvent): void {
  if (!event || typeof event !== "object") {
    throw new ValidationError("Event must be a non-null object", "event");
  }
  if (!event.eventId || typeof event.eventId !== "string") {
    throw new ValidationError("Event is missing a valid eventId", "eventId", { event });
  }
  if (!event.orderId || typeof event.orderId !== "string") {
    throw new ValidationError("Event is missing a valid orderId", "orderId", { eventId: event.eventId });
  }
  if (!event.status || typeof event.status !== "string") {
    throw new ValidationError("Event is missing a valid status", "status", { eventId: event.eventId });
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Connect to RabbitMQ, declare the topic exchange, and bind queues.
 * Retries up to `maxRetries` times with exponential back-off.
 * Throws a `ConnectionError` after all retries are exhausted.
 */
export async function connect(maxRetries = 10): Promise<Channel> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      console.log(`[rabbitmq] Connecting (attempt ${attempt}/${maxRetries})...`);
      connModel = await amqplib.connect(RABBITMQ_URL);

      // Surface connection-level errors so the caller can react
      connModel.on("error", (err: Error) => {
        console.error("[rabbitmq] Connection error:", err.message);
        channel = null;
      });
      connModel.on("close", () => {
        console.warn("[rabbitmq] Connection closed unexpectedly");
        channel = null;
      });

      const ch = await connModel.createChannel();
      channel = ch;

      // Surface channel-level errors
      ch.on("error", (err: Error) => {
        console.error("[rabbitmq] Channel error:", err.message);
        channel = null;
      });
      ch.on("close", () => {
        console.warn("[rabbitmq] Channel closed");
        channel = null;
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
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[rabbitmq] Attempt ${attempt}/${maxRetries} failed: ${message}`);

      if (attempt === maxRetries) {
        throw new ConnectionError(
          `Failed to connect to RabbitMQ after ${maxRetries} attempts: ${message}`,
          ErrorCode.MQ_CONNECTION_FAILED,
          { url: RABBITMQ_URL, attempts: maxRetries }
        );
      }

      const delay = Math.min(1000 * 2 ** attempt, 30_000);
      console.log(`[rabbitmq] Retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  // TypeScript requires a return here even though the loop always throws or returns
  throw new ConnectionError("Unreachable: connect() exhausted retries", ErrorCode.MQ_CONNECTION_FAILED);
}

/**
 * Publish an OrderEvent to the topic exchange.
 * Validates the event and checks channel state before publishing.
 * Throws `ValidationError` for bad events, `ConnectionError` for missing
 * channel, or `PublishError` if the broker rejects the message.
 */
export async function publishEvent(event: OrderEvent): Promise<void> {
  // Validate event fields before touching the network
  validateEvent(event);

  if (!channel) {
    throw new ConnectionError(
      "RabbitMQ channel not initialized — call connect() first.",
      ErrorCode.MQ_CHANNEL_CLOSED
    );
  }

  if (!isChannelOpen()) {
    throw new ConnectionError(
      "RabbitMQ channel is closed — the connection may have dropped.",
      ErrorCode.MQ_CHANNEL_CLOSED
    );
  }

  const routingKey = `${ROUTING_KEY_PREFIX}.${event.status}`;

  let payload: Buffer;
  try {
    payload = Buffer.from(JSON.stringify(event));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new PublishError(`Failed to serialize event to JSON: ${message}`, { eventId: event.eventId });
  }

  try {
    const published = channel.publish(EXCHANGE_NAME, routingKey, payload, {
      persistent:  true,
      contentType: "application/json",
      timestamp:   Date.now(),
      messageId:   event.eventId,
    });

    if (!published) {
      // channel.publish() returns false when the write buffer is full
      throw new PublishError(
        "RabbitMQ channel write buffer is full — message was not enqueued.",
        { eventId: event.eventId, routingKey }
      );
    }
  } catch (err) {
    if (err instanceof PublishError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new PublishError(
      `Failed to publish event to exchange "${EXCHANGE_NAME}": ${message}`,
      { eventId: event.eventId, routingKey }
    );
  }
}

/**
 * Subscribe to a queue, invoking `handler` for each message.
 * Messages that cause the handler to throw are nack'd and routed to the DLX.
 */
export async function subscribe(
  queue: string,
  handler: (event: OrderEvent) => void | Promise<void>
): Promise<void> {
  if (!channel) {
    throw new ConnectionError(
      "RabbitMQ channel not initialized — call connect() first.",
      ErrorCode.MQ_CHANNEL_CLOSED
    );
  }

  await channel.consume(queue, async (msg) => {
    if (!msg) return;

    let event: OrderEvent | undefined;
    try {
      const raw = msg.content.toString();
      if (!raw) {
        console.warn("[rabbitmq] Received empty message — discarding");
        channel!.nack(msg, false, false);
        return;
      }

      event = JSON.parse(raw) as OrderEvent;

      // Basic sanity check before handing off to the handler
      if (!event.eventId || !event.orderId || !event.status) {
        console.error("[rabbitmq] Malformed event (missing required fields) — sending to DLQ:", raw);
        channel!.nack(msg, false, false);
        return;
      }

      await handler(event);
      channel!.ack(msg);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const eventId = event?.eventId ?? "<unknown>";
      console.error(`[rabbitmq] Message processing failed for event ${eventId}: ${message}`);
      // nack without requeue — routes to DLX if configured
      channel!.nack(msg, false, false);
    }
  });
}

/** Graceful shutdown — closes channel then connection. */
export async function disconnect(): Promise<void> {
  try {
    if (channel) {
      await channel.close();
      channel = null;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[rabbitmq] Error closing channel during shutdown:", message);
  }

  try {
    if (connModel) {
      await connModel.close();
      connModel = null;
    }
    console.log("[rabbitmq] Disconnected.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[rabbitmq] Error closing connection during shutdown:", message);
  }
}
