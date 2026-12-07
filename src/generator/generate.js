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
import { plainMath } from '../mathtext.js';
import { callWithFallback, generationConfigFor, reasonFor, safetySettings } from '../brain.js';
import { logger } from '../logger.js';
import { store } from '../store.js';

const GENERATE_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 24_000;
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
      {
        type: { type: 'STRING', enum: ['multiple_choice', 'true_false', 'fill_in'] },
        question: S,
        options: STRINGS,
        correct_option: { type: 'INTEGER', description: '1-based position of the correct option (multiple_choice / true_false)' },
        answer: { type: 'STRING', description: 'the word or phrase that fills the blank (fill_in only)' },
        explanation: S,
      },
      ['type', 'question', 'explanation'],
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
        'question types: "multiple_choice" (4 options), "true_false" (options ["True", "False"]) and "fill_in" (fill in the blank).',
        'use the mix the request asks for (e.g. "multiple choice and fill ins" = roughly half each; "fill in the blanks" = all fill_in). if it says nothing, mostly multiple_choice plus a few true_false.',
        'multiple_choice / true_false MUST have options (just the option text, no "A." prefixes) and correct_option = the 1-based number of the right option.',
        'fill_in MUST have the blank written as ______ inside the question and answer = the exact word or short phrase that fills it (no options).',
        'every question MUST have an explanation of one or two sentences on why the answer is right.',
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

/**
 * "weeks 1-5", "week 1 to 5", "wk 3", "weeks 2, 3 and 4" -> { from, to } or
 * null. Course outlines and schedules are organised by week.
 */
export function parseWeeks(text) {
  const t = String(text ?? '').toLowerCase();
  const range = t.match(/\b(?:weeks?|wks?)\s*(\d{1,2})\s*(?:-|–|to|through|till|until)\s*(?:weeks?\s*|wks?\s*)?(\d{1,2})\b/);
  if (range) {
    const [a, b] = [Number(range[1]), Number(range[2])].sort((x, y) => x - y);
    return a >= 1 && b <= 52 ? { from: a, to: b } : null;
  }
  const list = t.match(/\b(?:weeks?|wks?)\s*((?:\d{1,2}\s*(?:,|and|&)\s*)+\d{1,2})\b/);
  if (list) {
    const nums = list[1].match(/\d{1,2}/g).map(Number);
    return { from: Math.min(...nums), to: Math.max(...nums) };
  }
  const one = t.match(/\b(?:weeks?|wks?)\s*(\d{1,2})\b/);
  return one ? { from: Number(one[1]), to: Number(one[1]) } : null;
}

export function generationPrompt({ kind, count, ask, format, hasSource, sourceLabel = '', unitsPicked = false }) {
  const weeks = parseWeeks(ask);
  const weekText = weeks ? (weeks.from === weeks.to ? `week ${weeks.from}` : `weeks ${weeks.from} to ${weeks.to}`) : '';
  return [
    'you create study material for university students in ghana. be accurate.',
    hasSource
      ? [
        `SOURCE: the attached material${sourceLabel ? ` ("${sourceLabel}")` : ''} is the ONLY subject matter.`,
        'every question / note / slide / card MUST come from it and be answerable from it: use its topics, terms, definitions and examples.',
        'do NOT add general-knowledge material on other subjects. "this book", "these slides", "the document" in the request all mean the attached material.',
        'IF THE SOURCE IS A COURSE OUTLINE, SYLLABUS OR SCHEDULE (it lists topics per week/unit rather than teaching them): the subject matter is the TOPICS it lists. write real questions/notes on those topics, at university level, from your own knowledge of them, staying strictly inside the listed topics and their content summaries. never ask about the outline itself: not grading, policies, attendance, dates, lecturers, labs, nor which week covers what. never mention week numbers, labs or "the course" in a question; test the subject knowledge itself, as a real lecturer exam would (e.g. what a command does, what code outputs, which status code or method fits, why something is used).',
        unitsPicked
          ? 'SCOPE: the attached files are already exactly the weeks/lectures asked for. use all of them, spread roughly evenly across the files.'
          : weeks
          ? `SCOPE: ONLY ${weekText}. find where the source says what each week covers (a weekly schedule / outline table) and use ONLY the topics of ${weekText}. nothing from any other week. every week in that range must be represented, spread roughly evenly; if the request also names a topic, give it extra weight but still cover the other weeks in the range.`
          : 'cover its main ideas across the whole source (or the part the request names), not just the first part.',
      ].join('\n')
      : weeks
        ? `there is no source file: use your own knowledge at university level, for what a course would usually cover in ${weekText} of the subject in the request.`
        : 'there is no source file: use your own knowledge of the topic at university level.',
    `the result will be delivered as a ${String(format).toUpperCase()} file.`,
    kindInstructions(kind, count),
    'write in clear english (unless the request asks for another language). plain text in every field: no markdown symbols like ** or #.',
    'maths in plain text with real symbols (x², H₂O, √2, π, ½, ≤, ≠, ×, θ, ∫, Σ, 30°, (a+b)/(2c)): never latex or $...$.',
    `the request: "${ask}"`,
  ].join('\n\n');
}

// --- Turning model output into the common document shape ----------------------

const str = (v) => (typeof v === 'string' ? v.replace(/\*\*(.+?)\*\*/g, '$1').trim() : '');
const strs = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);

/** Strip any "A." / "a)" prefix the model added despite instructions. */
const bareOption = (o) => str(o).replace(/^[A-Ja-j][.)]\s+/, '');

const BLANK = '______';

/** Make sure a fill-in question shows a blank (models sometimes forget it). */
function withBlank(question) {
  if (/_{3,}|\.{4,}|…{2,}/.test(question)) return question.replace(/_{3,}|\.{4,}|…{2,}/, BLANK);
  return `${question.replace(/[.?:]\s*$/, '')}: ${BLANK}`;
}

function fromQuiz(raw, want) {
  const valid = (Array.isArray(raw.questions) ? raw.questions : [])
    .map((q) => {
      const options = strs(q?.options).map(bareOption);
      const answer = str(q?.answer);
      // A question with an answer and no usable options is a fill-in, whatever its label says.
      const fill = q?.type === 'fill_in' || (answer && options.length < 2);
      return {
        fill,
        // Fix the model's occasional "True or Field:" style slips.
        question: str(q?.question).replace(/^true\s+or\s+f[a-z]*\s*[:?]/i, 'True or False:'),
        options: fill ? [] : options,
        correct: Number(q?.correct_option),
        answer,
        explanation: str(q?.explanation),
      };
    })
    .filter((q) => q.question && (q.fill
      ? Boolean(q.answer)
      : q.options.length >= 2 && Number.isInteger(q.correct) && q.correct >= 1 && q.correct <= q.options.length))
    .map((q) => (q.fill ? { ...q, question: withBlank(q.question) } : q));
  if (!valid.length || (want && valid.length < Math.ceil(want * 0.7))) return null;
  return {
    title: str(raw.title),
    subtitle: str(raw.subtitle) || `${valid.length} questions`,
    sections: [
      { heading: 'Questions', blocks: valid.map((q, i) => ({ type: 'question', number: i + 1, text: q.question, options: q.options })) },
      {
        heading: 'Answer key',
        blocks: valid.map((q, i) => ({
          type: 'answer',
          number: i + 1,
          text: q.fill ? q.answer : `${LETTERS[q.correct - 1]}. ${q.options[q.correct - 1]}`,
          explanation: q.explanation,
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
  const m = (s) => plainMath(str(s));
  const sections = (Array.isArray(doc?.sections) ? doc.sections : [])
    .map((s) => ({
      heading: m(s?.heading),
      blocks: (Array.isArray(s?.blocks) ? s.blocks : [])
        .filter((b) => b && BLOCK_TYPES.includes(b.type))
        .map((b) => ({
          ...b,
          text: b.type === 'code' ? str(b.text) : m(b.text),
          items: strs(b.items).map(plainMath),
          options: strs(b.options).map(bareOption).map(plainMath),
          explanation: m(b.explanation),
          term: m(b.term),
          front: m(b.front),
          back: m(b.back),
        }))
        .filter((b) => b.text || b.items.length || b.front || b.term),
    }))
    .filter((s) => s.blocks.length);
  return { title: m(doc?.title) || 'Study material', subtitle: m(doc?.subtitle), sections };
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

function callGenerator(request, sourceParts, temperature, sourceLabel) {
  const prompt = generationPrompt({ ...request, hasSource: sourceParts.length > 0, sourceLabel });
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
export async function generateDocument({ request, sourceParts = [], sourceLabel = '', retryDelayMs = 4000 }) {
  // Someone is waiting on a file, so one retry is worth it:
  //  - model busy / rate-limited: wait a moment (the backup is often out of
  //    quota on the free tier)
  //  - output broken, runaway or incomplete: try again, more deterministic
  const first = interpret(request, await callGenerator(request, sourceParts, 0.4, sourceLabel));
  if (first.ok) return first;
  if (['quota', 'timeout'].includes(first.reason)) {
    logger.warn({ reason: first.reason }, 'generator busy, retrying once');
    await new Promise((r) => setTimeout(r, retryDelayMs));
    return interpret(request, await callGenerator(request, sourceParts, 0.4, sourceLabel));
  }
  if (['too_long', 'bad_output'].includes(first.reason)) {
    logger.warn({ reason: first.reason }, 'generator output unusable, retrying once');
    return interpret(request, await callGenerator(request, sourceParts, 0.2, sourceLabel));
  }
  return first;
}
