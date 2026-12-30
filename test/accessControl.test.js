import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createSession, parseAllowedEmails, readSession } from '../server/accessControl.js';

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

async function startApp(t, allowedEmails) {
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
      CHATWOOT_URL: `http://127.0.0.1:${chatwoot.address().port}`, ALLOWED_EMAILS: allowedEmails },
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
