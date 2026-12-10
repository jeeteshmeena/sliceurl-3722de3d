// SliceBox (permanent) / LittleSlice (expiring) files, shared by /api/v1 and the bot.
import type { Env } from "../env";
import { hashPassword, randomCode, randomToken } from "../lib/crypto";
import { ServiceError } from "./links";

type Row = Record<string, any>;

export type FileOut = {
  file_id: string; code: string; url: string; name: string; size: number; mime: string;
  downloads: number; expires_at: string | null; password_protected: boolean; created_at: string;
};

export const MAX_WORKER_UPLOAD = 95 * 1024 * 1024; // Workers request body limit is 100 MB

const fileUrl = (env: Env, r: Row) => `${new URL(env.SITE_URL).origin}/${r.service_type === "ls" ? "ls" : "sb"}/${r.short_code}`;

export const toFileOut = (env: Env, r: Row): FileOut => ({
  file_id: r.file_id, code: r.short_code, url: fileUrl(env, r), name: r.original_name, size: r.file_size, mime: r.mime_type,
  downloads: r.download_count ?? 0, expires_at: r.expires_at ?? null, password_protected: !!r.password_hash, created_at: r.created_at,
});

export function safeName(name: string): string {
  const cleaned = name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/_+/g, "_").replace(/^[_.]+/, "");
  return (cleaned || "file").slice(0, 150);
}

async function freshCode(env: Env): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const c = randomCode(i < 6 ? 4 : 6);
    if (!(await env.DB.prepare(`SELECT 1 FROM slicebox_files WHERE short_code = ?`).bind(c).first())) return c;
  }
  throw new ServiceError(500, "code_failed", "Could not allocate a file code");
}

export type StoreInput = {
  name: string; mime?: string | null; size: number;
  body: ReadableStream | ArrayBuffer | Uint8Array;
  expiresInHours?: number | null; password?: string | null;
};

/** Stores a file in R2 and registers it. `size` must be exact for streamed bodies. */
export async function storeFile(env: Env, userId: string | null, f: StoreInput): Promise<FileOut> {
  if (!f.size || f.size < 1) throw new ServiceError(400, "empty_file", "The file is empty");
  if (f.size > 2 * 1024 ** 3) throw new ServiceError(413, "too_large", "Files can be at most 2 GB");
  const expires = f.expiresInHours ? new Date(Date.now() + Math.min(f.expiresInHours, 24 * 365) * 3600_000).toISOString() : null;
  const service = expires ? "ls" : "sb";
  const fileId = crypto.randomUUID().split("-")[0] + Date.now().toString(36);
  const storagePath = `uploads/${fileId}/${safeName(f.name)}`;
  const mime = (f.mime || "application/octet-stream").split(";")[0].trim();

  let body: ReadableStream | ArrayBuffer | Uint8Array = f.body;
  if (body instanceof ReadableStream) {
    const fixed = new FixedLengthStream(f.size);
    void body.pipeTo(fixed.writable);
    body = fixed.readable;
  }
  await env.FILES.put(`slicebox/${storagePath}`, body, { httpMetadata: { contentType: mime }, customMetadata: { owner: userId ?? "anon" } });

  const code = await freshCode(env);
  try {
    await env.DB.prepare(
      `INSERT INTO slicebox_files (id, file_id, short_code, user_id, storage_path, original_name, mime_type, file_size, service_type, password_hash, delete_token, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(crypto.randomUUID(), fileId, code, userId, storagePath, f.name.slice(0, 255), mime, f.size, service,
      f.password ? await hashPassword(f.password) : null, randomToken(16), expires).run();
  } catch (e) {
    await env.FILES.delete(`slicebox/${storagePath}`);
    throw e;
  }
  return toFileOut(env, (await env.DB.prepare(`SELECT * FROM slicebox_files WHERE file_id = ?`).bind(fileId).first<Row>())!);
}

export async function listFiles(env: Env, userId: string, opts: { limit?: number; offset?: number } = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const [rows, total] = await Promise.all([
    env.DB.prepare(`SELECT * FROM slicebox_files WHERE user_id = ? AND is_deleted = 0 ORDER BY created_at DESC LIMIT ? OFFSET ?`).bind(userId, limit, offset).all<Row>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM slicebox_files WHERE user_id = ? AND is_deleted = 0`).bind(userId).first<{ n: number }>(),
  ]);
  return { files: rows.results.map((r) => toFileOut(env, r)), total: total?.n ?? 0, limit, offset };
}

async function ownedFile(env: Env, userId: string, codeOrId: string): Promise<Row> {
  const r = await env.DB.prepare(`SELECT * FROM slicebox_files WHERE user_id = ? AND is_deleted = 0 AND (short_code = ? OR file_id = ?)`)
    .bind(userId, codeOrId, codeOrId).first<Row>();
  if (!r) throw new ServiceError(404, "not_found", "File not found");
  return r;
}

export async function getFile(env: Env, userId: string, codeOrId: string): Promise<FileOut> {
  return toFileOut(env, await ownedFile(env, userId, codeOrId));
}

export async function deleteFile(env: Env, userId: string, codeOrId: string): Promise<void> {
  const r = await ownedFile(env, userId, codeOrId);
  await env.FILES.delete(`slicebox/${r.storage_path}`);
  await env.DB.prepare(`UPDATE slicebox_files SET is_deleted = 1 WHERE id = ?`).bind(r.id).run();
}
