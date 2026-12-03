import { describe, expect, it, vi } from 'vitest';
import { GoogleMailProvider } from '../src/providers/google/gmail.js';

const denied = {
  message: 'Gmail permission denied for this operation',
  category: 'auth',
  status: 403,
};

function provider(body: string, report = vi.fn(() => {})) {
  const fetchFn = vi.fn(async () => new Response(body, { status: 403 }));
  return { gmail: new GoogleMailProvider(fetchFn, async () => 'private-token', report), fetchFn, report };
}

describe('Gmail 403 diagnostics', () => {
  it('reports only allowlisted structured reasons, deduplicated, without changing the error or retrying', async () => {
    const { gmail, fetchFn, report } = provider(JSON.stringify({
      error: {
        message: 'body contains alice@example.com',
        status: 'secret-provider-value',
        errors: [
          { reason: 'insufficientPermissions', message: 'private-token', location: 'private-account' },
          { reason: 'alice@example.com' },
        ],
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT',
            metadata: { url: 'https://example.com/private', messageId: 'private-message' } },
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'insufficientPermissions' },
          { '@type': 'unknown', reason: 'SERVICE_DISABLED' },
        ],
      },
    }));

    await expect(gmail.getMessage('private-message')).rejects.toMatchObject(denied);
    expect(report.mock.calls).toEqual([[{ status: 403, reasons: ['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'] }]]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    '<html>private response</html>',
    JSON.stringify({ error: { errors: [null, { reason: 'unrecognized' }], details: 'malformed' } }),
  ])('reports no reasons from an unknown or malformed response', async (body) => {
    const { gmail, report } = provider(body);
    await expect(gmail.getMessage('private-message')).rejects.toMatchObject(denied);
    expect(report.mock.calls).toEqual([[{ status: 403, reasons: [] }]]);
  });

  it('preserves the client error if logging fails', async () => {
    const { gmail } = provider('{}', vi.fn(() => { throw new Error('logger failure'); }));
    await expect(gmail.getMessage('private-message')).rejects.toMatchObject(denied);
  });
});
