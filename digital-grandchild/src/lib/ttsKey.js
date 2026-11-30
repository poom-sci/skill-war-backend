import { createHash } from 'node:crypto';
/** Cache key for a synthesized sentence: same voice + same text = same audio, so repeats skip the queue. */
export const ttsKey = (voiceId, text) => createHash('sha256').update(`${voiceId}\n${String(text).trim()}`).digest('hex');
