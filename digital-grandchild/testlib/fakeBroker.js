// A small in-memory stand-in for RabbitMQ, just enough of the amqplib API that src/services/queue.js uses:
// queues with prefetch + ack + round-robin consumers, direct reply-to, topic publishing (recorded), dropped connections.
// It records every name touched so tests can assert that only skillwar.* is ever used.
export function createFakeBroker() {
  const queues = new Map(); // name -> { args, messages: [], consumers: [] }
  const touched = new Set();
  const events = []; // { exchange, routingKey, payload }
  const sent = []; // every message sent to a named queue (not replies): { queue, payload }
  const conns = new Set();
  let nextChan = 1;
  let nextTag = 1;
  let failConnects = 0;
  let connectCount = 0;

  const touch = (name) => touched.add(name);
  const q = (name) => {
    if (!queues.has(name)) queues.set(name, { args: {}, messages: [], consumers: [] });
    return queues.get(name);
  };
  function dispatch(name) {
    const queue = queues.get(name);
    if (!queue) return;
    setImmediate(() => {
      let progressed = true;
      while (progressed && queue.messages.length) {
        progressed = false;
        for (const c of queue.consumers) {
          if (!queue.messages.length) break;
          if (c.prefetch && c.unacked.size >= c.prefetch) continue;
          const m = queue.messages.shift();
          const msg = { content: m.content, properties: { ...m.properties }, fields: { routingKey: name } };
          if (!c.noAck) c.unacked.set(msg, m);
          progressed = true;
          Promise.resolve().then(() => c.cb(msg));
        }
      }
    });
  }
  function makeChannel(conn) {
    const id = nextChan++;
    const listeners = {};
    const ch = {
      id,
      prefetchCount: 0,
      replyConsumer: null,
      on(ev, fn) {
        (listeners[ev] ||= []).push(fn);
      },
      async assertExchange(name) {
        touch(name);
      },
      async assertQueue(name, opts = {}) {
        touch(name);
        q(name).args = opts.arguments || {};
        return { queue: name };
      },
      async checkQueue(name) {
        touch(name);
        const queue = queues.get(name);
        if (!queue) throw new Error(`NOT_FOUND ${name}`);
        return { queue: name, messageCount: queue.messages.length, consumerCount: queue.consumers.length };
      },
      async prefetch(n) {
        ch.prefetchCount = n;
      },
      async consume(name, cb, opts = {}) {
        const consumerTag = `ctag-${nextTag++}`;
        if (name === 'amq.rabbitmq.reply-to') {
          ch.replyConsumer = cb;
          return { consumerTag };
        }
        touch(name);
        const queue = q(name);
        queue.consumers.push({ tag: consumerTag, ch, cb, noAck: Boolean(opts.noAck), prefetch: ch.prefetchCount, unacked: new Map() });
        dispatch(name);
        return { consumerTag };
      },
      async cancel(tag) {
        for (const [name, queue] of queues) {
          const i = queue.consumers.findIndex((c) => c.tag === tag);
          if (i >= 0) {
            // unacked messages stay unacked until the channel closes, like the real broker
            queue.consumers.splice(i, 1);
            dispatch(name);
          }
        }
      },
      sendToQueue(name, content, properties = {}) {
        if (properties.replyTo === 'amq.rabbitmq.reply-to') properties = { ...properties, replyTo: `amq.rabbitmq.reply-to.${id}` };
        if (name.startsWith('amq.rabbitmq.reply-to.')) {
          const target = [...conns].flatMap((c) => c.channels).find((c) => `amq.rabbitmq.reply-to.${c.id}` === name);
          if (target?.replyConsumer) setImmediate(() => target.replyConsumer({ content, properties }));
          return true;
        }
        touch(name);
        sent.push({ queue: name, payload: JSON.parse(content.toString()), size: content.length });
        const queue = queues.get(name);
        if (!queue) return true; // default exchange to a missing queue: dropped
        queue.messages.push({ content, properties });
        dispatch(name);
        return true;
      },
      publish(exchange, routingKey, content) {
        touch(exchange);
        events.push({ exchange, routingKey, payload: JSON.parse(content.toString()) });
        return true;
      },
      ack(msg) {
        for (const [name, queue] of queues) {
          for (const c of queue.consumers) {
            if (c.unacked.delete(msg)) dispatch(name);
          }
        }
      },
    };
    ch.emit = (ev, ...a) => (listeners[ev] || []).forEach((fn) => fn(...a));
    return ch;
  }
  async function connect() {
    connectCount += 1;
    if (failConnects > 0) {
      failConnects -= 1;
      throw new Error('ECONNREFUSED (fake)');
    }
    const listeners = {};
    const conn = {
      channels: [],
      on(ev, fn) {
        (listeners[ev] ||= []).push(fn);
      },
      async createChannel() {
        const ch = makeChannel(conn);
        conn.channels.push(ch);
        return ch;
      },
      async close() {
        conns.delete(conn);
        drop(conn, false);
      },
      emit: (ev, ...a) => (listeners[ev] || []).forEach((fn) => fn(...a)),
    };
    conns.add(conn);
    return conn;
  }
  function drop(conn, notify = true) {
    for (const [name, queue] of queues) {
      const gone = queue.consumers.filter((c) => conn.channels.includes(c.ch));
      for (const c of gone) {
        queue.messages.unshift(...[...c.unacked.values()]); // unacked messages are requeued
        queue.consumers.splice(queue.consumers.indexOf(c), 1);
      }
      dispatch(name);
    }
    if (notify) conn.emit('close');
  }
  return {
    connect,
    queues,
    touched,
    events,
    sent,
    get connectCount() {
      return connectCount;
    },
    failNextConnects(n) {
      failConnects = n;
    },
    /** simulate the network dropping every open connection */
    dropAll() {
      for (const c of [...conns]) {
        conns.delete(c);
        drop(c);
      }
    },
    messagesIn: (name) => (queues.get(name)?.messages ?? []).map((m) => JSON.parse(m.content.toString())),
    consumersOn: (name) => queues.get(name)?.consumers.length ?? 0,
  };
}
