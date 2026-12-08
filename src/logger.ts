import { pino } from 'pino';
import { runtimeEnv } from './runtimeEnv.js';
import { reportError } from './observability/sentry.js';

/**
 * Application-wide structured logger.
 * Emits newline-delimited JSON at the configured log level.
 *
 * Writes to STDERR (fd 2), not stdout. Logs are diagnostics; stdout is left as a clean data
 * channel for the CLIs that print machine-readable output there — the staging seed prints ONLY
 * the token to stdout, with its summary and every log on stderr, and an info line on stdout used
 * to corrupt that channel. Railway captures both streams, so production log collection is
 * unchanged by the move.
 *
 * saas-2.7: an `error`/`fatal` line that carries an Error (`logger.error({ err }, 'msg')`) is also
 * reported to Sentry — a no-op unless SENTRY_DSN is set (src/observability/sentry.ts). Only the
 * Error goes (scrubbed); the rest of the log object never does. `where` = the log message, a fixed
 * string written in code.
 */
export const logger = pino(
  {
    level: runtimeEnv.LOG_LEVEL,
    hooks: {
      logMethod(args, method, level) {
        if (level >= 50) {
          const first = args[0] as unknown;
          const err = first instanceof Error ? first : first && typeof first === 'object' ? (first as { err?: unknown }).err : undefined;
          if (err instanceof Error) {
            const msg = args.find((a, i) => i > 0 && typeof a === 'string') as string | undefined;
            reportError(err, { where: msg?.slice(0, 120) });
          }
        }
        return method.apply(this, args);
      },
    },
  },
  process.stderr,
);
