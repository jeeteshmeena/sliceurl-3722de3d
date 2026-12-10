// SliceURL public REST API v1 — /api/v1/*
// Auth: "Authorization: Bearer slc_..." or "X-API-Key: slc_...".
// Every response: { ok: true, data } or { ok: false, error: { code, message } }.
// The Telegram bot uses the same services in-process, so both always match.
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import { qrPng } from "../lib/qr";
import { accountInfo, countApiRequest, verifyApiKey, type ApiKeyRow } from "../services/account";
import { MAX_WORKER_UPLOAD, deleteFile, getFile, listFiles, storeFile } from "../services/files";
import {
  ServiceError, accountTotals, bulkCreate, createLink, deleteLink, getLink, linkStats, listLinks, updateLink,
} from "../services/links";

type V1 = { Bindings: Env; Variables: { key: ApiKeyRow } };
export const apiV1 = new Hono<V1>();

const ok = (c: Context<V1>, data: unknown, status = 200) => c.json({ ok: true, data }, status as 200);
const fail = (c: Context, status: number, code: string, message: string) => c.json({ ok: false, error: { code, message } }, status as 400);

apiV1.onError((err, c) => {
  if (err instanceof ServiceError) return fail(c, err.status, err.code, err.message);
  if (err instanceof SyntaxError) return fail(c, 400, "invalid_json", "Request body must be valid JSON");
  console.error("[api/v1]", err);
  return fail(c, 500, "internal_error", "Something went wrong");
});

// public index (no key needed)
apiV1.get("/", (c) => c.json({
  ok: true,
  data: {
    name: "SliceURL API", version: "v1", docs: `${new URL(c.env.SITE_URL).origin}/developers`,
    auth: "Authorization: Bearer slc_... (create a key in Settings > Developer API)",
    endpoints: [
      "GET /me", "GET /links?limit=&offset=&q=", "POST /links", "POST /links/bulk", "GET /links/{slug}", "PATCH /links/{slug}",
      "DELETE /links/{slug}", "GET /links/{slug}/stats?days=7", "GET /links/{slug}/qr?size=512&fg=111111&bg=ffffff",
      "GET /qr?text=...", "GET /files", "POST /files (raw body or multipart field 'file')", "GET /files/{code}", "DELETE /files/{code}",
    ],
  },
}));

// key check + daily quota; successful calls count against the key
apiV1.use("*", async (c, next) => {
  const auth = c.req.header("authorization");
  const key = await verifyApiKey(c.env, c.req.header("x-api-key") || (auth?.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : null));
  c.set("key", key);
  await next();
  if (c.res.status < 400) c.executionCtx.waitUntil(countApiRequest(c.env, key.id));
});

const uid = (c: Context<V1>) => c.get("key").user_id;
const body = async (c: Context<V1>) => (await c.req.json<Record<string, any>>()) ?? {};

// ------------------------------------------------------------------ account
apiV1.get("/me", async (c) => ok(c, { ...(await accountInfo(c.env, uid(c))), totals: await accountTotals(c.env, uid(c)) }));

// ------------------------------------------------------------------ links
apiV1.get("/links", async (c) => ok(c, await listLinks(c.env, uid(c), { limit: Number(c.req.query("limit")), offset: Number(c.req.query("offset")), q: c.req.query("q") })));

apiV1.post("/links", async (c) => {
  const b = await body(c);
  return ok(c, await createLink(c.env, uid(c), {
    url: b.url ?? b.long_url, alias: b.alias ?? b.custom_alias ?? b.slug, title: b.title, password: b.password,
    expires_at: b.expires_at, max_clicks: b.max_clicks, folder_id: b.folder_id, utm: b.utm, api_key_id: c.get("key").id,
  }), 201);
});

apiV1.post("/links/bulk", async (c) => {
  const b = await body(c);
  return ok(c, await bulkCreate(c.env, uid(c), b.urls ?? b.links, { api_key_id: c.get("key").id }), 201);
});

apiV1.get("/links/:slug", async (c) => ok(c, await getLink(c.env, uid(c), c.req.param("slug"))));

apiV1.patch("/links/:slug", async (c) => {
  const b = await body(c);
  const patch: Record<string, unknown> = {};
  for (const k of ["url", "alias", "title", "password", "expires_at", "max_clicks", "folder_id", "utm", "is_favorite", "is_pinned"]) if (k in b) patch[k] = b[k];
  return ok(c, await updateLink(c.env, uid(c), c.req.param("slug"), patch));
});

apiV1.delete("/links/:slug", async (c) => {
  await deleteLink(c.env, uid(c), c.req.param("slug"));
  return ok(c, { deleted: true });
});

apiV1.get("/links/:slug/stats", async (c) => ok(c, await linkStats(c.env, uid(c), c.req.param("slug"), Number(c.req.query("days")) || 7)));

const qrResponse = async (text: string, c: Context<V1>) =>
  new Response(await qrPng(text, { size: Number(c.req.query("size")) || 512, fg: c.req.query("fg"), bg: c.req.query("bg") }), {
    headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" },
  });

apiV1.get("/links/:slug/qr", async (c) => qrResponse((await getLink(c.env, uid(c), c.req.param("slug"))).short_url, c));

apiV1.get("/qr", async (c) => {
  const text = c.req.query("text") ?? "";
  if (!text || text.length > 1500) return fail(c, 400, "invalid_text", "text is required (max 1500 characters)");
  return qrResponse(text, c);
});

// ------------------------------------------------------------------ files
apiV1.get("/files", async (c) => ok(c, await listFiles(c.env, uid(c), { limit: Number(c.req.query("limit")), offset: Number(c.req.query("offset")) })));

apiV1.post("/files", async (c) => {
  const expires = Number(c.req.query("expires_in_hours")) || null;
  const password = c.req.query("password") || null;
  const ct = c.req.header("content-type") || "";
  if (ct.startsWith("multipart/form-data")) {
    const form = await c.req.formData();
    const f = form.get("file");
    if (!(f instanceof File)) return fail(c, 400, "file_required", "Send the file in a multipart field named 'file'");
    if (f.size > MAX_WORKER_UPLOAD) return fail(c, 413, "too_large", "Files over 95 MB must be uploaded from the website");
    return ok(c, await storeFile(c.env, uid(c), { name: f.name, mime: f.type, size: f.size, body: await f.arrayBuffer(), expiresInHours: expires, password }), 201);
  }
  const size = Number(c.req.header("content-length") || 0);
  if (!size || !c.req.raw.body) return fail(c, 400, "file_required", "Send the file as the request body (with Content-Length) or as multipart 'file'");
  if (size > MAX_WORKER_UPLOAD) return fail(c, 413, "too_large", "Files over 95 MB must be uploaded from the website");
  const name = decodeURIComponent(c.req.header("x-file-name") || c.req.query("name") || "file");
  return ok(c, await storeFile(c.env, uid(c), { name, mime: ct, size, body: c.req.raw.body, expiresInHours: expires, password }), 201);
});

apiV1.get("/files/:code", async (c) => ok(c, await getFile(c.env, uid(c), c.req.param("code"))));

apiV1.delete("/files/:code", async (c) => {
  await deleteFile(c.env, uid(c), c.req.param("code"));
  return ok(c, { deleted: true });
});

// last route: anything else under /api/v1 is a JSON 404 (not the SPA page)
apiV1.all("*", (c) => fail(c, 404, "not_found", "Unknown endpoint; GET /api/v1 lists them"));
