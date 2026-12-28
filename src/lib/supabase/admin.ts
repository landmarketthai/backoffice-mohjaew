import { dbPool } from "@/lib/db/pool";
import { createCompatClient } from "@/lib/db/postgrest-compat";
import { blobStorage } from "@/lib/storage/blob-storage";

// Server-side data client. SERVER ONLY — never import from client components.
//
// The name is kept from the Supabase era on purpose: every data call site and
// the source-level guard tests (integration-guards.test.ts) refer to
// `supabaseAdmin()`. It now talks straight to Neon PostgreSQL through
// DATABASE_URL (see src/lib/db) and to private Vercel Blob for files. It
// connects as the database owner role, which bypasses RLS exactly like the
// Supabase service role did, so callers must still enforce their own
// authorization.
export function supabaseAdmin() {
  return { ...createCompatClient(dbPool()), storage: blobStorage };
}

export type DataClient = ReturnType<typeof supabaseAdmin>;
