import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { AppContext } from '../app.js';
import { authenticateMcpToken, type McpClient } from './clients.js';
import { authenticateAccessToken } from '../oauth/service.js';
import { resourceUrl } from '../oauth/urls.js';
import { wwwAuthenticateHeader } from '../oauth/routes.js';
import { buildMcpServer } from './server.js';
import { recordActivity } from '../activity/log.js';
import { createRateLimiter } from '../auth/middleware.js';

// MCP endpoint. Stateless Streamable HTTP: each POST builds a
// fresh server+transport pair bound to the authenticated client. Mounted
// BEFORE session/CSRF middleware — this is a bearer-token API, not a browser
// surface.
export function mcpRoutes(ctx: AppContext): Router {
  const r = Router();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 120 }); // per-client req/min

  r.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    const auth = req.get('authorization') ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    // Two credential kinds, one authorization model: static per-client
    // tokens (mcp_…) and, when enabled, OAuth access tokens for a grant.
    let client: McpClient | null = null;
    if (bearer.startsWith('mcp_')) client = authenticateMcpToken(ctx.db, bearer);
    else if (bearer && ctx.config.oauthEnabled) client = authenticateAccessToken(ctx.db, bearer, resourceUrl(ctx.config));
    if (!client) {
      recordActivity(ctx.db, {
        clientId: null,
        connectionId: null,
        accountAlias: null,
        action: 'mcp.auth',
        status: 'denied',
        errorCategory: 'unauthorized',
        ip: req.ip,
      });
      // Static-token clients keep the pre-OAuth 401 (no OAuth discovery hint).
      if (ctx.config.oauthEnabled && !bearer.startsWith('mcp_')) res.setHeader('WWW-Authenticate', wwwAuthenticateHeader(ctx, Boolean(bearer)));
      res
        .status(401)
        .json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: valid bearer token required' }, id: null });
      return;
    }
    if (!limiter.consume(`mcp:${client.id}`)) {
      res
        .status(429)
        .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Rate limit exceeded' }, id: null });
      return;
    }

    const requestId = randomUUID();
    const server = buildMcpServer(
      {
        db: ctx.db,
        key: ctx.config.encryptionKey,
        fetchFn: ctx.fetchFn,
        gmailForbidden: ({ status, reasons }) => {
          ctx.log.warn({ requestId, status, reasons }, 'Gmail upstream returned 403');
        },
      },
      { client, ip: req.ip },
    );
    // No sessionIdGenerator -> stateless mode; JSON responses (no SSE).
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      ctx.log.error({ err: err instanceof Error ? err.message : String(err) }, 'mcp request failed');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });

  // Stateless server: no SSE stream, no sessions to delete.
  r.get('/mcp', (req, res) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  });
  r.delete('/mcp', (req, res) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  });

  return r;
}
