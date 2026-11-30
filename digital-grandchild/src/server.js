import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';

const config = loadConfig();
const log = createLogger({ level: config.log.level, name: 'server' });

try {
  const { app } = createApp({ config, log });
  app.listen(config.server.port, () => log.info('listening', { port: config.server.port }));
} catch (e) {
  log.error('startup failed', { error: e.message });
  process.exit(1);
}
