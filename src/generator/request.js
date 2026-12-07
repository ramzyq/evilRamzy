/**
 * Read a !generate request ("20-question quiz as pdf", "slides on DNS",
 * "a revision timetable as docx") into { kind, format, count, ask }.
 *
 * kind:   quiz | notes | slides | flashcards | exam | custom
 * format: pdf | docx | pptx
 * count:  number of questions / slides / cards, if they said one
 * ask:    the full request text, passed to the model as-is
 */

// Order matters: the first match wins ("exam questions" is an exam, not a
// quiz; "quiz from these slides" is a quiz, not slides).
const KINDS = [
  ['flashcards', /\b(flash ?cards?)\b/i],
  ['exam', /\b(exam|past ?questions?|pasco|mock|essay questions?|theory questions?|practice questions?|model answers?)\b/i],
  ['quiz', /\b(quiz(zes)?|mcqs?|multiple[- ]choice|test me|true ?(or|\/) ?false|fill[- ]?ins?|fill in the blanks?|blanks|questions?)\b/i],
  ['notes', /\b(notes?|summar(y|ies|ise|ize)|cheat ?sheet|revision sheet|study guide|overview)\b/i],
  ['slides', /\b(slides?|slide ?deck|presentation|deck|pptx?|power ?point)\b/i],
];

const DEFAULT_FORMAT = { slides: 'pptx' };

/** Output format named explicitly: "as pdf", "in word", "into slides", "pdf format". */
const EXPLICIT_FORMAT =
  /\b(?:as|in|into|to)\s+(?:a\s+|an\s+)?(pptx?|power ?point|slides?|slide ?deck|presentation|docx?|word(?: doc(?:ument)?)?|ms ?word|pdf)\b|\b(pptx?|docx?|pdf|word)\s+(?:format|file)\b/i;

function formatOf(word) {
  const w = String(word).toLowerCase();
  if (/ppt|power|slide|deck|presentation/.test(w)) return 'pptx';
  if (/doc|word/.test(w)) return 'docx';
  return 'pdf';
}

export function parseRequest(text) {
  const ask = String(text ?? '').trim();

  // "multiple choice exam" / "mcq mock" is a quiz with options, not a written exam.
  const kind = /\b(mcqs?|multiple[- ]choice|objectives?)\b/i.test(ask)
    ? 'quiz'
    : KINDS.find(([, re]) => re.test(ask))?.[0] ?? 'custom';

  // Words like "these slides" / "this pdf" usually describe the SOURCE, so
  // only an explicit "as/in X" (or the file-type words docx/pptx) picks the
  // output format.
  let format = null;
  const explicit = ask.match(EXPLICIT_FORMAT);
  if (explicit) format = formatOf(explicit[1] ?? explicit[2]);
  else if (/\b(docx|ms ?word)\b/i.test(ask)) format = 'docx';
  else if (/\b(pptx|power ?point)\b/i.test(ask)) format = 'pptx';
  if (!format) format = DEFAULT_FORMAT[kind] ?? 'pdf';

  // Only a number attached to a unit counts ("20 questions", "10-slide"),
  // so course codes like "DCIT 301" aren't mistaken for a count.
  // One word may sit in between ("10 exam questions", "15 true/false questions").
  const n = ask.match(/\b(\d{1,3})\s*-?\s*(?:[a-z/]+\s+)?(questions?|qs|mcqs?|slides?|cards?|flash ?cards?|items?|pages?|points?)\b/i);
  const count = n ? Math.min(100, Math.max(1, Number(n[1]))) : null;

  return { kind, format, count, ask };
}
