// เกมทายปริศนา "อะไรเอ่ย" แบบไม่เก็บสถานะ: client ส่ง id ของข้อกับจำนวนครั้งที่ตอบมาเอง
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const POLITE = /(ค่ะ|คะ|ครับ|จ้ะ|จ้า|จ๊ะ|นะ|น่ะ|มั้ง|หรือเปล่า|ใช่ไหม|ใช่มั้ย|ไหม|ล่ะ|เนี่ย|อะ|อ่ะ|คือ|เป็น|ตอบว่า|อะไรเอ่ย|ยาย|หนู|เดา|ว่า)/g;
export const MAX_TRIES = 3;

export function normalize(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\s.,!?'"()\-–—…ๆ]/g, '')
    .replace(POLITE, '');
}

export function loadRiddles(root) {
  const list = JSON.parse(readFileSync(resolve(root, 'data/riddles.json'), 'utf8'));
  for (const r of list) {
    if (!r.id || !r.q || !Array.isArray(r.a) || !r.a.length) throw new Error(`bad riddle ${JSON.stringify(r)}`);
  }
  return list;
}

export function createGames({ riddles, random = Math.random }) {
  const byId = new Map(riddles.map((r) => [r.id, r]));

  function start(exclude = []) {
    const skip = new Set(Array.isArray(exclude) ? exclude : []);
    const pool = riddles.filter((r) => !skip.has(r.id));
    const list = pool.length ? pool : riddles;
    const r = list[Math.floor(random() * list.length)];
    return {
      id: r.id,
      question: r.q,
      max_tries: MAX_TRIES,
      speech: `มาเล่นทายปริศนากันค่ะ ${r.q}`,
    };
  }

  function isCorrect(r, answer) {
    const got = normalize(answer);
    if (!got) return false;
    return r.a.some((a) => {
      const want = normalize(a);
      return got === want || got.includes(want);
    });
  }

  // attempt: ครั้งที่เท่าไร (เริ่มจาก 1)
  function answer(id, answerText, attempt = 1) {
    const r = byId.get(String(id));
    if (!r) return null;
    const n = Math.max(1, Math.min(MAX_TRIES, Number(attempt) || 1));
    const main = r.a[0];
    if (isCorrect(r, answerText)) {
      return { correct: true, done: true, answer: main, speech: `เก่งมากเลยค่ะ ถูกต้อง คำตอบคือ${main} เล่นข้อต่อไปไหมคะ` };
    }
    if (n >= MAX_TRIES) {
      return { correct: false, done: true, answer: main, speech: `ไม่เป็นไรนะคะ เฉลยคือ${main}ค่ะ ข้อนี้ยากจริงๆ ลองข้อต่อไปกันไหมคะ` };
    }
    const left = MAX_TRIES - n;
    const hint = n === 1 ? `ใบ้ให้นะคะ ${r.hint}` : `อีกนิดเดียวค่ะ ${r.hint}`;
    return { correct: false, done: false, hint: r.hint, tries_left: left, speech: `ยังไม่ใช่ค่ะ ${hint} ลองตอบอีก${left === 1 ? 'ครั้งสุดท้าย' : `ได้อีก ${left} ครั้ง`}นะคะ` };
  }

  return { start, answer, count: () => riddles.length };
}
