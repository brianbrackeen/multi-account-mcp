import { generateSecret, generateURI, verifySync } from 'otplib';
import QRCode from 'qrcode';

export function generateTotpSecret(): string {
  return generateSecret();
}

export function verifyTotpCode(secret: string, code: string): boolean {
  const token = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(token)) return false;
  try {
    // Tolerate 30s of clock drift either side.
    return verifySync({ token, secret, epochTolerance: 30 }).valid;
  } catch {
    return false;
  }
}

export function totpProvisioningUri(secret: string, accountLabel: string): string {
  return generateURI({ secret, issuer: 'Multi-Account MCP', label: accountLabel });
}

export async function totpQrDataUrl(secret: string, accountLabel: string): Promise<string> {
  return QRCode.toDataURL(totpProvisioningUri(secret, accountLabel), { margin: 1, width: 240 });
}
