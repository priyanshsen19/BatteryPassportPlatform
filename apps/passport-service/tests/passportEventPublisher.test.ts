import { PASSPORT_EVENTS_TOPIC, createLogger, passportEventSchema } from '@bpp/shared';
import type { Kafka } from 'kafkajs';
import { KafkaPassportEventPublisher } from '../src/events/passportEventPublisher';

function createFakeKafka() {
  const producer = {
    events: { CONNECT: 'producer.connect', DISCONNECT: 'producer.disconnect' },
    on: jest.fn(),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    send: jest.fn().mockResolvedValue([]),
  };
  const admin = {
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    createTopics: jest.fn().mockResolvedValue(true),
  };
  const kafka = { producer: jest.fn(() => producer), admin: jest.fn(() => admin) };
  return { kafka: kafka as unknown as Kafka, producer, admin };
}

const logger = createLogger('test', { silent: true });

describe('KafkaPassportEventPublisher', () => {
  it('creates the topic before connecting the producer', async () => {
    const { kafka, producer, admin } = createFakeKafka();
    await new KafkaPassportEventPublisher(kafka, logger).connect();

    expect(admin.createTopics).toHaveBeenCalledWith(
      expect.objectContaining({ topics: [expect.objectContaining({ topic: PASSPORT_EVENTS_TOPIC })] }),
    );
    expect(producer.connect).toHaveBeenCalled();
  });

  it.each(['passport.created', 'passport.updated', 'passport.deleted'] as const)(
    'publishes %s with the passport id as message key and a valid payload',
    async (eventType) => {
      const { kafka, producer } = createFakeKafka();
      const publisher = new KafkaPassportEventPublisher(kafka, logger);
      await publisher.connect();

      await publisher.publish(eventType, 'passport-42', 'req-1');

      expect(producer.send).toHaveBeenCalledTimes(1);
      const record = producer.send.mock.calls[0][0];
      expect(record.topic).toBe(PASSPORT_EVENTS_TOPIC);
      expect(record.messages[0].key).toBe('passport-42');
      expect(record.messages[0].headers).toMatchObject({ eventType, 'x-request-id': 'req-1' });

      const payload = passportEventSchema.parse(JSON.parse(record.messages[0].value));
      expect(payload).toMatchObject({ eventType, version: 1, data: { passportId: 'passport-42' } });
    },
  );

  it('propagates producer errors to the caller', async () => {
    const { kafka, producer } = createFakeKafka();
    producer.send.mockRejectedValueOnce(new Error('broker down'));
    const publisher = new KafkaPassportEventPublisher(kafka, logger);
    await publisher.connect();
    await expect(publisher.publish('passport.created', 'p1')).rejects.toThrow('broker down');
  });

  it('starts without Kafka and connects in the background once it is reachable', async () => {
    const { kafka, admin } = createFakeKafka();
    admin.connect
      .mockRejectedValueOnce(new Error('ENOTFOUND broker'))
      .mockRejectedValueOnce(new Error('ENOTFOUND broker'));
    const publisher = new KafkaPassportEventPublisher(kafka, logger, {
      startupWaitMs: 10,
      reconnectDelayMs: 50,
    });

    await publisher.start();
    expect(publisher.isConnected()).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(publisher.isConnected()).toBe(true);
    expect(admin.connect).toHaveBeenCalledTimes(3);
  });

  it('does not hold up the start when a connection attempt hangs', async () => {
    const { kafka, admin } = createFakeKafka();
    admin.connect.mockReturnValue(new Promise(() => undefined));
    const publisher = new KafkaPassportEventPublisher(kafka, logger, { startupWaitMs: 10 });

    await publisher.start();
    expect(publisher.isConnected()).toBe(false);
  });

  it('is connected when start() returns if Kafka is reachable', async () => {
    const { kafka } = createFakeKafka();
    const publisher = new KafkaPassportEventPublisher(kafka, logger);
    await publisher.start();
    expect(publisher.isConnected()).toBe(true);
  });

  it('is not connected while the producer has not finished connecting', async () => {
    const { kafka, producer } = createFakeKafka();
    producer.connect.mockRejectedValueOnce(new Error('init failed'));
    const publisher = new KafkaPassportEventPublisher(kafka, logger);
    await expect(publisher.connect()).rejects.toThrow('init failed');
    expect(publisher.isConnected()).toBe(false);
    await expect(publisher.publish('passport.created', 'p1')).rejects.toThrow('not connected');
    expect(producer.send).not.toHaveBeenCalled();
  });

  it('closes the admin connection when connecting fails, so retries do not leak sockets', async () => {
    const { kafka, admin } = createFakeKafka();
    admin.connect.mockRejectedValue(new Error('SASL authentication failed'));
    await expect(new KafkaPassportEventPublisher(kafka, logger).connect()).rejects.toThrow('SASL');
    expect(admin.disconnect).toHaveBeenCalledTimes(1);
  });

  it('stops retrying after disconnect', async () => {
    const { kafka, admin } = createFakeKafka();
    admin.connect.mockRejectedValue(new Error('broker down'));
    const publisher = new KafkaPassportEventPublisher(kafka, logger, {
      startupWaitMs: 5,
      reconnectDelayMs: 30,
    });
    await publisher.start();
    await publisher.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(admin.connect).toHaveBeenCalledTimes(1);
  });

  it('gives up on a publish that the broker does not confirm in time', async () => {
    const { kafka, producer } = createFakeKafka();
    producer.send.mockReturnValue(new Promise(() => undefined));
    const publisher = new KafkaPassportEventPublisher(kafka, logger, { publishTimeoutMs: 20 });
    await publisher.connect();
    await expect(publisher.publish('passport.updated', 'p1')).rejects.toThrow('within 20 ms');
  });
});
