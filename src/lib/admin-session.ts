import crypto from "node:crypto";

// Admin session + magic-link primitives (replaces Supabase Auth).
// SERVER ONLY. Pure functions so they can be unit-tested without a DB.
//
// Session cookie value: base64url(JSON {e: email, x: expiry-ms}) + "." +
// base64url(HMAC-SHA256(ADMIN_SESSION_SECRET, payload)). The admin allowlist
// (ADMIN_EMAILS) is re-checked on every request by requireAdmin(), so removing
// an address from the env var revokes access without waiting for expiry.

export const ADMIN_SESSION_COOKIE = "mj_admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAGIC_LINK_TTL_SECONDS = 15 * 60;

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function hmac(secret: string, data: string): string {
  return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

export function sessionSecret(): string | null {
  const s = process.env.ADMIN_SESSION_SECRET ?? "";
  // 32+ chars so a short placeholder can never sign real sessions.
  return s.length >= 32 ? s : null;
}

export function signSession(
  email: string,
  secret: string,
  nowMs = Date.now(),
  ttlSeconds = ADMIN_SESSION_TTL_SECONDS,
): string {
  const payload = b64url(JSON.stringify({ e: email.toLowerCase(), x: nowMs + ttlSeconds * 1000 }));
  return `${payload}.${hmac(secret, payload)}`;
}

export function verifySession(
  value: string | undefined | null,
  secret: string,
  nowMs = Date.now(),
): { email: string } | null {
  if (!value) return null;
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const payload = value.slice(0, dot);
  const sig = Buffer.from(value.slice(dot + 1));
  const expected = Buffer.from(hmac(secret, payload));
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { e?: unknown; x?: unknown };
    if (typeof parsed.e !== "string" || typeof parsed.x !== "number" || parsed.x <= nowMs) return null;
    return { email: parsed.e };
  } catch {
    return null;
  }
}

/** Random single-use login token. Only its SHA-256 hash is stored. */
export function newMagicToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, tokenHash: hashMagicToken(token) };
}

export function hashMagicToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Internal redirect targets only (no open redirect). */
export function safeNextPath(raw: string | null | undefined): string {
  const next = raw ?? "/admin";
  return next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/admin";
}

/**
 * Origin to put in the emailed link. The request origin is used only when it
 * is the configured app URL or this deployment's own Vercel URL, so a forged
 * Host header cannot make the email point somewhere else. Preview deployments
 * keep links on Preview, like the Supabase redirect allowlist did.
 */
export function magicLinkOrigin(
  requestOrigin: string,
  env: { appUrl?: string; vercelUrl?: string; vercelBranchUrl?: string } = {
    appUrl: process.env.NEXT_PUBLIC_APP_URL,
    vercelUrl: process.env.VERCEL_URL,
    vercelBranchUrl: process.env.VERCEL_BRANCH_URL,
  },
): string | null {
  const allowed = new Set<string>();
  const add = (v?: string, https = false) => {
    if (!v) return;
    try {
      allowed.add(new URL(https && !v.startsWith("http") ? `https://${v}` : v).origin);
    } catch {
      /* ignore malformed */
    }
  };
  add(env.appUrl);
  add(env.vercelUrl, true);
  add(env.vercelBranchUrl, true);
  if (allowed.has(requestOrigin)) return requestOrigin;
  return env.appUrl ? new URL(env.appUrl).origin : null;
}
