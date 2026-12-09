/**
 * "!" commands. A different prefix from Steeze Smartbot's "/" on purpose, so a
 * single "/help" never sets off both bots at once.
 *
 * handle() returns a string to send, an action object for index.js
 * ({ roast } | { find }), or null for "say nothing".
 */
import { config } from './config.js';
import { bufferSize, clearBuffer, profileFor, profileText, resetGroup, REVIEW_LINES } from './learning.js';
import { addLore, forgetLore, lessonsList, loreFor, removeLesson } from './memory.js';
import { CHAOS } from './policy.js';
import { imageGenEnabled } from './images.js';
import { ffmpegPath, voiceEnabled } from './voice.js';
import { stickerCounts } from './stickers.js';
import { store } from './store.js';
import { gpaCommand } from './gpa.js';
import * as library from './library.js';
import { hasImage, isGroupJid, jidDigits, mentionedJids, quotedInfoOf, unwrapMessage } from './util.js';

const PUBLIC = new Set([
  'help', 'explain', 'generate', 'gen', 'make', 'style', 'learn', 'roast', 'find', 'book', 'read', 'news', 'image', 'draw', 'imagine',
  'gpa', 'cgpa', 'files', 'file', 'library',
  'quiz', 'leaderboard', 'lb', 'stopquiz', 'remind', 'reminders', 'sticker', 'cedi', 'rate', 'convert', 'score', 'tips', 'odds', 'code', 'song', 'transcribe', 'tr', 'spicy', 'flirt', 'optout', 'optin', 'remember', 'lore', 'lessons', 'id', 'whois',
]);

/** Commands only admins can run (everyone else is told so). */
const ADMIN_ONLY = new Set(['forget', 'unlearn', 'chaos', 'roastmode', 'spicymode', 'livebets', 'intro', 'off', 'on', 'mute', 'unmute', 'status']);

const CHAOS_LABELS = {
  0: 'chilled (only talks when called)',
  1: 'mischievous',
  2: 'troublemaker (default)',
  3: 'unhinged',
};

const ROAST_LABELS = {
  0: 'off, no roasting at all',
  1: 'mild, light teasing only',
  2: 'normal',
  3: 'savage',
};
const ROAST_BY_NAME = { off: 0, mild: 1, light: 1, normal: 2, medium: 2, savage: 3, max: 3 };

const p = () => config.commandPrefix;

export function parse(text) {
  if (!text.startsWith(config.commandPrefix)) return null;
  const [rawName, ...rest] = text.slice(config.commandPrefix.length).trim().split(/\s+/);
  return { name: (rawName ?? '').toLowerCase(), args: rest };
}

function helpText(isAdmin) {
  const lines = [
    `just talk to me lol. tag me, reply me, or call my name. ask for anything, links and books too`,
    '',
    `${p()}explain <anything> - proper step-by-step explanation (or reply to a message / picture with it)`,
    `${p()}generate <what> - quiz, notes, slides, flashcards, exam questions or anything else, as pdf / docx / pptx. from a topic, or send/reply to a pdf, slides, doc or picture`,
    `${p()}roast - reply someone's message (or @ them) and i cook them`,
    `${p()}read <link or site> [question] - i open it and tell you what's there (or reply to a message with a link)`,
    ...(imageGenEnabled() ? [`${p()}image <what to draw> - i make you a picture (or just say "evilramzy draw me ...")`] : []),
    `${p()}news - latest ghana + world headlines (${p()}news ghana / ${p()}news world / ${p()}news <topic>)`,
    `${p()}quiz [topic] - quiz battle, first right answer gets the point (${p()}quiz 10 networking). ${p()}leaderboard for the week`,
    `${p()}gpa A 3 B+ 3 C 2 - semester gpa from grades (or marks) and credits. or ask me "my cgpa is 3.2 after level 200, what do i need for first class?" (UG rules)`,
    `${p()}files <words> - find a file someone posted here (${p()}files dcit 201 slides). ${p()}file <number> sends it`,
    `${p()}remind <what> <when> - i tag you when it's time (or "evilramzy remind me to ... friday 6pm"). ${p()}reminders to see / cancel`,
    `${p()}sticker - reply a picture and i make it a sticker${imageGenEnabled() ? ' (or ' + p() + 'sticker <idea> and i draw one)' : ''}`,
    `voice notes - send me one (reply me or in dm) and i'll answer it${voiceEnabled() ? ' (in a voice note too)' : ''}. ${p()}transcribe on a voice note writes it out`,
    ...(voiceEnabled() ? ['say "evilramzy reply in a voice note" and i talk back 🎙️'] : []),
    `${p()}song <lyrics or description> - i find the song. or reply a voice note of someone singing/humming with ${p()}song`,
    `${p()}cedi [amount currency] - today's rates (${p()}cedi 50 usd)`,
    `${p()}score [team or league] - live score, scorers, next match (${p()}score man u, ${p()}score epl table). or just ask me`,
    `${p()}tips [team / league / number / 10 odds / safe / risky] - match analysis and picks: form, h2h, injuries, odds (${p()}tips arsenal, ${p()}tips 5, ${p()}tips 10 odds safe). then "book it" or ${p()}code for a sportybet booking code`,
    `${p()}find <anything> / ${p()}book <title> - if you like commands`,
    `${p()}remember <thing> - save an inside joke`,
    `${p()}lore - everything i remember about this chat`,
    `${p()}lessons - mistakes people corrected me on (i don't repeat them)`,
    `${p()}spicy off - no 18+ stuff with you (${p()}spicy on to undo)`,
    `${p()}flirt off - no flirting with you at all (${p()}flirt on to undo)`,
    `${p()}optout - don't roast me (${p()}optin to undo)`,
    `${p()}style - what i've picked up about how this group texts`,
    `${p()}learn me off - don't learn from my messages (${p()}learn me on to undo)`,
    `${p()}id / ${p()}whois - ids, for setup`,
  ];
  if (isAdmin) {
    lines.push(
      '',
      '*admin*',
      `${p()}chaos 0-3 - how wild i am in this group`,
      `${p()}roastmode 0-3 - how hard i roast in this chat (off / mild / normal / savage)`,
      `${p()}learn on / off / reset - learning this group's style (reset forgets it)`,
      `${p()}spicymode on/off - 18+ in this group (on by default)`,
      `${p()}livebets on/off - live (in-play) games in betting slips in this chat (off by default; your own requests can always ask for them)`,
      `${p()}library on/off - keep files posted here for ${p()}files (on by default). ${p()}files delete <number> removes one`,
      `${p()}forget <number> - delete a memory (numbers from ${p()}lore)`,
      `${p()}unlearn <number> - drop a learned correction (numbers from ${p()}lessons)`,
      `${p()}off / ${p()}on - shut me up / let me loose here`,
      `${p()}mute / ${p()}unmute - reply to or @ someone`,
      `${p()}status - usage and settings`,
      `${p()}intro - post my intro in this group again`,
    );
  }
  return lines.join('\n');
}

/** Target of a command: the replied-to sender, else the first @mention. */
function targetOf(msg) {
  const quoted = quotedInfoOf(msg);
  if (quoted?.participant) return quoted.participant;
  return mentionedJids(msg)[0] ?? '';
}

function onOff(arg) {
  const a = String(arg ?? '').toLowerCase();
  if (['on', 'yes', 'true'].includes(a)) return true;
  if (['off', 'no', 'false', 'stop'].includes(a)) return false;
  return null;
}

export function handle({ msg, chatJid, text, isAdmin, senderIds }) {
  const cmd = parse(text);
  if (!cmd || !cmd.name) return null;
  if (!PUBLIC.has(cmd.name) && !isAdmin) {
    // Say so instead of going quiet, so people know the bot heard them.
    return ADMIN_ONLY.has(cmd.name)
      ? `that one's for admins only. ${p()}help shows what you can use`
      : `don't know "${p()}${cmd.name}". ${p()}help shows what i can do`;
  }
  const inGroup = isGroupJid(chatJid);
  const rest = cmd.args.join(' ').trim();

  switch (cmd.name) {
    case 'help':
      return helpText(isAdmin);

    case 'roast': {
      if (store.roastLevel(chatJid) === 0) return 'roasting is off in here. ask an admin to turn it back on';
      const target = targetOf(msg);
      if (!target) return `roast who? reply their message or @ them. i'm chaotic not psychic`;
      return { roast: { targetJid: target } };
    }

    case 'generate':
    case 'gen':
    case 'make': {
      // A request ("20-question quiz as pdf"), a source (file / picture, on this
      // message or the one replied to), or both.
      const quoted = quotedInfoOf(msg);
      const hasFile = Boolean(unwrapMessage(msg?.message)?.documentMessage || quoted?.unwrapped?.documentMessage);
      if (!rest && !hasFile && !hasImage(msg) && !quoted?.hasImage) {
        return [
          'what should i make? examples:',
          `${p()}generate 20-question quiz on SQL joins as pdf`,
          `${p()}generate summary notes as docx  (send it with a pdf / slides / doc, or reply to one)`,
          `${p()}generate slides on cloud computing`,
          `${p()}generate 30 flashcards on photosynthesis`,
          `${p()}generate 8 exam questions with model answers`,
          'formats: pdf, docx (word) or pptx (powerpoint)',
        ].join('\n');
      }
      return { generate: { ask: rest } };
    }

    case 'explain': {
      // Something to explain: text after the command, the message it replies
      // to, or a picture (on this message or the one replied to).
      if (!rest && !quotedInfoOf(msg) && !hasImage(msg)) {
        return `explain what? ${p()}explain <topic or question>, or reply to a message or picture with ${p()}explain`;
      }
      return { explain: { topic: rest } };
    }

    case 'find':
    case 'book': {
      if (!rest) return cmd.name === 'book' ? 'which book? title and author abeg' : 'find what?';
      if (!config.searchEnabled) return 'web search is off on this bot';
      return { find: { query: cmd.name === 'book' ? `free legal pdf/online copy of the textbook: ${rest}` : rest } };
    }

    case 'read': {
      const quotedText = quotedInfoOf(msg)?.text ?? '';
      if (!rest && !/https?:\/\//i.test(quotedText)) {
        return `read what? ${p()}read <link or site name> [your question], e.g. ${p()}read myjoyonline.com or ${p()}read ug.edu.gh when do admissions close`;
      }
      return { read: { target: rest, quotedText } };
    }

    case 'image':
    case 'draw':
    case 'imagine':
      if (!imageGenEnabled()) return "making images isn't set up on this bot yet";
      if (!rest) return `draw what? e.g. ${p()}image a trotro flying over accra at sunset, cartoon style`;
      return { image: { prompt: rest } };

    case 'news':
      if (!config.news) return 'news is off on this bot';
      return { news: { arg: rest } };

    case 'gpa':
    case 'cgpa': {
      if (!rest) {
        return [
          '*gpa (UG rules)*',
          `${p()}gpa A 3 B+ 3 C 2 - semester gpa (grade then credits; marks like 72 work too, credits default to 3)`,
          'or just ask me: "evilramzy my cgpa is 3.2 after level 200, what do i need for first class?" or give each level\'s gpa for an exact answer',
          'UG weights levels 100:200:300:400 as 1:1:2:2. first class 3.60+, second upper 3.00+, second lower 2.00+, third 1.50+, pass 1.00+',
          "i don't keep anyone's grades",
        ].join('\n');
      }
      // A plain list of grades is worked out here; anything else goes to the
      // chat model, which calls the same calculator.
      return gpaCommand(rest) ?? { gpa: { ask: rest } };
    }

    case 'files': {
      if (!inGroup) return 'the file library is per group. use it in the group';
      const del = rest.match(/^(delete|remove|del|rm)\s+#?(\d+)$/i);
      if (del) {
        const outcome = library.deleteFile(chatJid, del[2], senderIds, isAdmin);
        return outcome === 'ok' ? `deleted file ${del[2]}` : outcome === 'gone' ? `no file ${del[2]} here` : 'only whoever posted it (or an admin) can delete that one';
      }
      const get = rest.match(/^(get\s+)?#?(\d+)$/i);
      if (get) return { sendFile: { id: Number(get[2]) } };
      const count = library.fileCount(chatJid);
      if (!count) {
        return store.libraryOn(chatJid) && config.library
          ? 'no files saved here yet. anything people post from now on (pdfs, slides, docs) i keep, so you can find it later'
          : 'the file library is off in this group';
      }
      if (!rest) {
        return [`*latest files* (${count} saved)`, ...library.recent(chatJid, 10).map(library.line), '', `${p()}file <number> to get one, ${p()}files <words> to search`].join('\n');
      }
      const found = library.search(chatJid, rest, 8);
      if (!found.length) return `nothing matching "${rest}" in the files posted here. ${p()}files shows the latest`;
      return [...found.map(library.line), '', `${p()}file <number> to get it`].join('\n');
    }

    case 'file': {
      if (!inGroup) return 'the file library is per group. use it in the group';
      const id = rest.match(/^#?(\d+)$/)?.[1];
      if (!id) return `${p()}file <number>. ${p()}files <words> finds the number`;
      return { sendFile: { id: Number(id) } };
    }

    case 'library': {
      if (!inGroup) return 'the file library is per group. use it in the group';
      const want = onOff(rest);
      if (want === null) {
        const on = config.library && store.libraryOn(chatJid);
        return `file library is ${on ? 'on' : 'off'} here: ${library.fileCount(chatJid)} files saved.${isAdmin ? ` ${p()}library on/off to change` : ''}`;
      }
      if (!isAdmin) return "that one's for admins only";
      store.setLibrary(chatJid, want);
      return want ? 'ok, i keep files posted here from now on' : 'ok, i stop keeping files posted here (the saved ones stay; admins can delete with ' + p() + 'files delete <number>)';
    }

    case 'quiz':
      if (!inGroup) return 'quizzes are for groups. start one in the group';
      return { quiz: { args: rest } };
    case 'stopquiz':
      return { stopQuiz: true };
    case 'leaderboard':
    case 'lb':
      return { leaderboard: true };

    case 'remind':
      if (!rest) return `remind you of what, and when? e.g. ${p()}remind submit the assignment friday 6pm`;
      return { remind: { request: `remind me ${rest}` } };
    case 'reminders':
      return { reminders: { args: rest } };

    case 'sticker':
      return { sticker: { prompt: rest } };

    case 'cedi':
    case 'rate':
    case 'convert':
      return { cedi: { args: rest } };
    case 'score':
      return { score: { args: rest } };
    case 'tips':
    case 'odds':
      return { tips: { args: rest } };
    case 'code':
      return /^(cancel|stop)\b/i.test(rest) ? { cancelBooking: true } : { bookSlip: true };

    case 'song':
      return { song: { description: rest } };
    case 'transcribe':
    case 'tr':
      return { transcribe: true };

    case 'spicy': {
      const v = onOff(cmd.args[0]);
      if (v === null) {
        const on = !store.spicyOptedOut(senderIds);
        return `18+ with you is ${on ? 'on 😏' : 'off 😇'}. ${p()}spicy ${on ? 'off' : 'on'} to switch`;
      }
      store.setListMembership('noSpicy', senderIds, !v);
      return v ? 'welcome back 😏🌶️' : 'okay okay, keeping it clean with you 😇';
    }

    case 'flirt': {
      const v = onOff(cmd.args[0]);
      if (v === null) {
        const on = !store.flirtOptedOut(senderIds);
        return `flirting with you is ${on ? 'on' : 'off'}. ${p()}flirt ${on ? 'off' : 'on'} to switch`;
      }
      store.setListMembership('noFlirt', senderIds, !v);
      return v ? 'ah so you missed me 😌' : "fine. strictly business with you now. your loss tho";
    }

    case 'optout':
      store.setListMembership('optedOut', senderIds, true);
      return `fine, no roasting you. soft life chosen 🕊️`;

    case 'optin':
      store.setListMembership('optedOut', senderIds, false);
      return `welcome back to the arena 😈`;

    case 'remember': {
      if (!rest) return `remember what? ${p()}remember <the joke>`;
      return addLore(chatJid, rest, { pinned: true }) ? 'noted 😂 never forgetting that' : 'i already know that one';
    }

    case 'lore': {
      const lore = loreFor(chatJid);
      if (!lore.length) return "nothing yet. this chat is boring or y'all just met";
      return lore.map((l, i) => `${i + 1}. ${l}`).join('\n');
    }

    case 'lessons': {
      const lessons = lessonsList();
      if (!lessons.length) return "no corrections learned yet. when i get something wrong, tell me the right thing and i'll remember it";
      return ['*things people corrected me on* (i use these everywhere)', ...lessons.map((l, i) => `${i + 1}. ${l}`), ...(isAdmin ? ['', `${p()}unlearn <number> removes one`] : [])].join('\n');
    }

    case 'unlearn': {
      const removed = removeLesson(Number.parseInt(cmd.args[0] ?? '', 10));
      return removed ? `unlearned: "${removed}"` : `use ${p()}unlearn <number> from ${p()}lessons`;
    }

    case 'forget': {
      const removed = forgetLore(chatJid, Number.parseInt(cmd.args[0] ?? '', 10));
      return removed ? `forgotten: "${removed}"` : `use ${p()}forget <number> from ${p()}lore`;
    }

    case 'id':
      return `your ids: ${senderIds.join(', ') || 'unknown'}\nchat: ${chatJid}`;

    case 'whois': {
      const target = targetOf(msg);
      if (!target) return `reply a message with ${p()}whois`;
      return `that sender: ${jidDigits(target)} (${target})\nput it in NEMESIS_NUMBERS if it's ${config.nemesisName}`;
    }

    case 'chaos': {
      if (!inGroup) return 'use this inside a group';
      const level = Number.parseInt(cmd.args[0] ?? '', 10);
      if (!(level in CHAOS)) {
        return `chaos here: ${store.chaos(chatJid)}, ${CHAOS_LABELS[store.chaos(chatJid)]}. set with ${p()}chaos 0-3`;
      }
      store.setGroup(chatJid, { chaos: level });
      return `chaos ${level}: ${CHAOS_LABELS[level]}`;
    }

    case 'roastmode': {
      const arg = String(cmd.args[0] ?? '').toLowerCase();
      const level = arg in ROAST_BY_NAME ? ROAST_BY_NAME[arg] : Number.parseInt(arg, 10);
      const here = inGroup ? 'in here' : 'in this chat';
      if (!(level in ROAST_LABELS)) {
        const now = store.roastLevel(chatJid);
        return `roasting ${here}: ${now} (${ROAST_LABELS[now]}). set with ${p()}roastmode 0-3 or off / mild / normal / savage`;
      }
      store.setGroup(chatJid, { roast: level });
      return `roasting ${here} set to ${level}: ${ROAST_LABELS[level]}`;
    }

    case 'livebets': {
      const v = onOff(cmd.args[0]);
      const here = inGroup ? 'in here' : 'in this chat';
      if (v === null) return `live games in slips ${here}: ${store.liveBets(chatJid) ? 'on' : 'off'}. ${p()}livebets on / off`;
      store.setGroup(chatJid, { liveBets: v });
      return v ? `live games can go in slips ${here} now ⚽🔴 (when someone asks for them)` : `no live games in slips ${here}`;
    }

    case 'spicymode': {
      if (!inGroup) return 'use this inside a group';
      const v = onOff(cmd.args[0]);
      if (v === null) return `18+ here is ${store.groupSpicy(chatJid) ? 'on' : 'off'}`;
      store.setGroup(chatJid, { spicy: v });
      return v ? '18+ back on in here 🌶️' : 'okay, keeping this group clean';
    }

    case 'style': {
      if (!inGroup) return 'use this inside a group';
      if (!store.groupLearns(chatJid)) return `learning is off in this group. an admin can turn it on with ${p()}learn on`;
      const text = profileText(profileFor(chatJid));
      const pending = bufferSize(chatJid);
      if (!text) return `still learning how this group texts (${pending} messages so far, first notes after ${REVIEW_LINES}, or within a day)`;
      return `*how this group texts (what i've picked up)*\n${text}`;
    }

    case 'learn': {
      const [a, b] = cmd.args.map((x) => String(x).toLowerCase());
      // Personal opt-out, anyone: "!learn me off" / "!learn me on".
      if (a === 'me') {
        const off = b === 'off' || b === 'no';
        store.setListMembership('noLearn', senderIds, off);
        return off ? "okay, i won't learn from your messages" : "okay, i'll learn from your messages again";
      }
      if (!isAdmin) return `that one's for admins only. ${p()}learn me off / ${p()}learn me on is yours to use`;
      if (!inGroup) return 'use this inside a group';
      if (a === 'reset') {
        resetGroup(chatJid);
        return 'forgot everything i learned about how this group texts';
      }
      const v = onOff(a);
      if (v === null) return `learning in this group is ${store.groupLearns(chatJid) ? 'on' : 'off'}. ${p()}learn on / off / reset`;
      store.setGroup(chatJid, { learn: v });
      if (!v) clearBuffer(chatJid); // nothing pending is kept once it's off
      return v
        ? "learning on. i'll pick up how this group texts"
        : `learning off. i've dropped the messages i hadn't reviewed yet (the current style notes stay until you ${p()}learn reset)`;
    }

    case 'intro':
      if (!inGroup) return 'use this inside a group';
      return { intro: true };

    case 'off':
      if (!inGroup) return 'use this inside a group';
      store.setGroup(chatJid, { enabled: false });
      return `okay i'll keep quiet here. ${p()}on when you miss me (you will)`;

    case 'on':
      if (!inGroup) return 'use this inside a group';
      store.setGroup(chatJid, { enabled: true });
      return `i'm back 😈`;

    case 'mute':
    case 'unmute': {
      const target = targetOf(msg);
      if (!target) return 'reply to or @ the person';
      store.setListMembership('muted', [jidDigits(target)], cmd.name === 'mute');
      return cmd.name === 'mute' ? 'muted. they no longer exist to me' : 'unmuted';
    }

    case 'status': {
      const u = store.usage();
      const cap = config.monthlyTokenCap ? `${u.tokens}/${config.monthlyTokenCap}` : `${u.tokens} (no cap)`;
      return [
        `model: ${config.gemini.model}`,
        `tokens this month: ${cap}, requests: ${u.requests}`,
        inGroup
          ? `this group: ${store.groupEnabled(chatJid) ? 'on' : 'off'}, chaos ${store.chaos(chatJid)}, roast ${store.roastLevel(chatJid)}, 18+ ${store.groupSpicy(chatJid) ? 'on' : 'off'}, ${loreFor(chatJid).length} memories`
          : '',
        `stickers: ${stickerCounts().described} ready / ${stickerCounts().total} saved`,
        `link finding: ${config.googleSearch ? 'google search' : config.bookSearch ? 'free book search' : 'off'}`,
        `looking things up: ${config.webSearch ? (config.tavilyKey ? 'web + wikipedia + news' : 'wikipedia + news (no TAVILY_API_KEY, so no general web)') : 'off'}`,
        `news: ${config.news ? 'on' : 'off'}`,
        `images: ${imageGenEnabled() ? `on (${config.imageDailyLimit} a day)` : 'off'}`,
        `voice replies: ${voiceEnabled() ? `on (${config.voiceName}${config.voiceBack ? ', answers voice notes with voice' : ''})` : config.voiceReplies && !ffmpegPath() ? 'off (ffmpeg not installed)' : 'off'}`,
        `nemesis ids configured: ${config.nemesisNumbers.length}`,
      ]
        .filter(Boolean)
        .join('\n');
    }

    default:
      return `don't know "${p()}${cmd.name}". ${p()}help shows what i can do`;
  }
}
