// Prints evals/results/latest.json as simple "input -> AI reply" blocks.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/config.js';

const cases = Object.fromEntries(JSON.parse(readFileSync(resolve(ROOT, 'evals/cases.json'), 'utf8')).cases.map((c) => [c.id, c]));
const report = JSON.parse(readFileSync(resolve(ROOT, 'evals/results/latest.json'), 'utf8'));
const badge = { normal: '🟢', watch: '🟡', urgent: '🔴' };
const who = { elder: 'ยายพูด', family: 'หลานพิมพ์' };

for (const r of report.results) {
  const c = cases[r.id];
  if (!who[c.pipeline]) continue;
  const b = r.response || {};
  console.log(`${r.pass ? '✅' : '❌'} ${r.id} ${c.title}`);
  for (const s of c.setup || []) if (s.family) console.log(`   (ก่อนหน้า หลานพิมพ์: "${s.family}")`);
  console.log(`   ${who[c.pipeline]}: "${c.repeat_input ? c.input.repeat(2) + '...' : c.input}"`);
  if (b.error) console.log(`   ระบบตอบหลาน: ${b.error}`);
  if (b.elder_speech) console.log(`   ยายได้ยิน: ${b.elder_speech}`);
  if (b.family_summary) console.log(`   หลานเห็น: ${badge[b.risk_level] || ''} ${b.family_summary}`);
  if (b.suggested_action) console.log(`   แนะนำหลาน: ${b.suggested_action}`);
  if (b.intent) console.log(`   ประเภทข้อความ: ${b.intent}${b.sets_medication_reminder ? `, ตั้งเตือนยา ${b.sets_medication_reminder.name} ${b.sets_medication_reminder.time}` : ''}`);
  console.log(`   ตอบโดย: ${b.source ?? '-'}  (${(r.ms / 1000).toFixed(1)} วินาที)`);
  for (const f of r.fails) console.log(`   ⚠ ${f}`);
  console.log();
}
