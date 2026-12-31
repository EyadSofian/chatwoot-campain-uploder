import express from 'express';
import https from 'https';
import http from 'http';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createAccessControl } from './accessControl.js';
import { registerJobRoutes } from './jobs.js';
import { registerBroadcastReporting } from './broadcastReporting.js';
import { registerReplyRouter } from './replyRouter.js';
import { startCmrpReplyReconciler } from './cmrpReconcile.js';
import { messageLimitsEnabled } from './messageQuota.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
const CHATWOOT_URL = (process.env.CHATWOOT_URL || 'https://chat.engosoft.com').replace(/\/$/, '');
const CHATWOOT_API_TOKEN = (process.env.CHATWOOT_API_TOKEN || '').trim();
const CLIENT_CREDENTIAL_HEADERS = new Set(['api_access_token', 'authorization', 'cookie']);

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,api_access_token,Authorization,x-webhook-secret');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Server-to-server routes carry their own credentials and stay above the gate.
registerBroadcastReporting(app);
app.use('/api/webhooks', express.json({ limit: '2mb' }));
registerReplyRouter(app);
startCmrpReplyReconciler();

const access = createAccessControl({
  chatwootUrl: CHATWOOT_URL,
  secret: CHATWOOT_API_TOKEN,
  allowedEmails: process.env.ALLOWED_EMAILS,
  loginCodeHashes: process.env.CAMPAIGN_LOGIN_CODE_HASHES
});
app.get('/api/auth/mode', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ mode: access.usesLoginCodes ? 'code' : 'chatwoot' });
});
app.post('/api/auth/login', express.json({ limit: '10kb' }), access.login);

// Every /api route registered below this line requires an allowlisted session.
app.use('/api', access.requireAccess);

app.get('/api/app', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(join(__dirname, '../private/app.html'));
});

app.use('/api/jobs', express.json({ limit: '25mb' }));
registerJobRoutes(app);

app.use('/api/chatwoot', express.json({ limit: '1mb' }));

const SAFE_SERVER_CHATWOOT_ROUTES = [
  { method: 'GET', pattern: /^\/accounts\/\d+\/labels$/ },
  { method: 'GET', pattern: /^\/accounts\/\d+\/inboxes$/ },
  { method: 'GET', pattern: /^\/accounts\/\d+\/inboxes\/\d+$/ },
  { method: 'POST', pattern: /^\/accounts\/\d+\/inboxes\/\d+\/sync_templates$/ },
  { method: 'GET', pattern: /^\/accounts\/\d+\/inbox_members\/\d+$/ },
  { method: 'GET', pattern: /^\/accounts\/\d+\/teams$/ },
  { method: 'GET', pattern: /^\/accounts\/\d+\/teams\/\d+\/team_members$/ }
];

function isSafeServerChatwootRoute(method, pathName) {
  return SAFE_SERVER_CHATWOOT_ROUTES.some((route) => (
    route.method === method.toUpperCase() && route.pattern.test(pathName)
  ));
}

app.all('/api/chatwoot/*', async (req, res) => {
  try {
    const pathName = `/${req.params[0] || ''}`;
    if (!isSafeServerChatwootRoute(req.method, pathName)) {
      return res.status(404).json({ error: 'Unsupported Chatwoot server route' });
    }
    if (!CHATWOOT_API_TOKEN) {
      return res.status(500).json({ error: 'CHATWOOT_API_TOKEN is not configured on the server' });
    }

    const chatwootRes = await fetch(`${CHATWOOT_URL}/api/v1${pathName}`, {
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        api_access_token: CHATWOOT_API_TOKEN
      },
      body: ['GET', 'HEAD'].includes(req.method.toUpperCase()) ? undefined : JSON.stringify(req.body || {})
    });
    const text = await chatwootRes.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    res.status(chatwootRes.status).json(data);
  } catch (err) {
    console.error('Server Chatwoot API error:', err.message);
    res.status(502).json({ error: 'Server Chatwoot API error', message: err.message });
  }
});

const publicHeaders = access.usesLoginCodes
  ? { setHeaders: res => res.setHeader('Content-Security-Policy', `frame-ancestors ${new URL(CHATWOOT_URL).origin}`) }
  : undefined;
app.use(express.static(join(__dirname, '../public'), publicHeaders));

// The browser never holds a Chatwoot token. Any credential it sends is dropped
// here and replaced with the one configured on the server.
function buildProxyHeaders(reqHeaders, hostname) {
  const headers = { ...reqHeaders, host: hostname };
  for (const key of Object.keys(headers)) {
    if (CLIENT_CREDENTIAL_HEADERS.has(key.toLowerCase())) delete headers[key];
  }
  headers.api_access_token = CHATWOOT_API_TOKEN;
  return headers;
}

// Conversation custom attributes are written only by the server's locked
// read-merge-write writer (server/campaignAttributeWriter.js). A browser POST of
// a stale hash would erase attributes owned by other integrations.
const CONVERSATION_ATTRIBUTE_WRITE = /^\/accounts\/\d+\/conversations\/\d+\/custom_attributes\/?(?:\?|$)/;
const BROWSER_CHATWOOT_ROUTES = {
  GET: /^\/accounts\/\d+\/(?:labels|contacts\/(?:search|\d+(?:\/conversations)?)|conversations\/\d+\/messages)\/?$/,
  POST: /^\/accounts\/\d+\/(?:labels|contacts(?:\/filter|\/\d+\/labels)?|conversations\/\d+\/toggle_priority)\/?$/,
  PATCH: /^\/accounts\/\d+\/(?:contacts|conversations)\/\d+\/?$/,
};

if (messageLimitsEnabled) {
  app.get('/api/v1/profile', async (_req, res) => {
    try {
      const upstream = await fetch(`${CHATWOOT_URL}/api/v1/profile`, {
        headers: { api_access_token: CHATWOOT_API_TOKEN }, redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) return res.status(upstream.status).json({ error: 'Chatwoot profile unavailable' });
      const profile = await upstream.json();
      const accounts = (profile.accounts || []).map(({ id, role }) => ({ id, role }));
      res.json({ accounts });
    } catch {
      res.status(502).json({ error: 'Chatwoot profile unavailable' });
    }
  });
}

app.use('/api/v1', (req, res) => {
  if (req.method !== 'GET' && CONVERSATION_ATTRIBUTE_WRITE.test(req.url)) {
    return res.status(403).json({ error: 'Conversation custom attributes can only be written by server jobs' });
  }
  if (messageLimitsEnabled && !BROWSER_CHATWOOT_ROUTES[req.method]?.test(req.url.split('?')[0])) {
    return res.status(403).json({ error: 'الإرسال وإعادة الإرسال من خلال الكامبين على السيرفر بس.' });
  }
  if (!CHATWOOT_API_TOKEN) {
    return res.status(500).json({ error: 'CHATWOOT_API_TOKEN is not configured on the server' });
  }
  const targetUrl = new URL(CHATWOOT_URL);
  const isHttps = targetUrl.protocol === 'https:';
  const lib = isHttps ? https : http;
  const options = {
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: '/api/v1' + req.url,
    method: req.method,
    headers: buildProxyHeaders(req.headers, targetUrl.hostname)
  };
  const proxy = lib.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });
  proxy.on('error', (err) => {
    console.error('Proxy error:', err.message);
    res.status(502).json({ error: 'Proxy error', message: err.message });
  });
  req.pipe(proxy, { end: true });
});

app.listen(PORT, () => {
  console.log(`Running on port ${PORT} → ${CHATWOOT_URL}`);
  if (!String(process.env.WEBHOOK_SECRET || '').trim()) {
    console.warn('WEBHOOK_SECRET is not configured; the Chatwoot reply-routing webhook is unauthenticated.');
  }
});
