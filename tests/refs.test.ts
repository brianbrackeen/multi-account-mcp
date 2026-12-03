import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { messageRef, threadRef, draftRef, RefError } from '../src/providers/refs.js';

const key = crypto.randomBytes(32);

describe('opaque references', () => {
  it('round-trips message refs', () => {
    const ref = messageRef.seal(42, 'gmail-id-123', key);
    expect(ref.startsWith('msg_')).toBe(true);
    expect(messageRef.open(ref, key)).toEqual({ connectionId: 42, messageId: 'gmail-id-123' });
  });

  it('round-trips thread and draft refs with their own prefixes', () => {
    const t = threadRef.seal(1, 'tid', key);
    const d = draftRef.seal(1, 'did', key);
    expect(t.startsWith('thr_')).toBe(true);
    expect(d.startsWith('drf_')).toBe(true);
    expect(threadRef.open(t, key).threadId).toBe('tid');
    expect(draftRef.open(d, key).draftId).toBe('did');
  });

  it('rejects cross-kind confusion (a thread ref is not a message ref)', () => {
    const t = threadRef.seal(1, 'tid', key);
    expect(() => messageRef.open(t, key)).toThrow(RefError);
  });

  it('rejects tampered refs', () => {
    const ref = messageRef.seal(7, 'abc', key);
    const raw = Buffer.from(ref.slice(4), 'base64url');
    raw[raw.length - 1]! ^= 0x01;
    expect(() => messageRef.open(`msg_${raw.toString('base64url')}`, key)).toThrow(RefError);
  });

  it('rejects refs sealed with a different key (another install)', () => {
    const otherKey = crypto.randomBytes(32);
    const ref = messageRef.seal(7, 'abc', otherKey);
    expect(() => messageRef.open(ref, key)).toThrow(RefError);
  });

  it('rejects arbitrary client-supplied strings', () => {
    expect(() => messageRef.open('msg_notarealref', key)).toThrow(RefError);
    expect(() => messageRef.open('18c8f2a9b3', key)).toThrow(RefError);
  });
});
