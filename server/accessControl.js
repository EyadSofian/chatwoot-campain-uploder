// Only allowlisted Chatwoot users may load or call the app. Identity is always
// proven by Chatwoot itself: the dashboard-app postMessage context
// (currentAgent.email) is browser-supplied and must never be trusted here.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DENIED = { error: 'مش مسموح لك تفتح التطبيق ده، أو بيانات الدخول غلط' };

export function parseAllowedEmails(value) {
  return new Set(String(value || '').split(/[\s,;]+/).map(normalizeEmail).filter(Boolean));
}

export function createSession(email, secret, now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ email, exp: now + SESSION_TTL_MS })).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function readSession(token, secret, now = Date.now()) {
  const [payload, signature, extra] = String(token || '').split('.');
  if (!secret || !payload || !signature || extra !== undefined) return null;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(sign(payload, secret));
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.email && session.exp > now ? session : null;
  } catch {
    return null;
  }
}

export function createAccessControl({ chatwootUrl, secret, allowedEmails, loginCodeHashes }) {
  const allowed = parseAllowedEmails(allowedEmails);
  const usesLoginCodes = loginCodeHashes !== undefined;
  const codeHashes = usesLoginCodes ? parseLoginCodeHashes(loginCodeHashes, allowed) : new Map();
  const sessionSecret = secret && usesLoginCodes
    ? createHmac('sha256', secret).update('campaign-uploader-code-session:')
      .update(JSON.stringify([...codeHashes].sort(([first], [second]) => first.localeCompare(second)))).digest('hex')
    : secret;
  if (!allowed.size) console.warn('ALLOWED_EMAILS is empty; nobody can open the app.');
  if (usesLoginCodes && codeHashes.size !== allowed.size) {
    console.warn('CAMPAIGN_LOGIN_CODE_HASHES is missing a valid code hash for one or more allowed emails.');
  }

  // The allowlist is re-checked per request, so removing an email and
  // redeploying revokes its live sessions too.
  function requireAccess(req, res, next) {
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const session = readSession(token, sessionSecret);
    if (!session || !allowed.has(session.email)) {
      // Distinguishes our 401 from a 401 relayed from Chatwoot.
      res.setHeader('X-Campaign-Auth', 'required');
      return res.status(401).json({ error: 'Sign in required' });
    }
    req.campaignUserEmail = session.email;
    next();
  }

  async function login(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (!secret) return res.status(503).json({ error: 'CHATWOOT_API_TOKEN is not configured on the server' });
    try {
      const body = req.body || {};
      if (usesLoginCodes) {
        const email = normalizeEmail(body.email);
        const expected = codeHashes.get(email);
        const actual = hashLoginCode(email, body.code);
        if (!expected || !actual || !timingSafeEqual(actual, Buffer.from(expected, 'hex'))) {
          return res.status(403).json({ error: 'الإيميل أو كود الدخول غير صحيح' });
        }
        return res.json({ token: createSession(email, sessionSecret) });
      }

      const result = body.session
        ? await verifyChatwootSession(chatwootUrl, body.session)
        : await verifyPassword(chatwootUrl, allowed, body);
      if (result.mfa) {
        return res.status(401).json({ error: 'حسابك عليه 2FA — افتح التطبيق من جوه Chatwoot' });
      }
      const email = normalizeEmail(result.email);
      if (!allowed.has(email)) return res.status(403).json(DENIED);
      return res.json({ token: createSession(email, sessionSecret) });
    } catch (err) {
      console.error('[access] Chatwoot verification failed:', err.message);
      return res.status(502).json({ error: 'تعذر التحقق من Chatwoot، حاول تاني بعد شوية' });
    }
  }

  return { login, requireAccess, usesLoginCodes };
}

// Codes are generated from 12 random bytes. Grouping and case are display only.
export function hashLoginCode(email, code) {
  if (typeof code !== 'string' || code.length > 64) return null;
  const normalized = code.replace(/[\s-]+/g, '').toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(normalized)) return null;
  return createHash('sha256').update(normalizeEmail(email)).update('\0').update(normalized).digest();
}

function parseLoginCodeHashes(value, allowed) {
  try {
    const hashes = Object.entries(JSON.parse(value));
    return new Map(hashes.filter(([email, hash]) => (
      allowed.has(email) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)
    )));
  } catch {
    console.warn('CAMPAIGN_LOGIN_CODE_HASHES must be a JSON object keyed by email.');
    return new Map();
  }
}

async function verifyChatwootSession(baseUrl, session) {
  const headers = {};
  for (const key of ['access-token', 'client', 'uid']) {
    const value = session?.[key];
    if (typeof value !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(value)) return {};
    headers[key] = value;
  }
  const res = await request(`${baseUrl}/api/v1/profile`, { headers });
  if (!res) return {};
  const user = await res.json();
  return user.confirmed === false ? {} : { email: user.email };
}

async function verifyPassword(baseUrl, allowed, { email, password }) {
  // Checked first so this endpoint cannot test passwords of other agents.
  if (typeof password !== 'string' || !password || !allowed.has(normalizeEmail(email))) return {};
  const res = await request(`${baseUrl}/auth/sign_in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: normalizeEmail(email), password }),
  });
  if (!res) return {};
  const body = await res.json();
  if (body.mfa_required) return { mfa: true };
  // Identity is proven; do not leave an extra Chatwoot session behind.
  const headers = Object.fromEntries(['access-token', 'client', 'uid'].map((key) => [key, res.headers.get(key) || '']));
  request(`${baseUrl}/auth/sign_out`, { method: 'DELETE', headers }).catch(() => {});
  return { email: body.data?.email };
}

// null means Chatwoot rejected the credentials; anything else unexpected throws.
async function request(url, options) {
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (res.ok) return res;
  if ([400, 401, 403, 404, 422].includes(res.status)) return null;
  throw new Error(`HTTP ${res.status}`);
}

function sign(payload, secret) {
  return createHmac('sha256', secret).update(`campaign-uploader-session:${payload}`).digest('base64url');
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}
