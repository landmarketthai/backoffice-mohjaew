// Unit tests for admin session signing and magic-link helpers.
// Run: node --experimental-strip-types src/lib/admin-session.test.ts
import assert from "node:assert/strict";
import {
  hashMagicToken,
  magicLinkOrigin,
  newMagicToken,
  safeNextPath,
  signSession,
  verifySession,
} from "./admin-session.ts";

const secret = "s".repeat(40);
const now = 1_800_000_000_000;

const cookie = signSession("Admin@Example.com", secret, now, 60);
assert.deepEqual(verifySession(cookie, secret, now + 1000), { email: "admin@example.com" });
assert.equal(verifySession(cookie, secret, now + 61_000), null, "expired session rejected");
assert.equal(verifySession(cookie, "x".repeat(40), now), null, "wrong secret rejected");
const [payload, sig] = cookie.split(".");
const forged = Buffer.from(JSON.stringify({ e: "evil@example.com", x: now + 60_000 })).toString("base64url");
assert.equal(verifySession(`${forged}.${sig}`, secret, now), null, "tampered payload rejected");
assert.equal(verifySession(`${payload}.`, secret, now), null);
assert.equal(verifySession("garbage", secret, now), null);
assert.equal(verifySession(undefined, secret, now), null);

const t1 = newMagicToken();
const t2 = newMagicToken();
assert.notEqual(t1.token, t2.token);
assert.equal(t1.tokenHash, hashMagicToken(t1.token));
assert.ok(t1.token.length >= 40, "token carries 256 bits");
assert.doesNotMatch(t1.tokenHash, new RegExp(t1.token), "only the hash is stored");

assert.equal(safeNextPath("/admin/day"), "/admin/day");
assert.equal(safeNextPath("//evil.example"), "/admin");
assert.equal(safeNextPath("/\\evil.example"), "/admin");
assert.equal(safeNextPath("https://evil.example"), "/admin");
assert.equal(safeNextPath(null), "/admin");

const env = { appUrl: "https://backoffice.mohjaew.com", vercelUrl: "backoffice-abc.vercel.app", vercelBranchUrl: "backoffice-git-x.vercel.app" };
assert.equal(magicLinkOrigin("https://backoffice.mohjaew.com", env), "https://backoffice.mohjaew.com");
assert.equal(magicLinkOrigin("https://backoffice-abc.vercel.app", env), "https://backoffice-abc.vercel.app");
assert.equal(magicLinkOrigin("https://backoffice-git-x.vercel.app", env), "https://backoffice-git-x.vercel.app");
assert.equal(magicLinkOrigin("https://evil.example", env), "https://backoffice.mohjaew.com", "forged host falls back to app URL");
assert.equal(magicLinkOrigin("https://evil.example", {}), null);

console.log("admin-session self-check passed");
