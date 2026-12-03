import { eq, and, isNull } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { recoveryCodes } from '../db/schema.js';
import { hashSecret, secretMatchesHash } from '../crypto/encryption.js';
import { generateRecoveryCode, normalizeRecoveryCode } from '../crypto/random.js';

export const RECOVERY_CODE_COUNT = 10;

// Generates a fresh set, invalidating all previous codes.
// Returns the plaintext codes — the only time they ever exist outside a hash.
export function regenerateRecoveryCodes(db: Db, userId: number): string[] {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => generateRecoveryCode());
  const now = new Date();
  db.transaction((tx) => {
    tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)).run();
    for (const code of codes) {
      tx.insert(recoveryCodes)
        .values({ userId, codeHash: hashSecret(normalizeRecoveryCode(code)), createdAt: now })
        .run();
    }
  });
  return codes;
}

// Consumes a recovery code: marks it used if it matches an unused code.
export function consumeRecoveryCode(db: Db, userId: number, input: string): boolean {
  const normalized = normalizeRecoveryCode(input);
  if (normalized.length === 0) return false;
  const candidates = db
    .select()
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)))
    .all();
  for (const row of candidates) {
    if (secretMatchesHash(normalized, row.codeHash)) {
      db.update(recoveryCodes)
        .set({ usedAt: new Date() })
        .where(eq(recoveryCodes.id, row.id))
        .run();
      return true;
    }
  }
  return false;
}

export function remainingRecoveryCodes(db: Db, userId: number): number {
  return db
    .select()
    .from(recoveryCodes)
    .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)))
    .all().length;
}
