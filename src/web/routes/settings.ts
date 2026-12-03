import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { requireAuth, requireRecentAuth } from '../../auth/middleware.js';
import { saveProviderCredentials, providerConfigured, getProviderCredentials } from '../../providers/credentials.js';
import { recordSecurityEvent } from '../../security/events.js';

export function settingsRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config } = ctx;

  r.get('/settings', requireAuth, (req, res) => {
    const microsoft = getProviderCredentials(db, config.encryptionKey, 'microsoft');
    res.render('settings.njk', {
      title: 'Settings',
      appUrl: config.APP_URL,
      googleConfigured: providerConfigured(db, 'google'),
      microsoftConfigured: providerConfigured(db, 'microsoft'),
      microsoftTenant: microsoft?.config.tenant ?? 'common',
      googleRedirectUri: `${config.APP_URL}/oauth/google/callback`,
      microsoftRedirectUri: `${config.APP_URL}/oauth/microsoft/callback`,
      notice: (req.query.notice as string) ?? null,
      error: (req.query.error as string) ?? null,
    });
  });

  r.post('/settings/google', requireAuth, requireRecentAuth, (req, res) => {
    const body = req.body as Record<string, string>;
    const clientId = (body.client_id ?? '').trim();
    const clientSecret = (body.client_secret ?? '').trim();
    if (!clientId.endsWith('.apps.googleusercontent.com') || clientSecret.length < 10) {
      return res.redirect('/settings?error=' + encodeURIComponent('That doesn’t look like a Google OAuth client ID/secret pair.'));
    }
    saveProviderCredentials(db, config.encryptionKey, 'google', { clientId, clientSecret });
    recordSecurityEvent(db, 'provider_credentials_updated', req, req.session.userId, { provider: 'google' });
    res.redirect('/settings?notice=' + encodeURIComponent('Google OAuth app saved.'));
  });

  r.post('/settings/microsoft', requireAuth, requireRecentAuth, (req, res) => {
    const body = req.body as Record<string, string>;
    const clientId = (body.client_id ?? '').trim();
    const clientSecret = (body.client_secret ?? '').trim();
    const tenant = (body.tenant ?? 'common').trim() || 'common';
    if (clientId.length < 8 || clientSecret.length < 10) {
      return res.redirect('/settings?error=' + encodeURIComponent('Enter the Application (client) ID and a client secret VALUE (not the secret ID).'));
    }
    if (!/^[a-zA-Z0-9.-]+$/.test(tenant)) {
      return res.redirect('/settings?error=' + encodeURIComponent('Tenant must be "common", "organizations", "consumers", or a tenant ID/domain.'));
    }
    saveProviderCredentials(db, config.encryptionKey, 'microsoft', { clientId, clientSecret, config: { tenant } });
    recordSecurityEvent(db, 'provider_credentials_updated', req, req.session.userId, { provider: 'microsoft' });
    res.redirect('/settings?notice=' + encodeURIComponent('Microsoft OAuth app saved.'));
  });

  return r;
}
