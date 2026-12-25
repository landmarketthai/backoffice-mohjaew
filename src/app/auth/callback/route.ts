import { NextResponse, type NextRequest } from "next/server";
import { isAdminEmail } from "@/lib/env";
import { dbPool } from "@/lib/db/pool";
import {
  ADMIN_SESSION_COOKIE,
  ADMIN_SESSION_TTL_SECONDS,
  hashMagicToken,
  safeNextPath,
  sessionSecret,
  signSession,
} from "@/lib/admin-session";

export const runtime = "nodejs";

// Consumes a single-use magic-link token, sets the admin session cookie on
// the redirect response, then lands on `next` (internal paths only).
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  const safeNext = safeNextPath(url.searchParams.get("next"));
  const secret = sessionSecret();

  if (!secret) {
    return NextResponse.redirect(new URL("/admin/login?setup=missing-env", url.origin));
  }
  if (!token) {
    return NextResponse.redirect(new URL("/admin/login?error=otp_expired", url.origin));
  }

  // Atomic single use: only one request can flip used_at for a live token.
  let email: string | null = null;
  try {
    const { rows } = await dbPool().query(
      `update public.admin_login_tokens
          set used_at = now()
        where token_hash = $1 and used_at is null and expires_at > now()
        returning email`,
      [hashMagicToken(token)],
    );
    email = rows[0]?.email ?? null;
  } catch {
    email = null;
  }
  if (!email) {
    return NextResponse.redirect(new URL("/admin/login?error=otp_expired", url.origin));
  }
  if (!isAdminEmail(email)) {
    return NextResponse.redirect(new URL("/admin/login?error=unauthorized", url.origin));
  }

  const response = NextResponse.redirect(new URL(safeNext, url.origin));
  response.cookies.set(ADMIN_SESSION_COOKIE, signSession(email, secret), {
    httpOnly: true,
    secure: url.protocol === "https:",
    sameSite: "lax",
    path: "/",
    maxAge: ADMIN_SESSION_TTL_SECONDS,
  });
  return response;
}
