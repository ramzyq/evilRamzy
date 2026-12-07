/**
 * University of Ghana GPA maths, done in code (never by the model).
 *
 * Source: UG Handbook / Regulations for undergraduates (2017), sections
 * 9.14, 9.20, 9.21, 9.31:
 *  - grades and grade points: A 80-100 = 4.0, B+ 75-79 = 3.5, B 70-74 = 3.0,
 *    C+ 65-69 = 2.5, C 60-64 = 2.0, D+ 55-59 = 1.5, D 50-54 = 1.0,
 *    E 45-49 = 0.5 (a fail), F 0-44 = 0; X, Z, I = 0; AUDI not counted.
 *  - GPA / CGPA = sum(grade point x credits) / credits registered.
 *  - FGPA (what decides the class): level GPAs weighted 1:1:2:2 for
 *    Levels 100 to 400, Level 100 included.
 *  - First Class 3.60-4.00, Second Upper 3.00-3.59, Second Lower 2.00-2.99,
 *    Third 1.50-1.99, Pass 1.00-1.49, Fail below 1.00.
 *  - 15-17 credits a semester (up to 21 in Engineering, Agric, Nursing...).
 */

export const GRADES = [
  { letter: 'A', min: 80, gp: 4.0 },
  { letter: 'B+', min: 75, gp: 3.5 },
  { letter: 'B', min: 70, gp: 3.0 },
  { letter: 'C+', min: 65, gp: 2.5 },
  { letter: 'C', min: 60, gp: 2.0 },
  { letter: 'D+', min: 55, gp: 1.5 },
  { letter: 'D', min: 50, gp: 1.0 },
  { letter: 'E', min: 45, gp: 0.5 },
  { letter: 'F', min: 0, gp: 0 },
];
const ZERO_GRADES = new Set(['X', 'Z', 'I']);

export const CLASSES = [
  { key: 'first', name: 'First Class', min: 3.6 },
  { key: 'upper', name: 'Second Class Upper', min: 3.0 },
  { key: 'lower', name: 'Second Class Lower', min: 2.0 },
  { key: 'third', name: 'Third Class', min: 1.5 },
  { key: 'pass', name: 'Pass', min: 1.0 },
];

export const LEVEL_WEIGHT = { 100: 1, 200: 1, 300: 2, 400: 2 };
const TOTAL_WEIGHT = 6;
// Each level is two semesters; with no credit counts, assume they carry the
// same credits, so a semester is half its level's weight.
const SEMESTERS = [100, 200, 300, 400].flatMap((level) => [1, 2].map((semester) => ({ level, semester, w: LEVEL_WEIGHT[level] / 2 })));

const round2 = (n) => Math.round(n * 100) / 100;
export const fmt = (n) => (Math.round(n * 100) / 100).toFixed(2);

/** Grade point for a letter ("B+", "b plus") or a mark (0-100). null if unreadable. */
export function gradePoint(value) {
  const raw = String(value ?? '').trim().toUpperCase().replace(/\s*(PLUS|\+)$/, '+');
  if (!raw) return null;
  if (/^\d+(\.\d+)?%?$/.test(raw)) {
    const mark = Number(raw.replace('%', ''));
    if (mark < 0 || mark > 100) return null;
    return GRADES.find((g) => mark >= g.min).gp;
  }
  if (ZERO_GRADES.has(raw)) return 0;
  return GRADES.find((g) => g.letter === raw)?.gp ?? null;
}

export function letterFor(gp) {
  return GRADES.find((g) => g.gp === gp)?.letter ?? '?';
}

/** The class an FGPA earns. */
export function classFor(fgpa) {
  return CLASSES.find((c) => fgpa >= c.min - 1e-9)?.name ?? 'Fail';
}

/** "first class", "2nd upper", "second class lower", "3.6" -> minimum FGPA, or null. */
export function parseTarget(value) {
  const t = String(value ?? '').toLowerCase().trim();
  if (!t) return null;
  if (/^\d(\.\d+)?$/.test(t)) {
    const n = Number(t);
    return n > 0 && n <= 4 ? { name: `an FGPA of ${fmt(n)}`, min: n, number: true } : null;
  }
  const key = /first|1st/.test(t) ? 'first'
    : /upper|2(nd)?\s*\/?\s*1|2:1/.test(t) ? 'upper'
    : /lower|2(nd)?\s*\/?\s*2|2:2/.test(t) ? 'lower'
    : /third|3rd/.test(t) ? 'third'
    : /\bpass\b/.test(t) ? 'pass'
    : null;
  const c = CLASSES.find((x) => x.key === key);
  return c ? { name: c.name, min: c.min } : null;
}

/**
 * GPA of a list of courses: [{ grade (letter or mark), credits }]. Credits
 * default to 3 (most UG courses). Returns { gpa, credits, points, bad } where
 * `bad` lists the grades that couldn't be read.
 */
export function semesterGpa(courses) {
  let credits = 0;
  let points = 0;
  const bad = [];
  for (const c of courses ?? []) {
    if (/^audi/i.test(String(c.grade ?? ''))) continue; // audited: not counted
    const gp = gradePoint(c.grade);
    const cr = Number(c.credits) > 0 ? Number(c.credits) : 3;
    if (gp === null) {
      bad.push(String(c.grade));
      continue;
    }
    credits += cr;
    points += gp * cr;
  }
  return { gpa: credits ? points / credits : null, credits, points, bad };
}

/**
 * Pull "A 3, B+ 3, 72 2" / "A B+ C" / "A(3) B+(2)" out of free text.
 * Returns [{ grade, credits }] or [] when it isn't a list of grades.
 */
export function parseCourses(text) {
  const t = String(text ?? '').replace(/[,;|]/g, ' ').replace(/[()]/g, ' ').trim();
  if (!t) return [];
  // "A3" / "B+2" -> "A 3" / "B+ 2"
  const tokens = t.split(/\s+/).flatMap((tok) => {
    const m = tok.match(/^(A|B\+?|C\+?|D\+?|E|F)([1-6])$/i);
    return m ? [m[1], m[2]] : [tok];
  });
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const isGrade = /^(A|B\+?|C\+?|D\+?|E|F|X|Z|I)$/i.test(tok) || /^\d{1,3}%?$/.test(tok);
    if (!isGrade) return [];
    if (/^\d{1,3}%?$/.test(tok) && Number(tok.replace('%', '')) > 100) return [];
    // A credit count (1-6) right after a grade or mark: "A 3", "72 3".
    const next = tokens[i + 1];
    if (next && /^[1-6]$/.test(next)) {
      out.push({ grade: tok, credits: Number(next) });
      i += 1;
    } else {
      out.push({ grade: tok, credits: 3 });
    }
  }
  return out;
}

/**
 * The fewest-change grade mix that averages at least `r` over `n` courses:
 * k courses at the grade just above r, the rest at the one just below.
 */
export function gradeMix(r, n = 6) {
  if (r > 4 + 1e-9) return null;
  const ladder = [4, 3.5, 3, 2.5, 2, 1.5, 1];
  if (r <= 1) return [{ letter: 'D', count: n }];
  const upper = [...ladder].reverse().find((g) => g >= r - 1e-9);
  if (Math.abs(upper - r) < 1e-9) return [{ letter: letterFor(upper), count: n }];
  const lower = upper - 0.5;
  const k = Math.min(n, Math.ceil((n * (r - lower)) / (upper - lower) - 1e-9));
  return [
    { letter: letterFor(upper), count: k },
    ...(n - k > 0 ? [{ letter: letterFor(lower), count: n - k }] : []),
  ];
}

/**
 * With this semester's real credit hours: how far below straight A's they
 * can go and still average `r`. Returns lines of text, or [] if not useful.
 */
export function creditPlan(r, credits) {
  const cs = (credits ?? []).map(Number).filter((c) => c > 0 && c <= 12);
  if (!cs.length || !(r > 0) || r > 4 + 1e-9) return [];
  const total = cs.reduce((a, b) => a + b, 0);
  const need = r * total;
  const slack = 4 * total - need; // grade points they can lose from straight A's
  const big = Math.max(...cs);
  const small = Math.min(...cs);
  const nBig = cs.filter((c) => c === big).length;
  const lines = [`this semester: ${cs.length} courses, ${total} credits. averaging ${fmt(r)} means at least ${fmt(Math.ceil(need * 100 - 1e-9) / 100)} grade points out of a possible ${fmt(4 * total)}, so they can drop ${fmt(Math.max(0, slack))} points below straight A's.`];
  if (slack < 0.5 * small - 1e-9) {
    lines.push("that means an A in every single course; not even one B+.");
    return lines;
  }
  const bPlus = Math.min(nBig, Math.floor((slack + 1e-9) / (0.5 * big)));
  const bOnly = Math.min(nBig, Math.floor((slack + 1e-9) / (1 * big)));
  const parts = [];
  if (bPlus) parts.push(`A in everything except at most ${bPlus} of the ${big}-credit courses at B+`);
  if (bOnly) parts.push(`or at most ${bOnly} of them at B`);
  if (!bPlus) parts.push(`A in every ${big}-credit course (even one B+ there is too much)`);
  lines.push(parts.join(', ') + '.');
  if (small < big) {
    const lowest = [...GRADES].filter((g) => g.gp >= 1).sort((a, b) => a.gp - b.gp)
      .find((g) => (4 - g.gp) * small <= slack + 1e-9);
    if (lowest) lines.push(`the ${small}-credit course matters least: on its own it could go as low as ${lowest.letter}, but every point lost there comes out of the same allowance.`);
  }
  return lines;
}

const mixText = (mix) => mix.map((m) => `${m.count} ${m.letter}${m.count > 1 ? "'s" : ''}`).join(' + ');

function normLevel(v) {
  const n = Number(String(v ?? '').replace(/\D/g, ''));
  if ([1, 2, 3, 4].includes(n)) return n * 100;
  return [100, 200, 300, 400].includes(n) ? n : null;
}

function normSemester(v) {
  const s = String(v ?? '').toLowerCase();
  if (/^(1|first|1st)$/.test(s)) return 1;
  if (/^(2|second|2nd)$/.test(s)) return 2;
  return 0; // the whole level
}

/**
 * Which semesters are done, with their GPAs.
 *  - levelGpas: [{ level, semester?, gpa }] (semester 0/absent = whole level)
 *  - cgpa + through { level, semester }: every semester up to and including
 *    that one gets the CGPA (the best guess without per-level GPAs).
 * Returns a Map "level-semester" -> gpa.
 */
function doneSemesters({ levelGpas = [], cgpa, through }) {
  const done = new Map();
  const c = Number(cgpa);
  if (c >= 0 && c <= 4 && through?.level) {
    for (const s of SEMESTERS) {
      if (s.level < through.level || (s.level === through.level && (through.semester === 0 || s.semester <= through.semester))) {
        done.set(`${s.level}-${s.semester}`, c);
      }
    }
  }
  for (const e of levelGpas) {
    const level = normLevel(e.level);
    const gpa = Number(e.gpa);
    if (!level || !(gpa >= 0 && gpa <= 4)) continue;
    const sem = normSemester(e.semester);
    for (const s of sem ? [sem] : [1, 2]) done.set(`${level}-${s}`, gpa);
  }
  return done;
}

/**
 * Where someone stands and what they need. Input as for doneSemesters plus
 * target (class name or number) and coursesPerSemester. Returns
 * { ok, text, fgpaSoFar, required? } or { ok: false, text }.
 */
export function plan({ levelGpas = [], cgpa, through, target, coursesPerSemester = 6, credits = [] } = {}) {
  const done = doneSemesters({ levelGpas, cgpa, through });
  if (!done.size) {
    return { ok: false, text: 'need their numbers: either each level\'s GPA (e.g. level 100 3.4, level 200 3.1), or their CGPA and the level/semester they\'ve finished up to.' };
  }
  let doneW = 0;
  let doneSum = 0;
  const left = [];
  for (const s of SEMESTERS) {
    const g = done.get(`${s.level}-${s.semester}`);
    if (g === undefined) left.push(s);
    else {
      doneW += s.w;
      doneSum += s.w * g;
    }
  }
  const soFar = doneSum / doneW;
  const leftW = TOTAL_WEIGHT - doneW;
  const n = Math.max(3, Math.min(9, Math.round(Number(credits?.length || coursesPerSemester) || 6)));
  const lines = [];
  const doneNames = [...new Set(SEMESTERS.filter((s) => done.has(`${s.level}-${s.semester}`)).map((s) => s.level))];
  lines.push(`weighted gpa so far (UG FGPA rule, levels 100:200:300:400 = 1:1:2:2): ${fmt(soFar)}, ${classFor(soFar)} territory.`);
  if (cgpa !== undefined && cgpa !== null && !levelGpas.length && doneNames.length > 1) {
    lines.push('(only a CGPA was given, so every finished semester is taken at that CGPA. with each level\'s GPA it would be exact.)');
  }
  if (!left.length) {
    lines.push(`all 8 semesters are in: final FGPA ${fmt(soFar)} = ${classFor(soFar)}.`);
    return { ok: true, text: lines.join('\n'), fgpaSoFar: round2(soFar) };
  }
  const leftNames = left.map((s) => `L${s.level} sem ${s.semester}`);
  lines.push(`still to come: ${leftNames.join(', ')} (${left.filter((s) => s.level >= 300).length} of them are level 300/400, which count double).`);

  const wanted = parseTarget(target);
  const targets = wanted ? [wanted] : CLASSES.map((c) => ({ name: c.name, min: c.min }));
  const label = (t) => (t.number ? t.name : `${t.name} (${fmt(t.min)})`);
  let required;
  let exact;
  for (const t of targets) {
    const r = (t.min * TOTAL_WEIGHT - doneSum) / leftW;
    if (wanted) { required = round2(r); exact = r; }
    if (r > 4 + 1e-9) {
      const best = (doneSum + 4 * leftW) / TOTAL_WEIGHT;
      lines.push(`${label(t)}: out of reach. even straight A's (4.0) every semester from here ends at ${fmt(best)} = ${classFor(best)}.`);
    } else if (r <= 1 + 1e-9) {
      lines.push(`${label(t)}: basically secured; ${r <= 0 ? 'even' : 'just'} passing every course (D or better) keeps it. don't fail anything though, resits drag the weighted average down.`);
    } else {
      lines.push(`${label(t)}: needs a gpa of at least ${fmt(Math.ceil(r * 100 - 1e-9) / 100)} every remaining semester${credits?.length && wanted ? '.' : `, e.g. ${mixText(gradeMix(r, n))} out of ${n} equal-credit courses.`}`);
    }
  }
  if (wanted && required > 1 && required <= 4) {
    const firstLeft = left[0];
    const highLeft = left.filter((s) => s.level >= 300);
    if (firstLeft.level < 300 && highLeft.length) {
      lines.push('level 300 and 400 semesters count double, so the same marks there move the FGPA twice as much as level 100/200 ones.');
    }
  }
  if (wanted && required > 1 && required <= 4) lines.push(...creditPlan(Math.ceil(exact * 100 - 1e-9) / 100, credits));
  lines.push('assumes equal credits per semester and no resits (UG averages a repeated course with the failed attempt).');
  return { ok: true, text: lines.join('\n'), fgpaSoFar: round2(soFar), required };
}

/**
 * No GPA given, only how far they are: the lowest weighted GPA they can have
 * right now and still make each class (with straight A's from here), plus
 * what the rest would take from a few starting points.
 */
export function minimumNow({ through, target } = {}) {
  const done = SEMESTERS.filter((s) => s.level < through.level || (s.level === through.level && (through.semester === 0 || s.semester <= through.semester)));
  const doneW = done.reduce((n, s) => n + s.w, 0);
  const leftW = TOTAL_WEIGHT - doneW;
  if (!done.length || leftW <= 0) {
    return 'they have finished everything: their final FGPA decides the class (First 3.60, Upper 3.00, Lower 2.00, Third 1.50, Pass 1.00). ask for it.';
  }
  const doneName = `L${through.level}${through.semester ? ` sem ${through.semester}` : ''}`;
  const lines = [`done up to ${doneName}: that's ${fmt((doneW / TOTAL_WEIGHT) * 100).replace(/\.00$/, '')}% of the final FGPA (UG weights 1:1:2:2), the remaining ${fmt((leftW / TOTAL_WEIGHT) * 100).replace(/\.00$/, '')}% is still to come.`];
  const wanted = parseTarget(target);
  for (const t of wanted ? [wanted] : CLASSES.slice(0, 3)) {
    const min = (t.min * TOTAL_WEIGHT - 4 * leftW) / doneW;
    const label = t.number ? t.name : `${t.name} (${fmt(t.min)})`;
    if (min <= 0) {
      lines.push(`${label}: still possible from any GPA right now, if they get straight A's from here.`);
      continue;
    }
    lines.push(`${label}: the lowest weighted GPA they can have right now and still make it is ${fmt(Math.ceil(min * 100 - 1e-9) / 100)}, and only with straight A's (4.0) in every remaining semester.`);
    const examples = [3.0, 3.3, 3.6, 3.8].filter((g) => g >= min);
    for (const g of examples) {
      const r = (t.min * TOTAL_WEIGHT - doneW * g) / leftW;
      lines.push(`  with ${fmt(g)} now -> ${r <= 1 ? 'just pass everything' : `need ${fmt(Math.ceil(r * 100 - 1e-9) / 100)} every remaining semester`}`);
    }
  }
  lines.push('no credit hours needed. for their exact number, ask for their CGPA (or each level\'s GPA).');
  return lines.join('\n');
}

/** "level 300 second sem" / "l2 sem 1" / "300" -> { level, semester } or null. */
export function parseThrough(text) {
  const t = String(text ?? '').toLowerCase();
  const lm = t.match(/\b(?:level|lvl|l)\s*([1-4]00|[1-4])\b|\b([1-4]00)\b/);
  if (!lm) return null;
  const level = normLevel(lm[1] ?? lm[2]);
  const sm = t.match(/\b(first|1st|second|2nd)\s*(sem(ester)?)?\b|\bsem(ester)?\s*([12])\b/);
  const semester = sm ? (/first|1st|1/.test(sm[1] ?? sm[5]) ? 1 : 2) : 0;
  return { level, semester };
}

/** The function the chat model can call. */
export const GPA_TOOL = {
  name: 'gpa_calculator',
  description:
    'University of Ghana GPA calculator (official UG rules: A=4, B+=3.5 ... E=0.5, F=0; FGPA weights levels 100:200:300:400 as 1:1:2:2; First Class 3.60+, Second Upper 3.00+, ' +
    'Second Lower 2.00+, Third 1.50+, Pass 1.00+). ALWAYS call this for any GPA/CGPA/FGPA/class-of-degree maths instead of working it out yourself. ' +
    "Give every number they told you, now or earlier in this chat (nothing is remembered between calls). Use 'courses' to work out a semester GPA from grades or marks; " +
    "use level_gpas or cgpa + done_level/done_semester to see where they stand and what they need for a class.",
  parameters: {
    type: 'object',
    properties: {
      courses: {
        type: 'array',
        description: 'grades for one semester, to compute its GPA',
        items: {
          type: 'object',
          properties: {
            grade: { type: 'string', description: 'letter grade (A, B+, ...) or mark out of 100' },
            credits: { type: 'number', description: 'credit hours; 3 if they did not say' },
          },
          required: ['grade'],
        },
      },
      semesters: {
        type: 'array',
        description: "a transcript: every finished semester with each course's grade and credit hours. the calculator works out each semester's GPA and the weighted FGPA itself. use this whenever you have a transcript or results slip",
        items: {
          type: 'object',
          properties: {
            level: { type: 'number', description: '100, 200, 300 or 400' },
            semester: { type: 'number', description: '1 or 2' },
            courses: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  grade: { type: 'string', description: 'letter grade or mark out of 100' },
                  credits: { type: 'number', description: 'credit hours as printed' },
                },
                required: ['grade'],
              },
            },
          },
          required: ['level', 'semester', 'courses'],
        },
      },
      level_gpas: {
        type: 'array',
        description: 'GPAs they gave for whole levels or single semesters',
        items: {
          type: 'object',
          properties: {
            level: { type: 'number', description: '100, 200, 300 or 400' },
            semester: { type: 'number', description: '1 or 2; 0 or leave out for the whole level' },
            gpa: { type: 'number' },
          },
          required: ['level', 'gpa'],
        },
      },
      cgpa: { type: 'number', description: 'their current CGPA, if they gave one instead of per-level GPAs' },
      done_level: { type: 'number', description: 'the last level they have results for (100-400). "i\'m in level 300" with no results yet this year means done_level 200.' },
      done_semester: { type: 'number', description: '1 if only the first semester of done_level is finished, 2 or leave out if the whole level is' },
      target: { type: 'string', description: "the class they want: 'first class', 'second upper', 'second lower', 'third', 'pass', or a number like 3.6. leave out to show every class" },
      courses_per_semester: { type: 'number', description: 'how many courses they take a semester, if they said (default 6)' },
      this_semester_credits: { type: 'array', items: { type: 'number' }, description: "credit hours of each course they're taking this semester, ONLY if they told you (e.g. 6 courses of 3 and 1 of 1 -> [3,3,3,3,3,3,1]). gives the exact grades they need this semester. never ask for it" },
    },
  },
};

/**
 * Run a gpa_calculator call: { text, note } for the model. Nothing is kept:
 * the numbers come from the call (the model takes them from the chat).
 */
export function gpaTool(args = {}) {
  const out = [];
  if (Array.isArray(args.courses) && args.courses.length) {
    const s = semesterGpa(args.courses);
    if (s.gpa === null) out.push(`couldn't read those grades${s.bad.length ? ` (${s.bad.join(', ')})` : ''}.`);
    else {
      out.push(`semester gpa: ${fmt(s.gpa)} (${round2(s.points)} grade points over ${s.credits} credits).`);
      if (s.bad.length) out.push(`skipped unreadable: ${s.bad.join(', ')}.`);
    }
  }
  const levelGpas = Array.isArray(args.level_gpas)
    ? args.level_gpas
      .filter((e) => normLevel(e.level) && Number(e.gpa) >= 0 && Number(e.gpa) <= 4)
      .map((e) => ({ level: normLevel(e.level), semester: normSemester(e.semester), gpa: Number(e.gpa) }))
    : [];
  // A transcript: each semester's GPA from its courses, then the plan uses those.
  for (const sem of Array.isArray(args.semesters) ? args.semesters : []) {
    const level = normLevel(sem.level);
    const semester = normSemester(sem.semester);
    if (!level || !semester || !Array.isArray(sem.courses) || !sem.courses.length) continue;
    const g = semesterGpa(sem.courses);
    if (g.gpa === null) continue;
    out.push(`L${level} sem ${semester}: gpa ${fmt(g.gpa)} (${round2(g.points)} points / ${g.credits} credits)${g.bad.length ? `, skipped unreadable: ${g.bad.join(', ')}` : ''}.`);
    levelGpas.push({ level, semester, gpa: g.gpa });
  }
  const cgpa = args.cgpa !== null && args.cgpa !== undefined && Number(args.cgpa) >= 0 && Number(args.cgpa) <= 4 ? Number(args.cgpa) : undefined;
  const through = normLevel(args.done_level) ? { level: normLevel(args.done_level), semester: normSemester(args.done_semester) } : null;

  const wantsPlan = levelGpas.length || cgpa !== undefined || through || args.target || !out.length;
  if (wantsPlan) {
    if (levelGpas.length || (cgpa !== undefined && through)) {
      out.push(plan({ levelGpas, cgpa, through, target: args.target, coursesPerSemester: args.courses_per_semester, credits: args.this_semester_credits }).text);
    } else if (through) {
      out.push(minimumNow({ through, target: args.target }));
    } else if (cgpa !== undefined) {
      out.push(`have their CGPA (${fmt(cgpa)}, ${classFor(cgpa)} if it held) but not how far they are: ask which level/semester they've finished.`);
    } else if (!out.length) {
      out.push("no numbers yet: ask which level/semester they have finished and the class they want (their CGPA too if they know it). never ask for credit hours.");
    }
  }
  return {
    text: out.join('\n'),
    note: 'answer from these numbers only, in your own words and the language they used. plain text, no tables. keep it short unless they asked for detail. ' +
      'grade mixes are examples; say so briefly if it matters.',
  };
}

/** Text for the !gpa command (no model). `rest` is everything after !gpa. */
export function gpaCommand(rest) {
  const t = String(rest ?? '').trim();
  const courses = parseCourses(t);
  if (courses.length) {
    const s = semesterGpa(courses);
    const shown = (g) => (/^\d/.test(g) ? `${g.replace('%', '')}=${letterFor(gradePoint(g))}` : g.toUpperCase());
    const per = courses.map((c) => `${shown(c.grade)}${c.credits !== 3 ? `(${c.credits})` : ''}`).join(' ');
    return `${per}\n*gpa: ${fmt(s.gpa)}* over ${s.credits} credits (${classFor(s.gpa)} level)`;
  }
  return null;
}
