// SliceURL Telegram bot — runs inside the Worker on the Telegram webhook and
// calls the same services as /api/v1 (no extra server, no polling).
import type { Env } from "../env";
import { qrPng } from "../lib/qr";
import { nowIso } from "../lib/schema";
import {
  accountInfo, createLoginLink, linkTelegramToApiKey, setTgState, telegramUser, type TgUser,
} from "../services/account";
import { deleteFile, getFile, listFiles, storeFile, type FileOut } from "../services/files";
import {
  ServiceError, accountTotals, bulkCreate, createLink, deleteLink, findRecentLink, getLink, linkStats, listLinks,
  updateLink, type LinkOut,
} from "../services/links";
import { answerCb, apiBase, botUsername, send, sendPhotoBytes, show, tg } from "./tg";
import {
  btn, copyBtn, em, esc, fmtDate, fmtNum, fmtSize, head, kb, row, shareBtn, shortHost, urlBtn,
} from "./ui";

type Json = Record<string, any>;
type Ctx = { env: Env; origin: string; tgUser: TgUser; chatId: number; messageId?: number };
type State = { await: string; id?: string } | null;

const PAGE = 6;
const TG_DOWNLOAD_LIMIT = 20 * 1024 * 1024; // Bot API getFile limit
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+|\bupi:\/\/pay\?[^\s<>"']+/gi;

/** Search text that still fits in 64-byte callback data ("lp:<offset>:<q>"), or "" if it can't. */
const cbQuery = (q?: string) => {
  if (!q) return "";
  const t = q.slice(0, 24);
  return new TextEncoder().encode(t).length <= 40 ? `:${t}` : "";
};

const parseState = (s: string | null): State => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const errText = (e: unknown) => (e instanceof ServiceError ? e.message : "Something went wrong, please try again.");

// ================================================================== entry
export async function handleUpdate(env: Env, update: Json, origin: string): Promise<unknown> {
  try {
    if (update.message) return await onMessage(env, update.message, origin);
    if (update.callback_query) return await onCallback(env, update.callback_query, origin);
    if (update.inline_query) return await onInline(env, update.inline_query);
  } catch (e) {
    console.error("[bot] update failed", e);
    const chatId = update.message?.chat?.id ?? update.callback_query?.message?.chat?.id;
    if (chatId) await send(env, chatId, `${em("warn")} ${esc(errText(e))}`);
  }
}

async function limited(env: Env, telegramId: number) {
  if (!env.API_LIMITER) return false;
  return !(await env.API_LIMITER.limit({ key: `tg:${telegramId}` })).success;
}

// ================================================================== screens
async function mainMenu(c: Ctx, edit = false) {
  const t = await accountTotals(c.env, c.tgUser.user_id);
  const name = c.tgUser.first_name ? `, ${esc(c.tgUser.first_name)}` : "";
  const text =
    `${head("link", "SliceURL")}` +
    `Welcome${name}. Short links, QR codes and click analytics, right here in Telegram.\n\n` +
    `Send me any <b>link</b> to shorten it, or any <b>file</b> to share it.\n\n` +
    `${row("Links", fmtNum(t.links))}   ${row("Clicks", fmtNum(t.clicks))}   ${row("Files", fmtNum(t.files))}`;
  const login = await createLoginLink(c.env, c.tgUser.user_id, c.origin);
  const markup = kb(
    [btn("New link", "new", { icon: "new", style: "primary" }), btn("My links", "lp:0", { icon: "list" })],
    [btn("Upload file", "upl", { icon: "upload" }), btn("My files", "fp:0", { icon: "folder" })],
    [btn("Bulk shorten", "bulk", { icon: "bolt" }), btn("QR code", "qrn", { icon: "qr" })],
    [btn("Account", "acc", { icon: "user" }), btn("Help", "help", { icon: "info" })],
    [urlBtn("Open dashboard", login, { icon: "web", style: "success" })],
  );
  return edit ? show(c.env, c.chatId, c.messageId, text, markup) : send(c.env, c.chatId, text, markup);
}

function linkText(l: LinkOut, title = "Link") {
  return (
    `${head("link", title, l.slug)}` +
    `<code>${esc(l.short_url)}</code>\n\n` +
    `${row("Goes to", shortHost(l.destination, 60))}\n` +
    `${row("Clicks", fmtNum(l.clicks))}\n` +
    (l.title ? `${row("Title", l.title)}\n` : "") +
    (l.password_protected ? `${row("Password", "On")}\n` : "") +
    (l.expires_at ? `${row("Expires", fmtDate(l.expires_at))}\n` : "") +
    (l.max_clicks ? `${row("Max clicks", fmtNum(l.max_clicks))}\n` : "") +
    (l.utm ? `${row("UTM", Object.entries(l.utm).map(([k, v]) => `${k}=${v}`).join(" "))}\n` : "") +
    `${row("Created", fmtDate(l.created_at))}`
  );
}

const linkKb = (l: LinkOut) => kb(
  [copyBtn("Copy link", l.short_url, { icon: "copy", style: "primary" }), shareBtn("Share", l.short_url, { icon: "share" })],
  [btn("QR code", `qr:${l.id}`, { icon: "qr" }), btn("Analytics", `st:7:${l.id}`, { icon: "stats" })],
  [btn("Customize", `cu:${l.id}`, { icon: "edit" }), btn("Delete", `del:${l.id}`, { icon: "delete", style: "danger" })],
  [btn("My links", "lp:0", { icon: "list" }), btn("Menu", "menu", { icon: "back" })],
);

async function linkCard(c: Ctx, id: string, title = "Link", edit = true) {
  const l = await getLink(c.env, c.tgUser.user_id, id);
  return edit ? show(c.env, c.chatId, c.messageId, linkText(l, title), linkKb(l)) : send(c.env, c.chatId, linkText(l, title), linkKb(l));
}

async function customizeMenu(c: Ctx, id: string) {
  const l = await getLink(c.env, c.tgUser.user_id, id);
  const text = `${head("edit", "Customize", l.slug)}Choose what to change for <code>${esc(l.short_url)}</code>.`;
  return show(c.env, c.chatId, c.messageId, text, kb(
    [btn("Custom alias", `in:alias:${l.id}`, { icon: "tag" }), btn("Title", `in:title:${l.id}`, { icon: "edit" })],
    [btn(l.password_protected ? "Change password" : "Add password", `in:password:${l.id}`, { icon: "lock" }),
      l.password_protected ? btn("Remove password", `nopw:${l.id}`, { icon: "unlock" }) : null],
    [btn("Expiry", `exm:${l.id}`, { icon: "clock" }), btn("Max clicks", `in:max:${l.id}`, { icon: "stop" })],
    [btn("UTM tags", `in:utm:${l.id}`, { icon: "filters" }), btn("Destination", `in:url:${l.id}`, { icon: "web" })],
    [btn("Back", `k:${l.id}`, { icon: "back" })],
  ));
}

async function expiryMenu(c: Ctx, id: string) {
  const l = await getLink(c.env, c.tgUser.user_id, id);
  const text = `${head("clock", "Expiry", l.slug)}${row("Now", l.expires_at ? fmtDate(l.expires_at) : "Never")}\n\nAfter this time the link stops working.`;
  return show(c.env, c.chatId, c.messageId, text, kb(
    [btn("1 hour", `ex:1:${l.id}`), btn("24 hours", `ex:24:${l.id}`), btn("7 days", `ex:168:${l.id}`)],
    [btn("30 days", `ex:720:${l.id}`), btn("Never", `ex:0:${l.id}`, { style: "success" })],
    [btn("Back", `cu:${l.id}`, { icon: "back" })],
  ));
}

async function statsView(c: Ctx, id: string, days: number) {
  const s = await linkStats(c.env, c.tgUser.user_id, id, days);
  const pct = (n: number, tot: number) => (tot ? `${Math.round((n / tot) * 100)}%` : "0%");
  const list = (items: { name: string; count: number }[], tot: number) =>
    items.length ? items.slice(0, 5).map((x) => `${esc(x.name)} · <b>${fmtNum(x.count)}</b> <i>(${pct(x.count, tot)})</i>`).join("\n") : "<i>No clicks yet</i>";
  const days7 = s.daily.slice(-7).map((d) => {
    const label = new Date(`${d.date}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", timeZone: "UTC" });
    return `${label} · <b>${fmtNum(d.clicks)}</b>`;
  }).join("\n");
  const text =
    `${head("stats", "Analytics", s.link.slug)}` +
    `${row("Total clicks", fmtNum(s.total_clicks))}\n${row("Unique visitors", fmtNum(s.unique_clicks))}\n${row(`Last ${s.days} days`, fmtNum(s.clicks_in_period))}\n\n` +
    `<b>Daily</b>\n${days7}\n\n` +
    `<b>Top countries</b>\n${list(s.countries, s.clicks_in_period)}\n\n` +
    `<b>Devices</b>\n${list(s.devices, s.clicks_in_period)}\n\n` +
    `<b>Traffic sources</b>\n${list(s.referrers, s.clicks_in_period)}`;
  return show(c.env, c.chatId, c.messageId, text, kb(
    [btn("7 days", `st:7:${s.link.id}`, days === 7 ? { style: "primary" } : {}), btn("30 days", `st:30:${s.link.id}`, days === 30 ? { style: "primary" } : {}),
      btn("Refresh", `st:${days}:${s.link.id}`, { icon: "refresh" })],
    [btn("Back", `k:${s.link.id}`, { icon: "back" })],
  ));
}

async function listView(c: Ctx, offset: number, q?: string) {
  const r = await listLinks(c.env, c.tgUser.user_id, { limit: PAGE, offset, q });
  const title = q ? `Search: ${q}` : "My links";
  if (!r.total) {
    const empty = q ? "No links match that search." : "No links yet. Send me any link to create your first one.";
    return show(c.env, c.chatId, c.messageId, `${head("list", title)}${empty}`, kb(
      [btn("New link", "new", { icon: "new", style: "primary" }), q ? btn("Clear search", "lp:0", { icon: "refresh" }) : null],
      [btn("Menu", "menu", { icon: "back" })],
    ));
  }
  const lines = r.links.map((l, i) =>
    `<b>${offset + i + 1}.</b> <code>${esc(l.slug)}</code> · ${fmtNum(l.clicks)} clicks\n${esc(shortHost(l.url, 50))}`).join("\n\n");
  const text = `${head("list", title, `${fmtNum(r.total)} total`)}${lines}`;
  const nav = [
    offset > 0 ? btn("Previous", `lp:${Math.max(0, offset - PAGE)}${cbQuery(q)}`, { icon: "back" }) : null,
    offset + PAGE < r.total ? btn("Next", `lp:${offset + PAGE}${cbQuery(q)}`, { icon: "download" }) : null,
  ];
  const pairs: ReturnType<typeof btn>[][] = [];
  for (let i = 0; i < r.links.length; i += 2) {
    pairs.push(r.links.slice(i, i + 2).map((l) => btn(l.slug, `k:${l.id}`, { icon: "link" })));
  }
  return show(c.env, c.chatId, c.messageId, text, kb(...pairs, nav, [btn("Search", "srch", { icon: "search" }), btn("Menu", "menu", { icon: "back" })]));
}

function fileText(f: FileOut, title = "File") {
  return (
    `${head("file", title, f.code)}` +
    `<code>${esc(f.url)}</code>\n\n` +
    `${row("Name", f.name)}\n${row("Size", fmtSize(f.size))}\n${row("Downloads", fmtNum(f.downloads))}\n` +
    `${row("Expires", f.expires_at ? fmtDate(f.expires_at) : "Never")}\n` +
    (f.password_protected ? `${row("Password", "On")}\n` : "") +
    `${row("Uploaded", fmtDate(f.created_at))}`
  );
}

const fileKb = (f: FileOut) => kb(
  [copyBtn("Copy link", f.url, { icon: "copy", style: "primary" }), shareBtn("Share", f.url, { icon: "share" })],
  [btn("Expire in 24 h", `fx:24:${f.file_id}`, { icon: "clock" }), btn("Expire in 7 days", `fx:168:${f.file_id}`, { icon: "clock" })],
  [btn("Keep forever", `fx:0:${f.file_id}`, { icon: "verified" }), btn("Delete", `fdel:${f.file_id}`, { icon: "delete", style: "danger" })],
  [btn("My files", "fp:0", { icon: "folder" }), btn("Menu", "menu", { icon: "back" })],
);

async function filesView(c: Ctx, offset: number) {
  const r = await listFiles(c.env, c.tgUser.user_id, { limit: PAGE, offset });
  if (!r.total) {
    return show(c.env, c.chatId, c.messageId, `${head("folder", "My files")}No files yet. Send me any document, photo or video (up to 20 MB) to get a share link.`,
      kb([btn("Upload file", "upl", { icon: "upload", style: "primary" })], [btn("Menu", "menu", { icon: "back" })]));
  }
  const lines = r.files.map((f, i) => `<b>${offset + i + 1}.</b> ${esc(f.name)}\n<code>${esc(f.code)}</code> · ${fmtSize(f.size)} · ${fmtNum(f.downloads)} downloads`).join("\n\n");
  const pairs: ReturnType<typeof btn>[][] = [];
  for (let i = 0; i < r.files.length; i += 2) pairs.push(r.files.slice(i, i + 2).map((f) => btn(f.code, `fk:${f.file_id}`, { icon: "file" })));
  return show(c.env, c.chatId, c.messageId, `${head("folder", "My files", `${fmtNum(r.total)} total`)}${lines}`, kb(
    ...pairs,
    [offset > 0 ? btn("Previous", `fp:${Math.max(0, offset - PAGE)}`, { icon: "back" }) : null,
      offset + PAGE < r.total ? btn("Next", `fp:${offset + PAGE}`, { icon: "download" }) : null],
    [btn("Upload file", "upl", { icon: "upload" }), btn("Menu", "menu", { icon: "back" })],
  ));
}

async function accountView(c: Ctx) {
  const [a, t] = await Promise.all([accountInfo(c.env, c.tgUser.user_id), accountTotals(c.env, c.tgUser.user_id)]);
  const linked = !c.tgUser.auto_account;
  const text =
    `${head("user", "Account")}` +
    `${row("Name", a.name ?? c.tgUser.first_name ?? "Telegram user")}\n` +
    `${row("Email", a.email ?? "Not set")}\n` +
    `${row("Plan", a.plan === "free" ? "Free" : a.plan[0].toUpperCase() + a.plan.slice(1))}` + (a.plan_until ? ` <i>until ${fmtDate(a.plan_until)}</i>` : "") + "\n" +
    `${row("Website account", linked ? "Connected" : "Telegram only")}\n\n` +
    `${row("Links", fmtNum(t.links))}\n${row("Total clicks", fmtNum(t.clicks))}\n${row("Files", fmtNum(t.files))}\n${row("New links this week", fmtNum(t.links_7d))}\n` +
    (a.api.daily_limit ? `${row("API today", `${fmtNum(a.api.used_today)} / ${fmtNum(a.api.daily_limit)}`)}\n` : "") +
    (linked ? "" : `\n<i>Already use sliceurl.app? Connect it to see the same links here and there.</i>`);
  const login = await createLoginLink(c.env, c.tgUser.user_id, c.origin);
  return show(c.env, c.chatId, c.messageId, text, kb(
    [urlBtn("Open dashboard", login, { icon: "web", style: "success" })],
    [linked ? null : btn("Connect website account", "conn", { icon: "key", style: "primary" })],
    [urlBtn("Upgrade plan", `${new URL(c.env.SITE_URL).origin}/pricing`, { icon: "star" }), btn("Menu", "menu", { icon: "back" })],
  ));
}

async function helpView(c: Ctx, edit = true) {
  const u = await botUsername(c.env);
  const text =
    `${head("info", "Help")}` +
    `<b>Shorten</b> · send any link, or several (one per line) for bulk\n` +
    `<b>Share files</b> · send a document, photo or video (up to 20 MB)\n` +
    `<b>In any chat</b> · type <code>@${esc(u)} https://your-link</code>\n\n` +
    `<b>Commands</b>\n` +
    `/start · main menu\n/new · shorten a link\n/links · your links\n/files · your files\n` +
    `/stats <i>alias</i> · analytics of a link\n/qr <i>link or text</i> · QR code\n/bulk · shorten many links\n` +
    `/account · plan, usage, dashboard login\n/cancel · stop what the bot is waiting for\n\n` +
    `<b>Developers</b> · the same features are in the REST API at <code>/api/v1</code>`;
  const markup = kb(
    [urlBtn("API docs", `${new URL(c.env.SITE_URL).origin}/developers`, { icon: "key" }), urlBtn("Website", new URL(c.env.SITE_URL).origin, { icon: "web" })],
    [btn("Menu", "menu", { icon: "back" })],
  );
  return edit ? show(c.env, c.chatId, c.messageId, text, markup) : send(c.env, c.chatId, text, markup);
}

async function prompt(c: Ctx, state: State, text: string, back = "menu") {
  await setTgState(c.env, c.tgUser.telegram_id, state);
  c.tgUser.state = state ? JSON.stringify(state) : null;
  return show(c.env, c.chatId, c.messageId, text, kb([btn("Cancel", `cancel:${back}`, { icon: "stop" })]));
}

async function sendQr(c: Ctx, text: string, caption: string, back?: string) {
  const png = await qrPng(text, { size: 720 });
  return sendPhotoBytes(c.env, c.chatId, png, caption, back ? kb([btn("Back", back, { icon: "back" })]) : undefined);
}

async function newLinkFromText(c: Ctx, url: string) {
  const l = await createLink(c.env, c.tgUser.user_id, { url });
  return send(c.env, c.chatId, linkText(l, "Short link ready"), linkKb(l));
}

async function doBulk(c: Ctx, urls: string[]) {
  const r = await bulkCreate(c.env, c.tgUser.user_id, urls.slice(0, 50));
  const lines = r.results.map((x, i) =>
    x.ok ? `<b>${i + 1}.</b> <code>${esc(x.link!.short_url)}</code>\n${esc(shortHost(x.url, 50))}` : `<b>${i + 1}.</b> <i>${esc(x.error)}</i>\n${esc(shortHost(x.url, 50))}`);
  const text = `${head("bolt", "Bulk shorten", `${r.created} created`)}${lines.join("\n\n")}` + (urls.length > 50 ? `\n\n<i>Only the first 50 links were shortened.</i>` : "");
  return send(c.env, c.chatId, text.slice(0, 4000), kb([btn("My links", "lp:0", { icon: "list" }), btn("Menu", "menu", { icon: "back" })]));
}

// ================================================================== messages
async function onMessage(env: Env, m: Json, origin: string) {
  if (m.chat?.type !== "private" || !m.from || m.from.is_bot) return;
  const tgUser = await telegramUser(env, m.from);
  const c: Ctx = { env, origin, tgUser, chatId: m.chat.id };
  if (await limited(env, tgUser.telegram_id)) return send(env, c.chatId, `${em("warn")} You're sending too fast. Please wait a minute.`);

  // files
  const media = m.document ?? m.video ?? m.audio ?? m.voice ?? m.animation ?? (m.photo ? m.photo[m.photo.length - 1] : null);
  if (media) return handleUpload(c, m, media);

  const text: string = (m.text ?? m.caption ?? "").trim();
  if (!text) return;

  // commands
  if (text.startsWith("/")) {
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = cmdRaw.split("@")[0].toLowerCase();
    const arg = rest.join(" ").trim();
    await setTgState(env, tgUser.telegram_id, null);
    switch (cmd) {
      case "/start":
      case "/menu":
        if (arg.startsWith("link_")) return send(env, c.chatId, `${em("key")} To connect your sliceurl.app account, use Account, then Connect website account.`);
        return mainMenu(c);
      case "/new":
        if (arg) return newLinkFromText(c, arg);
        return prompt({ ...c, messageId: undefined }, { await: "newlink" }, `${head("new", "New link")}Send me the long link you want to shorten.`);
      case "/links": return listView({ ...c, messageId: undefined }, 0, arg || undefined);
      case "/files": return filesView({ ...c, messageId: undefined }, 0);
      case "/account": return accountView({ ...c, messageId: undefined });
      case "/help": return helpView(c, false);
      case "/bulk": return prompt({ ...c, messageId: undefined }, { await: "bulk" }, `${head("bolt", "Bulk shorten")}Send up to 50 links, one per line.`);
      case "/qr":
        if (arg) return sendQr(c, arg, `${em("qr")} <b>QR code</b>\n<code>${esc(arg.slice(0, 200))}</code>`);
        return prompt({ ...c, messageId: undefined }, { await: "qr" }, `${head("qr", "QR code")}Send a link or any text to turn into a QR code.`);
      case "/stats":
        if (!arg) return listView({ ...c, messageId: undefined }, 0);
        return statsView({ ...c, messageId: undefined }, arg.replace(/^.*\/s\//, ""), 7);
      case "/cancel": return mainMenu(c);
      default: return helpView(c, false);
    }
  }

  // waiting for input?
  const st = parseState(tgUser.state);
  if (st) return handleInput(c, st, text, m.message_id);

  // links in a normal message
  const urls = [...new Set(text.match(URL_RE) ?? [])];
  if (urls.length === 1) return newLinkFromText(c, urls[0]);
  if (urls.length > 1) return doBulk(c, urls);
  return send(env, c.chatId, `${em("info")} Send me a link to shorten, or a file to share.`, kb([btn("Menu", "menu", { icon: "back" })]));
}

async function handleInput(c: Ctx, st: NonNullable<State>, text: string, userMsgId: number) {
  const { env } = c;
  const done = () => setTgState(env, c.tgUser.telegram_id, null);
  try {
    switch (st.await) {
      case "newlink": {
        await done();
        const urls = text.match(URL_RE) ?? [text];
        return urls.length > 1 ? doBulk(c, urls) : newLinkFromText(c, urls[0]);
      }
      case "bulk": {
        await done();
        const urls = [...new Set(text.match(URL_RE) ?? [])];
        if (!urls.length) return send(env, c.chatId, `${em("warn")} I couldn't find any links in that message.`);
        return doBulk(c, urls);
      }
      case "qr": {
        await done();
        return sendQr(c, text.slice(0, 1500), `${em("qr")} <b>QR code</b>\n<code>${esc(text.slice(0, 200))}</code>`, "menu");
      }
      case "search": {
        await done();
        return listView(c, 0, text.slice(0, 60));
      }
      case "connect": {
        await done();
        await tg(env, "deleteMessage", { chat_id: c.chatId, message_id: userMsgId }); // don't leave the key in the chat
        const r = await linkTelegramToApiKey(env, c.tgUser, text);
        const moved = r.moved.links || r.moved.files ? `\n\nMoved ${fmtNum(r.moved.links)} links and ${fmtNum(r.moved.files)} files from this chat to that account.` : "";
        await send(env, c.chatId, `${em("verified")} <b>Connected.</b> This Telegram account now uses your sliceurl.app account.${moved}`);
        c.tgUser = (await env.DB.prepare(`SELECT * FROM telegram_users WHERE telegram_id = ?`).bind(c.tgUser.telegram_id).first<TgUser>()) ?? c.tgUser;
        return mainMenu(c);
      }
      case "alias": case "title": case "password": case "max": case "utm": case "url": {
        if (!st.id) return done();
        const patch: Json = {};
        if (st.await === "alias") patch.alias = text.replace(/^.*\/s\//, "").trim();
        if (st.await === "title") patch.title = text;
        if (st.await === "password") { patch.password = text; await tg(env, "deleteMessage", { chat_id: c.chatId, message_id: userMsgId }); }
        if (st.await === "max") patch.max_clicks = text.toLowerCase() === "off" ? null : text;
        if (st.await === "url") patch.url = text;
        if (st.await === "utm") {
          if (text.toLowerCase() === "off") patch.utm = null;
          else {
            const utm: Json = {};
            for (const m of text.matchAll(/(source|medium|campaign|term|content)\s*[=:]\s*([^\s,;]+)/gi)) utm[m[1].toLowerCase()] = m[2];
            if (!Object.keys(utm).length) return send(env, c.chatId, `${em("warn")} Use the format <code>source=instagram medium=social campaign=diwali</code>`);
            patch.utm = utm;
          }
        }
        const l = await updateLink(env, c.tgUser.user_id, st.id, patch);
        await done();
        return send(env, c.chatId, linkText(l, "Link updated"), linkKb(l));
      }
      default:
        await done();
        return mainMenu(c);
    }
  } catch (e) {
    // keep waiting so the user can try again, except for one-shot inputs
    return send(env, c.chatId, `${em("warn")} ${esc(errText(e))}`, kb([btn("Cancel", "cancel:menu", { icon: "stop" })]));
  }
}

async function handleUpload(c: Ctx, m: Json, media: Json) {
  const { env } = c;
  await setTgState(env, c.tgUser.telegram_id, null);
  if ((media.file_size ?? 0) > TG_DOWNLOAD_LIMIT) {
    const login = await createLoginLink(env, c.tgUser.user_id, c.origin, "/littleslice");
    return send(env, c.chatId, `${em("warn")} Telegram lets bots download files up to <b>20 MB</b>. Upload bigger files (up to 2 GB) on the website.`,
      kb([urlBtn("Upload on website", login, { icon: "web", style: "primary" })]));
  }
  const status = await send(env, c.chatId, `${em("upload")} <b>Uploading…</b>`);
  const fileRes = await tg<{ file_path: string; file_size?: number }>(env, "getFile", { file_id: media.file_id });
  if (!fileRes.ok || !fileRes.result?.file_path) throw new ServiceError(502, "tg_file", "Telegram didn't hand over the file. Please try again.");
  const dl = await fetch(`${apiBase(env)}/file/bot${env.TELEGRAM_BOT_TOKEN}/${fileRes.result.file_path}`);
  const size = Number(dl.headers.get("content-length") || fileRes.result.file_size || media.file_size || 0);
  if (!dl.ok || !dl.body || !size) throw new ServiceError(502, "tg_file", "Couldn't download the file from Telegram.");
  const ext = (fileRes.result.file_path.split(".").pop() || "bin").slice(0, 8);
  const name = media.file_name ?? (m.photo ? `photo_${m.message_id}.jpg` : m.voice ? `voice_${m.message_id}.ogg` : `file_${m.message_id}.${ext}`);
  const mime = media.mime_type ?? (m.photo ? "image/jpeg" : "application/octet-stream");
  const f = await storeFile(env, c.tgUser.user_id, { name, mime, size, body: dl.body });
  return show(env, c.chatId, status.result?.message_id, fileText(f, "File ready"), fileKb(f));
}

// ================================================================== buttons
async function onCallback(env: Env, q: Json, origin: string) {
  const msg = q.message;
  if (!msg || msg.chat?.type !== "private") return answerCb(env, q.id);
  const tgUser = await telegramUser(env, q.from);
  const c: Ctx = { env, origin, tgUser, chatId: msg.chat.id, messageId: msg.photo ? undefined : msg.message_id };
  if (await limited(env, tgUser.telegram_id)) return answerCb(env, q.id, "Too fast, please wait a moment", true);
  const data: string = q.data ?? "";
  const [a, b, rest] = [data.split(":")[0], data.split(":")[1], data.split(":").slice(2).join(":")];

  try {
    switch (a) {
      case "menu": await setTgState(env, tgUser.telegram_id, null); await mainMenu(c, true); break;
      case "cancel": await setTgState(env, tgUser.telegram_id, null);
        if (b && b !== "menu") await linkCard(c, b); else await mainMenu(c, true);
        break;
      case "new": await prompt(c, { await: "newlink" }, `${head("new", "New link")}Send me the long link you want to shorten.`); break;
      case "bulk": await prompt(c, { await: "bulk" }, `${head("bolt", "Bulk shorten")}Send up to 50 links, one per line.`); break;
      case "qrn": await prompt(c, { await: "qr" }, `${head("qr", "QR code")}Send a link or any text to turn into a QR code.`); break;
      case "upl": await prompt(c, { await: "upload" }, `${head("upload", "Upload file")}Send a document, photo or video, up to <b>20 MB</b>.\n\n<i>Bigger files (up to 2 GB) can be uploaded on the website.</i>`); break;
      case "srch": await prompt(c, { await: "search" }, `${head("search", "Search links")}Send a word from the alias, title or destination.`, "menu"); break;
      case "conn":
        await prompt(c, { await: "connect" },
          `${head("key", "Connect website account")}` +
          `1. Open <b>sliceurl.app</b> and sign in\n2. Go to <b>Settings</b>, then <b>Developer API</b>\n3. Create a key and send it here\n\n` +
          `<i>Links and files you made in this chat move to that account. I delete the message with your key right away.</i>`, "menu");
        break;
      case "acc": await accountView(c); break;
      case "help": await helpView(c); break;
      case "lp": await listView(c, Number(b) || 0, rest || undefined); break;
      case "fp": await filesView(c, Number(b) || 0); break;
      case "k": await linkCard(c, b); break;
      case "cu": await customizeMenu(c, b); break;
      case "exm": await expiryMenu(c, rest || b); break;
      case "ex": {
        const hours = Number(b);
        await updateLink(env, tgUser.user_id, rest, { expires_at: hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null });
        await answerCb(env, q.id, hours ? "Expiry set" : "Link never expires");
        return linkCard(c, rest, "Link updated");
      }
      case "nopw":
        await updateLink(env, tgUser.user_id, b, { password: null });
        await answerCb(env, q.id, "Password removed");
        return linkCard(c, b, "Link updated");
      case "in": {
        const prompts: Record<string, string> = {
          alias: "Send the new alias (2-64 letters, numbers, - or _). The short link becomes sliceurl.app/s/<i>alias</i>.",
          title: "Send a title for this link.",
          password: "Send the password visitors must enter. I delete your message right away.",
          max: "After how many clicks should the link stop? Send a number, or <code>off</code>.",
          utm: "Send UTM tags like <code>source=instagram medium=social campaign=diwali</code>, or <code>off</code>.",
          url: "Send the new destination link.",
        };
        await prompt(c, { await: b, id: rest }, `${head("edit", "Customize")}${prompts[b] ?? ""}`, rest);
        break;
      }
      case "st": await statsView(c, rest, Number(b) || 7); break;
      case "qr": {
        const l = await getLink(env, tgUser.user_id, b);
        await answerCb(env, q.id);
        return void (await sendQr(c, l.short_url, `${em("qr")} <b>QR code</b>  <code>${esc(l.slug)}</code>\n${esc(l.short_url)}`, `k:${l.id}`));
      }
      case "del": {
        const l = await getLink(env, tgUser.user_id, b);
        await show(env, c.chatId, c.messageId, `${head("warn", "Delete link?", l.slug)}<code>${esc(l.short_url)}</code> will stop working and its analytics will be deleted. This can't be undone.`,
          kb([btn("Yes, delete", `dy:${l.id}`, { icon: "delete", style: "danger" }), btn("Keep it", `k:${l.id}`, { icon: "back" })]));
        break;
      }
      case "dy":
        await deleteLink(env, tgUser.user_id, b);
        await answerCb(env, q.id, "Link deleted");
        return listView(c, 0);
      case "fk": { const f = await getFile(env, tgUser.user_id, b); await show(env, c.chatId, c.messageId, fileText(f), fileKb(f)); break; }
      case "fx": {
        const f = await getFile(env, tgUser.user_id, rest);
        const hours = Number(b);
        await env.DB.prepare(`UPDATE slicebox_files SET expires_at = ? WHERE file_id = ? AND user_id = ?`)
          .bind(hours ? new Date(Date.now() + hours * 3600_000).toISOString() : null, f.file_id, tgUser.user_id).run();
        await answerCb(env, q.id, hours ? "Expiry set" : "File kept forever");
        const nf = await getFile(env, tgUser.user_id, f.file_id);
        await show(env, c.chatId, c.messageId, fileText(nf, "File updated"), fileKb(nf));
        return;
      }
      case "fdel": {
        const f = await getFile(env, tgUser.user_id, b);
        await show(env, c.chatId, c.messageId, `${head("warn", "Delete file?", f.code)}${esc(f.name)} will be deleted and its link will stop working.`,
          kb([btn("Yes, delete", `fdy:${f.file_id}`, { icon: "delete", style: "danger" }), btn("Keep it", `fk:${f.file_id}`, { icon: "back" })]));
        break;
      }
      case "fdy":
        await deleteFile(env, tgUser.user_id, b);
        await answerCb(env, q.id, "File deleted");
        return filesView(c, 0);
      default: await mainMenu(c, true);
    }
    await answerCb(env, q.id);
  } catch (e) {
    await answerCb(env, q.id, errText(e), true);
  }
}

// ================================================================== inline mode
async function onInline(env: Env, q: Json) {
  const tgUser = await telegramUser(env, q.from);
  const text = String(q.query ?? "").trim();
  const url = (text.match(URL_RE) ?? [])[0];
  const results: Json[] = [];
  if (url && !(await limited(env, tgUser.telegram_id))) {
    try {
      let normalized = url.startsWith("www.") ? `https://${url}` : url;
      try { normalized = new URL(normalized).toString(); } catch { /* createLink validates */ }
      const l = (await findRecentLink(env, tgUser.user_id, normalized)) ?? (await createLink(env, tgUser.user_id, { url: normalized }));
      results.push({
        type: "article", id: `l-${l.id}`, title: "Send short link", description: `${l.short_url}  ·  ${shortHost(l.url, 40)}`,
        input_message_content: { message_text: l.short_url, link_preview_options: { is_disabled: false } },
      });
      results.push({
        type: "article", id: `lt-${l.id}`, title: "Send with title", description: l.title ?? shortHost(l.url, 40),
        input_message_content: { message_text: `<b>${esc(l.title ?? shortHost(l.url, 60))}</b>\n${esc(l.short_url)}`, parse_mode: "HTML" },
      });
    } catch (e) {
      results.push({ type: "article", id: "err", title: "Can't shorten this", description: errText(e), input_message_content: { message_text: url } });
    }
  }
  await tg(env, "answerInlineQuery", {
    inline_query_id: q.id, results, cache_time: 30, is_personal: true,
    button: { text: results.length ? "Open SliceURL" : "Paste a link to shorten it", start_parameter: "inline" },
  });
}

// ================================================================== setup
export async function setupBot(env: Env, origin: string) {
  const commands = [
    { command: "start", description: "Main menu" }, { command: "new", description: "Shorten a link" },
    { command: "links", description: "Your links" }, { command: "files", description: "Your files" },
    { command: "stats", description: "Analytics of a link" }, { command: "qr", description: "Make a QR code" },
    { command: "bulk", description: "Shorten many links" }, { command: "account", description: "Plan, usage, dashboard login" },
    { command: "help", description: "How to use the bot" }, { command: "cancel", description: "Stop the current step" },
  ];
  const results = {
    webhook: await tg(env, "setWebhook", {
      url: `${origin}/telegram/webhook`, secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query", "inline_query"], drop_pending_updates: true, max_connections: 40,
    }),
    commands: await tg(env, "setMyCommands", { commands }),
    description: await tg(env, "setMyDescription", {
      description: "SliceURL in Telegram: shorten links, make QR codes, track clicks and share files up to 20 MB. Works in any chat too: type the bot's username and a link.",
    }),
    short: await tg(env, "setMyShortDescription", { short_description: "Short links, QR codes, click analytics and file sharing." }),
    me: await tg(env, "getMe"),
  };
  return { at: nowIso(), ...results };
}

