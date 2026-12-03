import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { encrypt, decrypt, hashSecret, secretMatchesHash } from '../src/crypto/encryption.js';
import { generateRecoveryCode, normalizeRecoveryCode } from '../src/crypto/random.js';

const key = crypto.randomBytes(32);

describe('encryption', () => {
  it('round-trips plaintext', () => {
    const secret = 'refresh-token-abc123';
    expect(decrypt(encrypt(secret, key), key)).toBe(secret);
  });

  it('produces different ciphertexts for the same plaintext (fresh IV)', () => {
    expect(encrypt('same', key)).not.toBe(encrypt('same', key));
  });

  it('rejects tampered ciphertext', () => {
    const enc = Buffer.from(encrypt('data', key), 'base64');
    enc[enc.length - 20]! ^= 0xff;
    expect(() => decrypt(enc.toString('base64'), key)).toThrow();
  });

  it('rejects the wrong key', () => {
    const other = crypto.randomBytes(32);
    expect(() => decrypt(encrypt('data', key), other)).toThrow();
  });
});

describe('secret hashing', () => {
  it('matches the original value only', () => {
    const h = hashSecret('token-x');
    expect(secretMatchesHash('token-x', h)).toBe(true);
    expect(secretMatchesHash('token-y', h)).toBe(false);
  });
});

describe('recovery code generation', () => {
  it('generates well-formed unique codes', () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateRecoveryCode()));
    expect(codes.size).toBe(50);
    for (const c of codes) expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });

  it('normalizes user input forgivingly', () => {
    expect(normalizeRecoveryCode(' h7kq-p2wm-x9r4 ')).toBe('H7KQP2WMX9R4');
  });
});
