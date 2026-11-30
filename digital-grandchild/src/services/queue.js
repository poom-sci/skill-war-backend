// RabbitMQ (CloudAMQP) access: TTS jobs as RPC, dead-letter queue and domain events.
//
// The vhost is SHARED with another project that has live jobs, so this module only ever touches names that start
// with "skillwar." (assertOurs). It never purges, deletes or consumes anything else.
//
//   skillwar.tts.jobs   durable work queue (RPC: replyTo = amq.rabbitmq.reply-to + correlationId)
//   skillwar.tts.dlq    durable dead-letter queue (jobs the worker gave up on after retries, or whose handler crashed)
//   skillwar.events     topic exchange: chat.turn, emergency.1669 (ids and kind only, never text)
//
// No AMQP_URL means "disabled": every method is a cheap no-op/throws QueueDisabled and the caller falls back.
import amqp from 'amqplib';

export const NAMES = { jobs: 'skillwar.tts.jobs', dlq: 'skillwar.tts.dlq', events: 'skillwar.events' };
const PREFIX = 'skillwar.';
const REPLY_TO = 'amq.rabbitmq.reply-to'; // RabbitMQ's built-in pseudo-queue, not ours to declare
export function assertOurs(name) {
  if (typeof name !== 'string' || !name.startsWith(PREFIX)) throw new Error(`refusing to touch "${name}": only ${PREFIX}* is allowed`);
  return name;
}
export class QueueDisabled extends Error {
  constructor() {
    super('queue is disabled');
    this.code = 'DISABLED';
  }
}
export class QueueTimeout extends Error {
  constructor(ms) {
    super(`no reply within ${ms}ms`);
    this.code = 'TIMEOUT';
  }
}
// A person waits ~25s at most, so a job older than 30s was abandoned: it simply expires. It is NOT dead-lettered, otherwise
// every timed-out request would land in the DLQ. The DLQ only receives jobs the worker gave up on (see ttsWorker.js).
const JOBS_ARGS = { 'x-message-ttl': 30_000, 'x-max-length': 500 };
const DLQ_ARGS = { 'x-message-ttl': 7 * 86_400_000, 'x-max-length': 1000 };

/** Declares our topology. Shared by the queue client and the tests so the arguments never drift. */
export async function declareTopology(ch) {
  await ch.assertExchange(assertOurs(NAMES.events), 'topic', { durable: true });
  await ch.assertQueue(assertOurs(NAMES.dlq), { durable: true, arguments: DLQ_ARGS });
  await ch.assertQueue(assertOurs(NAMES.jobs), { durable: true, arguments: JOBS_ARGS });
}

export function createQueue({
  url,
  log,
  connect = (u) => amqp.connect(u, { timeout: 10_000, heartbeat: 20 }),
  backoff = { min: 1000, max: 30_000 },
  statsTtlMs = 5000,
} = {}) {
  const enabled = Boolean(url);
  let state = enabled ? 'idle' : 'disabled'; // idle | connecting | connected | reconnecting | closed | disabled
  let conn = null;
  let chans = null; // { rpc, pub, work, stat }
  let connecting = null;
  let retryTimer = null;
  let delay = backoff.min;
  let closed = false;
  const pending = new Map(); // correlationId -> { resolve, reject, timer }
  let consumer = null; // { handler, prefetch, tag } wanted by the worker; re-established on every reconnect
  let statsCache = { at: 0, value: null };
  let corr = 0;

  const failPending = (err) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
      pending.delete(id);
    }
  };
  const lost = (why) => {
    if (closed || !conn) return;
    log?.warn?.('amqp connection lost', { why });
    conn = null;
    chans = null;
    state = 'reconnecting';
    if (consumer) consumer.tag = null;
    failPending(Object.assign(new Error('queue connection lost'), { code: 'LOST' }));
    schedule();
  };
  function schedule() {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      open().catch(() => {});
    }, delay);
    delay = Math.min(delay * 2, backoff.max);
  }

  async function startConsumer() {
    if (!consumer || !chans || consumer.tag) return;
    const { handler, prefetch } = consumer;
    const ch = chans.work;
    await ch.prefetch(prefetch);
    const { consumerTag } = await ch.consume(assertOurs(NAMES.jobs), async (msg) => {
      if (!msg) return; // cancelled by the broker
      let reply;
      let job;
      try {
        job = JSON.parse(msg.content.toString());
        reply = await handler(job, msg);
      } catch (e) {
        log?.error?.('tts job handler failed', { error: e.message });
        reply = { ok: false, error: 'worker_error' };
        await sendDlq({ job: job ?? null, reason: `handler error: ${e.message}` }).catch(() => {});
      }
      try {
        if (reply && msg.properties.replyTo) {
          ch.sendToQueue(msg.properties.replyTo, Buffer.from(JSON.stringify(reply)), { correlationId: msg.properties.correlationId });
        }
        ch.ack(msg);
      } catch (e) {
        log?.warn?.('could not ack/reply (channel closed?)', { error: e.message }); // broker redelivers
      }
    });
    consumer.tag = consumerTag;
  }

  async function open() {
    if (closed || !enabled) return;
    if (connecting) return connecting;
    state = state === 'reconnecting' ? 'reconnecting' : 'connecting';
    connecting = (async () => {
      try {
        const c = await connect(url);
        c.on('error', (e) => lost(`error: ${e.message}`));
        c.on('close', () => lost('closed'));
        const [rpc, pub, work, stat] = await Promise.all([c.createChannel(), c.createChannel(), c.createChannel(), c.createChannel()]);
        for (const ch of [rpc, pub, work, stat]) ch.on('error', (e) => log?.warn?.('amqp channel error', { error: e.message }));
        await declareTopology(pub);
        // direct reply-to: consume the pseudo-queue (no ack) on the SAME channel that publishes the RPC requests
        await rpc.consume(REPLY_TO, (msg) => {
          if (!msg) return;
          const p = pending.get(msg.properties.correlationId);
          if (!p) return; // late reply for a request that already timed out
          pending.delete(msg.properties.correlationId);
          clearTimeout(p.timer);
          try {
            p.resolve(JSON.parse(msg.content.toString()));
          } catch (e) {
            p.reject(e);
          }
        }, { noAck: true });
        conn = c;
        chans = { rpc, pub, work, stat };
        state = 'connected';
        delay = backoff.min;
        await startConsumer();
        log?.info?.('amqp connected');
      } catch (e) {
        log?.warn?.('amqp connect failed', { error: e.message });
        conn = null;
        chans = null;
        state = 'reconnecting';
        schedule();
        throw e;
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  }

  async function sendDlq(payload) {
    if (!chans) throw new Error('not connected');
    chans.pub.sendToQueue(assertOurs(NAMES.dlq), Buffer.from(JSON.stringify({ ...payload, at: new Date().toISOString() })), { persistent: true, contentType: 'application/json' });
  }

  return {
    enabled,
    get state() {
      return state;
    },
    /** Begin connecting (non-blocking). Failures are retried with backoff. */
    start() {
      if (!enabled || closed) return Promise.resolve(false);
      return open().then(() => true, () => false);
    },
    /** Resolves when connected; rejects after timeoutMs. Cloud Run can freeze idle instances, so callers wait briefly. */
    async ready(timeoutMs = 3000) {
      if (!enabled) throw new QueueDisabled();
      if (chans) return;
      if (!connecting && retryTimer) {
        clearTimeout(retryTimer); // do not sit out the backoff when a caller actually needs the connection
        retryTimer = null;
      }
      const attempt = open();
      attempt.catch(() => {}); // the race below may lose to the timeout; never leave this rejection unobserved
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('queue not connected'), { code: 'NOT_CONNECTED' })), timeoutMs);
      });
      try {
        await Promise.race([attempt, timeout]);
      } catch (e) {
        throw e.code === 'NOT_CONNECTED' ? e : Object.assign(new Error(`queue not connected: ${e.message}`), { code: 'NOT_CONNECTED' });
      } finally {
        clearTimeout(timer);
      }
      if (!chans) throw Object.assign(new Error('queue not connected'), { code: 'NOT_CONNECTED' });
    },
    /** RPC: publish a job and wait for the worker's reply (any instance's worker may answer). */
    async rpc(job, { timeoutMs = 25_000 } = {}) {
      await this.ready(Math.min(3000, timeoutMs));
      const correlationId = `${Date.now().toString(36)}-${(corr++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const ch = chans.rpc;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(correlationId);
          reject(new QueueTimeout(timeoutMs));
        }, timeoutMs);
        pending.set(correlationId, { resolve, reject, timer });
        try {
          ch.sendToQueue(assertOurs(NAMES.jobs), Buffer.from(JSON.stringify(job)), {
            persistent: false, contentType: 'application/json', correlationId, replyTo: REPLY_TO, messageId: correlationId,
          });
        } catch (e) {
          clearTimeout(timer);
          pending.delete(correlationId);
          reject(e);
        }
      });
    },
    /** Fire-and-forget domain event on the topic exchange. Never throws, never waits for a reconnect. */
    publishEvent(routingKey, payload) {
      if (!chans) return false;
      try {
        chans.pub.publish(assertOurs(NAMES.events), routingKey, Buffer.from(JSON.stringify({ ...payload, at: new Date().toISOString() })), { persistent: false, contentType: 'application/json' });
        return true;
      } catch (e) {
        log?.warn?.('publishEvent failed', { error: e.message });
        return false;
      }
    },
    sendToDlq: sendDlq,
    /**
     * Register the job handler. handler(job, rawMsg) returns the reply object (or null for none); the queue acks after it
     * returns. Consumption is (re)started on every reconnect. Returns { stop() } which cancels the consumer.
     */
    async consumeJobs(handler, { prefetch = 1 } = {}) {
      if (!enabled) throw new QueueDisabled();
      consumer = { handler, prefetch, tag: null };
      if (chans) await startConsumer();
      return {
        stop: async () => {
          const c = consumer;
          if (!c) return;
          consumer = null;
          if (c.tag && chans) await chans.work.cancel(c.tag).catch(() => {});
        },
        get active() {
          return Boolean(consumer?.tag);
        },
      };
    },
    /** { state, jobs_pending, consumers } for /api/health (cached a few seconds; never throws). */
    async stats() {
      if (!enabled) return { state: 'disabled' };
      const base = { state };
      if (!chans) return base;
      const now = Date.now();
      if (statsCache.value && now - statsCache.at < statsTtlMs) return { ...base, ...statsCache.value };
      try {
        const q = await chans.stat.checkQueue(assertOurs(NAMES.jobs));
        const d = await chans.stat.checkQueue(assertOurs(NAMES.dlq));
        statsCache = { at: now, value: { jobs_pending: q.messageCount, consumers: q.consumerCount, dlq_messages: d.messageCount } };
        return { ...base, ...statsCache.value };
      } catch (e) {
        // a failed passive check closes that channel; get a fresh one next time
        try {
          if (conn) chans.stat = await conn.createChannel();
        } catch {
          /* connection is going away; the close handler reconnects */
        }
        return { ...base, error: e.message };
      }
    },
    async close() {
      closed = true;
      state = 'closed';
      clearTimeout(retryTimer);
      failPending(Object.assign(new Error('queue closed'), { code: 'CLOSED' }));
      const c = conn;
      conn = null;
      chans = null;
      await c?.close().catch(() => {});
    },
  };
}
