import { describe, it, expect } from 'vitest';
import { generateSync } from 'otplib';
import { hashPassword, verifyPassword, validatePasswordStrength } from '../src/auth/passwords.js';
import { generateTotpSecret, verifyTotpCode } from '../src/auth/totp.js';
import { regenerateRecoveryCodes, consumeRecoveryCode, remainingRecoveryCodes, RECOVERY_CODE_COUNT } from '../src/auth/recovery.js';
import { openTestDb } from '../src/db/index.js';
import { users } from '../src/db/schema.js';

describe('passwords', () => {
  it('hashes and verifies', async () => {
    const hash = await hashPassword('a-strong-password');
    expect(await verifyPassword(hash, 'a-strong-password')).toBe(true);
    expect(await verifyPassword(hash, 'wrong')).toBe(false);
  });

  it('enforces minimum length', () => {
    expect(validatePasswordStrength('short')).toBeTruthy();
    expect(validatePasswordStrength('long-enough-password')).toBeNull();
  });
});

describe('totp', () => {
  it('verifies a current code and rejects garbage', () => {
    const secret = generateTotpSecret();
    expect(verifyTotpCode(secret, generateSync({ secret }))).toBe(true);
    expect(verifyTotpCode(secret, '000000')).toBe(false);
    expect(verifyTotpCode(secret, 'abcdef')).toBe(false);
  });
});

describe('recovery codes', () => {
  function makeUser() {
    const db = openTestDb();
    const now = new Date();
    const { id } = db
      .insert(users)
      .values({ username: 'u', email: 'u@example.com', passwordHash: 'x', createdAt: now, updatedAt: now })
      .returning({ id: users.id })
      .get();
    return { db, userId: id };
  }

  it('generates a full set and each code is single-use', () => {
    const { db, userId } = makeUser();
    const codes = regenerateRecoveryCodes(db, userId);
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(remainingRecoveryCodes(db, userId)).toBe(RECOVERY_CODE_COUNT);

    expect(consumeRecoveryCode(db, userId, codes[0]!)).toBe(true);
    expect(consumeRecoveryCode(db, userId, codes[0]!)).toBe(false); // reuse fails
    expect(remainingRecoveryCodes(db, userId)).toBe(RECOVERY_CODE_COUNT - 1);
  });

  it('accepts codes without dashes and mixed case', () => {
    const { db, userId } = makeUser();
    const codes = regenerateRecoveryCodes(db, userId);
    const sloppy = codes[1]!.toLowerCase().replaceAll('-', ' ');
    expect(consumeRecoveryCode(db, userId, sloppy)).toBe(true);
  });

  it('regeneration invalidates all previous codes', () => {
    const { db, userId } = makeUser();
    const first = regenerateRecoveryCodes(db, userId);
    regenerateRecoveryCodes(db, userId);
    expect(consumeRecoveryCode(db, userId, first[0]!)).toBe(false);
    expect(remainingRecoveryCodes(db, userId)).toBe(RECOVERY_CODE_COUNT);
  });

  it('rejects unknown codes', () => {
    const { db, userId } = makeUser();
    regenerateRecoveryCodes(db, userId);
    expect(consumeRecoveryCode(db, userId, 'ZZZZ-ZZZZ-ZZZZ')).toBe(false);
    expect(consumeRecoveryCode(db, userId, '')).toBe(false);
  });
});
