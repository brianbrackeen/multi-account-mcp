import { z } from 'zod';

const schema = z.object({
  APP_URL: z.string().url().default('http://localhost:8080'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATA_DIR: z.string().default('./data'),
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, {
      message: 'ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)',
    }),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  NODE_ENV: z.enum(['production', 'development', 'test']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
  // OAuth 2.1 authorization server for MCP clients that cannot hold a static
  // bearer token (ChatGPT). Off by default: nothing is mounted until enabled.
  OAUTH_ENABLED: z.enum(['true', 'false']).default('false'),
  // Comma-separated Client ID Metadata Document URLs allowed to request
  // authorization. No dynamic registration: only these clients exist.
  OAUTH_ALLOWED_CLIENT_IDS: z.string().default('https://chatgpt.com/oauth/client.json'),
});

export type Config = Omit<z.infer<typeof schema>, 'OAUTH_ENABLED' | 'OAUTH_ALLOWED_CLIENT_IDS'> & {
  encryptionKey: Buffer;
  oauthEnabled: boolean;
  oauthAllowedClientIds: string[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const { OAUTH_ENABLED, OAUTH_ALLOWED_CLIENT_IDS, ...rest } = parsed.data;
  const oauthEnabled = OAUTH_ENABLED === 'true';
  const oauthAllowedClientIds = OAUTH_ALLOWED_CLIENT_IDS.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (oauthEnabled) {
    for (const id of oauthAllowedClientIds) {
      if (!id.startsWith('https://')) throw new Error(`Invalid configuration: OAUTH_ALLOWED_CLIENT_IDS entry is not https: ${id}`);
    }
    // The issuer is compared byte-for-byte by clients (RFC 9207), and tokens
    // must never travel over plain HTTP outside local development.
    if (rest.NODE_ENV === 'production' && !rest.APP_URL.startsWith('https://')) {
      throw new Error('Invalid configuration: APP_URL must be https when OAUTH_ENABLED=true');
    }
  }
  return {
    ...rest,
    // Canonical form (lowercased host, no trailing slash): it is the OAuth
    // issuer and resource prefix, compared byte-for-byte by clients.
    APP_URL: (() => {
      const u = new URL(rest.APP_URL);
      return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    })(),
    encryptionKey: Buffer.from(rest.ENCRYPTION_KEY, 'base64'),
    oauthEnabled,
    oauthAllowedClientIds,
  };
}
