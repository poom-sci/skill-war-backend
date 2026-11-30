// JSON-lines logger. request_id is attached automatically inside a request (AsyncLocalStorage).
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestContext = new AsyncLocalStorage();
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ level = 'info', name = 'app', out = process.stdout } = {}) {
  const min = LEVELS[String(level).toLowerCase()] ?? LEVELS.info;
  const write = (lvl, message, fields) => {
    if (LEVELS[lvl] < min) return;
    const rid = requestContext.getStore()?.requestId;
    const line = { time: new Date().toISOString(), level: lvl.toUpperCase(), logger: name, message };
    if (rid) line.request_id = rid;
    out.write(JSON.stringify({ ...line, ...fields }) + '\n');
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (childName) => createLogger({ level, name: childName, out }),
  };
}
