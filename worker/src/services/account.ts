// Accounts for the API and the Telegram bot: API-key auth, Telegram users,
// account linking and one-time "open the dashboard" login links.
import type { Env } from "../env";
import { randomToken, sha256Hex } from "../lib/crypto";
import { nowIso } from "../lib/schema";
import { ServiceError } from "./links";

const DAY = 86_400_000;
type Row = Record<string, any>;

// ------------------------------------------------------------------ API keys
export type ApiKeyRow = { id: string; user_id: string; status: string; rate_limit_daily: number; requests_today: number; rate_limit_reset_at: string };

/** Verifies a slc_ key and its daily quota. Throws ServiceError on failure. */
export async function verifyApiKey(env: Env, key: string | null | undefined): Promise<ApiKeyRow> {
  if (!key) throw new ServiceError(401, "missing_api_key", 'Send your key as "Authorization: Bearer slc_..." or "X-API-Key: slc_..."');
  if (!key.startsWith("slc_")) throw new ServiceError(401, "invalid_api_key", "API keys start with slc_");
  const row = await env.DB.prepare(`SELECT id, user_id, status, rate_limit_daily, requests_today, rate_limit_reset_at FROM api_keys WHERE key_hash = ?`)
    .bind(await sha256Hex(key)).first<ApiKeyRow>();
  if (!row) throw new ServiceError(401, "invalid_api_key", "Invalid API key");
  if (row.status === "revoked") throw new ServiceError(403, "revoked_api_key", "This API key has been revoked");
  if (new Date() >= new Date(row.rate_limit_reset_at)) row.requests_today = 0;
  if (row.requests_today >= row.rate_limit_daily) throw new ServiceError(429, "quota_exceeded", "Daily API quota used up; it resets 24 h after the first request");
  return row;
}

/** Counts one request against the key's 24 h window (same rule as bump_api_key_usage). */
export function countApiRequest(env: Env, keyId: string) {
  const now = nowIso();
  return env.DB.prepare(
    `UPDATE api_keys SET
       requests_today = CASE WHEN ? >= rate_limit_reset_at THEN 1 ELSE requests_today + 1 END,
       rate_limit_reset_at = CASE WHEN ? >= rate_limit_reset_at THEN ? ELSE rate_limit_reset_at END,
       last_request_at = ?
     WHERE id = ?`,
  ).bind(now, now, new Date(Date.now() + DAY).toISOString(), now, keyId).run();
}

// ------------------------------------------------------------------ profile / plan
export async function accountInfo(env: Env, userId: string) {
  const r = await env.DB.prepare(
    `SELECT u.email, u.created_at, p.display_name, p.avatar_url,
            (SELECT plan_id FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND (s.current_period_end IS NULL OR s.current_period_end >= ?2) ORDER BY s.created_at DESC LIMIT 1) AS plan,
            (SELECT current_period_end FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active' AND (s.current_period_end IS NULL OR s.current_period_end >= ?2) ORDER BY s.created_at DESC LIMIT 1) AS plan_until,
            (SELECT COALESCE(SUM(CASE WHEN rate_limit_reset_at > ?2 THEN requests_today ELSE 0 END), 0) FROM api_keys k WHERE k.user_id = u.id AND k.status = 'active') AS api_used,
            (SELECT COALESCE(SUM(rate_limit_daily), 0) FROM api_keys k WHERE k.user_id = u.id AND k.status = 'active') AS api_limit
       FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = ?1`,
  ).bind(userId, nowIso()).first<Row>();
  if (!r) throw new ServiceError(404, "not_found", "Account not found");
  const placeholder = isPlaceholderEmail(r.email);
  return {
    name: r.display_name ?? null, email: placeholder ? null : r.email, avatar_url: r.avatar_url ?? null,
    plan: r.plan ?? "free", plan_until: r.plan_until ?? null, member_since: r.created_at,
    api: { used_today: r.api_used ?? 0, daily_limit: r.api_limit ?? 0 },
  };
}

// ------------------------------------------------------------------ Telegram users
export type TgUser = { telegram_id: number; user_id: string; username: string | null; first_name: string | null; state: string | null; auto_account: number };
type TgFrom = { id: number; username?: string; first_name?: string; last_name?: string; language_code?: string };

const PLACEHOLDER_DOMAIN = "telegram.sliceurl.app";
export const isPlaceholderEmail = (email: string | null | undefined) => !!email && email.endsWith(`@${PLACEHOLDER_DOMAIN}`);

/** Finds the SliceURL account for a Telegram user, creating one on first contact. */
export async function telegramUser(env: Env, from: TgFrom): Promise<TgUser> {
  const db = env.DB;
  const existing = await db.prepare(`SELECT * FROM telegram_users WHERE telegram_id = ?`).bind(from.id).first<TgUser>();
  if (existing) {
    if (existing.username !== (from.username ?? null) || existing.first_name !== (from.first_name ?? null)) {
      await db.prepare(`UPDATE telegram_users SET username = ?, first_name = ?, updated_at = ? WHERE telegram_id = ?`)
        .bind(from.username ?? null, from.first_name ?? null, nowIso(), from.id).run();
    }
    return existing;
  }
  const userId = crypto.randomUUID();
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || from.username || `Telegram ${from.id}`;
  const meta = { full_name: name, telegram_id: from.id, telegram_username: from.username ?? null, source: "telegram" };
  await db.batch([
    db.prepare(`INSERT INTO users (id, email, user_metadata, email_confirmed_at) VALUES (?, ?, ?, NULL)`)
      .bind(userId, `tg-${from.id}@${PLACEHOLDER_DOMAIN}`, JSON.stringify(meta)),
    db.prepare(`INSERT INTO profiles (user_id, display_name, has_password, language) VALUES (?, ?, 0, ?)`)
      .bind(userId, name.slice(0, 80), (from.language_code ?? "en").slice(0, 8)),
    db.prepare(`INSERT INTO telegram_users (telegram_id, user_id, username, first_name, language, auto_account) VALUES (?, ?, ?, ?, ?, 1)`)
      .bind(from.id, userId, from.username ?? null, from.first_name ?? null, from.language_code ?? null),
  ]);
  return { telegram_id: from.id, user_id: userId, username: from.username ?? null, first_name: from.first_name ?? null, state: null, auto_account: 1 };
}

export async function setTgState(env: Env, telegramId: number, state: Record<string, unknown> | null) {
  await env.DB.prepare(`UPDATE telegram_users SET state = ?, updated_at = ? WHERE telegram_id = ?`)
    .bind(state ? JSON.stringify(state) : null, nowIso(), telegramId).run();
}

/**
 * Links this Telegram user to the account that owns `apiKey`. If the bot had
 * created an account of its own, its links/files/folders move over and the
 * empty bot account is removed.
 */
export async function linkTelegramToApiKey(env: Env, tg: TgUser, apiKey: string): Promise<{ moved: { links: number; files: number } }> {
  const key = await verifyApiKey(env, apiKey.trim());
  const target = key.user_id;
  if (target === tg.user_id) return { moved: { links: 0, files: 0 } };
  const db = env.DB;
  const other = await db.prepare(`SELECT telegram_id FROM telegram_users WHERE user_id = ? AND telegram_id != ?`).bind(target, tg.telegram_id).first();
  if (other) throw new ServiceError(409, "already_linked", "That SliceURL account is already connected to another Telegram account");

  const old = tg.user_id;
  const counts = await db.prepare(
    `SELECT (SELECT COUNT(*) FROM links WHERE user_id = ?1) AS links, (SELECT COUNT(*) FROM slicebox_files WHERE user_id = ?1) AS files`,
  ).bind(old).first<{ links: number; files: number }>();
  const oldUser = await db.prepare(`SELECT email FROM users WHERE id = ?`).bind(old).first<{ email: string }>();
  const stmts = [
    db.prepare(`UPDATE links SET user_id = ?1 WHERE user_id = ?2`).bind(target, old),
    db.prepare(`UPDATE folders SET user_id = ?1 WHERE user_id = ?2`).bind(target, old),
    db.prepare(`UPDATE utm_data SET user_id = ?1 WHERE user_id = ?2`).bind(target, old),
    db.prepare(`UPDATE qr_designs SET user_id = ?1 WHERE user_id = ?2`).bind(target, old),
    db.prepare(`UPDATE slicebox_files SET user_id = ?1 WHERE user_id = ?2`).bind(target, old),
    db.prepare(`UPDATE telegram_users SET user_id = ?1, auto_account = 0, state = NULL, updated_at = ?3 WHERE telegram_id = ?2`).bind(target, tg.telegram_id, nowIso()),
  ];
  // only ever delete an account the bot created itself
  if (tg.auto_account && isPlaceholderEmail(oldUser?.email)) stmts.push(db.prepare(`DELETE FROM users WHERE id = ?`).bind(old));
  await db.batch(stmts);
  return { moved: { links: counts?.links ?? 0, files: counts?.files ?? 0 } };
}

// ------------------------------------------------------------------ one-time login links
export async function createLoginLink(env: Env, userId: string, workerOrigin: string, redirectPath = "/dashboard"): Promise<string> {
  const token = randomToken(32);
  await env.DB.prepare(`INSERT INTO login_links (token_hash, user_id, redirect_path, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await sha256Hex(token), userId, redirectPath.startsWith("/") ? redirectPath : "/dashboard", new Date(Date.now() + 15 * 60_000).toISOString()).run();
  return `${workerOrigin}/auth/v1/magic?token=${token}`;
}

/** Consumes a login link; returns the user id and where to go, or null. */
export async function useLoginLink(env: Env, token: string): Promise<{ userId: string; redirect: string } | null> {
  const hash = await sha256Hex(token);
  const r = await env.DB.prepare(`UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id, redirect_path`)
    .bind(nowIso(), hash, nowIso()).first<{ user_id: string; redirect_path: string }>();
  return r ? { userId: r.user_id, redirect: r.redirect_path } : null;
}
