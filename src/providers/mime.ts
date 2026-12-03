// Minimal RFC 2822/2045 message builder for Gmail's raw-message endpoints.
// Plain-text only by design (MVP composes text; HTML mail is a non-goal).

export interface MimeInput {
  from?: string | undefined;
  to: string[];
  cc?: string[] | undefined;
  subject: string;
  bodyText: string;
  inReplyTo?: string | undefined; // original Message-ID, with angle brackets
  references?: string | undefined;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(address: string): boolean {
  return EMAIL_RE.test(address);
}

// RFC 2047 encoded-word for non-ASCII header values.
function encodeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function foldAddresses(addresses: string[]): string {
  return addresses.join(', ');
}

export function buildMimeMessage(input: MimeInput): string {
  const lines: string[] = [];
  if (input.from) lines.push(`From: ${input.from}`);
  lines.push(`To: ${foldAddresses(input.to)}`);
  if (input.cc?.length) lines.push(`Cc: ${foldAddresses(input.cc)}`);
  lines.push(`Subject: ${encodeHeaderValue(input.subject)}`);
  if (input.inReplyTo) lines.push(`In-Reply-To: ${input.inReplyTo}`);
  if (input.references) lines.push(`References: ${input.references}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: base64');
  lines.push('');
  // Base64 body folded at 76 chars per RFC 2045.
  const body = Buffer.from(input.bodyText, 'utf8').toString('base64');
  for (let i = 0; i < body.length; i += 76) lines.push(body.slice(i, i + 76));
  return lines.join('\r\n');
}

export function toBase64Url(mime: string): string {
  return Buffer.from(mime, 'utf8').toString('base64url');
}

export function replySubject(original: string): string {
  return /^re:/i.test(original.trim()) ? original : `Re: ${original}`;
}
