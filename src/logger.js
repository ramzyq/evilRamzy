import pino from 'pino';
import { config } from './config.js';

export const logger = pino({ level: config.logLevel, base: undefined });

// Baileys is extremely chatty; only surface its real problems.
export const baileysLogger = pino({ level: 'error', base: undefined });
