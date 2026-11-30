import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
const config = loadConfig();
const log = createLogger({ level: config.log.level, name: 'server' });
try {
  const { app, store, queue, worker } = createApp({ config, log });
  await store.migrate?.(); // creates tables on first start (Postgres only)
  if (queue.enabled) queue.start().then(() => worker.start()); // never blocks startup: the app also works without the broker
  log.info('store ready', { store: config.database.url ? 'postgres' : 'memory' });
  const server = app.listen(config.server.port, () => log.info('listening', { port: config.server.port }));
  const stop = () => server.close(() => Promise.allSettled([worker.stop(), queue.close(), store.close()]).finally(() => process.exit(0)));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} catch (e) {
  log.error('startup failed', { error: e.message });
  process.exit(1);
}
