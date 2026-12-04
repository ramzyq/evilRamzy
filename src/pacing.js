/**
 * How long the bot pauses to look human, by REPLY_DELAYS:
 *   off     - no artificial pauses at all
 *   fast    - short pauses (default): replies land a second or two after the model answers
 *   natural - realistic phone typing speed (several seconds per message)
 * "typing..." is shown while the model is thinking in every mode, so the
 * person sees a reaction immediately either way.
 */
import { config } from './config.js';
import { randomBetween } from './util.js';

/** Typing time for one message before it's sent. */
export function typingMs(text) {
  const len = String(text ?? '').length;
  switch (config.replyDelays) {
    case 'off':
      return 0;
    case 'natural':
      return Math.min(9000, 700 + len * randomBetween(110, 160));
    default:
      return Math.min(2000, 250 + len * 15);
  }
}

/** Minimum time between a message arriving and the first reply (overlaps the model call). */
export function noticeMs(inGroup) {
  switch (config.replyDelays) {
    case 'off':
      return 0;
    case 'natural':
      return randomBetween(800, inGroup ? 4000 : 2500);
    default:
      return inGroup ? randomBetween(300, 1200) : 0;
  }
}

/** Pause between double-texted messages. */
export function bubbleGapMs() {
  switch (config.replyDelays) {
    case 'off':
      return 0;
    case 'natural':
      return randomBetween(300, 1200);
    default:
      return randomBetween(150, 500);
  }
}
