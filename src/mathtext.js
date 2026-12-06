/**
 * WhatsApp (and our PDFs) can't show LaTeX: "$x^2$", "\frac{1}{2}" and
 * "\sqrt{x}" arrive as raw symbols. Models write it anyway, so maths is
 * turned into plain Unicode text: x², ½ or (1)/(2), √x, π, ≤, →.
 */

const SYMBOLS = {
  times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '~', propto: '∝', infty: '∞', partial: '∂', nabla: '∇', degree: '°', circ: '°',
  to: '→', rightarrow: '→', Rightarrow: '⇒', leftarrow: '←', Leftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔',
  implies: '⇒', iff: '⇔', mapsto: '↦', uparrow: '↑', downarrow: '↓',
  sum: 'Σ', prod: '∏', int: '∫', iint: '∬', oint: '∮', sqrt: '√',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  forall: '∀', exists: '∃', neg: '¬', lnot: '¬', land: '∧', wedge: '∧', lor: '∨', vee: '∨', oplus: '⊕', otimes: '⊗',
  angle: '∠', perp: '⊥', parallel: '∥', therefore: '∴', because: '∵', ldots: '…', cdots: '⋯', dots: '…', vdots: '⋮',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ',
  vartheta: 'θ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  hbar: 'ħ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', prime: '′', star: '⋆', ast: '*', bullet: '•',
  lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', langle: '⟨', rangle: '⟩', mid: '|', vert: '|', Vert: '‖',
  quad: ' ', qquad: '  ', ',': ' ', ';': ' ', '!': '', ' ': ' ', '%': '%', '$': '$', '&': '&', '#': '#', '_': '_',
  '{': '{', '}': '}', backslash: '\\', lbrace: '{', rbrace: '}',
};
const SETS = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ' };
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', i: 'ⁱ', x: 'ˣ', y: 'ʸ', a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', k: 'ᵏ', m: 'ᵐ', t: 'ᵗ', T: 'ᵀ', '∘': '°', '°': '°', '′': '′', '*': '*' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', a: 'ₐ', e: 'ₑ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', n: 'ₙ', m: 'ₘ', o: 'ₒ', r: 'ᵣ', t: 'ₜ', x: 'ₓ', p: 'ₚ', s: 'ₛ' };
const FRACTIONS = { '1/2': '½', '1/3': '⅓', '2/3': '⅔', '1/4': '¼', '3/4': '¾', '1/5': '⅕', '1/8': '⅛' };

/** "2" -> "²", "n+1" -> "ⁿ⁺¹"; null when a character has no superscript form. */
function script(s, table) {
  const chars = [...s.replace(/\s+/g, '')];
  return chars.length && chars.every((c) => table[c]) ? chars.map((c) => table[c]).join('') : null;
}

// A plain number or a plain word needs no brackets; "2a", "n+1" do.
const wrap = (s) => (/^(\d+(\.\d+)?|\p{L}+′?)$/u.test(s) ? s : `(${s})`);

/** The text of a {...} group starting at `i` (which is '{'): [inner, indexAfter]. */
function group(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j += 1) {
    if (s[j] === '{') depth += 1;
    else if (s[j] === '}') {
      depth -= 1;
      if (depth === 0) return [s.slice(i + 1, j), j + 1];
    }
  }
  return [s.slice(i + 1), s.length];
}

/** A command argument at `i`: a {group} or a single character. */
function arg(s, i) {
  while (s[i] === ' ') i += 1;
  if (s[i] === '{') return group(s, i);
  if (s[i] === '\\') {
    const m = s.slice(i).match(/^\\([a-zA-Z]+)/);
    if (m) return [`\\${m[1]}`, i + m[0].length];
  }
  return [s[i] ?? '', i + 1];
}

/** Convert one stretch of LaTeX maths to plain text. */
export function latexToText(src) {
  let s = String(src ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      const m = s.slice(i).match(/^\\([a-zA-Z]+|.)/);
      const name = m?.[1] ?? '';
      i += m ? m[0].length : 1;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        const [a, i1] = arg(s, i);
        const [b, i2] = arg(s, i1);
        i = i2;
        const num = latexToText(a).trim();
        const den = latexToText(b).trim();
        out += FRACTIONS[`${num}/${den}`] ?? `${wrap(num)}/${wrap(den)}`;
      } else if (name === 'sqrt') {
        let root = '';
        if (s[i] === '[') {
          const end = s.indexOf(']', i);
          root = s.slice(i + 1, end);
          i = end + 1;
        }
        const [a, i1] = arg(s, i);
        i = i1;
        const inner = latexToText(a).trim();
        out += `${root ? script(root, SUP) ?? `(${root})` : ''}√${wrap(inner)}`;
      } else if (['text', 'textbf', 'textit', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'operatorname', 'boldsymbol', 'mbox', 'emph', 'mathcal'].includes(name)) {
        const [a, i1] = arg(s, i);
        i = i1;
        out += latexToText(a);
      } else if (name === 'mathbb') {
        const [a, i1] = arg(s, i);
        i = i1;
        out += SETS[a] ?? a;
      } else if (['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'displaystyle', 'limits', 'nolimits'].includes(name)) {
        // sizing: drop
      } else if (['hat', 'bar', 'overline', 'vec', 'tilde', 'dot'].includes(name)) {
        const [a, i1] = arg(s, i);
        i = i1;
        const marks = { hat: '̂', bar: '̄', overline: '̄', vec: '⃗', tilde: '̃', dot: '̇' };
        const inner = latexToText(a);
        out += [...inner].length === 1 ? inner + marks[name] : `${name}(${inner})`;
      } else if (['sin', 'cos', 'tan', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sec', 'csc', 'cot', 'det', 'mod', 'gcd', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh'].includes(name)) {
        out += name === 'mod' ? ' mod ' : name;
        if (/^[\\\p{L}\d]/u.test(s.slice(i))) out += ' '; // "sin θ", not "sinθ"
      } else if (name === 'begin' || name === 'end') {
        const [, i1] = arg(s, i);
        i = i1;
      } else if (name === '\\') {
        out += '\n';
      } else if (SYMBOLS[name] !== undefined) {
        out += SYMBOLS[name];
      } else {
        out += name; // unknown command: keep its name rather than a backslash
      }
    } else if (ch === '^' || ch === '_') {
      const [a, i1] = arg(s, i + 1);
      i = i1;
      const inner = latexToText(a);
      const table = ch === '^' ? SUP : SUB;
      out += script(inner, table) ?? (ch === '^' ? `^(${inner})` : `_(${inner})`);
    } else if (ch === '{' || ch === '}') {
      i += 1;
    } else if (ch === '&') {
      out += ' ';
      i += 1;
    } else if (ch === '~') {
      out += ' ';
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out.replace(/[ \t]{2,}/g, ' ');
}

const MATH_SPANS = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\w$\\])\$(?!\s)([^$\n]{1,200}?)(?<!\s)\$(?![\w$])/g;
// "$50", "$5 and $10" are money, not maths: a $...$ span must look like maths.
const MATHY = /[\\^_{}=<>+\-*/]|^[a-zA-Z]$|^[a-zA-Z]\(|\d[a-zA-Z]/;

/**
 * Replace LaTeX in a message with readable text. Money like "$50" is left
 * alone, and so is anything inside ``` code blocks or `inline code`.
 */
export function plainMath(text) {
  return String(text ?? '')
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      let out = part.replace(MATH_SPANS, (whole, a, b, c, d) => {
        const body = a ?? b ?? c ?? d;
        if (d !== undefined && !MATHY.test(d.trim())) return whole;
        return latexToText(body).trim();
      });
      // bare commands outside $...$ ("x \leq 5", "\frac{1}{2}")
      if (/\\[a-zA-Z]+/.test(out)) {
        out = out.replace(/\\(frac|dfrac|sqrt|text|mathbb|mathrm)\b(\[[^\]]*\])?(\{(?:[^{}]|\{[^{}]*\})*\}){1,2}|\\[a-zA-Z]+/g, (m) => {
          const name = m.match(/^\\([a-zA-Z]+)/)[1];
          return SYMBOLS[name] !== undefined || /^(frac|dfrac|sqrt|text|mathbb|mathrm)$/.test(name) ? latexToText(m) : m;
        });
      }
      // x^2 / x^{10} / a_1 written without $ in an otherwise plain line
      out = out.replace(/([\p{L}\p{N})\]])\^(\{[^{}\s]{1,8}\}|[\p{L}\p{N}+-])/gu, (m, base, e) => {
        const sup = script(e.replace(/[{}]/g, ''), SUP);
        return sup ? base + sup : m;
      });
      out = out.replace(/([a-zA-Z])_(\{[^{}\s]{1,6}\}|\d)/g, (m, base, e) => {
        const sub = script(e.replace(/[{}]/g, ''), SUB);
        return sub ? base + sub : m;
      });
      return out;
    })
    .join('');
}
