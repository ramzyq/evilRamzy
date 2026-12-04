/**
 * One bot per WhatsApp login. Two copies sharing data/baileys_auth would keep
 * knocking each other offline, so the second one exits with code 3 (the
 * keeper script waits and checks again later).
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const LOCK = path.join(config.dataDir, 'bot.lock');

function alive(pid) {
  try {
    process.kill(pid, 0); // signal 0 = "does it exist?", works on Windows too
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists but not ours to signal
  }
}

/** Take the lock; false if another live copy holds it. */
export function acquireLock() {
  try {
    const pid = Number.parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
    if (pid && pid !== process.pid && alive(pid)) return false;
  } catch {
    // no lock file yet
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(LOCK, String(process.pid));
  return true;
}

export function releaseLock() {
  try {
    if (Number.parseInt(fs.readFileSync(LOCK, 'utf8'), 10) === process.pid) fs.rmSync(LOCK, { force: true });
  } catch {
    // already gone
  }
}
