import { pino } from 'pino';

// Central logger. NEVER log: authorization headers, cookies, OAuth tokens or
// secrets, email content (bodies, subjects, addresses), search queries, draft
// text, TOTP secrets, MCP bearer tokens. Redaction paths guard the common
// accidental shapes; discipline at call sites guards the rest.
export function createLogger(level: string) {
  return pino({
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.authorization',
        '*.cookie',
        '*.password',
        '*.token',
        '*.secret',
        '*.access_token',
        '*.refresh_token',
      ],
      censor: '[redacted]',
    },
  });
}

export type Logger = ReturnType<typeof createLogger>;
