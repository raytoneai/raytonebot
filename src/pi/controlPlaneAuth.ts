import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { isLoopbackHostname } from "./requestOrigin.ts";

// Set only by the authenticated cloud middleware; HTTP headers cannot carry this property.
export const CLOUD_CONTROL_CONTEXT = Symbol.for("raytonebot.trusted-cloud-control-context.v1");
export type CloudControlContext = { principal: string; publicOrigin: string };
export function cloudControlContext(req: IncomingMessage): CloudControlContext | undefined {
  return (req as IncomingMessage & { [CLOUD_CONTROL_CONTEXT]?: CloudControlContext })[CLOUD_CONTROL_CONTEXT];
}
export type ControlAuthorization = { requestedBy: "user_session"; authorizedVia: string; scope: "user" | "developer"; version: 1; at: number };
export class ControlAuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 401) { super(code === "control_auth_unavailable" ? "Control authorization storage unavailable." : code === "control_developer_required" ? "Enable developer access in Settings." : code === "control_csrf_invalid" ? "Refresh authorization before saving." : "Open RaytoneBot from the host authorization entry."); this.code = code; this.status = status; }
}
const COOKIE = "raytone_control";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
type Session = { id: string; csrfToken: string; expiresAt: number; cookieExpiresAt: number; origin: string; cloudPrincipal?: string; developerScope: boolean; developerRevision: number; expiryTimer?: ReturnType<typeof setTimeout>; responses: Map<ServerResponse, boolean> };
export function createControlPlaneAuth(options: { dataDir: string; now?(): number; sessionTtlMs?: number; entryTtlMs?: number }) {
  const now = options.now ?? Date.now, ttl = options.sessionTtlMs ?? 30 * 60_000;
  const cookieMaxAgeSec = Math.max(1, Math.ceil(ttl / 1000));
  const cookieHeader = (token: string, maxAgeSec: number, cloud: boolean) => `${COOKIE}=${token}; Path=/__agentcanvas/pi; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${cloud ? "; Secure" : ""}`;
  const root = `${options.dataDir}.control-plane`, auditFile = join(root, "authorization.jsonl");
  const proofs = new WeakMap<ControlAuthorization, { session: Session; developerRevision: number }>();
  const revokedListeners = new Set<(event: { authorizedVia: string; scope: "user" | "developer" }) => void>();
  const notifyRevoked = (session: Session, scope: "user" | "developer") => { for (const listener of revokedListeners) try { listener({ authorizedVia: session.id, scope }); } catch { /* Authorization remains revoked when a consumer fails. */ } };
  const entries = new Map<string, { origin: string; expiresAt: number }>();
  const sessions = new Map<string, Session>(), expired = new Set<string>();
  const context = (req: IncomingMessage) => {
    const cloud = cloudControlContext(req);
    if (cloud) return { origin: cloud.publicOrigin, cloudPrincipal: cloud.principal };
    const host = req.headers.host;
    if (!host || !isLoopbackHostname(req.socket.remoteAddress ?? "")) throw new ControlAuthError("control_auth_required");
    let url: URL;
    try { url = new URL(`http://${host}`); } catch { throw new ControlAuthError("control_auth_required"); }
    if (!isLoopbackHostname(url.hostname) || url.username || url.password || url.pathname !== "/") throw new ControlAuthError("control_auth_required");
    return { origin: url.origin, cloudPrincipal: undefined };
  };
  const audit = (req: IncomingMessage, scope: string, accepted: boolean, reason: string, authorization?: ControlAuthorization) => {
    // Fixed route categories and host metadata only; no query, body, cookie, or caller-supplied identity.
    const pathname = (req.url ?? "/").split("?")[0];
    const category = pathname.split("/")[3] ?? "unknown";
    const route = /^(?:agent-installations|auth|health|observer|routines|learning|providers|bots|usage|skills|files|documents|artifacts|state|config|prompt|group|conversations|abort|approval|approvals|input|session|channels|mcp|memory|memories|vault|provider|permissions|browser|steer)$/.test(category) ? category : "unknown";
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if ((statSync(auditFile, { throwIfNoEntry: false })?.size ?? 0) >= 2 * 1024 * 1024) renameSync(auditFile, `${auditFile}.1`);
      appendFileSync(auditFile, `${JSON.stringify({ at: now(), version: 1, decision: accepted ? "authorization_accepted" : "authorization_rejected", reason, scope, method: ["GET", "HEAD", "POST", "DELETE", "OPTIONS", "PUT", "PATCH"].includes(req.method ?? "") ? req.method : "unknown", route, ...(authorization ?? {}) })}\n`, { mode: 0o600 });
    } catch { if (accepted) throw new ControlAuthError("control_auth_unavailable", 503); }
  };
  const close = (session: Session, mode: "all" | "developer" | "expiry" = "all") => {
    const developerOnly = mode === "developer";
    for (const [res, developer] of session.responses) {
      if (developerOnly && !developer) continue;
      if (mode === "expiry" && !developer && res.headersSent) continue;
      if (!res.headersSent) {
        res.statusCode = developerOnly ? 403 : 401;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end(JSON.stringify({ error: "Control authorization is no longer valid.", code: developerOnly ? "control_developer_required" : "control_session_expired", trustedEntryAvailable: Boolean(session.cloudPrincipal) }));
      } else res.end();
    }
  };
  const retire = (key: string, session: Session, reason: "expiry" | "logout" | "evict") => {
    if (!sessions.delete(key)) return;
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    notifyRevoked(session, "user");
    expired.add(key);
    if (expired.size > 64) expired.delete(expired.values().next().value!);
    close(session, reason === "expiry" ? "expiry" : "all");
  };
  const scheduleExpiry = (key: string, session: Session) => {
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.expiryTimer = setTimeout(() => retire(key, session, "expiry"), Math.max(1, session.expiresAt - now()));
    session.expiryTimer.unref();
  };
  const slide = (key: string, session: Session, cookie: string, res?: ServerResponse) => {
    if (session.cloudPrincipal) return;
    const at = now();
    session.expiresAt = at + ttl;
    scheduleExpiry(key, session);
    if (res && !res.headersSent) {
      res.setHeader("x-raytonebot-session-expires", String(session.expiresAt));
      if (session.expiresAt > session.cookieExpiresAt) {
        session.cookieExpiresAt = at + cookieMaxAgeSec * 1000;
        res.setHeader("set-cookie", cookieHeader(cookie, cookieMaxAgeSec, false));
      }
    }
  };
  type SessionLookup =
    | { ok: true; key: string; session: Session; cookie: string }
    | { ok: false; code: "control_auth_required" | "control_session_expired"; retire?: { key: string; session: Session; reason: "expiry" | "evict" } };
  const lookupSession = (req: IncomingMessage): SessionLookup => {
    const cookie = req.headers.cookie?.split(";").map(item => item.trim()).find(item => item.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    if (!cookie || cookie.length > 200) return { ok: false, code: "control_auth_required" };
    const key = digest(cookie), session = sessions.get(key);
    if (!session) return { ok: false, code: expired.has(key) ? "control_session_expired" : "control_auth_required" };
    if (session.expiresAt <= now()) return { ok: false, code: "control_session_expired", retire: { key, session, reason: "expiry" } };
    let current: { origin: string; cloudPrincipal?: string };
    try { current = context(req); } catch { return { ok: false, code: "control_auth_required" }; }
    if (current.origin !== session.origin || current.cloudPrincipal !== session.cloudPrincipal) return { ok: false, code: "control_auth_required", retire: { key, session, reason: "evict" } };
    return { ok: true, key, session, cookie };
  };
  const find = (req: IncomingMessage): { key: string; session: Session; cookie: string } => {
    const result = lookupSession(req);
    if (!result.ok) {
      if (result.retire) retire(result.retire.key, result.retire.session, result.retire.reason);
      throw new ControlAuthError(result.code);
    }
    return result;
  };
  const view = (session: Session) => ({ authenticated: true as const, csrfToken: session.csrfToken, expiresAt: session.expiresAt, developerScope: session.developerScope, trustedEntryAvailable: Boolean(session.cloudPrincipal) });
  const metadata = (session: Session, developer: boolean): ControlAuthorization => ({ requestedBy: "user_session", authorizedVia: session.id, scope: developer ? "developer" : "user", version: 1, at: now() });
  const check = (req: IncomingMessage, developer = false, options?: { res?: ServerResponse; slide?: boolean }) => {
    try {
      const found = find(req);
      if (!["GET", "HEAD"].includes(req.method ?? "") && (typeof req.headers["x-raytonebot-csrf"] !== "string" || !equal(req.headers["x-raytonebot-csrf"], found.session.csrfToken))) throw new ControlAuthError("control_csrf_invalid", 403);
      if (developer && !found.session.developerScope) throw new ControlAuthError("control_developer_required", 403);
      if (options?.slide !== false) slide(found.key, found.session, found.cookie, options?.res);
      return found;
    } catch (error) { audit(req, developer ? "developer" : "user", false, error instanceof ControlAuthError ? error.code : "control_auth_required"); throw error; }
  };
  return {
    root,
    issueEntry(origin: string): string {
      const url = new URL(origin);
      if (url.protocol !== "http:" || !isLoopbackHostname(url.hostname) || url.origin !== origin) throw new Error("Local authorization entry requires a bare loopback HTTP origin.");
      const value = secret(); entries.clear(); entries.set(digest(value), { origin, expiresAt: now() + (options.entryTtlMs ?? 120_000) }); return value;
    },
    exchange(req: IncomingMessage, res: ServerResponse, value: unknown) {
      const current = context(req), cloud = Boolean(current.cloudPrincipal), key = typeof value === "string" ? digest(value) : "", entry = entries.get(key);
      if (!cloud && (!entry || entry.expiresAt <= now() || entry.origin !== current.origin)) { audit(req, "user", false, "control_auth_required"); throw new ControlAuthError("control_auth_required"); }
      const at = now();
      const session: Session = { id: randomUUID(), csrfToken: secret(), expiresAt: at + ttl, cookieExpiresAt: at + cookieMaxAgeSec * 1000, ...current, developerScope: false, developerRevision: 0, responses: new Map() };
      audit(req, "user", true, "session_exchange", metadata(session, false));
      if (!cloud) entries.delete(key);
      // Explicit reauthorization replaces this browser's old session; GET never reauthorizes.
      try { const previous = find(req); retire(previous.key, previous.session, "evict"); } catch { /* No existing valid session. */ }
      for (const [oldKey, old] of sessions) if (old.expiresAt <= now()) retire(oldKey, old, "expiry");
      if (sessions.size >= 32) { const [oldKey, old] = sessions.entries().next().value!; retire(oldKey, old, "evict"); }
      const token = secret(), sessionKey = digest(token); sessions.set(sessionKey, session);
      scheduleExpiry(sessionKey, session);
      res.setHeader("set-cookie", cookieHeader(token, cookieMaxAgeSec, cloud));
      if (!cloud) res.setHeader("x-raytonebot-session-expires", String(session.expiresAt));
      return view(session);
    },
    session(req: IncomingMessage, res?: ServerResponse) { return view(check(req, false, { res }).session); },
    hasDeveloperScope(req: IncomingMessage): boolean {
      const result = lookupSession(req);
      if (!result.ok || !result.session.developerScope) return false;
      if (!["GET", "HEAD"].includes(req.method ?? "") && (typeof req.headers["x-raytonebot-csrf"] !== "string" || !equal(req.headers["x-raytonebot-csrf"], result.session.csrfToken))) return false;
      return true;
    },
    recheck(req: IncomingMessage, developer = false, authorization?: ControlAuthorization) {
      const { key, session, cookie } = check(req, developer, { slide: false }), proof = authorization && proofs.get(authorization);
      if (authorization && (!proof || proof.session !== session || developer && proof.developerRevision !== session.developerRevision)) throw new ControlAuthError(developer ? "control_developer_required" : "control_auth_required", 403);
      slide(key, session, cookie);
    },
    authorize(req: IncomingMessage, res: ServerResponse, developer = false): ControlAuthorization {
      const { session } = check(req, developer, { res }), authorization = metadata(session, developer);
      audit(req, authorization.scope, true, "session_valid", authorization);
      proofs.set(authorization, { session, developerRevision: session.developerRevision });
      const existing = session.responses.get(res);
      if (existing === undefined) {
        session.responses.set(res, developer);
        res.once("close", () => { session.responses.delete(res); });
      } else if (developer && !existing) {
        session.responses.set(res, true);
      }
      return authorization;
    },
    changeDeveloper(req: IncomingMessage, enabled: boolean, res?: ServerResponse) {
      const { session } = check(req, false, { res }); audit(req, "developer", true, enabled ? "developer_granted" : "developer_revoked", metadata(session, false));
      session.developerScope = enabled; session.developerRevision++;
      if (!enabled) { notifyRevoked(session, "developer"); close(session, "developer"); }
      return view(session);
    },
    logout(req: IncomingMessage, res: ServerResponse) {
      const { key, session } = check(req, false, { slide: false }); audit(req, "user", true, "session_revoked", metadata(session, false));
      res.setHeader("set-cookie", `${COOKIE}=; Path=/__agentcanvas/pi; HttpOnly; SameSite=Strict; Max-Age=0${session.cloudPrincipal ? "; Secure" : ""}`);
      // Do not close this logout response before its acknowledgement.
      session.responses.delete(res);
      retire(key, session, "logout");
      return { authenticated: false };
    },
    auditCloudRead(req: IncomingMessage) { audit(req, "user", true, "cloud_ingress_read", { requestedBy: "user_session", authorizedVia: "cloud_ingress", scope: "user", version: 1, at: now() }); },
    onRevoked(listener: (event: { authorizedVia: string; scope: "user" | "developer" }) => void) { revokedListeners.add(listener); return () => revokedListeners.delete(listener); },
    dispose() { for (const [key, session] of sessions) retire(key, session, "evict"); revokedListeners.clear(); entries.clear(); expired.clear(); },
  };
}
export type ControlPlaneAuth = ReturnType<typeof createControlPlaneAuth>;
