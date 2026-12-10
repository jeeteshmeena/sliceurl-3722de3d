// Minimal Telegram Bot API client for the webhook bot.
import type { Env } from "../env";

type Json = Record<string, any>;
export type TgResult<T = any> = { ok: boolean; result?: T; description?: string; error_code?: number };

/** Bot API host; overridable only for local tests with a mock server. */
export const apiBase = (env: Env) => env.TELEGRAM_API_BASE || "https://api.telegram.org";

// If Telegram refuses premium emoji / button icons for this bot, we resend
// without them and remember that for this isolate.
let premiumOk = true;

const stripPremium = (p: Json): Json => {
  const out: Json = { ...p };
  for (const k of ["text", "caption"]) {
    if (typeof out[k] === "string") out[k] = out[k].replace(/<tg-emoji emoji-id="\d+">([^<]*)<\/tg-emoji>/g, "$1");
  }
  if (out.reply_markup?.inline_keyboard) {
    out.reply_markup = {
      ...out.reply_markup,
      inline_keyboard: out.reply_markup.inline_keyboard.map((row: Json[]) =>
        row.map(({ icon_custom_emoji_id: _i, style: _s, ...b }) => b)),
    };
  }
  return out;
};

const PREMIUM_ERR = /custom emoji|emoji|icon_custom|ENTITY|style|BUTTON_TYPE_INVALID|can't parse entities/i;

export async function tg<T = any>(env: Env, method: string, payload: Json = {}): Promise<TgResult<T>> {
  const send = async (p: Json) => {
    const res = await fetch(`${apiBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(p),
    });
    return (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResult<T>;
  };
  let r = await send(premiumOk ? payload : stripPremium(payload));
  if (!r.ok && premiumOk && PREMIUM_ERR.test(r.description ?? "")) {
    const retry = await send(stripPremium(payload));
    if (retry.ok) premiumOk = false;
    r = retry;
  }
  if (!r.ok && !/message is not modified/i.test(r.description ?? "")) console.warn(`[tg] ${method} failed: ${r.description}`);
  return r;
}

export const send = (env: Env, chatId: number, text: string, reply_markup?: Json, extra: Json = {}) =>
  tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup, ...extra });

/** Edits the message the button was on; falls back to a new message (e.g. under a photo). */
export async function show(env: Env, chatId: number, messageId: number | undefined, text: string, reply_markup?: Json) {
  if (messageId) {
    const r = await tg(env, "editMessageText", { chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup });
    if (r.ok || /message is not modified/i.test(r.description ?? "")) return r;
  }
  return send(env, chatId, text, reply_markup);
}

export async function sendPhotoBytes(env: Env, chatId: number, png: Uint8Array, caption: string, reply_markup?: Json) {
  const build = (cap: string, markup?: Json) => {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("caption", cap);
    form.set("parse_mode", "HTML");
    if (markup) form.set("reply_markup", JSON.stringify(markup));
    form.set("photo", new Blob([png], { type: "image/png" }), "qr.png");
    return form;
  };
  const post = async (form: FormData) =>
    (await (await fetch(`${apiBase(env)}/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, { method: "POST", body: form })).json()) as TgResult;
  let r = await post(premiumOk ? build(caption, reply_markup) : build(stripPremium({ caption }).caption, stripPremium({ reply_markup }).reply_markup));
  if (!r.ok && premiumOk && PREMIUM_ERR.test(r.description ?? "")) {
    r = await post(build(stripPremium({ caption }).caption, stripPremium({ reply_markup }).reply_markup));
    if (r.ok) premiumOk = false;
  }
  return r;
}

export const answerCb = (env: Env, id: string, text?: string, alert = false) =>
  tg(env, "answerCallbackQuery", { callback_query_id: id, text, show_alert: alert });

export async function botUsername(env: Env): Promise<string> {
  if (env.TELEGRAM_BOT_USERNAME) return env.TELEGRAM_BOT_USERNAME;
  const r = await tg<{ username: string }>(env, "getMe");
  return r.result?.username ?? "SliceURLBot";
}
