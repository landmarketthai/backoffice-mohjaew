"use client";

import { useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";

const CALLBACK_ERRORS: Record<string, string> = {
  otp_expired: "ลิงก์หมดอายุหรือถูกใช้แล้ว กรุณาขอลิงก์ใหม่",
  unauthorized: "อีเมลนี้ไม่มีสิทธิ์เข้าถึง Backoffice",
};

const SUBMIT_ERRORS: Record<string, string> = {
  invalid_email: "รูปแบบอีเมลไม่ถูกต้อง",
  rate_limited: "ขอลิงก์บ่อยเกินไป กรุณารอ 15 นาทีแล้วลองใหม่",
  setup_missing: "ระบบยังตั้งค่าการส่งอีเมลไม่ครบ",
  email_failed: "ส่งอีเมลไม่สำเร็จ กรุณาลองใหม่",
};

function LoginForm() {
  const searchParams = useSearchParams();
  const callbackError = searchParams.get("error");
  const setupMissing = searchParams.get("setup") === "missing-env";

  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      // The server builds the link from this host only when it is the app's
      // own URL or this deployment's Vercel URL, so Preview links stay on
      // Preview.
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) setError(SUBMIT_ERRORS[body.error ?? ""] ?? "เกิดข้อผิดพลาด กรุณาลองใหม่");
      else setSent(true);
    } catch {
      setError("เชื่อมต่อไม่สำเร็จ กรุณาลองใหม่");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6">
      <h1 className="mb-2 text-2xl font-bold">เข้าสู่ระบบแอดมิน</h1>
      <p className="mb-6 text-sm text-gray-500">หมอแจว Backoffice</p>

      {setupMissing && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Server environment variables are missing. Add DATABASE_URL and
          ADMIN_SESSION_SECRET (32+ characters), then redeploy.
        </div>
      )}

      {callbackError && CALLBACK_ERRORS[callbackError] && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          {CALLBACK_ERRORS[callbackError]}
        </div>
      )}

      {sent ? (
        <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-800">
          ถ้าอีเมลนี้เป็นแอดมิน ระบบส่งลิงก์ให้แล้ว กรุณาเปิดอีเมลฉบับล่าสุด
        </div>
      ) : (
        <form onSubmit={onSubmit} className="space-y-4">
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="อีเมลแอดมิน"
            className="w-full rounded-lg border border-gray-300 px-4 py-2 outline-none focus:border-gray-900"
          />
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-gray-900 px-4 py-2 font-medium text-white disabled:opacity-50"
          >
            {loading ? "กำลังส่ง..." : "ส่งลิงก์เข้าสู่ระบบ"}
          </button>
        </form>
      )}
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
