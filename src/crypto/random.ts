import crypto from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

function randomChars(length: number): string {
  let out = '';
  while (out.length < length) {
    const byte = crypto.randomBytes(1)[0]!;
    if (byte < 224) out += ALPHABET[byte % 32]!; // reject 224..255 to avoid modulo bias
  }
  return out;
}

// Recovery code, e.g. "H7KQ-P2WM-X9R4" (~70 bits of entropy).
export function generateRecoveryCode(): string {
  return `${randomChars(4)}-${randomChars(4)}-${randomChars(4)}`;
}

export function normalizeRecoveryCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z2-9]/g, '');
}

export function recoveryCodesEqualForm(code: string): string {
  // Canonical hashed form: no dashes.
  return normalizeRecoveryCode(code);
}
