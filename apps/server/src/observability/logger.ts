import pino, { type Logger } from 'pino';

/**
 * Structured logging.
 *
 * JSON in every environment, including development. A log line that is easy to read in
 * a terminal and impossible to query is a line nobody looks at once the service is
 * deployed, and having two formats means the one that matters is the one never tested.
 *
 * Every line carries `instanceId`; document and connection lines add `docId` and
 * `clientId`, which is what makes "what happened to this document" answerable.
 */
export function createLogger(instanceId: string, level = process.env.LOG_LEVEL ?? 'info'): Logger {
  return pino({
    level,
    base: { instanceId },
    // Seconds are what Prometheus and every log tool expect; pino's default is millis.
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      // A log line must never be the place a session or a ticket leaks.
      paths: ['req.headers.cookie', 'ticket', '*.ticket', 'password', '*.password'],
      censor: '[redacted]',
    },
  });
}

export type { Logger };
