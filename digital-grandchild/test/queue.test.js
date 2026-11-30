// src/services/queue.js against a fake broker (testlib/fakeBroker.js). Set TEST_AMQP_URL to also run the
// same RPC round trip against a real RabbitMQ (use a LOCAL one: the queues are the skillwar.* ones).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakeBroker } from '../testlib/fakeBroker.js';
import { assertOurs, createQueue, NAMES, QueueDisabled, QueueTimeout } from '../src/services/queue.js';

const fast = { min: 5, max: 20 };
const make = (broker, over = {}) => createQueue({ url: 'amqp://fake', connect: broker.connect, backoff: fast, statsTtlMs: 0, ...over });
const until = async (fn, ms = 1500) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
};

test('without AMQP_URL the queue is disabled and nothing throws except rpc/consume', async () => {
  const q = createQueue({ url: undefined });
  assert.equal(q.enabled, false);
  assert.equal(q.state, 'disabled');
  assert.deepEqual(await q.stats(), { state: 'disabled' });
  assert.equal(q.publishEvent('chat.turn', {}), false);
  assert.equal(await q.start(), false);
  await assert.rejects(q.rpc({}), QueueDisabled);
  await assert.rejects(q.consumeJobs(() => null), QueueDisabled);
});

test('only skillwar.* names are ever touched', async () => {
  assert.throws(() => assertOurs('analysis-run-v2'), /refusing/);
  assert.throws(() => assertOurs('amq.gen-123'), /refusing/);
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  await q.consumeJobs(async () => ({ ok: true }));
  await q.rpc({ a: 1 });
  q.publishEvent('chat.turn', { household_id: 'h' });
  await q.sendToDlq({ reason: 'x' });
  await q.stats();
  assert.ok(broker.touched.size >= 3);
  for (const name of broker.touched) assert.ok(name.startsWith('skillwar.'), `touched ${name}`);
  await q.close();
});

test('topology: abandoned jobs expire quietly; only failed jobs reach the DLQ', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  const jobs = broker.queues.get(NAMES.jobs);
  assert.ok(jobs.args['x-message-ttl'] > 0 && jobs.args['x-message-ttl'] <= 30_000);
  assert.equal('x-dead-letter-exchange' in jobs.args, false, 'expired jobs must not be dead-lettered');
  assert.equal('x-dead-letter-routing-key' in jobs.args, false);
  assert.ok(broker.queues.has(NAMES.dlq));
  await q.close();
});

test('rpc: job goes to skillwar.tts.jobs, worker reply comes back with the same correlation', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  await q.consumeJobs(async (job) => ({ ok: true, echo: job.text }));
  assert.deepEqual(await q.rpc({ text: 'สวัสดี' }), { ok: true, echo: 'สวัสดี' });
  assert.deepEqual(await Promise.all([q.rpc({ text: 'a' }), q.rpc({ text: 'b' })]), [{ ok: true, echo: 'a' }, { ok: true, echo: 'b' }]);
  await q.close();
});

test('rpc times out with QueueTimeout when nobody answers, and a late reply is ignored', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  await assert.rejects(q.rpc({ text: 'x' }, { timeoutMs: 40 }), QueueTimeout);
  assert.equal(broker.messagesIn(NAMES.jobs).length, 1); // the abandoned job is still queued (the worker drops it by deadline)
  await q.consumeJobs(async () => ({ ok: true })); // answers the old job late: must not throw
  await new Promise((r) => setTimeout(r, 30));
  await q.close();
});

test('prefetch limits how many jobs a consumer works on at once', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  let running = 0;
  let max = 0;
  await q.consumeJobs(async () => {
    running += 1;
    max = Math.max(max, running);
    await new Promise((r) => setTimeout(r, 15));
    running -= 1;
    return { ok: true };
  }, { prefetch: 2 });
  await Promise.all(Array.from({ length: 8 }, (_, i) => q.rpc({ i })));
  assert.equal(max, 2);
  await q.close();
});

test('a failing handler replies with an error, sends the job to the DLQ and keeps consuming', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  let n = 0;
  await q.consumeJobs(async () => {
    if (n++ === 0) throw new Error('boom');
    return { ok: true };
  });
  assert.deepEqual(await q.rpc({ text: 'one' }), { ok: false, error: 'worker_error' });
  assert.equal(broker.messagesIn(NAMES.dlq).length, 1);
  assert.deepEqual(await q.rpc({ text: 'two' }), { ok: true });
  await q.close();
});

test('auto-reconnect: after the connection drops the consumer is re-registered and rpc works again', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  await q.consumeJobs(async () => ({ ok: true }));
  assert.equal(q.state, 'connected');
  const inflight = q.rpc({ text: 'x' }, { timeoutMs: 2000 }).catch((e) => e);
  broker.dropAll();
  const lostErr = await inflight;
  assert.ok(lostErr instanceof Error || lostErr?.ok); // either answered before the drop or failed with LOST
  assert.ok(await until(() => q.state === 'connected'), 'reconnected');
  assert.ok(await until(() => broker.consumersOn(NAMES.jobs) === 1), 'consumer re-registered');
  assert.deepEqual(await q.rpc({ text: 'after' }), { ok: true });
  assert.ok(broker.connectCount >= 2);
  await q.close();
});

test('connect failures are retried with backoff; ready() waits for the connection', async () => {
  const broker = createFakeBroker();
  broker.failNextConnects(3);
  const q = make(broker);
  assert.equal(await q.start(), false); // first attempt fails, retries continue in the background
  assert.ok(await until(() => q.state === 'connected'), 'eventually connected');
  assert.ok(broker.connectCount >= 4);
  await q.close();
  const down = createFakeBroker();
  down.failNextConnects(1000);
  const q2 = make(down);
  await assert.rejects(q2.ready(60), (e) => e.code === 'NOT_CONNECTED');
  await q2.close();
});

test('events go to the skillwar.events topic exchange; not connected means a quiet false', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  assert.equal(q.publishEvent('chat.turn', { household_id: 'h1' }), false);
  await q.start();
  assert.equal(q.publishEvent('emergency.1669', { household_id: 'h1', turn_seq: 7 }), true);
  assert.equal(broker.events.length, 1);
  assert.equal(broker.events[0].exchange, NAMES.events);
  assert.equal(broker.events[0].routingKey, 'emergency.1669');
  assert.equal(broker.events[0].payload.turn_seq, 7);
  await q.close();
});

test('stats reports state, pending jobs and consumers', async () => {
  const broker = createFakeBroker();
  const q = make(broker);
  await q.start();
  q.rpc({ text: 'queued' }, { timeoutMs: 30 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(await q.stats(), { state: 'connected', jobs_pending: 1, consumers: 0, dlq_messages: 0 });
  await q.close();
});

test('real RabbitMQ round trip (only with TEST_AMQP_URL)', { skip: !process.env.TEST_AMQP_URL }, async () => {
  const q = createQueue({ url: process.env.TEST_AMQP_URL });
  await q.start();
  const sub = await q.consumeJobs(async (job) => ({ ok: true, echo: job.text }), { prefetch: 2 });
  const out = await Promise.all(['a', 'b', 'c'].map((text) => q.rpc({ text }, { timeoutMs: 5000 })));
  assert.deepEqual(out.map((o) => o.echo), ['a', 'b', 'c']);
  const s = await q.stats();
  assert.equal(s.state, 'connected');
  assert.equal(s.consumers, 1);
  q.publishEvent('chat.turn', { household_id: 'test' });
  await sub.stop();
  await q.close();
});
