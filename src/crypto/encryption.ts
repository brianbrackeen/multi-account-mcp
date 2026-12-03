import crypto from 'node:crypto';

// AES-256-GCM for sensitive fields at rest (OAuth tokens/secrets, TOTP
// secrets). Output format: base64(iv[12] || ciphertext || authTag[16]).
// A database dump without the key must expose nothing.

export function encrypt(plaintext: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]).toString('base64');
}

export function decrypt(encoded: string, key: Buffer): string {
  const raw = Buffer.from(encoded, 'base64');
  if (raw.length < 12 + 16) throw new Error('ciphertext too short');
  const iv = raw.subarray(0, 12);
  const authTag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// SHA-256 for high-entropy values (MCP bearer tokens, recovery codes):
// argon2 is unnecessary when the input is already cryptographically random,
// and a fast hash keeps verification O(1) per stored code.
export function hashSecret(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64');
}

export function secretMatchesHash(value: string, storedHash: string): boolean {
  const a = Buffer.from(hashSecret(value), 'base64');
  const b = Buffer.from(storedHash, 'base64');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
