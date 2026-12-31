import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createSession, hashLoginCode, parseAllowedEmails, readSession } from '../server/accessControl.js';

const SECRET = 'server-token';
const ALLOWED = 'allowed@example.com';

test('allowlist is normalized and empty by default', () => {
  assert.deepEqual([...parseAllowedEmails(' A@x.com, b@x.com\n;')], ['a@x.com', 'b@x.com']);
  assert.equal(parseAllowedEmails(undefined).size, 0);
});

test('sessions reject tampering, another secret, and expiry', () => {
  const token = createSession(ALLOWED, SECRET, 0);
  assert.equal(readSession(token, SECRET, 1).email, ALLOWED);
  assert.equal(readSession(token, 'other', 1), null);
  assert.equal(readSession(token, SECRET, 13 * 3600 * 1000), null);
  const forged = Buffer.from(JSON.stringify({ email: ALLOWED, exp: 9e15 })).toString('base64url');
  assert.equal(readSession(`${forged}.${token.split('.')[1]}`, SECRET, 1), null);
  assert.equal(readSession(token, '', 1), null);
});

async function startApp(t, allowedEmails, loginCodeHashes, sendLimitsEnabled) {
  const calls = [];
  const chatwoot = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push(`${req.method} ${req.url}`);
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/v1/profile') {
      return req.headers['access-token'] === 'live'
        ? reply(200, { email: req.headers.uid }) : reply(401, {});
    }
    if (req.url === '/auth/sign_in') {
      const body = JSON.parse(raw);
      return body.password === 'right'
        ? reply(200, { data: { email: body.email } }, { 'access-token': 'live', client: 'c', uid: body.email })
        : reply(401, {});
    }
    return reply(200, {});
  }).listen(0, '127.0.0.1');
  await once(chatwoot, 'listening');
  const probe = http.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const jobsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'access-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: port, JOBS_DIR: jobsDir, CHATWOOT_API_TOKEN: SECRET, WEBHOOK_SECRET: 'hook',
      CHATWOOT_URL: `http://127.0.0.1:${chatwoot.address().port}`, ALLOWED_EMAILS: allowedEmails,
      CAMPAIGN_LOGIN_CODE_HASHES: loginCodeHashes, CAMPAIGN_SEND_LIMITS_ENABLED: sendLimitsEnabled },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    child.kill();
    chatwoot.close();
    await fs.rm(jobsDir, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  const call = (url, options) => fetch(`http://127.0.0.1:${port}${url}`, options);
  const login = (body) => call('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { call, login, calls };
}

test('only allowlisted users verified by Chatwoot reach the app or its API', async (t) => {
  const { call, login, calls } = await startApp(t, ALLOWED);
  assert.deepEqual(await (await call('/api/auth/mode')).json(), { mode: 'chatwoot' });
  const session = (uid, token = 'live') => ({ session: { 'access-token': token, client: 'c', uid } });

  for (const [url, method] of [['/api/app', 'GET'], ['/API/App', 'GET'], ['/api/jobs', 'GET'], ['/api/jobs/latest', 'GET'],
    ['/api/jobs/x/failed.csv', 'GET'], ['/api/jobs/send', 'POST'], ['/api/jobs/x/start', 'POST'],
    ['/api/chatwoot/accounts/2/labels', 'GET'], ['/api/v1/accounts/2/contacts', 'GET'], ['/api/auth/../jobs', 'GET']]) {
    assert.equal((await call(url, { method })).status, 401, `${method} ${url}`);
  }
  for (const url of ['/app.html', '/private/app.html', '/..%2fprivate/app.html']) {
    assert.ok([400, 403, 404].includes((await call(url)).status), url);
  }
  assert.ok(!(await (await call('/')).text()).includes('sendApiCampaign'));

  assert.equal((await login(session('other@example.com'))).status, 403);
  assert.equal((await login(session(ALLOWED, 'forged'))).status, 403);
  assert.equal((await login({ session: { uid: ALLOWED } })).status, 403);
  assert.equal((await login({ email: ALLOWED })).status, 403);
  assert.equal((await login({ email: ALLOWED, password: 'wrong' })).status, 403);
  const before = calls.length;
  assert.equal((await login({ email: 'other@example.com', password: 'right' })).status, 403);
  assert.equal(calls.length, before, 'other agents\' passwords are never forwarded');

  for (const body of [session(ALLOWED), { email: ALLOWED.toUpperCase(), password: 'right' }]) {
    const res = await login(body);
    assert.equal(res.status, 200);
    const headers = { Authorization: `Bearer ${(await res.json()).token}` };
    assert.ok((await (await call('/api/app', { headers })).text()).includes('sendApiCampaign'));
    assert.equal((await call('/api/jobs', { headers })).status, 200);
    assert.equal((await call('/api/v1/accounts/2/labels', { headers })).status, 200);
  }
  const removed = { Authorization: `Bearer ${createSession('removed@example.com', SECRET)}` };
  assert.equal((await call('/api/jobs', { headers: removed })).status, 401);
});

test('code mode accepts only the personal code for each allowed email', async (t) => {
  const second = 'second@example.com';
  const removed = 'removed@example.com';
  const firstCode = '0A11-22B3-344C-55D6-677E-889F';
  const secondCode = '0001-1002-2003-3004-4005-5006';
  const hashes = JSON.stringify(Object.fromEntries([
    [ALLOWED, firstCode], [second, secondCode], [removed, firstCode],
  ].map(([email, code]) => [email, hashLoginCode(email, code).toString('hex')])));
  const { call, login, calls } = await startApp(t, `${ALLOWED},${second}`, hashes);
  assert.deepEqual(await (await call('/api/auth/mode')).json(), { mode: 'code' });
  assert.match((await call('/')).headers.get('content-security-policy'), /^frame-ancestors http:\/\/127\.0\.0\.1:\d+$/);
  for (const body of [
    { email: ALLOWED, code: secondCode }, { email: second, code: firstCode },
    { email: removed, code: firstCode }, { email: ALLOWED, code: '123456' },
    { email: ALLOWED, password: 'right' }, { session: { 'access-token': 'live', client: 'c', uid: ALLOWED } },
  ]) {
    assert.equal((await login(body)).status, 403);
  }
  assert.deepEqual(calls, [], 'code login does not send credentials to Chatwoot');
  const passwordModeToken = createSession(ALLOWED, SECRET);
  assert.equal((await call('/api/app', { headers: { Authorization: `Bearer ${passwordModeToken}` } })).status, 401);
  for (const [email, code] of [[ALLOWED.toUpperCase(), firstCode.toLowerCase().replaceAll('-', ' ')], [second, secondCode]]) {
    const res = await login({ email, code });
    assert.equal(res.status, 200);
    const { token } = await res.json();
    assert.equal((await call('/api/app', { headers: { Authorization: `Bearer ${token}` } })).status, 200);
  }
});

test('invalid code settings deny access without re-enabling Chatwoot password login', async (t) => {
  const { call, login, calls } = await startApp(t, ALLOWED, 'invalid config');
  assert.deepEqual(await (await call('/api/auth/mode')).json(), { mode: 'code' });
  assert.equal((await login({ email: ALLOWED, password: 'right' })).status, 403);
  assert.equal((await login({ email: ALLOWED, code: '0A11-22B3-344C-55D6-677E-889F' })).status, 403);
  assert.deepEqual(calls, []);
});

test('production send limits reject oversized batches and enforce the server send path', async (t) => {
  const { call, login, calls } = await startApp(t, ALLOWED, undefined, 'true');
  const signedIn = await login({ email: ALLOWED, password: 'right' });
  const headers = { Authorization: `Bearer ${(await signedIn.json()).token}`, 'Content-Type': 'application/json' };
  const quota = await (await call('/api/jobs/quota', { headers })).json();
  assert.equal(quota.quota.remaining, 300);
  assert.equal(quota.quota.campaignLimit, 150);
  const settings = { inboxId: '24', templateName: 'test', labelName: 'quota' };
  for (const scheduledAt of [undefined, new Date(Date.now() + 10 * 60000).toISOString()]) {
    const rows = Array.from({ length: 151 }, () => ({ phone_number: '+201000000000' }));
    const res = await call('/api/jobs/send', {
      method: 'POST', headers, body: JSON.stringify({ rows, settings, scheduledAt }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /150/);
  }
  for (const url of ['/api/v1/accounts/2/conversations/1/messages', '/api/v1/accounts/2/conversations/1/messages/2/retry',
    '/api/v1/accounts/2/campaigns', '/api/v1/accounts/2/conversations']) {
    assert.equal((await call(url, { method: 'POST', headers, body: '{}' })).status, 403, url);
  }
  assert.equal((await call('/api/v1/accounts/2/contacts', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.ok(calls.every((entry) => !/messages|campaigns|inboxes/.test(entry)));
});

test('webhook and reporting keep their own credentials; empty allowlist admits nobody', async (t) => {
  const { call, login } = await startApp(t, '');
  const hook = (token) => call(`/api/webhooks/chatwoot?token=${token}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal((await hook('hook')).status, 200);
  assert.equal((await hook('bad')).status, 401);
  const report = await call('/api/reporting/broadcast', { headers: { Authorization: `Bearer ${SECRET}` } });
  assert.equal(report.status, 400);
  assert.equal((await login({ email: ALLOWED, password: 'right' })).status, 403);
});
