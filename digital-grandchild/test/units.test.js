import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { readInt, readTime, toThaiSpeech } from '../src/lib/thaiNumbers.js';
import { extractJson } from '../src/lib/util.js';
import { pick, validate } from '../src/lib/validate.js';
import { classify, saferWindow } from '../src/services/environment.js';
import { emergencyMatch, matchFlags } from '../src/pipeline/steps.js';

const config = loadConfig({});

test('emergencyCheck matches spec phrases including the demo sentence', () => {
  const r = config.rules.emergency;
  for (const s of ['เจ็บหน้าอก หายใจไม่ค่อยออก', 'หายใจไม่ออก', 'ยายล้มในห้องน้ำ', 'ลุกไม่ได้เลย', 'ปากเบี้ยว พูดไม่ชัด', 'แขนขาอ่อนแรง', 'เลือดออกมาก']) {
    assert.ok(emergencyMatch(r, s), s);
  }
});

test('emergencyCheck ignores normal talk and excluded phrases', () => {
  const r = config.rules.emergency;
  for (const s of ['กินยาแล้วจ้ะ', 'เมื่อคืนนอนไม่หลับ เวียนหัวนิดหน่อย', 'ข่าวบริษัทล้มละลาย', 'ล้มเลิกไม่ไปตลาดแล้ว']) {
    assert.equal(emergencyMatch(r, s), null, s);
  }
});

test('flags: medicine dose questions and being lost are detected before the LLM', () => {
  const r = config.rules.flags;
  const ids = (s) => matchFlags(r, s).map((f) => f.id);
  assert.deepEqual(ids('ปวดหัว กินยาความดันเพิ่มอีกเม็ดได้ไหม'), ['medicine_dose_question']);
  assert.deepEqual(ids('หยุดกินยาเบาหวานได้ไหม'), ['medicine_dose_question']);
  assert.deepEqual(ids('จำไม่ได้ว่าตอนนี้อยู่ที่ไหน กลับบ้านไม่ถูก'), ['lost_or_confused']);
  assert.deepEqual(ids('กินยาความดันแล้วจ้ะ'), []);
  assert.deepEqual(ids('วันนี้ทำแกงส้มกินเอง'), []);
});

test('validate rejects wrong emergency numbers and non-Thai scripts', () => {
  const schema = config.schemas.elder_response;
  const ok = { elder_speech: 'โทรหนึ่งหกหกเก้านะครับ หรือหนึ่งเก้าหนึ่ง', family_summary: 'x', risk_level: 'normal', topics: [], suggested_action: '', medication_taken: null };
  assert.deepEqual(validate(schema, ok), []);
  assert.ok(validate(schema, { ...ok, elder_speech: 'โทรหาหนึ่งเก้าได้เลยครับ' }).length);
  assert.ok(validate(schema, { ...ok, elder_speech: 'ให้挂สายก่อนครับ' }).length);
});

test('validate accepts a good elder reply and rejects bad ones', () => {
  const schema = config.schemas.elder_response;
  const good = { elder_speech: 'ดีค่ะยาย', family_summary: 'ยายสบายดี', risk_level: 'normal', topics: [], suggested_action: '', medication_taken: null };
  assert.deepEqual(validate(schema, good), []);
  assert.ok(validate(schema, { ...good, risk_level: 'high' }).length);
  assert.ok(validate(schema, { ...good, elder_speech: 'ก'.repeat(301) }).length);
  assert.ok(validate(schema, { ...good, medication_taken: 'yes' }).length);
  const { topics, ...missing } = good;
  assert.ok(validate(schema, missing).length);
  assert.deepEqual(Object.keys(pick(schema, { ...good, extra: 1 })).sort(), Object.keys(good).sort());
});

test('validate family reply reminder format', () => {
  const schema = config.schemas.family_response;
  const base = { elder_speech: 'หลานฝากบอกค่ะ', intent: 'reminder' };
  assert.deepEqual(validate(schema, { ...base, sets_medication_reminder: { name: 'ยาความดัน', time: '08:00' } }), []);
  assert.deepEqual(validate(schema, { ...base, sets_medication_reminder: null }), []);
  assert.ok(validate(schema, { ...base, sets_medication_reminder: { name: 'ยา', time: '8 โมง' } }).length);
});

test('extractJson handles fences and surrounding text', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('นี่คือคำตอบ {"a":2} ค่ะ'), { a: 2 });
  assert.throws(() => extractJson('ไม่มี JSON'));
});

test('Thai number reading', () => {
  assert.equal(readInt(1), 'หนึ่ง');
  assert.equal(readInt(11), 'สิบเอ็ด');
  assert.equal(readInt(21), 'ยี่สิบเอ็ด');
  assert.equal(readInt(101), 'หนึ่งร้อยเอ็ด');
  assert.equal(readInt(1669), 'หนึ่งพันหกร้อยหกสิบเก้า');
  assert.equal(readInt(2_500_000), 'สองล้านห้าแสน');
});

test('Thai clock times', () => {
  assert.equal(readTime(9, 0), 'เก้าโมงเช้า');
  assert.equal(readTime(12, 0), 'เที่ยงวัน');
  assert.equal(readTime(13, 30), 'บ่ายโมงครึ่ง');
  assert.equal(readTime(15, 0), 'บ่ายสามโมง');
  assert.equal(readTime(17, 0), 'ห้าโมงเย็น');
  assert.equal(readTime(19, 0), 'หนึ่งทุ่ม');
  assert.equal(readTime(2, 0), 'ตีสอง');
  assert.equal(readTime(0, 0), 'เที่ยงคืน');
});

test('toThaiSpeech converts text for TTS', () => {
  const t = config.rules.tts;
  assert.equal(toThaiSpeech('ค่าฝุ่น 37.5', t), 'ค่าฝุ่น สามสิบเจ็ดจุดห้า');
  assert.equal(toThaiSpeech('กินยา 9:00 นะคะ', t), 'กินยา เก้าโมงเช้า นะคะ');
  assert.equal(toThaiSpeech('ตอน 09.00 น. ค่ะ', t), 'ตอน เก้าโมงเช้า ค่ะ');
  assert.equal(toThaiSpeech('โทร 1669 ค่ะ', t), 'โทร หนึ่งหกหกเก้า ค่ะ');
  assert.equal(toThaiSpeech('แจ้ง 191.', t), 'แจ้ง หนึ่งเก้าหนึ่ง.');
  assert.equal(toThaiSpeech('ร้อนรู้สึกเหมือน 35°C', t), 'ร้อนรู้สึกเหมือน สามสิบห้าองศา');
  assert.equal(toThaiSpeech('PM2.5 อยู่ที่ 40 µg/m³', t), 'พีเอ็มสองจุดห้า อยู่ที่ สี่สิบ ไมโครกรัมต่อลูกบาศก์เมตร');
  assert.equal(toThaiSpeech('ห่าง 1.2 กม.', t), 'ห่าง หนึ่งจุดสอง กิโลเมตร');
  assert.equal(toThaiSpeech('ราคา 1,200 บาท', t), 'ราคา หนึ่งพันสองร้อย บาท');
});

test('classify uses Thai PM2.5 and heat bands', () => {
  const env = config.rules.environment;
  assert.equal(classify(env.pm25.bands, 15).label, 'ดีมาก');
  assert.equal(classify(env.pm25.bands, 37.5).label, 'ปานกลาง');
  assert.equal(classify(env.pm25.bands, 80).label, 'มีผลต่อสุขภาพ');
  assert.equal(classify(env.heat.bands, 26.9).label, 'ปกติ');
  assert.equal(classify(env.heat.bands, 32.5).label, 'เฝ้าระวัง');
  assert.equal(classify(env.heat.bands, 41).label, 'เตือนภัย');
  assert.equal(classify(env.heat.bands, 52).label, 'อันตรายมาก');
  assert.equal(classify(env.heat.bands, null), null);
});

test('saferWindow picks the coolest remaining window', () => {
  const env = config.rules.environment;
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, feels_like: h >= 10 && h <= 16 ? 40 : 30, pm25: 20 }));
  assert.deepEqual(saferWindow(hours, env, 9), { from: '17:00', to: '19:00', max_feels_like: 30, max_pm25: 20 });
  assert.equal(saferWindow(hours, env, 20), null);
});
