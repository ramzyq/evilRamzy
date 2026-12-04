/**
 * Ask Gemini for structured study material, then turn it into a common
 * document shape ({ title, subtitle, sections: [{ heading, blocks }] }) that
 * every renderer (pdf / docx / pptx) understands.
 *
 * Each kind has its own strict schema with the important fields REQUIRED
 * (a quiz question must have options, a correct option and an explanation).
 * The answer key is built here from the questions, so it can never drift
 * out of sync, and the result is validated before anything is rendered.
 */
import { callWithFallback, generationConfigFor, reasonFor, safetySettings } from '../brain.js';
import { logger } from '../logger.js';
import { store } from '../store.js';

const GENERATE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 14_000;
const LETTERS = 'ABCDEFGHIJ';

/** Block types the renderers understand. */
export const BLOCK_TYPES = ['paragraph', 'bullets', 'question', 'answer', 'flashcard', 'definition', 'code'];

const S = { type: 'STRING' };
const STRINGS = { type: 'ARRAY', items: S };
const INT = { type: 'INTEGER' };
const obj = (properties, required) => ({ type: 'OBJECT', properties, required });
const list = (items) => ({ type: 'ARRAY', items });

export const SCHEMAS = {
  quiz: obj({
    title: S,
    subtitle: S,
    questions: list(obj(
      { question: S, options: STRINGS, correct_option: { type: 'INTEGER', description: '1-based position of the correct option' }, explanation: S },
      ['question', 'options', 'correct_option', 'explanation'],
    )),
  }, ['title', 'questions']),

  exam: obj({
    title: S,
    instructions: S,
    questions: list(obj(
      { question: S, marks: INT, model_answer: S, marking_points: STRINGS },
      ['question', 'marks', 'model_answer'],
    )),
  }, ['title', 'questions']),

  flashcards: obj({
    title: S,
    cards: list(obj({ front: S, back: S }, ['front', 'back'])),
  }, ['title', 'cards']),

  slides: obj({
    title: S,
    subtitle: S,
    slides: list(obj({ title: S, bullets: STRINGS, speaker_notes: S }, ['title', 'bullets'])),
  }, ['title', 'slides']),

  // Notes and anything else: flexible sections of typed blocks.
  document: obj({
    title: S,
    subtitle: S,
    sections: list(obj({
      heading: S,
      blocks: list(obj({
        type: { type: 'STRING', enum: ['paragraph', 'bullets', 'definition', 'code', 'question', 'answer'] },
        text: S,
        items: STRINGS,
        term: S,
        options: STRINGS,
        number: INT,
        explanation: S,
      }, ['type'])),
    }, ['heading', 'blocks'])),
  }, ['title', 'sections']),
};

const DEFAULT_COUNT = { quiz: 10, exam: 6, flashcards: 20, slides: 10 };
const schemaFor = (kind) => SCHEMAS[kind] ?? SCHEMAS.document;

/**
 * Output budget sized to the request. Generous for real content, but small
 * enough that a model stuck repeating itself stops fast.
 */
export function tokenBudget(kind, count) {
  const n = count ?? DEFAULT_COUNT[kind] ?? 10;
  const per = { quiz: 260, exam: 700, flashcards: 110, slides: 260 }[kind];
  return Math.min(MAX_OUTPUT_TOKENS, per ? 1200 + n * per : 7000);
}

function kindInstructions(kind, count) {
  const n = count ?? DEFAULT_COUNT[kind];
  switch (kind) {
    case 'quiz':
      return [
        `make a quiz of exactly ${n} questions.`,
        'mostly multiple choice with 4 options; a few true/false with options ["True", "False"].',
        'every question MUST have its options (just the option text, no "A." prefixes), correct_option = the 1-based number of the right option, and an explanation of one or two sentences on why it is right.',
        'keep each question short and clear (one or two sentences) and options short.',
        'test understanding, not just recall; vary difficulty; make wrong options plausible; only one option is correct.',
      ].join('\n');
    case 'exam':
      return [
        `make an exam paper of ${n} questions, like a university past question paper.`,
        'instructions: one or two lines (time allowed, how many questions to answer).',
        'each question: the question (may have parts a, b, c), marks, a full model_answer that would earn full marks, and marking_points (what the examiner looks for).',
      ].join('\n');
    case 'flashcards':
      return [
        `make exactly ${n} flashcards.`,
        'front: a short question, term or prompt. back: a concise, complete answer (1-3 sentences). one idea per card; cover the most important, testable points.',
      ].join('\n');
    case 'slides':
      return [
        `make a slide deck of about ${n} slides (title and subtitle are the cover slide).`,
        'each slide: title, 3-6 short bullets (max ~12 words each), speaker_notes = 1-3 sentences the presenter would say.',
        'flow logically: introduction, main points, examples, and a final "Summary" or "Key takeaways" slide.',
      ].join('\n');
    case 'notes':
      return [
        'make clear, condensed study notes, one section per main topic.',
        'blocks: "paragraph" (text) for short explanations, "bullets" (items) for key points, "definition" (term + text) for key terms, "code" (text) for code or formulas.',
        'end with a section "Key takeaways" with one "bullets" block. accurate, complete but concise: notes a student would revise from.',
      ].join('\n');
    default:
      return [
        'make exactly what they asked for as a well-structured document, in sections with headings.',
        'blocks: "paragraph", "bullets", "definition", "code". for timetables or schedules, one section per day/week with "bullets" of time slots and tasks.',
        'if it needs questions, use "question" blocks (text, options) and put answers in a final section of "answer" blocks (number, text, explanation).',
      ].join('\n');
  }
}

export function generationPrompt({ kind, count, ask, format, hasSource }) {
  return [
    'you create study material for university students in ghana. be accurate; if the source is unclear or incomplete, stick to what it supports and standard knowledge of the subject.',
    hasSource
      ? 'base the content on the attached source material. cover its main ideas across the whole source, not just the first part.'
      : 'there is no source file: use your own knowledge of the topic at university level.',
    `the result will be delivered as a ${String(format).toUpperCase()} file.`,
    kindInstructions(kind, count),
    'write in clear english (unless the request asks for another language). plain text in every field: no markdown symbols like ** or #.',
    `the request: "${ask}"`,
  ].join('\n\n');
}

// --- Turning model output into the common document shape ----------------------

const str = (v) => (typeof v === 'string' ? v.replace(/\*\*(.+?)\*\*/g, '$1').trim() : '');
const strs = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

/** Strip any "A." / "a)" prefix the model added despite instructions. */
const bareOption = (o) => str(o).replace(/^[A-Ja-j][.)]\s+/, '');

function fromQuiz(raw, want) {
  const valid = (Array.isArray(raw.questions) ? raw.questions : [])
    .map((q) => ({
      // Fix the model's occasional "True or Field:" style slips.
      question: str(q?.question).replace(/^true\s+or\s+f[a-z]*\s*[:?]/i, 'True or False:'),
      options: strs(q?.options).map(bareOption),
      correct: Number(q?.correct_option),
      explanation: str(q?.explanation),
    }))
    .filter((q) => q.question && q.options.length >= 2 && Number.isInteger(q.correct) && q.correct >= 1 && q.correct <= q.options.length);
  if (!valid.length || (want && valid.length < Math.ceil(want * 0.7))) return null;
  return {
    title: str(raw.title),
    subtitle: str(raw.subtitle) || `${valid.length} questions`,
    sections: [
      { heading: 'Questions', blocks: valid.map((q, i) => ({ type: 'question', number: i + 1, text: q.question, options: q.options })) },
      {
        heading: 'Answer key',
        blocks: valid.map((q, i) => ({
          type: 'answer', number: i + 1, text: `${LETTERS[q.correct - 1]}. ${q.options[q.correct - 1]}`, explanation: q.explanation,
        })),
      },
    ],
  };
}

function fromExam(raw, want) {
  const valid = (Array.isArray(raw.questions) ? raw.questions : [])
    .map((q) => ({ question: str(q?.question), marks: Number(q?.marks) || null, answer: str(q?.model_answer), points: strs(q?.marking_points) }))
    .filter((q) => q.question && q.answer);
  if (!valid.length || (want && valid.length < Math.ceil(want * 0.7))) return null;
  const total = valid.reduce((n, q) => n + (q.marks ?? 0), 0);
  return {
    title: str(raw.title),
    subtitle: total ? `${valid.length} questions · ${total} marks` : `${valid.length} questions`,
    sections: [
      ...(str(raw.instructions) ? [{ heading: 'Instructions', blocks: [{ type: 'paragraph', text: str(raw.instructions) }] }] : []),
      { heading: 'Questions', blocks: valid.map((q, i) => ({ type: 'question', number: i + 1, text: q.question, marks: q.marks, options: [] })) },
      {
        heading: 'Model answers',
        blocks: valid.map((q, i) => ({
          type: 'answer', number: i + 1, text: q.answer, explanation: q.points.length ? `Marking points: ${q.points.join('; ')}` : '',
        })),
      },
    ],
  };
}

function fromFlashcards(raw, want) {
  const cards = (Array.isArray(raw.cards) ? raw.cards : [])
    .map((c) => ({ front: str(c?.front), back: str(c?.back) }))
    .filter((c) => c.front && c.back);
  if (!cards.length || (want && cards.length < Math.ceil(want * 0.7))) return null;
  return {
    title: str(raw.title),
    subtitle: `${cards.length} flashcards`,
    sections: [{ heading: 'Flashcards', blocks: cards.map((c) => ({ type: 'flashcard', ...c })) }],
  };
}

function fromSlides(raw) {
  const slides = (Array.isArray(raw.slides) ? raw.slides : [])
    .map((s) => ({ title: str(s?.title), bullets: strs(s?.bullets), notes: str(s?.speaker_notes) }))
    .filter((s) => s.title && s.bullets.length);
  if (!slides.length) return null;
  return {
    title: str(raw.title),
    subtitle: str(raw.subtitle),
    sections: slides.map((s) => ({
      heading: s.title,
      blocks: [{ type: 'bullets', items: s.bullets }, ...(s.notes ? [{ type: 'paragraph', text: s.notes, notes: true }] : [])],
    })),
  };
}

function fromDocument(raw) {
  const sections = (Array.isArray(raw.sections) ? raw.sections : []).map((s) => ({ heading: str(s?.heading), blocks: Array.isArray(s?.blocks) ? s.blocks : [] }));
  return { title: str(raw.title), subtitle: str(raw.subtitle), sections };
}

/** Drop empty or malformed parts so renderers never trip over them. */
export function cleanDocument(doc) {
  const sections = (Array.isArray(doc?.sections) ? doc.sections : [])
    .map((s) => ({
      heading: str(s?.heading),
      blocks: (Array.isArray(s?.blocks) ? s.blocks : [])
        .filter((b) => b && BLOCK_TYPES.includes(b.type))
        .map((b) => ({
          ...b,
          text: str(b.text),
          items: strs(b.items),
          options: strs(b.options).map(bareOption),
          explanation: str(b.explanation),
          term: str(b.term),
          front: str(b.front),
          back: str(b.back),
        }))
        .filter((b) => b.text || b.items.length || b.front || b.term),
    }))
    .filter((s) => s.blocks.length);
  return { title: str(doc?.title) || 'Study material', subtitle: str(doc?.subtitle), sections };
}

/** Model JSON for a kind -> common document, or null if it's not usable. */
export function toDocument(kind, raw, count) {
  const want = count ?? DEFAULT_COUNT[kind] ?? null;
  const doc = {
    quiz: () => fromQuiz(raw, want),
    exam: () => fromExam(raw, want),
    flashcards: () => fromFlashcards(raw, want),
    slides: () => fromSlides(raw),
  }[kind]?.() ?? (SCHEMAS[kind] ? null : fromDocument(raw));
  if (!doc) return null;
  const clean = cleanDocument(doc);
  return clean.sections.length ? clean : null;
}

// --- Calling the model ----------------------------------------------------------

function callGenerator(request, sourceParts, temperature) {
  const prompt = generationPrompt({ ...request, hasSource: sourceParts.length > 0 });
  return callWithFallback(
    (model) => ({
      contents: [{ role: 'user', parts: [...sourceParts, { text: prompt }] }],
      generationConfig: {
        ...generationConfigFor(model),
        temperature,
        maxOutputTokens: tokenBudget(request.kind, request.count),
        responseMimeType: 'application/json',
        responseSchema: schemaFor(request.kind),
      },
      safetySettings: safetySettings(false),
    }),
    // Big jobs take a while: give them time and don't race the backup model
    // (which has a tiny free daily quota) unless the first one actually fails.
    { timeoutMs: GENERATE_TIMEOUT_MS, hedgeMs: GENERATE_TIMEOUT_MS * 2, slowIsFine: true },
  );
}

function interpret(request, { data, error }) {
  if (!data) return { ok: false, reason: reasonFor(error?.status) };
  store.recordTokens(data.usageMetadata?.totalTokenCount ?? 0);

  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') return { ok: false, reason: 'blocked' };
  const raw = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn({ finish: candidate?.finishReason, chars: raw.length }, 'generator returned invalid JSON');
    return { ok: false, reason: candidate?.finishReason === 'MAX_TOKENS' ? 'too_long' : 'bad_output' };
  }
  const doc = toDocument(request.kind, parsed, request.count);
  if (!doc) {
    logger.warn({ kind: request.kind }, 'generator output missing required parts');
    return { ok: false, reason: 'bad_output' };
  }
  return { ok: true, doc };
}

/**
 * Generate the document content. `sourceParts` are Gemini parts from
 * extractSource (or empty for topic-only requests).
 * Returns { ok: true, doc } or { ok: false, reason }.
 */
export async function generateDocument({ request, sourceParts = [], retryDelayMs = 4000 }) {
  // Someone is waiting on a file, so one retry is worth it:
  //  - model busy / rate-limited: wait a moment (the backup is often out of
  //    quota on the free tier)
  //  - output broken, runaway or incomplete: try again, more deterministic
  const first = interpret(request, await callGenerator(request, sourceParts, 0.4));
  if (first.ok) return first;
  if (['quota', 'timeout'].includes(first.reason)) {
    logger.warn({ reason: first.reason }, 'generator busy, retrying once');
    await new Promise((r) => setTimeout(r, retryDelayMs));
    return interpret(request, await callGenerator(request, sourceParts, 0.4));
  }
  if (['too_long', 'bad_output'].includes(first.reason)) {
    logger.warn({ reason: first.reason }, 'generator output unusable, retrying once');
    return interpret(request, await callGenerator(request, sourceParts, 0.2));
  }
  return first;
}
