// ---------------------------------------------------------------------------
// Kafka Producer & Consumer
// ---------------------------------------------------------------------------
// Single-topic Kafka client for the TBX event pipeline.
//
// Flow:
//   Simulator generates OrderEvent
//     → producer.publish() → Kafka topic tbx.order.events
//       → consumer.subscribe() handler
//         → publishEvent() (rabbitmq.ts) → RabbitMQ exchange
//
// KafkaJS is used as the client library. The broker address and topic are
// read from environment variables so the same code works both inside Docker
// (kafka:9092) and on the host (localhost:9092).
// ---------------------------------------------------------------------------

import { Kafka, Producer, Consumer, Admin, EachMessagePayload, logLevel } from "kafkajs";
import { OrderEvent } from "./types";

const BROKERS     = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");
const TOPIC       = process.env.KAFKA_TOPIC    ?? "tbx.order.events";
const GROUP_ID    = "tbx-simulator-bridge";

const kafka = new Kafka({
  clientId: "tbx-simulator",
  brokers: BROKERS,
  logLevel: logLevel.WARN,       // suppress INFO-level noise; set to INFO for debugging
  retry: {
    initialRetryTime: 1_000,
    retries: 10,
  },
});

let producer: Producer | null = null;
let consumer: Consumer | null = null;

// ---------------------------------------------------------------------------
// Topic provisioning
// ---------------------------------------------------------------------------

/**
 * Ensure the topic exists before producer or consumer connects.
 * auto.create.topics.enable on the broker triggers only on produce — not on
 * consumer metadata fetch — so the consumer would crash with
 * UNKNOWN_TOPIC_OR_PARTITION if the topic hasn't been written to yet.
 * Using the Admin API guarantees the topic is present regardless of order.
 */
async function ensureTopic(): Promise<void> {
  const admin: Admin = kafka.admin();
  await admin.connect();
  try {
    const existing = await admin.listTopics();
    if (!existing.includes(TOPIC)) {
      await admin.createTopics({
        topics: [{ topic: TOPIC, numPartitions: 1, replicationFactor: 1 }],
      });
      console.log(`[kafka] Topic created: ${TOPIC}`);
    }
  } finally {
    await admin.disconnect();
  }
}

// ---------------------------------------------------------------------------
// Producer
// ---------------------------------------------------------------------------

export async function connectProducer(): Promise<void> {
  await ensureTopic();
  producer = kafka.producer();
  await producer.connect();
  console.log(`[kafka] Producer connected — broker(s): ${BROKERS.join(", ")}`);
}

/**
 * Publish an OrderEvent to the Kafka topic.
 * The orderId is used as the message key to preserve per-order event ordering.
 */
export async function publishToKafka(event: OrderEvent): Promise<void> {
  if (!producer) throw new Error("[kafka] Producer not initialised — call connectProducer() first.");
  await producer.send({
    topic: TOPIC,
    messages: [
      {
        key:   event.orderId,
        value: JSON.stringify(event),
      },
    ],
  });
}

export async function disconnectProducer(): Promise<void> {
  await producer?.disconnect();
  console.log("[kafka] Producer disconnected.");
}

// ---------------------------------------------------------------------------
// Consumer
// ---------------------------------------------------------------------------

/**
 * Subscribe to the Kafka topic and invoke handler for each OrderEvent message.
 * Runs indefinitely until disconnectConsumer() is called.
 */
export async function connectConsumer(
  handler: (event: OrderEvent) => Promise<void>
): Promise<void> {
  consumer = kafka.consumer({ groupId: GROUP_ID });
  await consumer.connect();
  await consumer.subscribe({ topic: TOPIC, fromBeginning: false });

  console.log(`[kafka] Consumer connected — topic: ${TOPIC}  group: ${GROUP_ID}`);

  await consumer.run({
    eachMessage: async ({ message }: EachMessagePayload) => {
      if (!message.value) return;
      try {
        const event: OrderEvent = JSON.parse(message.value.toString());
        await handler(event);
      } catch (err) {
        console.error("[kafka] Failed to process message:", err);
      }
    },
  });
}

export async function disconnectConsumer(): Promise<void> {
  await consumer?.disconnect();
  console.log("[kafka] Consumer disconnected.");
}
