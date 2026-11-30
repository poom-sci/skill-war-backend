// Convert digits, times and units in Thai text into words a Thai TTS voice reads naturally.
const DIGITS = ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'];
const PLACES = ['', 'สิบ', 'ร้อย', 'พัน', 'หมื่น', 'แสน'];

export function readDigits(str) {
  return [...str].filter((c) => c >= '0' && c <= '9').map((c) => DIGITS[+c]).join('');
}

export function readInt(n) {
  if (!Number.isSafeInteger(n) || n < 0) return readDigits(String(n));
  if (n === 0) return DIGITS[0];
  let out = '';
  if (n >= 1_000_000) {
    out = readInt(Math.floor(n / 1_000_000)) + 'ล้าน';
    n %= 1_000_000;
    if (n === 0) return out;
  }
  const s = String(n);
  for (let i = 0; i < s.length; i++) {
    const d = +s[i];
    const pos = s.length - 1 - i;
    if (d === 0) continue;
    if (pos === 1 && d === 1) out += 'สิบ';
    else if (pos === 1 && d === 2) out += 'ยี่สิบ';
    else if (pos === 0 && d === 1 && out) out += 'เอ็ด';
    else out += DIGITS[d] + PLACES[pos];
  }
  return out;
}

export function readNumber(str) {
  const [int, frac] = str.replace(/,/g, '').split('.');
  const head = int.length > 15 ? readDigits(int) : readInt(Number(int));
  return frac ? `${head}จุด${readDigits(frac)}` : head;
}

/** Thai spoken clock: 9:00 เก้าโมงเช้า, 13:30 บ่ายโมงครึ่ง, 19:00 หนึ่งทุ่ม, 02:00 ตีสอง */
export function readTime(h, m) {
  let base;
  if (h === 0) base = 'เที่ยงคืน';
  else if (h <= 5) base = 'ตี' + readInt(h);
  else if (h <= 11) base = readInt(h) + 'โมง' + (m === 0 ? 'เช้า' : '');
  else if (h === 12) base = 'เที่ยง' + (m === 0 ? 'วัน' : '');
  else if (h === 13) base = 'บ่ายโมง';
  else if (h <= 15) base = 'บ่าย' + readInt(h - 12) + 'โมง';
  else if (h <= 18) base = readInt(h - 12) + 'โมง' + (m === 0 ? 'เย็น' : '');
  else base = readInt(h - 18) + 'ทุ่ม';
  if (m === 30) return base + 'ครึ่ง';
  if (m > 0) return base + readInt(m) + 'นาที';
  return base;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compiled = new WeakMap();

function compile(rules) {
  if (compiled.has(rules)) return compiled.get(rules);
  const replace = (rules.replace || []).map(({ from, to }) => {
    const bound = /^[a-z]/i.test(from) ? '(?<![a-z])' : '';
    const tail = /[a-z]$/i.test(from) ? '(?![a-z])' : '';
    return [new RegExp(bound + escape(from) + tail, 'gi'), to];
  });
  const alts = [...(rules.digit_by_digit || [])].sort((a, b) => b.length - a.length).map(escape);
  if (rules.phone_pattern) alts.unshift(rules.phone_pattern);
  const digitwise = alts.length ? new RegExp(`(?<![\\d.,])(?:${alts.join('|')})(?![\\d,:]|\\.\\d)`, 'g') : null;
  const c = { replace, digitwise };
  compiled.set(rules, c);
  return c;
}

// HH:MM (optionally followed by น.) or HH.MM น. ; a bare "12.50" stays a decimal number.
const TIME_COLON = /(?<![\d.])([01]?\d|2[0-3]):([0-5]\d)(?:\s*น\.)?(?!\d)/g;
const TIME_DOT = /(?<![\d.])([01]?\d|2[0-3])\.([0-5]\d)\s*น\./g;
const NUMBER = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;

export function toThaiSpeech(text, rules = {}) {
  if (typeof text !== 'string' || !text) return text;
  const c = compile(rules);
  let out = text;
  for (const [re, to] of c.replace) out = out.replace(re, to);
  if (c.digitwise) out = out.replace(c.digitwise, (m) => readDigits(m));
  out = out.replace(TIME_COLON, (_, h, m) => readTime(+h, +m));
  out = out.replace(TIME_DOT, (_, h, m) => readTime(+h, +m));
  out = out.replace(NUMBER, (m) => readNumber(m));
  return out;
}
