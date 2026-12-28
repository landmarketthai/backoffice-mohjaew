import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { cache } from "react";
import { isAdminEmail } from "@/lib/env";
import { ADMIN_SESSION_COOKIE, sessionSecret, verifySession } from "@/lib/admin-session";

// Guard for admin server components/actions. Redirects non-admins to login.
export const requireAdmin = cache(async function requireAdmin() {
  const secret = sessionSecret();
  if (!secret) {
    redirect("/admin/login?setup=missing-env");
  }
  const cookieStore = await cookies();
  const session = verifySession(cookieStore.get(ADMIN_SESSION_COOKIE)?.value, secret);

  if (!session) {
    redirect("/admin/login");
  }
  if (!isAdminEmail(session.email)) {
    redirect("/admin/login?error=unauthorized");
  }
  return { email: session.email };
});
