// `npm run check-config`: validate config/ without starting the server.
import { checkConfig, loadConfig } from './config.js';
import { createLlm } from './services/llm.js';
import { stepNames } from './pipeline/engine.js';

const config = loadConfig();
const problems = checkConfig(config, stepNames);
const llm = createLlm(config.llm);
if (!llm.ready) console.log(`warning: ${llm.problem}`);
if (problems.length) {
  console.error(`config has ${problems.length} problem(s):\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('config ok');
