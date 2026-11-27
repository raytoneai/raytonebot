import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preview } from 'vite';
import {
  HANDOFF_PATH, SESSION_COOKIE, SESSION_TTL_MS, assertHandoffSecret, handoffRedeemer, issueHandoff, issueSession,
  readCookie, sessionValid,
} from './handoff.mjs';

const port = 5188;
const localOrigin = `http://127.0.0.1:${port}`;
const digest = (value) => createHash('sha256').update(value).digest();
const HEADER_LOG_MAX_BYTES = 256 * 1024;
const HEADER_LOG_MAX_VALUE_LENGTH = 256;
const HEADER_LOG_MAX_URL_LENGTH = 8 * 1024;
const HEADER_LOG_MAX_PATHNAME_LENGTH = 1024;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_ATTEMPTS = 30;
const LOGIN_GLOBAL_MAX_ATTEMPTS = 120;
const LOGIN_MAX_BUCKETS = 1024;
const LOGIN_BODY_TIMEOUT_MS = 10_000;
const CLEAR_SESSION_COOKIE = `${SESSION_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;

const headerValue = (headers, name) => {
  const value = headers && typeof headers === 'object' ? headers[name] : undefined;
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first !== 'string' || first.length > HEADER_LOG_MAX_VALUE_LENGTH || /[\u0000-\u001f\u007f]/.test(first)) return undefined;
  return first.trim() || undefined;
};

const safeHost = (raw, forwarded = false) => {
  if (!raw || (!forwarded && raw.includes(','))) return undefined;
  const candidate = (forwarded ? raw.split(',')[0] : raw).trim();
  if (!candidate) return undefined;
  try {
    const parsed = new URL(`https://${candidate}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return undefined;
    return parsed.host;
  } catch {
    return undefined;
  }
};

const safeOrigin = (raw) => {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash) return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
};

const appendHeaderDiagnostic = (headerLog, req, baseOrigin) => {
  if (!headerLog) return;
  try {
    const rawUrl = req?.url;
    let pathname = '/';
    if (rawUrl !== undefined && rawUrl !== null) {
      if (typeof rawUrl !== 'string' || rawUrl.length > HEADER_LOG_MAX_URL_LENGTH) pathname = '<invalid>';
      else {
        try { pathname = new URL(rawUrl || '/', baseOrigin).pathname || '/'; } catch { pathname = '<invalid>'; }
      }
    }
    if (pathname.length > HEADER_LOG_MAX_PATHNAME_LENGTH) pathname = `${pathname.slice(0, HEADER_LOG_MAX_PATHNAME_LENGTH - 1)}…`;
    const requestHeaders = req?.headers;
    const forwardedPort = headerValue(requestHeaders, 'x-forwarded-port')?.split(',')[0].trim();
    const forwardedPortNumber = Number(forwardedPort);
    const headers = {};
    for (const [name, value] of [
      ['host', safeHost(headerValue(requestHeaders, 'host'))],
      ['origin', safeOrigin(headerValue(requestHeaders, 'origin'))],
      ['sec-fetch-site', ['same-origin', 'same-site', 'cross-site', 'none'].includes(headerValue(requestHeaders, 'sec-fetch-site')) ? headerValue(requestHeaders, 'sec-fetch-site') : undefined],
      ['x-forwarded-host', safeHost(headerValue(requestHeaders, 'x-forwarded-host'), true)],
      ['x-forwarded-port', forwardedPort && /^\d{1,5}$/.test(forwardedPort) && forwardedPortNumber >= 1 && forwardedPortNumber <= 65_535 ? forwardedPort : undefined],
    ]) if (value !== undefined) headers[name] = value;
    const record = { pathname, headers };
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    const currentStat = statSync(headerLog, { throwIfNoEntry: false });
    if (currentStat && !currentStat.isFile()) return;
    if ((currentStat?.size ?? 0) < 0 || (currentStat?.size ?? 0) + lineBytes > HEADER_LOG_MAX_BYTES) return;
    appendFileSync(headerLog, line, 'utf8');
  } catch { /* diagnostics must never break serving */ }
};

const page = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body style="font:16px/1.6 sans-serif;margin:15vh auto;max-width:28rem;padding:0 1.5rem">${body}</body></html>`;

// Protect Pi and static assets before their route handlers.
// Only this authenticated boundary may normalize cloud requests for the local Pi host.
// With a handoff secret (ADR-041) the welcome page's one-time link becomes a session cookie;
// Basic Auth stays for operators and the control service's own health checks.
// `trustProxy` is for a reverse proxy that terminates TLS and forwards the public Host in
// x-forwarded-host (the AgentMatrix PreviewProxy). It is opt-in and only safe when the proxy
// overwrites that header: a directly reachable server would let a caller forge it.
function accessGate(publicOrigin, password, handoff, {
  trustProxy = false,
  previewIngress = false,
  passwordLogin = false,
  maxLoginBuckets = LOGIN_MAX_BUCKETS,
  maxGlobalLoginAttempts = LOGIN_GLOBAL_MAX_ATTEMPTS,
  loginBodyTimeoutMs = LOGIN_BODY_TIMEOUT_MS,
} = {}) {
  const origin = new URL(publicOrigin);
  assert.equal(origin.protocol, 'https:', 'RAYTONEBOT_PUBLIC_ORIGIN must use HTTPS');
  assert.equal(origin.href, `${origin.origin}/`, 'Use a bare public origin');
  assert.ok(password?.length >= 24, 'RAYTONEBOT_PASSWORD must contain at least 24 characters');
  const expected = digest(`Basic ${Buffer.from(`raytonebot:${password}`).toString('base64')}`);
  const secret = handoff?.secret;
  if (secret !== undefined) assertHandoffSecret(secret);
  assert.ok(!passwordLogin || secret, 'Password login requires a session signing secret');
  const passwordDigest = digest(password);
  const loginAttempts = new Map();
  let globalLoginAttempts = 0;
  let globalLoginWindow = 0;
  const clientIp = (req) => {
    if (trustProxy) {
      const raw = req.headers['x-forwarded-for'];
      const combined = Array.isArray(raw) ? raw.join(',') : raw;
      if (typeof combined === 'string') {
        // Rightmost non-empty hop is the address appended by the trusted proxy; leftmost entries are client-spoofable.
        const hops = combined.split(',').map((part) => part.trim()).filter(Boolean);
        const candidate = hops.at(-1);
        if (candidate && candidate.length <= 128 && !/[\u0000-\u001f\u007f]/.test(candidate)) return candidate;
      }
      const realIp = headerValue(req.headers, 'x-real-ip');
      if (realIp) return realIp;
    }
    return req.socket?.remoteAddress || 'unknown';
  };
  const appendClearSessionCookie = (targetRes) => {
    const existing = targetRes.getHeader?.('set-cookie');
    if (existing === undefined) {
      targetRes.setHeader('set-cookie', CLEAR_SESSION_COOKIE);
    } else if (Array.isArray(existing)) {
      if (!existing.includes(CLEAR_SESSION_COOKIE)) targetRes.setHeader('set-cookie', [...existing, CLEAR_SESSION_COOKIE]);
    } else if (String(existing) !== CLEAR_SESSION_COOKIE) {
      targetRes.setHeader('set-cookie', [String(existing), CLEAR_SESSION_COOKIE]);
    }
  };
  const control = handoff?.controlOrigin ? new URL(handoff.controlOrigin).origin : undefined;
  const redeem = secret ? handoffRedeemer(secret, origin.origin) : undefined;
  const welcomeLink = control ? `<p><a href="${control}/welcome">回到欢迎页重新进入</a></p>` : '';

  const headerLog = process.env.RAYTONEBOT_HEADER_LOG;

  return (req, res, next) => {
    const contextKey = Symbol.for('raytonebot.trusted-cloud-control-context.v1');
    delete req[contextKey];
    for (const name of Object.keys(req.headers)) if (/^x-raytone(?:bot)?-(?:control|identity|principal|authenticated|authorized|user)(?:-|$)/i.test(name)) delete req.headers[name];
    // Bounded, opt-in diagnostic for adapting to a new reverse proxy. Never record query
    // strings, credentials, cookies, or arbitrary headers from an unauthenticated request.
    appendHeaderDiagnostic(headerLog, req, origin.origin);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    const reject = (status, message) => { res.statusCode = status; res.end(message); };
    const html = (status, markup) => {
      res.statusCode = status;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
      res.end(markup);
    };
    const setSession = () => res.setHeader('set-cookie', `${SESSION_COOKIE}=${issueSession(secret)}; Max-Age=${SESSION_TTL_MS / 1000}; Path=/; Secure; HttpOnly; SameSite=Lax`);
    const loginPage = (status = 401, error = '') => {
      // no-referrer makes native form POST send Origin: null, which fails the CSRF check.
      res.setHeader('referrer-policy', 'same-origin');
      res.setHeader('x-robots-tag', 'noindex, nofollow');
      return html(status, page('RaytoneBot · 测试访问', `<style>body{color:#24332d;background:#f6f7f5}main{padding:32px;background:white;border:1px solid #dfe5df;border-radius:20px}h1{font-size:26px;margin:0 0 8px}p{color:#617067}label{display:block;margin-top:24px}input,button{box-sizing:border-box;width:100%;font:inherit;padding:12px;border-radius:10px}input{margin:8px 0 16px;border:1px solid #aab9af}button{border:0;background:#284d3e;color:white;cursor:pointer}input:focus-visible,button:focus-visible{outline:3px solid #80b59c;outline-offset:3px}</style><main><h1>RaytoneBot</h1><p>欢迎试用。输入访问密码即可进入。</p>${error ? `<p role="alert" style="color:#b42318">${error}</p>` : ''}<form method="post" action="/__raytone/login"><label for="password">访问密码</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="256" required autofocus><button type="submit">进入测试</button></form></main>`));
    };
    // A reverse proxy may rewrite Host to the upstream address. When it does, the only
    // trustworthy signal left is that the request arrived through the proxy port; a
    // direct request cannot present a loopback Host plus that marker.
    const forwardedHost = trustProxy ? String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim() : '';
    const forwardedPort = trustProxy ? String(req.headers['x-forwarded-port'] ?? '').split(',')[0].trim() : '';
    const proxiedLoopback = req.headers.host === new URL(localOrigin).host && (forwardedPort === '443' || forwardedPort === '80');
    if (req.headers.host !== origin.host && forwardedHost !== origin.host && !proxiedLoopback) {
      return reject(403, 'Unexpected host');
    }
    // The platform's PreviewProxy is the only ingress and strips Authorization, Cookie and
    // custom headers. Its short-lived signed URL is then the credential: an explicit opt-in
    // accepts a request that provably came through that proxy, while Basic Auth and direct
    // requests keep working as before. Never enable this on a directly reachable server.
    const viaPreviewIngress = previewIngress && trustProxy && Boolean(forwardedPort) &&
      req.headers.host === new URL(localOrigin).host;
    const path = (req.url ?? '/').split('?')[0];
    if (passwordLogin && path === '/__raytone/login') {
      if (req.method === 'GET') return loginPage(200);
      if (req.method !== 'POST') return reject(405, 'Method not allowed');
      if (req.headers.origin !== origin.origin || req.headers['sec-fetch-site'] === 'cross-site') return reject(403, 'Cross-origin requests are not allowed');
      if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') return reject(415, 'Unsupported content type');
      const now = Date.now();
      if (now - globalLoginWindow >= LOGIN_WINDOW_MS) {
        globalLoginWindow = now;
        globalLoginAttempts = 0;
      }
      if (globalLoginAttempts >= maxGlobalLoginAttempts) { res.setHeader('retry-after', '60'); return loginPage(429, '尝试次数过多，请一分钟后重试。'); }
      const ip = clientIp(req);
      let bucket = loginAttempts.get(ip);
      if (bucket && now - bucket.windowStart >= LOGIN_WINDOW_MS) {
        loginAttempts.delete(ip);
        bucket = undefined;
      }
      if (!bucket) {
        if (loginAttempts.size >= maxLoginBuckets) {
          for (const [key, entry] of loginAttempts) {
            if (now - entry.windowStart >= LOGIN_WINDOW_MS) loginAttempts.delete(key);
          }
          if (loginAttempts.size >= maxLoginBuckets) {
            loginAttempts.delete(loginAttempts.keys().next().value);
          }
        }
        bucket = { count: 0, windowStart: now };
        loginAttempts.set(ip, bucket);
      }
      if (bucket.count >= LOGIN_MAX_ATTEMPTS) { res.setHeader('retry-after', '60'); return loginPage(429, '尝试次数过多，请一分钟后重试。'); }
      globalLoginAttempts++;
      bucket.count++;
      return (async () => {
        const chunks = [];
        let size = 0;
        const body = await new Promise((resolve, rejectBody) => {
          let settled = false;
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            req.off?.('data', onData);
            req.off?.('end', onEnd);
            req.off?.('error', onError);
            req.off?.('aborted', onAborted);
            fn(value);
          };
          const onData = (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > 4096) return finish(rejectBody, Object.assign(new Error('Request too large'), { status: 413 }));
            chunks.push(buf);
          };
          const onEnd = () => finish(resolve, Buffer.concat(chunks));
          const onError = (err) => finish(rejectBody, err);
          const onAborted = () => finish(rejectBody, Object.assign(new Error('Request aborted'), { status: 400 }));
          const timer = setTimeout(() => finish(rejectBody, Object.assign(new Error('Request timeout'), { status: 408 })), loginBodyTimeoutMs);
          req.on('data', onData);
          req.on('end', onEnd);
          req.on('error', onError);
          req.on('aborted', onAborted);
        });
        const supplied = new URLSearchParams(body.toString('utf8')).get('password') ?? '';
        if (!timingSafeEqual(digest(supplied), passwordDigest)) return loginPage(401, '密码不正确，请重试。');
        loginAttempts.delete(ip);
        setSession();
        // The explicit login also starts the existing trusted-cloud control session exchange.
        res.setHeader('location', '/#control-plane=');
        res.statusCode = 303;
        res.end();
      })().catch((err) => {
        if (!res.headersSent) {
          const status = err?.status === 413 || err?.status === 408 ? err.status : 400;
          if (status === 408 || status === 413) {
            res.setHeader('connection', 'close');
            res.once?.('finish', () => req.destroy?.());
          }
          reject(status, status === 413 ? 'Request too large' : status === 408 ? 'Request timeout' : 'Invalid request');
        }
      });
    }
    if (path === HANDOFF_PATH) {
      if (!redeem || req.method !== 'GET') return reject(404, 'Not found');
      // Arrives as a cross-site navigation from the welcome page: the one-time token is the credential.
      const token = new URL(req.url, origin).searchParams.get('t');
      if (!redeem(token)) return html(401, page('链接已失效', `<p>这个进入链接已失效或已使用。</p>${welcomeLink}`));
      setSession();
      // A same-origin follow-up navigation, so the app's own requests pass the cross-site check below.
      return html(200, page('RaytoneBot', '<meta http-equiv="refresh" content="0;url=/"><p>正在进入…</p>'));
    }
    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const session = secret ? readCookie(req.headers.cookie, SESSION_COOKIE) : undefined;
    if (!viaPreviewIngress && !timingSafeEqual(digest(authorization), expected) &&
        !(session && sessionValid(secret, session))) {
      if (passwordLogin) return loginPage();
      if (!secret) {
        res.setHeader('www-authenticate', 'Basic realm="RaytoneBot", charset="UTF-8"');
        return reject(401, 'Authentication required');
      }
      return html(401, page('需要重新进入', `<p>登录已过期，请从欢迎页进入。</p>${welcomeLink}`));
    }
    // A shared link can be opened from another site; only an authenticated document entry is safe.
    if (passwordLogin && req.method === 'GET' && path === '/' && req.headers.origin === undefined &&
        req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document') delete req.headers['sec-fetch-site'];
    if ((req.headers.origin !== undefined && req.headers.origin !== origin.origin) ||
        req.headers['sec-fetch-site'] === 'cross-site') {
      return reject(403, 'Cross-origin requests are not allowed');
    }
    if (secret && req.method === 'POST' && path === '/__agentcanvas/pi/auth/logout') {
      let handled = false;
      const attachClearCookie = (statusCode, writeHeadArgs) => {
        if (handled) return;
        handled = true;
        if (statusCode !== 200 || res.headersSent) return;
        if (writeHeadArgs) {
          const headersIdx = typeof writeHeadArgs[0] === 'string' ? 1 : 0;
          const headersObj = writeHeadArgs[headersIdx];
          if (headersObj && typeof headersObj === 'object' && !Array.isArray(headersObj)) {
            const key = Object.keys(headersObj).find((name) => name.toLowerCase() === 'set-cookie');
            if (key !== undefined) {
              const value = headersObj[key];
              const list = Array.isArray(value) ? [...value] : [String(value)];
              if (!list.includes(CLEAR_SESSION_COOKIE)) list.push(CLEAR_SESSION_COOKIE);
              writeHeadArgs[headersIdx] = { ...headersObj, [key]: list };
              return;
            }
          }
        }
        appendClearSessionCookie(res);
      };
      if (typeof res.writeHead === 'function') {
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = (statusCode, ...args) => {
          attachClearCookie(statusCode, args);
          return origWriteHead(statusCode, ...args);
        };
      }
      const origEnd = res.end.bind(res);
      res.end = (...args) => {
        attachClearCookie(res.statusCode);
        return origEnd(...args);
      };
    }
    delete req.headers.authorization;
    req[contextKey] = Object.freeze({ principal: 'cloud-owner', publicOrigin: origin.origin });
    req.headers.host = new URL(localOrigin).host;
    if (req.headers.origin !== undefined) req.headers.origin = localOrigin;
    next();
  };
}

if (process.argv.includes('--check')) {
  const password = 'test-password-with-at-least-24-characters';
  const origin = 'https://preview.example.com';
  const auth = `Basic ${Buffer.from(`raytonebot:${password}`).toString('base64')}`;
  const gate = accessGate(origin, password);
  const check = (headers) => {
    const req = { headers: { host: 'preview.example.com', ...headers } };
    const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v; }, end() {} };
    let accepted = false;
    gate(req, res, () => { accepted = true; });
    return { req, res, accepted };
  };
  assert.equal(check({}).res.statusCode, 401);
  assert.equal(check({ authorization: 'Basic wrong' }).res.statusCode, 401);
  // A proxy-forwarded host is trusted only when explicitly enabled.
  assert.equal(check({ authorization: auth, host: '127.0.0.1:5188', 'x-forwarded-host': new URL(origin).host }).res.statusCode, 403);
  const proxied = accessGate(origin, password, undefined, { trustProxy: true });
  const throughProxy = (headers) => {
    const req = { method: 'GET', url: '/', headers: { host: '127.0.0.1:5188', ...headers } };
    const res = { statusCode: 200, setHeader() {}, end() {} };
    let accepted = false;
    proxied(req, res, () => { accepted = true; });
    return { req, res, accepted };
  };
  assert.equal(throughProxy({ authorization: auth, 'x-forwarded-host': new URL(origin).host }).accepted, true);
  assert.equal(throughProxy({ authorization: auth, 'x-forwarded-host': 'attacker.example.com' }).res.statusCode, 403);
  assert.equal(throughProxy({ authorization: auth }).res.statusCode, 403);
  // PreviewProxy rewrites Host to the upstream and marks the original port instead.
  assert.equal(throughProxy({ authorization: auth, 'x-forwarded-port': '443' }).accepted, true);
  assert.equal(throughProxy({ authorization: auth, 'x-forwarded-port': '8080' }).res.statusCode, 403);
  const previewGate = accessGate(origin, password, undefined, { trustProxy: true, previewIngress: true });
  const viaPreview = (headers) => {
    const req = { method: 'GET', url: '/', headers: { host: '127.0.0.1:5188', ...headers } };
    const res = { statusCode: 200, setHeader() {}, end() {} };
    let accepted = false;
    previewGate(req, res, () => { accepted = true; });
    return { req, res, accepted };
  };
  assert.equal(viaPreview({ 'x-forwarded-port': '443' }).accepted, true, 'signed preview URL is the credential');
  assert.equal(viaPreview({}).res.statusCode, 403, 'a direct request with a rewritten host is rejected');
  assert.equal(viaPreview({ host: new URL(origin).host }).res.statusCode, 401, 'a direct request still needs credentials');
  assert.equal(viaPreview({ 'x-forwarded-port': '443', origin: 'https://attacker.example.com' }).res.statusCode, 403);
  assert.equal(viaPreview({ 'x-forwarded-port': '443', 'sec-fetch-site': 'cross-site' }).res.statusCode, 403);
  assert.equal(check({ authorization: auth, host: 'attacker.example.com' }).res.statusCode, 403);
  for (const foreign of ['https://attacker.example.com', 'null', 'https://preview.example.com:444']) {
    assert.equal(check({ authorization: auth, origin: foreign }).res.statusCode, 403);
  }
  assert.equal(check({ authorization: auth, 'sec-fetch-site': 'cross-site' }).res.statusCode, 403);
  assert.equal(check({ authorization: auth }).accepted, true);
  const valid = check({ authorization: auth, origin });
  assert.equal(valid.accepted, true);
  assert.equal(valid.req.headers.origin, localOrigin);
  assert.equal(valid.req.headers.host, '127.0.0.1:5188');
  assert.equal(valid.req.headers.authorization, undefined);
  const forged = check({ authorization: auth, 'x-raytone-control-identity': 'attacker', 'x-raytonebot-user': 'attacker' });
  assert.equal(forged.req.headers['x-raytone-control-identity'], undefined);
  assert.equal(forged.req.headers['x-raytonebot-user'], undefined);
  assert.deepEqual(forged.req[Symbol.for('raytonebot.trusted-cloud-control-context.v1')], { principal: 'cloud-owner', publicOrigin: origin });
  assert.equal(check({ 'x-raytone-control-identity': 'cloud-owner' }).res.statusCode, 401);
  assert.throws(() => accessGate('http://preview.example.com', password));
  assert.throws(() => accessGate(`${origin}/unexpected`, password));
  assert.throws(() => accessGate(origin, 'short'));

  // Handoff (ADR-041): one-time link -> session cookie; cookie or Basic both pass the same checks.
  const secret = 'ab'.repeat(32);
  const handoffGate = accessGate(origin, password, { secret, controlOrigin: 'https://raytone.example.com' });
  const via = (headers, url = '/', method = 'GET') => {
    const req = { method, url, headers: { host: 'preview.example.com', ...headers } };
    const res = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(b = '') { this.body = b; } };
    let accepted = false;
    handoffGate(req, res, () => { accepted = true; });
    return { req, res, accepted };
  };
  const link = (token) => `${HANDOFF_PATH}?t=${encodeURIComponent(token)}`;
  assert.equal(via({}).res.statusCode, 401);
  assert.equal(via({}).res.headers['www-authenticate'], undefined, 'no Basic prompt once handoff is on');
  assert.match(via({}).res.body, /raytone\.example\.com\/welcome/);
  assert.equal(via({ authorization: auth }).accepted, true, 'Basic still works');
  const token = issueHandoff(secret, origin);
  const entered = via({ 'sec-fetch-site': 'cross-site' }, link(token));
  assert.equal(entered.res.statusCode, 200);
  const cookie = entered.res.headers['set-cookie'];
  assert.match(cookie, /^__Host-rtb_session=[^;]+; Max-Age=604800; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  assert.equal(via({}, link(token)).res.statusCode, 401, 'a token works once');
  assert.equal(via({}, link(issueHandoff(secret, 'https://other.example.com'))).res.statusCode, 401, 'bound to this origin');
  assert.equal(via({}, link(issueHandoff('cd'.repeat(32), origin))).res.statusCode, 401, 'signed with this secret');
  assert.equal(via({}, link(issueHandoff(secret, origin, Date.now() - 61_000))).res.statusCode, 401, 'expired');
  assert.equal(via({}, link(issueHandoff(secret, origin)), 'POST').res.statusCode, 404);
  const sessionCookie = cookie.split(';')[0];
  const withCookie = via({ cookie: `other=1; ${sessionCookie}`, origin });
  assert.equal(withCookie.accepted, true);
  assert.equal(withCookie.req.headers.origin, localOrigin);
  assert.equal(via({ cookie: sessionCookie, 'sec-fetch-site': 'cross-site' }).res.statusCode, 403, 'cookie requests keep the CSRF check');
  assert.equal(via({ cookie: sessionCookie, origin: 'https://attacker.example.com' }).res.statusCode, 403);
  assert.equal(via({ cookie: `${sessionCookie.slice(0, -2)}xx` }).res.statusCode, 401, 'tampered cookie');
  assert.equal(via({ cookie: `__Host-rtb_session=${issueSession(secret, Date.now() - 8 * 24 * 3600_000)}` }).res.statusCode, 401, 'expired cookie');
  assert.equal(via({ cookie: `__Host-rtb_session=${issueSession('cd'.repeat(32))}` }).res.statusCode, 401, 'foreign secret');
  const noHandoff = check({ cookie: sessionCookie });
  assert.equal(noHandoff.res.statusCode, 401, 'cookies mean nothing without a handoff secret');

  // Opt-in header diagnostics are pathname-only and use a strict metadata allowlist.
  const diagnosticDir = mkdtempSync(join(tmpdir(), 'raytonebot-cloud-check-'));
  const diagnosticLog = join(diagnosticDir, 'headers.jsonl');
  const previousHeaderLog = process.env.RAYTONEBOT_HEADER_LOG;
  try {
    process.env.RAYTONEBOT_HEADER_LOG = diagnosticLog;
    const diagnosticGate = accessGate(origin, password, { secret, controlOrigin: 'https://raytone.example.com' }, { trustProxy: true });
    const diagnosticVia = (headers, url = '/', method = 'GET') => {
      const req = { method, url, headers: { host: 'preview.example.com', ...headers } };
      const res = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(b = '') { this.body = b; } };
      let accepted = false;
      diagnosticGate(req, res, () => { accepted = true; });
      return { req, res, accepted };
    };
    const customSecret = 'custom-header-secret';
    const ordinaryQuerySecret = 'ordinary-query-secret';
    assert.equal(diagnosticVia({ authorization: auth, 'x-raytone-secret': customSecret }, `/?q=${ordinaryQuerySecret}`).accepted, true);

    const loggedToken = issueHandoff(secret, origin);
    const loggedEntry = diagnosticVia({ 'sec-fetch-site': 'cross-site', 'x-raytone-secret': customSecret }, link(loggedToken));
    assert.equal(loggedEntry.res.statusCode, 200);
    const loggedSessionCookie = loggedEntry.res.headers['set-cookie'].split(';')[0];
    const sessionQuerySecret = 'session-query-secret';
    assert.equal(diagnosticVia({ cookie: `other=1; ${loggedSessionCookie}`, origin, 'x-raytone-secret': customSecret }, `/?q=${sessionQuerySecret}`).accepted, true);

    const proxyQuerySecret = 'proxy-query-secret';
    assert.equal(diagnosticVia({
      host: '127.0.0.1:5188',
      'x-forwarded-host': new URL(origin).host,
      'x-forwarded-port': '443',
      authorization: auth,
      'x-raytone-secret': customSecret,
    }, `/assets/app.js?q=${proxyQuerySecret}`).accepted, true);

    const invalidOriginSecret = 'invalid-origin-secret';
    assert.equal(diagnosticVia({
      authorization: auth,
      origin: `${origin}?q=${invalidOriginSecret}`,
      'x-raytone-secret': customSecret,
    }, `/invalid?q=${invalidOriginSecret}`).res.statusCode, 403);
    const malformedUrlSecret = 'malformed-url-secret';
    assert.equal(diagnosticVia({ authorization: auth }, `http://[bad?q=${malformedUrlSecret}`).accepted, true);

    const diagnosticText = readFileSync(diagnosticLog, 'utf8');
    for (const sensitive of [auth, loggedToken, loggedSessionCookie, customSecret, ordinaryQuerySecret,
      sessionQuerySecret, proxyQuerySecret, invalidOriginSecret, malformedUrlSecret]) {
      assert.equal(diagnosticText.includes(sensitive), false, `diagnostic must not contain ${sensitive}`);
    }
    const diagnosticRecords = diagnosticText.trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(diagnosticRecords.every((record) => !('url' in record)), 'diagnostic records contain no raw URL');
    assert.ok(diagnosticRecords.every((record) => !('authorization' in record.headers) && !('cookie' in record.headers)),
      'diagnostic records contain no credentials');
    const proxyRecord = diagnosticRecords.find((record) => record.pathname === '/assets/app.js');
    assert.deepEqual(proxyRecord?.headers, {
      host: '127.0.0.1:5188',
      'x-forwarded-host': 'preview.example.com',
      'x-forwarded-port': '443',
    }, 'diagnostic keeps the required proxy metadata only');
    const invalidOriginRecord = diagnosticRecords.find((record) => record.pathname === '/invalid');
    assert.equal(invalidOriginRecord?.headers.origin, undefined, 'invalid origins are not copied into diagnostics');

    const fullLog = join(diagnosticDir, 'full.log');
    writeFileSync(fullLog, Buffer.alloc(HEADER_LOG_MAX_BYTES - 1, 'x'));
    process.env.RAYTONEBOT_HEADER_LOG = fullLog;
    const boundedGate = accessGate(origin, password);
    const boundedReq = { method: 'GET', url: '/', headers: { host: 'preview.example.com', authorization: auth } };
    const boundedRes = { statusCode: 200, setHeader() {}, end() {} };
    let boundedAccepted = false;
    boundedGate(boundedReq, boundedRes, () => { boundedAccepted = true; });
    assert.equal(boundedAccepted, true);
    assert.equal(statSync(fullLog).size, HEADER_LOG_MAX_BYTES - 1, 'diagnostic file size is bounded');

    process.env.RAYTONEBOT_HEADER_LOG = join(diagnosticDir, 'missing', 'headers.jsonl');
    const failingLogGate = accessGate(origin, password);
    const failingLogReq = { method: 'GET', url: '/', headers: { host: 'preview.example.com', authorization: auth } };
    const failingLogRes = { statusCode: 200, setHeader() {}, end() {} };
    let failingLogAccepted = false;
    failingLogGate(failingLogReq, failingLogRes, () => { failingLogAccepted = true; });
    assert.equal(failingLogAccepted, true, 'diagnostic write failures do not affect serving');
  } finally {
    if (previousHeaderLog === undefined) delete process.env.RAYTONEBOT_HEADER_LOG;
    else process.env.RAYTONEBOT_HEADER_LOG = previousHeaderLog;
    rmSync(diagnosticDir, { recursive: true, force: true });
  }
  assert.throws(() => accessGate(origin, password, { secret: 'short' }));
  assert.throws(() => accessGate(origin, password, undefined, { passwordLogin: true }));
  const loginGate = accessGate(origin, password, { secret }, { passwordLogin: true, loginBodyTimeoutMs: 60 });
  const loginServer = createServer((req, res) => loginGate(req, res, () => {
    if (req.url === '/__agentcanvas/pi/auth/logout' && req.method === 'POST') {
      if (req.headers['x-raytonebot-csrf'] !== 'valid-csrf') {
        res.statusCode = 403;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ code: 'control_csrf_invalid' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.setHeader('set-cookie', 'raytone_control=; Path=/__agentcanvas/pi; HttpOnly; SameSite=Strict; Max-Age=0; Secure');
      res.end(JSON.stringify({ authenticated: false }));
      return;
    }
    res.end('private app');
  }));
  await new Promise((resolve) => loginServer.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${loginServer.address().port}`;
    const request = (path, options = {}) => new Promise((resolve, reject) => {
      const req = httpRequest(`${address}${path}`, { method: options.method, headers: { host: new URL(origin).host, ...options.headers } }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) for (const item of value) headers.append(name, item);
            else if (value !== undefined) headers.set(name, value);
          }
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(options.body?.toString());
    });
    const submit = (value, headers = {}) => request('/__raytone/login', { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ password: value }) });
    for (const path of ['/', '/assets/app.js', '/__agentcanvas/pi/state']) {
      const response = await request(path);
      assert.equal(response.status, 401);
      assert.match(await response.text(), /type="password"/);
      assert.equal(response.headers.get('www-authenticate'), null);
      assert.equal(response.headers.get('referrer-policy'), 'same-origin', 'native form POST must retain its Origin');
    }
    assert.equal((await submit('wrong')).status, 401);
    assert.equal((await submit(password, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await submit(password, { 'content-type': 'application/json' })).status, 415);
    assert.equal((await submit('x'.repeat(5000))).status, 413);
    // Content-Type parsing trims whitespace and normalizes case.
    assert.equal((await submit(password, { 'content-type': ' Application/X-WWW-Form-Urlencoded ; charset=UTF-8 ' })).status, 303);
    // Successful login clears this IP's attempt bucket so prior wrong attempts don't carry over.
    for (let i = 0; i < 20; i++) assert.equal((await submit('wrong')).status, 401);
    const loggedIn = await submit(password);
    assert.equal(loggedIn.status, 303);
    assert.equal(loggedIn.headers.get('location'), '/#control-plane=');
    const cookie = loggedIn.headers.get('set-cookie');
    assert.match(cookie, /Secure; HttpOnly; SameSite=Lax/);
    const sessionCookie = cookie.split(';')[0];
    assert.equal(await (await request('/__agentcanvas/pi/state', { headers: { cookie: sessionCookie } })).text(), 'private app');
    assert.equal((await request('/', { headers: { cookie: `${sessionCookie}tampered` } })).status, 401);
    assert.equal((await request('/__agentcanvas/pi/state', { headers: { cookie: sessionCookie, origin: 'https://evil.example' } })).status, 403);
    const navigation = { cookie: sessionCookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    assert.equal((await request('/', { headers: navigation })).status, 200);
    assert.equal((await request('/__agentcanvas/pi/state', { headers: navigation })).status, 403);
    // Intercepting /__agentcanvas/pi/auth/logout clears __Host-rtb_session only on 200 responses.
    const badLogout = await request('/__agentcanvas/pi/auth/logout', { method: 'POST', headers: { cookie: sessionCookie, origin } });
    assert.equal(badLogout.status, 403);
    assert.deepEqual(badLogout.headers.getSetCookie(), []);
    const piLogout = await request('/__agentcanvas/pi/auth/logout', { method: 'POST', headers: { cookie: sessionCookie, origin, 'x-raytonebot-csrf': 'valid-csrf' } });
    assert.equal(piLogout.status, 200);
    const logoutCookies = piLogout.headers.getSetCookie();
    assert.ok(logoutCookies.some((item) => item.startsWith('raytone_control=;')), 'preserves control-plane logout cookie');
    assert.ok(logoutCookies.includes(CLEAR_SESSION_COOKIE), 'also clears __Host-rtb_session on control-plane logout');
    // Stalled login body hits body-read timeout with 408 instead of hanging.
    const slowStatus = await new Promise((resolve) => {
      const req = httpRequest(`${address}/__raytone/login`, {
        method: 'POST',
        headers: { host: new URL(origin).host, origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': '64' },
      }, (res) => { res.resume(); res.on('end', () => { req.destroy(); resolve(res.statusCode); }); });
      req.on('error', () => {});
      req.write('password=partial');
    });
    assert.equal(slowStatus, 408, 'stalled login POST must time out with 408');
    // Reset IP bucket via successful login before testing the 30-attempt limit.
    assert.equal((await submit(password)).status, 303);
    // Without trustProxy, spoofed x-forwarded-for cannot bypass this IP's rate limit.
    for (let i = 0; i < 30; i++) assert.equal((await submit('wrong', { 'x-forwarded-for': `203.0.113.${i + 1}` })).status, 401);
    assert.equal((await submit(password, { 'x-forwarded-for': '203.0.113.99' })).status, 429);
    assert.equal((await request('/', { headers: { cookie: sessionCookie } })).status, 200);
  } finally {
    loginServer.closeAllConnections();
    await new Promise((resolve) => loginServer.close(resolve));
  }
  // With trustProxy, login rate limiting uses the rightmost X-Forwarded-For hop, isolates per IP, and enforces a global ceiling.
  const proxiedLoginGate = accessGate(origin, password, { secret }, { trustProxy: true, passwordLogin: true, maxLoginBuckets: 3, maxGlobalLoginAttempts: 35 });
  const proxiedLoginServer = createServer((req, res) => proxiedLoginGate(req, res, () => res.end('ok')));
  await new Promise((resolve) => proxiedLoginServer.listen(0, '127.0.0.1', resolve));
  try {
    const address = `http://127.0.0.1:${proxiedLoginServer.address().port}`;
    const postForwarded = (forwardedFor, value) => new Promise((resolve, reject) => {
      const req = httpRequest(`${address}/__raytone/login`, {
        method: 'POST',
        headers: { host: '127.0.0.1:5188', 'x-forwarded-host': new URL(origin).host, 'x-forwarded-for': forwardedFor, origin, 'content-type': 'application/x-www-form-urlencoded' },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(new URLSearchParams({ password: value }).toString());
    });
    // Spoofing rotating leftmost client IPs cannot bypass the rightmost proxy-appended IP bucket.
    for (let i = 0; i < 30; i++) assert.equal(await postForwarded(`203.0.113.${i + 1}, 198.51.100.1`, 'wrong'), 401);
    assert.equal(await postForwarded('203.0.113.99, 198.51.100.1', password), 429, 'spoofed leftmost IP cannot bypass throttled rightmost hop');
    assert.equal(await postForwarded('203.0.113.1, 198.51.100.2', password), 303, 'different rightmost hop is unaffected');
    // Rotating across distinct IPs beyond maxLoginBuckets evicts buckets, but the global ceiling still throttles.
    for (const ip of ['198.51.100.10', '198.51.100.11', '198.51.100.12', '198.51.100.13']) {
      assert.equal(await postForwarded(ip, 'wrong'), 401);
    }
    assert.equal(await postForwarded('198.51.100.99', password), 429, 'global rate-limit ceiling blocks rotating IPs / bucket eviction');
  } finally {
    proxiedLoginServer.closeAllConnections();
    await new Promise((resolve) => proxiedLoginServer.close(resolve));
  }
  console.log('PASS: cloud authentication, exact host/origin, CSRF rejection, trusted normalization, handoff sessions, redacted bounded diagnostics.');
} else {
  const handoffSecret = process.env.RAYTONEBOT_HANDOFF_SECRET || undefined;
  const trustProxy = process.env.RAYTONEBOT_TRUST_PROXY_ORIGIN === '1';
  const previewIngress = process.env.RAYTONEBOT_PREVIEW_INGRESS === '1';
  const guard = accessGate(process.env.RAYTONEBOT_PUBLIC_ORIGIN, process.env.RAYTONEBOT_PASSWORD,
    handoffSecret ? { secret: handoffSecret, controlOrigin: process.env.RAYTONEBOT_CONTROL_ORIGIN || undefined } : undefined,
    { trustProxy, previewIngress, passwordLogin: process.env.RAYTONEBOT_PASSWORD_LOGIN === '1' });
  // The gate holds the password and handoff secret now; agent tools inherit this process's environment.
  delete process.env.RAYTONEBOT_PASSWORD;
  delete process.env.RAYTONEBOT_HANDOFF_SECRET;
  delete process.env.RAYTONEBOT_TRUST_PROXY_ORIGIN;
  delete process.env.RAYTONEBOT_PREVIEW_INGRESS;
  await preview({
    preview: {
      host: process.env.RAYTONEBOT_LISTEN_LOOPBACK === '1' ? '127.0.0.1' : '0.0.0.0', port, strictPort: true, cors: false,
      allowedHosts: [new URL(process.env.RAYTONEBOT_PUBLIC_ORIGIN).hostname],
    },
    plugins: [{
      name: 'raytonebot-cloud-access',
      enforce: 'pre',
      configurePreviewServer(server) { server.middlewares.use(guard); },
    }],
  });
  console.log(`RaytoneBot protected preview listening on port ${port}`);
}
