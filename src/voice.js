/**
 * Voice replies: the bot answers with a real WhatsApp voice note when someone
 * asks for one ("reply in a voice note", "voice note me") and, by default,
 * when someone sends it a voice note.
 *
 * Gemini's speech models read the reply aloud (free tier); ffmpeg turns that
 * into OGG/Opus, the only format WhatsApp plays as a voice note. Without
 * ffmpeg on the machine (PATH, FFMPEG_PATH, or a winget install) the feature
 * stays off and replies are text.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { logger } from './logger.js';

const TTS_MODELS = ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts'];
const TTS_TIMEOUT_MS = 60_000;
export const MAX_SPOKEN_CHARS = 700; // about 45 seconds of speech

// "reply with a voice note", "send me voice", "voice note me", "say it", "talk to me"
const VOICE_ASK =
  /\b(want|need|give me|gimme|can i get|i fit get|make i hear)\b.{0,12}\b(voice ?notes?|voice ?messages?|vn|audio|your voice)\b|\bsing\b.{0,20}\b(for|to)\s+(me|us)\b|\bsing (me|us|a song|something)\b|\bnarrate\b|\b(read|tell)\b.{0,25}\b(out ?loud|aloud)\b|\b(voice ?note|voice ?message|vn)\s+(me|it|abeg|pls|please)\b|\b(in|with|by|as|via) (a )?(voice ?note|voice|audio|vn)\b|\b(reply|answer|respond|talk|say (it|that|am))\b.{0,20}\b(voice|audio|vn)\b|\b(send|drop)\b.{0,10}\b(voice|audio|vn)\b|\b(talk|speak) to me\b|\b(using|use|through|for) (a |the )?(voice ?note|audio|vn)\b|\b(i said|i asked for|i wanted|i want|where('?s| is) (the|my)|still no|no) (a |the )?(voice ?note|vn|audio)\b|^\W*(a |the )?(voice ?note|vn)( pls| please| abeg)?\W*$/i;

/** Does a message ask for the answer as a voice note? */
export function wantsVoiceReply(text) {
  return VOICE_ASK.test(String(text ?? ''));
}

// --- finding ffmpeg ----------------------------------------------------------

let ffmpegCache; // string | null once looked up

function candidates() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const list = [];
  if (process.env.FFMPEG_PATH) list.push(process.env.FFMPEG_PATH);
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) if (dir) list.push(path.join(dir, exe));
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    list.push(path.join(local, 'Microsoft', 'WinGet', 'Links', exe));
    // winget's Gyan.FFmpeg package unpacks under WinGet\Packages\Gyan.FFmpeg_...\ffmpeg-*\bin
    const pkgs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const pkg of fs.readdirSync(pkgs).filter((d) => /ffmpeg/i.test(d))) {
        for (const sub of fs.readdirSync(path.join(pkgs, pkg))) list.push(path.join(pkgs, pkg, sub, 'bin', exe));
      }
    } catch {
      // no winget packages folder
    }
    list.push('C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe');
  }
  return list;
}

/** Path to an ffmpeg executable, or null. Looked up once (and again after a miss, every 10 min). */
export function ffmpegPath() {
  if (ffmpegCache) return ffmpegCache;
  if (ffmpegCache === null && Date.now() - lastMiss < 10 * 60 * 1000) return null;
  ffmpegCache = candidates().find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }) ?? null;
  if (!ffmpegCache) lastMiss = Date.now();
  return ffmpegCache;
}
let lastMiss = 0;

export function voiceEnabled() {
  return Boolean(config.voiceReplies && config.gemini.apiKey && ffmpegPath());
}

// --- speech --------------------------------------------------------------------

export const DEFAULT_ACCENT =
  'natural Ghanaian English accent, as spoken by young people in Accra and Kumasi whose first language is Twi (Akan): syllable-timed rhythm, full clear vowels, Ghanaian intonation. Not American, not British, not Nigerian';

/**
 * How someone asked it to sound, from their message: an accent ("in a british
 * accent", "with a nigerian voice") and/or a delivery ("whisper it", "say it
 * slowly"). Only plain words are kept, so nothing can be smuggled into the
 * prompt. Returns { accent, delivery } with '' for whatever wasn't asked.
 */
export function voiceStyleFrom(text) {
  // "reply in a voice note with a british accent": the voice-note part isn't the accent.
  const t = String(text ?? '').toLowerCase().replace(/\b(?:in|with|as|via|by)\s+(?:an?\s+)?(?:voice ?notes?|voice ?messages?|vn|audio)\b/g, ' ');
  const clean =(s) => String(s ?? '').replace(/[^a-z\s-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const accent = clean(t.match(/\b(?:in|with|using)\s+(?:an?\s+|the\s+)?([a-z][a-z\s-]{1,30}?)\s+(?:accent|voice)\b/)?.[1]);
  const delivery = [];
  if (/\bwhisper/.test(t)) delivery.push('whispering');
  if (/\b(shout|yell)/.test(t)) delivery.push('shouting, loud');
  if (/\bslow(ly)?\b/.test(t)) delivery.push('slowly');
  if (/\b(fast|quickly)\b/.test(t)) delivery.push('fast');
  for (const mood of ['excited', 'angry', 'sad', 'calm', 'serious', 'dramatic', 'sarcastic', 'happy', 'sleepy', 'romantic']) {
    if (new RegExp(`\\b${mood}(ly)?\\b`).test(t)) delivery.push(mood);
  }
  return { accent: accent && !/^(a|my|your|his|her|the)$/.test(accent) ? accent : '', delivery: delivery.join(', ') };
}

/**
 * The speech model's prompt, in the director's-notes layout its makers use:
 * notes for how to sound, then a TRANSCRIPT section that is the only thing
 * spoken. (Style mixed into the text itself sometimes got read out loud, and
 * these models refuse a separate system instruction.)
 */
export function speechPrompt(text, { accent = '', delivery = '' } = {}) {
  return `# AUDIO PROFILE
${accent ? 'A young university student.' : 'A young Ghanaian university student in Accra, born and raised in Ghana.'}

## DIRECTOR'S NOTES
Accent: ${accent ? `${accent} accent` : DEFAULT_ACCENT}.
Delivery: ${delivery || 'relaxed, warm, casual, like a voice note to friends. normal speed'}.
Read ONLY the transcript below. Never read these notes or the headings.

## TRANSCRIPT
${text}`;
}

/**
 * Is a clip far longer than its words need? Then the model said more than
 * it was given (or stalled), and the reply goes out as text instead.
 * People speak about 2-3 words a second; allow plenty of slack.
 */
export function tooLongForWords(seconds, text) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean).length;
  return seconds > words * 0.75 + 4;
}

/** Strip what shouldn't be read aloud: links, emoji, markdown, bubble splits. */
export function speakable(text) {
  return String(text ?? '')
    .replace(/\|{2,}/g, '\n')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/\s*\n\s*/g, '. ')
    .replace(/[*_~`]/g, '')
    .replace(/\p{Extended_Pictographic}\uFE0F?/gu, '')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_SPOKEN_CHARS);
}

/** Gemini speech: { pcm (16-bit mono), rate } or { error }. */
async function synthesize(text, style) {
  for (const model of TTS_MODELS) {
    try {
      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: speechPrompt(text, style) }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.voiceName } } },
          },
        }),
        signal: AbortSignal.timeout(TTS_TIMEOUT_MS),
      });
      const data = await resp.json().catch(() => ({}));
      const part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
      if (!resp.ok || !part) {
        logger.warn({ model, status: resp.status, err: String(data.error?.message ?? '').slice(0, 160) }, 'speech failed');
        continue;
      }
      return decodeAudio(Buffer.from(part.inlineData.data, 'base64'), part.inlineData.mimeType);
    } catch (err) {
      logger.warn({ model, err: err.message }, 'speech failed');
    }
  }
  return { error: 'tts' };
}

/** A WAV file or raw L16 PCM -> { pcm, rate }. */
export function decodeAudio(buf, mimeType = '') {
  if (buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF') {
    const rate = buf.readUInt32LE(24);
    // find the "data" chunk
    let off = 12;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'data') return { pcm: buf.subarray(off + 8, off + 8 + size), rate };
      off += 8 + size + (size % 2);
    }
    return { pcm: buf.subarray(44), rate };
  }
  const rate = Number(String(mimeType).match(/rate=(\d+)/)?.[1] ?? 24000);
  // L16 from the API is little-endian already (despite the name).
  return { pcm: buf, rate };
}

/** PCM -> OGG/Opus with ffmpeg. */
function toOpus(pcm, rate) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      ffmpegPath(),
      ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
        '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-application', 'voip', '-f', 'ogg', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024, timeout: 30_000 },
      (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).slice(0, 200))) : resolve(stdout)),
    );
    child.stdin.end(pcm);
  });
}

/**
 * Turn reply text into a voice note: { buffer, seconds } or { error }.
 * error: 'off' (no ffmpeg / switched off) | 'empty' | 'tts' | 'encode'.
 */
export async function textToVoice(text, style = {}) {
  if (!voiceEnabled()) return { error: 'off' };
  const words = speakable(text);
  if (!words) return { error: 'empty' };
  const started = Date.now();
  const audio = await synthesize(words, style);
  if (audio.error) return audio;
  const spokenSeconds = audio.pcm.length / 2 / audio.rate;
  if (tooLongForWords(spokenSeconds, words)) {
    logger.warn({ seconds: Math.round(spokenSeconds), words: words.split(/\s+/).length }, 'voice clip longer than its words, sending text instead');
    return { error: 'tts' };
  }
  try {
    const buffer = await toOpus(audio.pcm, audio.rate);
    const seconds = Math.max(1, Math.round(audio.pcm.length / 2 / audio.rate));
    logger.info({ seconds, bytes: buffer.length, ms: Date.now() - started }, 'voice note made');
    return { buffer, seconds };
  } catch (err) {
    logger.warn({ err: err.message }, 'voice encode failed');
    return { error: 'encode' };
  }
}

export function _resetFfmpeg() {
  ffmpegCache = undefined;
  lastMiss = 0;
}
