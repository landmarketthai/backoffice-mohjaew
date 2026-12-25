import { NextResponse } from "next/server";
import crypto from "node:crypto";
import { recordRateHit } from "@/lib/booking-core";
import { clientIp } from "@/lib/client-ip";
import { isAdminEmail } from "@/lib/env";
import { supabaseAdmin } from "@/lib/supabase/admin";
import {
  MAGIC_LINK_TTL_SECONDS,
  magicLinkOrigin,
  newMagicToken,
  sessionSecret,
} from "@/lib/admin-session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RATE_LIMIT = 5;
const RATE_WINDOW_SECONDS = 15 * 60;

// POST /api/admin/login { email } — emails a single-use sign-in link to an
// address on ADMIN_EMAILS. The response is the same whether or not the
// address is an admin, so the endpoint cannot be used to discover admins.
export async function POST(req: Request) {
  const secret = sessionSecret();
  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.ADMIN_EMAIL_FROM;
  if (!secret || !resendKey || !from) {
    console.error("[admin-login] ADMIN_SESSION_SECRET, RESEND_API_KEY or ADMIN_EMAIL_FROM missing");
    return NextResponse.json({ error: "setup_missing" }, { status: 500 });
  }

  const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) {
    return NextResponse.json({ error: "invalid_email" }, { status: 400 });
  }

  // Rate limit per IP and per address (hashed; no raw value stored).
  for (const key of [`admin-login-ip:${clientIp(req)}`, `admin-login-email:${email}`]) {
    const bucket = crypto.createHmac("sha256", secret).update(key).digest("hex");
    const hits = await recordRateHit(bucket, RATE_WINDOW_SECONDS);
    if (hits < 0) return NextResponse.json({ error: "server_error" }, { status: 500 });
    if (hits > RATE_LIMIT) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
  }

  if (!isAdminEmail(email)) {
    return NextResponse.json({ ok: true });
  }

  const origin = magicLinkOrigin(new URL(req.url).origin);
  if (!origin) {
    console.error("[admin-login] NEXT_PUBLIC_APP_URL missing; cannot build link");
    return NextResponse.json({ error: "setup_missing" }, { status: 500 });
  }

  const { token, tokenHash } = newMagicToken();
  const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_SECONDS * 1000).toISOString();
  const { error: insertErr } = await supabaseAdmin()
    .from("admin_login_tokens")
    .insert({ token_hash: tokenHash, email, expires_at: expiresAt });
  if (insertErr) {
    console.error("[admin-login] token insert failed", { code: insertErr.code });
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }

  const link = `${origin}/auth/callback?token=${encodeURIComponent(token)}&next=/admin`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "ลิงก์เข้าสู่ระบบ หมอแจว Backoffice",
      text: `กดลิงก์นี้เพื่อเข้าสู่ระบบ (ใช้ได้ครั้งเดียว ภายใน 15 นาที):\n${link}\n\nถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร`,
      html: `<p>กดลิงก์นี้เพื่อเข้าสู่ระบบ (ใช้ได้ครั้งเดียว ภายใน 15 นาที)</p><p><a href="${link}">เข้าสู่ระบบ Backoffice</a></p><p>ถ้าคุณไม่ได้ขอ ไม่ต้องทำอะไร</p>`,
    }),
  }).catch(() => null);
  if (!res?.ok) {
    console.error("[admin-login] email send failed", { status: res?.status ?? null });
    return NextResponse.json({ error: "email_failed" }, { status: 502 });
  }
  return NextResponse.json({ ok: true });
}
