import { pino } from 'pino';
import { runtimeEnv } from './runtimeEnv.js';

/**
 * Application-wide structured logger.
 * Emits newline-delimited JSON at the configured log level.
 *
 * Writes to STDERR (fd 2), not stdout. Logs are diagnostics; stdout is left as a clean data
 * channel for the CLIs that print machine-readable output there — the staging seed prints ONLY
 * the token to stdout, with its summary and every log on stderr, and an info line on stdout used
 * to corrupt that channel. Railway captures both streams, so production log collection is
 * unchanged by the move.
 */
export const logger = pino({ level: runtimeEnv.LOG_LEVEL }, process.stderr);
