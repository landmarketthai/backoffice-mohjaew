import { NextResponse, type NextRequest } from "next/server";

// Cheap edge pre-check only: bounce /admin requests that carry no session
// cookie at all. The real check (signature, expiry, ADMIN_EMAILS) happens in
// requireAdmin() on the server, next to the data access.
const ADMIN_SESSION_COOKIE = "mj_admin_session";

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (!pathname.startsWith("/admin") || pathname === "/admin/login") {
    return NextResponse.next();
  }
  if (!process.env.DATABASE_URL || !process.env.ADMIN_SESSION_SECRET) {
    return NextResponse.redirect(new URL("/admin/login?setup=missing-env", request.url));
  }
  if (!request.cookies.get(ADMIN_SESSION_COOKIE)?.value) {
    return NextResponse.redirect(new URL("/admin/login", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/admin/:path*"],
};
