import { del, issueSignedToken, list, presignUrl, put } from "@vercel/blob";

// Server-only stand-in for the four Supabase Storage calls this app makes
// (upload, remove, list, createSignedUrl), backed by a *private* Vercel Blob
// store. Objects keep their Supabase path under a bucket prefix, so a row's
// `storage_path` "faces/abc.jpg" in bucket "booking-faces" lives at Blob
// pathname "booking-faces/faces/abc.jpg". That is also how
// scripts/migrate-storage-to-blob.ts copies existing objects, so no database
// column changes.
//
// The store must be created with access "private": reads need the store token
// or a short-lived presigned URL; a bare blob URL grants nothing. The SDK
// authenticates with Vercel OIDC (BLOB_STORE_ID) on Vercel, or with
// BLOB_READ_WRITE_TOKEN elsewhere.

export type StorageError = { message: string; statusCode?: number };
type StorageResult<T> = { data: T | null; error: StorageError | null };

const BUCKETS = new Set(["booking-faces", "payment-slips"]);

function toStorageError(err: unknown): StorageError {
  const e = err as { message?: string; status?: number };
  return { message: e?.message ?? "storage_error", statusCode: e?.status };
}

function blobPath(bucket: string, path: string): string {
  if (!path || path.startsWith("/") || path.includes("..")) {
    throw new Error("storage: invalid object path");
  }
  return `${bucket}/${path}`;
}

type UploadBody = Buffer | Uint8Array | ArrayBuffer | Blob;

function toPutBody(body: UploadBody): Buffer | Blob {
  if (body instanceof Blob || Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

class BucketApi {
  private bucket: string;

  constructor(bucket: string) {
    if (!BUCKETS.has(bucket)) throw new Error(`storage: unknown bucket "${bucket}"`);
    this.bucket = bucket;
  }

  async upload(
    path: string,
    body: UploadBody,
    opts: { contentType?: string; upsert?: boolean } = {},
  ): Promise<StorageResult<{ path: string }>> {
    try {
      await put(blobPath(this.bucket, path), toPutBody(body), {
        access: "private",
        contentType: opts.contentType,
        addRandomSuffix: false,
        allowOverwrite: Boolean(opts.upsert),
      });
      return { data: { path }, error: null };
    } catch (err) {
      return { data: null, error: toStorageError(err) };
    }
  }

  async remove(paths: string[]): Promise<StorageResult<{ name: string }[]>> {
    try {
      if (paths.length) await del(paths.map((p) => blobPath(this.bucket, p)));
      return { data: paths.map((name) => ({ name })), error: null };
    } catch (err) {
      return { data: null, error: toStorageError(err) };
    }
  }

  // Supabase list(folder, { search }) returns the direct children of `folder`
  // whose name contains `search`. Callers here only test for an exact file
  // name, so a prefix lookup of folder/search is equivalent.
  async list(
    folder: string,
    opts: { limit?: number; search?: string } = {},
  ): Promise<StorageResult<{ name: string }[]>> {
    try {
      const base = `${blobPath(this.bucket, folder.replace(/\/+$/, ""))}/`;
      const { blobs } = await list({ prefix: base + (opts.search ?? ""), limit: opts.limit ?? 100 });
      const data = blobs
        .map((b) => ({ name: b.pathname.slice(base.length) }))
        .filter((o) => o.name && !o.name.includes("/"));
      return { data, error: null };
    } catch (err) {
      return { data: null, error: toStorageError(err) };
    }
  }

  async createSignedUrl(
    path: string,
    expiresInSeconds: number,
  ): Promise<StorageResult<{ signedUrl: string }>> {
    try {
      const pathname = blobPath(this.bucket, path);
      const validUntil = Date.now() + Math.max(1, expiresInSeconds) * 1000;
      const token = await issueSignedToken({ pathname, operations: ["get"], validUntil });
      const { presignedUrl } = await presignUrl(token, {
        operation: "get",
        pathname,
        access: "private",
        validUntil,
      });
      return { data: { signedUrl: presignedUrl }, error: null };
    } catch (err) {
      return { data: null, error: toStorageError(err) };
    }
  }
}

export const blobStorage = {
  from: (bucket: string) => new BucketApi(bucket),
};
