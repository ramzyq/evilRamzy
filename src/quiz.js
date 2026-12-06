/**
 * Quiz battles: "!quiz <topic>" posts multiple-choice questions one at a
 * time; the first person to answer correctly gets a point. One quiz per
 * group at a time. Points go on a weekly leaderboard ("!leaderboard").
 *
 * All the questions of a round come from one Gemini request.
 */
import { logger } from './logger.js';

export const DEFAULT_QUESTIONS = 5;
export const MAX_QUESTIONS = 10;
export const QUESTION_MS = 45_000;
const LETTERS = ['A', 'B', 'C', 'D'];

export const QUIZ_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          options: { type: 'array', items: { type: 'string' } },
          answer: { type: 'integer', description: 'index (0-3) of the correct option' },
          why: { type: 'string', description: 'one short line explaining the answer' },
        },
        required: ['question', 'options', 'answer'],
      },
    },
  },
  required: ['questions'],
};

/** "!quiz 7 dns", "!quiz dns", "!quiz" -> { count, topic }. */
export function parseQuizArgs(args) {
  const words = String(args ?? '').trim().split(/\s+/).filter(Boolean);
  let count = DEFAULT_QUESTIONS;
  if (words.length && /^\d+$/.test(words[0])) count = Number(words.shift());
  count = Math.min(MAX_QUESTIONS, Math.max(1, count));
  return { count, topic: words.join(' ') };
}

export function quizPrompt(topic, count) {
  return `write ${count} multiple-choice quiz questions for ghanaian university students in a whatsapp group.
topic: ${topic || 'a fun mix: general knowledge, ghana (history, culture, music, football, places), science and tech'}

rules:
- each question has exactly 4 options and exactly one correct answer. answer = index 0-3 of the correct option.
- facts must be correct and not up for debate. if unsure of a fact, use a different question.
- no trick or ambiguous questions: someone who knows the topic must find exactly one option clearly right. the "why" must agree with the answer.
- short questions and options (they're read on a phone). no "all of the above" / "none of the above".
- mix easy, medium and hard. vary which option is correct.
- why = one short line explaining the answer.`;
}

/** Clean the model's questions; drop anything malformed. */
export function validQuestions(raw) {
  return (raw?.questions ?? [])
    .map((q) => ({
      question: String(q?.question ?? '').trim(),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => String(o).trim().replace(/^[A-Da-d][).:]\s+/, '')),
      answer: Number(q?.answer),
      why: String(q?.why ?? '').trim(),
    }))
    .filter((q) => q.question && q.options.length === 4 && q.options.every(Boolean) && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4);
}

/** The text posted for question `i` of `total`. */
export function questionText(q, i, total) {
  return [`*question ${i + 1}/${total}*`, q.question, '', ...q.options.map((o, k) => `${LETTERS[k]}. ${o}`), '', '_reply with the letter_'].join('\n');
}

/**
 * Which option a message picks: "b", "B.", "(c)", "d)" or the option's own
 * text. Returns 0-3, or null when the message isn't an answer.
 */
export function answerIndex(text, options) {
  const t = String(text ?? '').trim();
  const letter = t.match(/^\(?([a-dA-D])[).]?$/);
  if (letter) return LETTERS.indexOf(letter[1].toUpperCase());
  const squash = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const k = options.findIndex((o) => squash(o) && squash(o) === squash(t));
  return k >= 0 ? k : null;
}

/**
 * One group's running quiz. `send(text, opts)` posts to the group;
 * `award(personKey, name)` records a point and returns the new total.
 */
export function createQuiz({ questions, topic, send, award, onEnd, questionMs = QUESTION_MS }) {
  let index = -1;
  let tried = new Set();
  let timer = null;
  let over = false;
  const results = []; // per question: winner name or null

  async function next() {
    clearTimeout(timer);
    index += 1;
    tried = new Set();
    if (index >= questions.length) return finish();
    await send(questionText(questions[index], index, questions.length));
    timer = setTimeout(() => void timeUp(), questionMs);
    timer.unref?.();
  }

  async function timeUp() {
    if (over) return;
    const q = questions[index];
    results.push(null);
    await send(`time up ⏰ it was *${LETTERS[q.answer]}. ${q.options[q.answer]}*${q.why ? `\n${q.why}` : ''}`);
    setTimeout(() => void next(), 2500).unref?.();
  }

  async function finish() {
    if (over) return;
    over = true;
    clearTimeout(timer);
    const won = results.filter(Boolean);
    const tally = {};
    for (const name of won) tally[name] = (tally[name] ?? 0) + 1;
    const ranking = Object.entries(tally).sort((a, b) => b[1] - a[1]);
    const lines = ranking.length
      ? ranking.map(([name, n], i) => `${['🥇', '🥈', '🥉'][i] ?? '•'} ${name}: ${n}`)
      : ['nobody got any. tough crowd'];
    await send([`*quiz over${topic ? `: ${topic}` : ''}*`, ...lines, '', '_!leaderboard for this week_'].join('\n'));
    onEnd?.();
  }

  return {
    start: () => next(),
    get over() {
      return over;
    },
    /**
     * Someone sent a message during the quiz. Returns 'correct' | 'wrong' |
     * 'already' (this person already tried) | null (not an answer).
     */
    async answer({ text, personKey, name, msg }) {
      if (over || index < 0 || index >= questions.length) return null;
      const q = questions[index];
      const pick = answerIndex(text, q.options);
      if (pick === null) return null;
      if (tried.has(personKey)) return 'already';
      tried.add(personKey);
      if (pick !== q.answer) return 'wrong';
      clearTimeout(timer);
      results.push(name);
      const total = award(personKey, name);
      const done = index; // guard against a second correct answer racing in
      index = questions.length + done; // closes this question to further answers
      await send(`✅ ${name} got it: *${LETTERS[q.answer]}. ${q.options[q.answer]}* (${total} this week)${q.why ? `\n${q.why}` : ''}`, { quoted: msg });
      index = done;
      setTimeout(() => void next(), 2500).unref?.();
      return 'correct';
    },
    async stop() {
      if (over) return;
      logger.info({ topic }, 'quiz stopped early');
      await finish();
    },
  };
}
