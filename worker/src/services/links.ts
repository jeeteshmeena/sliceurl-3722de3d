// Link operations shared by the public REST API (/api/v1) and the Telegram bot.
import type { Env } from "../env";
import { hashPassword, randomCode } from "../lib/crypto";
import { nowIso } from "../lib/schema";
import { buildUtmUrl, isValidUrl } from "../routes/functions/links";

export class ServiceError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

const DAY = 86_400_000;
const ALIAS_RE = /^[a-zA-Z0-9_-]{2,64}$/;

export type Utm = { source?: string; medium?: string; campaign?: string; term?: string; content?: string };
export type LinkInput = {
  url: string;
  alias?: string | null;
  title?: string | null;
  password?: string | null;
  expires_at?: string | null;
  max_clicks?: number | null;
  folder_id?: string | null;
  utm?: Utm | null;
  api_key_id?: string | null;
};
export type LinkPatch = Partial<Omit<LinkInput, "api_key_id">> & { is_favorite?: boolean; is_pinned?: boolean };

export type LinkOut = {
  id: string; slug: string; short_url: string; url: string; destination: string; title: string | null;
  clicks: number; created_at: string; last_clicked_at: string | null; expires_at: string | null;
  max_clicks: number | null; password_protected: boolean; is_favorite: boolean; is_pinned: boolean;
  utm: Utm | null; folder_id: string | null;
};

type Row = Record<string, any>;

export const shortUrl = (env: Env, slug: string) => `${new URL(env.SITE_URL).origin}/s/${slug}`;

export function toLinkOut(env: Env, r: Row): LinkOut {
  const utm = r.utm_enabled
    ? cleanUtm({ source: r.utm_source, medium: r.utm_medium, campaign: r.utm_campaign, term: r.utm_term, content: r.utm_content })
    : null;
  return {
    id: r.id, slug: r.short_code, short_url: shortUrl(env, r.short_code), url: r.original_url,
    destination: (r.utm_enabled && r.final_utm_url) || r.original_url, title: r.title ?? null,
    clicks: r.click_count ?? 0, created_at: r.created_at, last_clicked_at: r.last_clicked_at ?? null,
    expires_at: r.expires_at ?? null, max_clicks: r.max_clicks ?? null, password_protected: !!r.is_password_protected,
    is_favorite: !!r.is_favorite, is_pinned: !!r.is_pinned, utm, folder_id: r.folder_id ?? null,
  };
}

function checkUrl(url: unknown): string {
  if (typeof url !== "string" || !url.trim()) throw new ServiceError(400, "url_required", "A URL is required");
  let u = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u) && /^[\w-]+(\.[\w-]+)+/.test(u)) u = `https://${u}`; // "example.com/x"
  if (!isValidUrl(u)) throw new ServiceError(400, "invalid_url", "Only http(s), tel:, mailto:, sms: and upi://pay links are allowed");
  return u;
}

function checkExpiry(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  if (isNaN(d.getTime())) throw new ServiceError(400, "invalid_expiry", "expires_at must be an ISO date");
  if (d.getTime() < Date.now()) throw new ServiceError(400, "invalid_expiry", "expires_at is in the past");
  return d.toISOString();
}

function checkMaxClicks(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 10_000_000) throw new ServiceError(400, "invalid_max_clicks", "max_clicks must be a whole number of at least 1");
  return n;
}

const cleanUtm = (u: Utm | null | undefined): Utm | null => {
  if (!u) return null;
  const out: Utm = {};
  for (const k of ["source", "medium", "campaign", "term", "content"] as const) {
    const v = typeof u[k] === "string" ? u[k]!.trim().slice(0, 200) : "";
    if (v) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
};

async function aliasTaken(env: Env, alias: string, exceptId?: string) {
  const r = await env.DB.prepare(`SELECT id FROM links WHERE short_code = ?`).bind(alias).first<{ id: string }>();
  return !!r && r.id !== exceptId;
}

async function freshSlug(env: Env): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = randomCode(i < 5 ? 6 : 8);
    if (!(await aliasTaken(env, code))) return code;
  }
  throw new ServiceError(500, "slug_failed", "Could not allocate a short code");
}

async function getOwned(env: Env, userId: string, slugOrId: string): Promise<Row> {
  const r = await env.DB.prepare(`SELECT * FROM links WHERE user_id = ? AND (short_code = ? OR id = ?)`).bind(userId, slugOrId, slugOrId).first<Row>();
  if (!r) throw new ServiceError(404, "not_found", "Link not found");
  return r;
}

export async function createLink(env: Env, userId: string, input: LinkInput): Promise<LinkOut> {
  const url = checkUrl(input.url);
  let slug = input.alias?.trim();
  if (slug) {
    if (!ALIAS_RE.test(slug)) throw new ServiceError(400, "invalid_alias", "Alias must be 2-64 letters, numbers, - or _");
    if (await aliasTaken(env, slug)) throw new ServiceError(409, "alias_taken", "This alias is already taken");
  } else slug = await freshSlug(env);

  if (input.folder_id) {
    const f = await env.DB.prepare(`SELECT 1 FROM folders WHERE id = ? AND user_id = ?`).bind(input.folder_id, userId).first();
    if (!f) throw new ServiceError(400, "invalid_folder", "Folder not found");
  }
  const utm = cleanUtm(input.utm);
  const finalUrl = utm ? buildUtmUrl(url, { utm_source: utm.source, utm_medium: utm.medium, utm_campaign: utm.campaign, utm_term: utm.term, utm_content: utm.content }) : null;
  const id = crypto.randomUUID();
  const now = nowIso();
  const pw = input.password ? await hashPassword(String(input.password)) : null;
  let title = input.title?.toString().trim().slice(0, 200) || null;
  if (!title) { try { title = new URL(url).hostname.replace(/^www\./, ""); } catch { title = null; } }

  const stmts = [env.DB.prepare(
    `INSERT INTO links (id, user_id, original_url, short_code, custom_slug, title, password_hash, is_password_protected, expires_at, max_clicks,
       folder_id, api_key_id, api_source, utm_enabled, utm_source, utm_medium, utm_campaign, utm_term, utm_content, final_utm_url, click_count, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
  ).bind(
    id, userId, url, slug, input.alias ? slug : null, title, pw, pw ? 1 : 0, checkExpiry(input.expires_at), checkMaxClicks(input.max_clicks),
    input.folder_id || null, input.api_key_id || null, input.api_key_id ? 1 : 0, utm ? 1 : 0,
    utm?.source ?? null, utm?.medium ?? null, utm?.campaign ?? null, utm?.term ?? null, utm?.content ?? null, finalUrl, now, now,
  )];
  if (utm) {
    stmts.push(env.DB.prepare(
      `INSERT INTO utm_data (id, link_id, user_id, utm_source, utm_medium, utm_campaign, utm_term, utm_content, final_url) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).bind(crypto.randomUUID(), id, userId, utm.source ?? null, utm.medium ?? null, utm.campaign ?? null, utm.term ?? null, utm.content ?? null, finalUrl));
  }
  try {
    await env.DB.batch(stmts);
  } catch (e) {
    if (/UNIQUE/i.test(String(e))) throw new ServiceError(409, "alias_taken", "This alias is already taken");
    throw e;
  }
  return toLinkOut(env, (await env.DB.prepare(`SELECT * FROM links WHERE id = ?`).bind(id).first<Row>())!);
}

/** Reuse the user's own recent link for the same URL (inline mode fires per keystroke). */
export async function findRecentLink(env: Env, userId: string, url: string, withinMs = 30 * 60_000): Promise<LinkOut | null> {
  const r = await env.DB.prepare(
    `SELECT * FROM links WHERE user_id = ? AND original_url = ? AND created_at >= ? AND is_password_protected = 0 AND utm_enabled = 0 ORDER BY created_at DESC LIMIT 1`,
  ).bind(userId, url, new Date(Date.now() - withinMs).toISOString()).first<Row>();
  return r ? toLinkOut(env, r) : null;
}

export async function listLinks(env: Env, userId: string, opts: { limit?: number; offset?: number; q?: string } = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const q = opts.q?.trim();
  const where = q ? `user_id = ? AND (short_code LIKE ? OR original_url LIKE ? OR title LIKE ?)` : `user_id = ?`;
  const like = `%${q?.replace(/[%_]/g, "")}%`;
  const params = q ? [userId, like, like, like] : [userId];
  const [rows, total] = await Promise.all([
    env.DB.prepare(`SELECT * FROM links WHERE ${where} ORDER BY is_pinned DESC, created_at DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset).all<Row>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM links WHERE ${where}`).bind(...params).first<{ n: number }>(),
  ]);
  return { links: rows.results.map((r) => toLinkOut(env, r)), total: total?.n ?? 0, limit, offset };
}

export async function getLink(env: Env, userId: string, slugOrId: string): Promise<LinkOut> {
  return toLinkOut(env, await getOwned(env, userId, slugOrId));
}

export async function updateLink(env: Env, userId: string, slugOrId: string, p: LinkPatch): Promise<LinkOut> {
  const r = await getOwned(env, userId, slugOrId);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => { sets.push(`${col} = ?`); vals.push(v); };

  if (p.url !== undefined) set("original_url", checkUrl(p.url));
  if (p.title !== undefined) set("title", p.title ? String(p.title).trim().slice(0, 200) : null);
  if (p.alias !== undefined && p.alias !== r.short_code) {
    const a = String(p.alias ?? "").trim();
    if (!ALIAS_RE.test(a)) throw new ServiceError(400, "invalid_alias", "Alias must be 2-64 letters, numbers, - or _");
    if (await aliasTaken(env, a, r.id)) throw new ServiceError(409, "alias_taken", "This alias is already taken");
    set("short_code", a); set("custom_slug", a);
  }
  if (p.password !== undefined) {
    if (p.password) { set("password_hash", await hashPassword(String(p.password))); set("is_password_protected", 1); }
    else { set("password_hash", null); set("is_password_protected", 0); }
  }
  if (p.expires_at !== undefined) set("expires_at", checkExpiry(p.expires_at));
  if (p.max_clicks !== undefined) set("max_clicks", checkMaxClicks(p.max_clicks));
  if (p.is_favorite !== undefined) set("is_favorite", p.is_favorite ? 1 : 0);
  if (p.is_pinned !== undefined) set("is_pinned", p.is_pinned ? 1 : 0);
  if (p.folder_id !== undefined) {
    if (p.folder_id) {
      const f = await env.DB.prepare(`SELECT 1 FROM folders WHERE id = ? AND user_id = ?`).bind(p.folder_id, userId).first();
      if (!f) throw new ServiceError(400, "invalid_folder", "Folder not found");
    }
    set("folder_id", p.folder_id || null);
  }
  if (p.utm !== undefined || p.url !== undefined) {
    const utm = p.utm !== undefined ? cleanUtm(p.utm) : (r.utm_enabled ? cleanUtm({ source: r.utm_source, medium: r.utm_medium, campaign: r.utm_campaign, term: r.utm_term, content: r.utm_content }) : null);
    const base = p.url !== undefined ? checkUrl(p.url) : r.original_url;
    const finalUrl = utm ? buildUtmUrl(base, { utm_source: utm.source, utm_medium: utm.medium, utm_campaign: utm.campaign, utm_term: utm.term, utm_content: utm.content }) : null;
    set("utm_enabled", utm ? 1 : 0);
    set("utm_source", utm?.source ?? null); set("utm_medium", utm?.medium ?? null); set("utm_campaign", utm?.campaign ?? null);
    set("utm_term", utm?.term ?? null); set("utm_content", utm?.content ?? null); set("final_utm_url", finalUrl);
    await env.DB.prepare(`DELETE FROM utm_data WHERE link_id = ?`).bind(r.id).run();
    if (utm) {
      await env.DB.prepare(`INSERT INTO utm_data (id, link_id, user_id, utm_source, utm_medium, utm_campaign, utm_term, utm_content, final_url) VALUES (?,?,?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(), r.id, userId, utm.source ?? null, utm.medium ?? null, utm.campaign ?? null, utm.term ?? null, utm.content ?? null, finalUrl).run();
    }
  }
  if (!sets.length) return toLinkOut(env, r);
  set("updated_at", nowIso());
  const out = await env.DB.prepare(`UPDATE links SET ${sets.join(", ")} WHERE id = ? AND user_id = ? RETURNING *`).bind(...vals, r.id, userId).first<Row>();
  return toLinkOut(env, out!);
}

export async function deleteLink(env: Env, userId: string, slugOrId: string): Promise<void> {
  const r = await getOwned(env, userId, slugOrId);
  await env.DB.prepare(`DELETE FROM links WHERE id = ? AND user_id = ?`).bind(r.id, userId).run();
}

export type LinkStats = {
  link: LinkOut; days: number; total_clicks: number; unique_clicks: number; clicks_in_period: number;
  daily: { date: string; clicks: number }[];
  countries: { name: string; count: number }[]; devices: { name: string; count: number }[];
  browsers: { name: string; count: number }[]; os: { name: string; count: number }[]; referrers: { name: string; count: number }[];
};

export async function linkStats(env: Env, userId: string, slugOrId: string, days = 7): Promise<LinkStats> {
  const r = await getOwned(env, userId, slugOrId);
  const d = Math.min(Math.max(Math.round(days) || 7, 1), 90);
  const since = new Date(Date.now() - d * DAY).toISOString();
  const group = async (col: string, fallback: string) => (await env.DB.prepare(
    `SELECT COALESCE(NULLIF(${col}, ''), ?) AS name, COUNT(*) AS count FROM clicks WHERE link_id = ? AND clicked_at >= ? GROUP BY 1 ORDER BY count DESC LIMIT 8`,
  ).bind(fallback, r.id, since).all<{ name: string; count: number }>()).results;
  const [tot, daily, countries, devices, browsers, os, referrers] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(is_unique), 0) AS u, COALESCE(SUM(CASE WHEN clicked_at >= ? THEN 1 ELSE 0 END), 0) AS p FROM clicks WHERE link_id = ?`)
      .bind(since, r.id).first<{ n: number; u: number; p: number }>(),
    env.DB.prepare(`SELECT substr(clicked_at, 1, 10) AS d, COUNT(*) AS n FROM clicks WHERE link_id = ? AND clicked_at >= ? GROUP BY d`).bind(r.id, since).all<{ d: string; n: number }>(),
    group("country", "Unknown"), group("device_type", "unknown"), group("browser", "unknown"), group("os", "unknown"), group("referrer", "Direct"),
  ]);
  const map = new Map(daily.results.map((x) => [x.d, x.n]));
  const series = Array.from({ length: d }, (_, i) => {
    const date = new Date(Date.now() - (d - 1 - i) * DAY).toISOString().slice(0, 10);
    return { date, clicks: map.get(date) ?? 0 };
  });
  return {
    link: toLinkOut(env, r), days: d, total_clicks: tot?.n ?? 0, unique_clicks: tot?.u ?? 0, clicks_in_period: tot?.p ?? 0,
    daily: series, countries, devices, browsers, os, referrers,
  };
}

/** Up to 100 URLs; each result says ok or why not. */
export async function bulkCreate(env: Env, userId: string, urls: unknown[], opts: { api_key_id?: string | null } = {}) {
  if (!Array.isArray(urls) || !urls.length) throw new ServiceError(400, "urls_required", "Send a non-empty list of URLs");
  if (urls.length > 100) throw new ServiceError(400, "too_many", "At most 100 URLs per request");
  const out: { url: string; ok: boolean; link?: LinkOut; error?: string }[] = [];
  for (const u of urls) {
    const item = typeof u === "string" ? { url: u } : (u as LinkInput);
    try {
      out.push({ url: String(item.url), ok: true, link: await createLink(env, userId, { ...item, api_key_id: opts.api_key_id ?? null }) });
    } catch (e) {
      out.push({ url: String(item?.url ?? ""), ok: false, error: e instanceof ServiceError ? e.message : "Could not create link" });
    }
  }
  return { created: out.filter((x) => x.ok).length, failed: out.filter((x) => !x.ok).length, results: out };
}

/** Totals for the account screen / API. */
export async function accountTotals(env: Env, userId: string) {
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM links WHERE user_id = ?1) AS links,
            (SELECT COALESCE(SUM(click_count), 0) FROM links WHERE user_id = ?1) AS clicks,
            (SELECT COUNT(*) FROM slicebox_files WHERE user_id = ?1 AND is_deleted = 0) AS files,
            (SELECT COUNT(*) FROM links WHERE user_id = ?1 AND created_at >= ?2) AS links_7d`,
  ).bind(userId, new Date(Date.now() - 7 * DAY).toISOString()).first<{ links: number; clicks: number; files: number; links_7d: number }>();
  return r ?? { links: 0, clicks: 0, files: 0, links_7d: 0 };
}
