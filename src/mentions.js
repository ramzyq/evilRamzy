/**
 * Turn "@Tymer" in the bot's text into a real WhatsApp tag. WhatsApp only
 * tags someone when the text has "@<their number or id>" and the message
 * lists their JID in `mentions`; it then shows their name. So names the
 * model writes are matched to people in the chat's recent memory and
 * swapped for their id.
 */
import { peopleIn } from './memory.js';

/** Letters and digits only, lowercase: "Ramzyq👽" -> "ramzyq", "Apedo G." -> "apedog". */
const bare = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

const digitsOf = (jid) => String(jid).split('@')[0].split(':')[0];

/**
 * Candidate spellings for a person: the full display name, and its first
 * word when that's distinctive enough (3+ characters).
 */
function spellings(name) {
  const full = bare(name);
  const first = bare(String(name).trim().split(/\s+/)[0]);
  return [...new Set([full, first].filter((s) => s.length >= 3))];
}

/**
 * Returns { text, mentions }: every "@name" that matches someone in the
 * chat becomes "@<id>" with their JID in mentions. Unknown names are left
 * as they are.
 */
export function linkMentions(chatJid, text, people = peopleIn(chatJid)) {
  const mentions = [];
  if (!String(text ?? '').includes('@') || !people.length) return { text, mentions };
  const options = people
    .flatMap((p) => spellings(p.name).map((s) => ({ s, jid: p.jid, name: p.name })))
    .sort((a, b) => b.s.length - a.s.length);

  // "@" then up to three words: try to match a name against them.
  const out = String(text).replace(/@([^\s@]+(?:\s+[^\s@]+){0,2})/g, (whole, after) => {
    if (/^\d{6,}$/.test(after.split(/\s/)[0])) return whole; // already an id
    const words = after.split(/(\s+)/); // keeps the spaces
    for (const opt of options) {
      // Use as many leading words as it takes to spell the name.
      let used = '';
      let consumed = 0;
      for (let i = 0; i < words.length; i += 1) {
        if (/^\s+$/.test(words[i])) continue;
        used += bare(words[i]);
        consumed = i + 1;
        if (used.length >= opt.s.length) break;
      }
      if (!used.startsWith(opt.s)) continue;
      // Keep anything after the name in the last word ("@tymer's" -> "@id's").
      const lastWord = words[consumed - 1];
      let extra = tailAfterName(lastWord, used.length - opt.s.length);
      // Punctuation that's part of the display name itself ("Apedo G.") goes too.
      const nameTail = String(opt.name).match(/[^\p{L}\p{N}\s]+$/u)?.[0];
      if (nameTail && opt.s === bare(opt.name) && extra.startsWith(nameTail)) extra = extra.slice(nameTail.length);
      if (!mentions.includes(opt.jid)) mentions.push(opt.jid);
      return `@${digitsOf(opt.jid)}${extra}${words.slice(consumed).join('')}`;
    }
    return whole;
  });
  return { text: out, mentions };
}

/**
 * What follows the name in its last word: the last `n` letters/digits and
 * any punctuation after them ("tymer's," with n=1 -> "'s,"; "tymer," -> ",").
 */
function tailAfterName(word, n) {
  if (n <= 0) {
    const m = word.match(/[\p{L}\p{N}]([^\p{L}\p{N}]*)$/u);
    return m ? m[1] : '';
  }
  let count = 0;
  for (let i = word.length - 1; i >= 0; i -= 1) {
    if (/[\p{L}\p{N}]/u.test(word[i])) count += 1;
    if (count === n) {
      let start = i;
      while (start > 0 && !/[\p{L}\p{N}]/u.test(word[start - 1])) start -= 1; // keep the ' in 's
      return word.slice(start);
    }
  }
  return '';
}
