// One-off copy of Supabase Storage objects into the private Vercel Blob store.
//
//   SUPABASE_URL=https://<ref>.supabase.co \
//   SUPABASE_SERVICE_ROLE_KEY=... \
//   BLOB_READ_WRITE_TOKEN=... \
//   node --experimental-strip-types scripts/migrate-storage-to-blob.ts [--dry-run]
//
// Copies every object in the `booking-faces` and `payment-slips` buckets to
// Blob pathname "<bucket>/<object path>", which is exactly where
// src/lib/storage/blob-storage.ts looks for it, so `storage_path` columns in
// the database need no change. Safe to re-run: objects already in Blob are
// skipped, so a final pass during cutover copies only what is new.
//
// Needs the Supabase project to be restored (not paused). Uses the Storage
// REST API directly so the app no longer depends on supabase-js. Prints
// counts only — never object names, which can contain booking identifiers.
import { head, put } from "@vercel/blob";

const BUCKETS = ["booking-faces", "payment-slips"] as const;
const PAGE = 100;
const dryRun = process.argv.includes("--dry-run");

const supabaseUrl = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!supabaseUrl || !serviceKey) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(1);
}
if (!dryRun && !process.env.BLOB_READ_WRITE_TOKEN) {
  console.error("BLOB_READ_WRITE_TOKEN is required (or pass --dry-run)");
  process.exit(1);
}

const authHeaders = { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey };

type ListItem = { name: string; id: string | null; metadata?: { mimetype?: string } | null };

async function listFolder(bucket: string, prefix: string): Promise<ListItem[]> {
  const out: ListItem[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const res = await fetch(`${supabaseUrl}/storage/v1/object/list/${bucket}`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }),
    });
    if (!res.ok) throw new Error(`list ${bucket} failed: HTTP ${res.status}`);
    const page = (await res.json()) as ListItem[];
    out.push(...page);
    if (page.length < PAGE) return out;
  }
}

// Folders come back with id === null; recurse into them.
async function listAll(bucket: string, prefix = ""): Promise<{ path: string; mime?: string }[]> {
  const files: { path: string; mime?: string }[] = [];
  for (const item of await listFolder(bucket, prefix)) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.id === null) files.push(...(await listAll(bucket, path)));
    else files.push({ path, mime: item.metadata?.mimetype });
  }
  return files;
}

async function existsInBlob(pathname: string): Promise<boolean> {
  try {
    await head(pathname);
    return true;
  } catch {
    return false;
  }
}

let failed = 0;
for (const bucket of BUCKETS) {
  const files = await listAll(bucket);
  let copied = 0;
  let skipped = 0;
  for (const file of files) {
    const pathname = `${bucket}/${file.path}`;
    if (dryRun) continue;
    if (await existsInBlob(pathname)) {
      skipped++;
      continue;
    }
    const res = await fetch(
      `${supabaseUrl}/storage/v1/object/${bucket}/${file.path.split("/").map(encodeURIComponent).join("/")}`,
      { headers: authHeaders },
    );
    if (!res.ok) {
      failed++;
      console.error(`[${bucket}] download failed: HTTP ${res.status}`);
      continue;
    }
    const body = Buffer.from(await res.arrayBuffer());
    try {
      await put(pathname, body, {
        access: "private",
        contentType: file.mime ?? res.headers.get("content-type") ?? undefined,
        addRandomSuffix: false,
        allowOverwrite: false,
      });
      copied++;
    } catch (err) {
      failed++;
      console.error(`[${bucket}] upload failed: ${(err as Error).message}`);
    }
  }
  console.log(`[${bucket}] objects=${files.length} copied=${copied} already_in_blob=${skipped}${dryRun ? " (dry run)" : ""}`);
}
if (failed) {
  console.error(`${failed} object(s) failed; re-run to retry`);
  process.exit(1);
}
