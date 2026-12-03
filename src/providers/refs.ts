import crypto from 'node:crypto';

// Opaque message/thread references. The AI client receives
// `msg_...`/`thr_...` tokens that encrypt {connectionId, providerId}
// server-side, so clients cannot supply arbitrary provider IDs, confuse
// providers, or redirect an action at a different account. AES-256-GCM with
// the app encryption key; base64url; deterministic prefix per kind.

interface RefPayload {
  c: number; // connection id
  i: string; // provider-native id
}

function seal(kind: string, payload: RefPayload, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return `${kind}_${Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64url')}`;
}

function open(kind: string, ref: string, key: Buffer): RefPayload {
  if (!ref.startsWith(`${kind}_`)) throw new RefError(`not a ${kind} reference`);
  let raw: Buffer;
  try {
    raw = Buffer.from(ref.slice(kind.length + 1), 'base64url');
  } catch {
    throw new RefError('malformed reference');
  }
  if (raw.length < 12 + 16 + 2) throw new RefError('malformed reference');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const pt = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
    const parsed = JSON.parse(pt.toString('utf8')) as RefPayload;
    if (typeof parsed.c !== 'number' || typeof parsed.i !== 'string') throw new Error('bad payload');
    return parsed;
  } catch {
    throw new RefError('invalid reference');
  }
}

export class RefError extends Error {}

export const messageRef = {
  seal: (connectionId: number, messageId: string, key: Buffer) => seal('msg', { c: connectionId, i: messageId }, key),
  open: (ref: string, key: Buffer) => {
    const p = open('msg', ref, key);
    return { connectionId: p.c, messageId: p.i };
  },
};

export const threadRef = {
  seal: (connectionId: number, threadId: string, key: Buffer) => seal('thr', { c: connectionId, i: threadId }, key),
  open: (ref: string, key: Buffer) => {
    const p = open('thr', ref, key);
    return { connectionId: p.c, threadId: p.i };
  },
};

export const eventRef = {
  seal: (connectionId: number, eventId: string, key: Buffer) => seal('evt', { c: connectionId, i: eventId }, key),
  open: (ref: string, key: Buffer) => {
    const p = open('evt', ref, key);
    return { connectionId: p.c, eventId: p.i };
  },
};

export const fileRef = {
  seal: (connectionId: number, fileId: string, key: Buffer) => seal('fil', { c: connectionId, i: fileId }, key),
  open: (ref: string, key: Buffer) => {
    const p = open('fil', ref, key);
    return { connectionId: p.c, fileId: p.i };
  },
};

export const draftRef = {
  seal: (connectionId: number, draftId: string, key: Buffer) => seal('drf', { c: connectionId, i: draftId }, key),
  open: (ref: string, key: Buffer) => {
    const p = open('drf', ref, key);
    return { connectionId: p.c, draftId: p.i };
  },
};
