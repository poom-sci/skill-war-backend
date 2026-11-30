// POST /api/games/riddle/start   { exclude?: string[] }                -> { id, question, max_tries, speech }
// POST /api/games/riddle/answer  { id, answer, attempt }               -> { correct, done, speech, hint?, tries_left?, answer? }
// ต่อเข้า app.js: mountGameRoutes(app, { requireUser, games, onExchange })
// onExchange(req, { you, bot }) ไม่บังคับ ใช้บันทึกลงประวัติ
import { UserError } from '../lib/util.js';

export function mountGameRoutes(app, { requireUser, games, onExchange }) {
  const text = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');

  app.post('/api/games/riddle/start', requireUser, async (req, res) => {
    const exclude = Array.isArray(req.body?.exclude) ? req.body.exclude.slice(0, 50).map(String) : [];
    const r = games.start(exclude);
    if (onExchange) await onExchange(req, { you: 'ขอเล่นเกมทายปริศนา', bot: r.speech });
    res.json(r);
  });

  app.post('/api/games/riddle/answer', requireUser, async (req, res) => {
    const answer = text(req.body?.answer).trim();
    if (!answer) throw new UserError(400, 'พูดหรือพิมพ์คำตอบก่อนนะคะ');
    const r = games.answer(text(req.body?.id), answer, req.body?.attempt);
    if (!r) throw new UserError(404, 'ไม่พบข้อนี้แล้วค่ะ ลองเริ่มข้อใหม่นะคะ');
    if (onExchange) await onExchange(req, { you: answer, bot: r.speech });
    res.json(r);
  });
}
