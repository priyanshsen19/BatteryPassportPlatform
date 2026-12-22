import {
  PASSPORT_EVENTS_PARTITIONS,
  PASSPORT_EVENTS_TOPIC,
  createPassportEvent,
  ensureTopic,
  type Logger,
  type PassportEvent,
  type PassportEventType,
} from '@bpp/shared';
import { Partitioners, type Kafka, type Producer } from 'kafkajs';

export interface PassportEventPublisher {
  publish(eventType: PassportEventType, passportId: string, requestId?: string): Promise<PassportEvent>;
  isConnected(): boolean;
}

export interface PublisherTimings {
  /** How long start() holds up the service for the first connection. */
  startupWaitMs: number;
  /** Pause between connection attempts, on top of kafkajs' own retries within each attempt. */
  reconnectDelayMs: number;
  /** How long a publish may hold up the API request that triggered it. */
  publishTimeoutMs: number;
}

const DEFAULT_TIMINGS: PublisherTimings = {
  startupWaitMs: 5_000,
  reconnectDelayMs: 30_000,
  publishTimeoutMs: 10_000,
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class KafkaPassportEventPublisher implements PassportEventPublisher {
  private readonly producer: Producer;
  private readonly timings: PublisherTimings;
  private connected = false;
  private stopped = false;

  constructor(
    private readonly kafka: Kafka,
    private readonly logger: Logger,
    timings: Partial<PublisherTimings> = {},
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.producer = kafka.producer({
      createPartitioner: Partitioners.DefaultPartitioner,
      idempotent: true,
      maxInFlightRequests: 1,
    });
    this.producer.on(this.producer.events.DISCONNECT, () => {
      this.connected = false;
    });
  }

  /**
   * Connects without making Kafka a requirement: reading and writing passports only needs
   * MongoDB. Waits briefly so that events are not lost right after a normal start, then lets the
   * service start while connecting continues in the background until it succeeds.
   */
  async start(): Promise<void> {
    await withTimeout(
      this.connectUntilSuccessful(),
      this.timings.startupWaitMs,
      'Kafka is not reachable yet',
    ).catch((err: Error) =>
      this.logger.warn('Starting without Kafka; passport events are not published until it connects', {
        error: err.message,
      }),
    );
  }

  private async connectUntilSuccessful(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.connect();
        return;
      } catch (err) {
        this.logger.error('Kafka connection failed; retrying in the background', {
          error: (err as Error).message,
          retryInMs: this.timings.reconnectDelayMs,
        });
        await sleep(this.timings.reconnectDelayMs);
      }
    }
  }

  async connect(): Promise<void> {
    await ensureTopic(this.kafka, PASSPORT_EVENTS_TOPIC, PASSPORT_EVENTS_PARTITIONS, this.logger);
    await this.producer.connect();
    // Not taken from the CONNECT event, which fires before the idempotent producer is initialised.
    this.connected = true;
    this.logger.info('Kafka producer connected', { topic: PASSPORT_EVENTS_TOPIC });
  }

  async publish(
    eventType: PassportEventType,
    passportId: string,
    requestId?: string,
  ): Promise<PassportEvent> {
    // kafkajs accepts messages slightly before the idempotent producer is initialised.
    if (!this.connected) throw new Error('Kafka is not connected');
    const event = createPassportEvent(eventType, passportId);

    // Keyed by passportId so all events for one passport land on the same partition, in order.
    // If the broker is lost after connecting, kafkajs retries for minutes, so the wait is capped.
    // A timed-out event may still be delivered afterwards.
    await withTimeout(
      this.producer.send({
        topic: PASSPORT_EVENTS_TOPIC,
        acks: -1,
        messages: [
          {
            key: passportId,
            value: JSON.stringify(event),
            headers: { eventType, ...(requestId ? { 'x-request-id': requestId } : {}) },
          },
        ],
      }),
      this.timings.publishTimeoutMs,
      `Kafka did not confirm the event within ${this.timings.publishTimeoutMs} ms`,
    );

    this.logger.info('Passport event published', {
      eventId: event.eventId,
      eventType,
      passportId,
      requestId,
    });
    return event;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    await this.producer.disconnect();
  }
}
