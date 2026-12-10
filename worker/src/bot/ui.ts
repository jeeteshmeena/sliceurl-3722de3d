// Look of the SliceURL Telegram bot. Same rules as the owner's other bots:
//   * only premium custom emoji for icons, one per button / heading
//   * no plain colour emoji, Unicode symbol decorations or ">" arrows in labels
// Icon ids come from the packs UI_Icons and vector_icons_by_fStikBot.

// name -> [custom_emoji_id, fallback emoji (only shown if premium emoji can't render)]
export const ICONS = {
  link: ["5447479640547428304", "🔗"],
  new: ["5447224884562263112", "➕"],
  list: ["5445023138297447592", "🔎"],
  stats: ["5445146408153806223", "📊"],
  qr: ["5447637214307579793", "🖼"],
  upload: ["5447389837076231920", "📁"],
  file: ["5447421246172069841", "📄"],
  folder: ["5447408120752013199", "📁"],
  user: ["5445174334031166029", "🫂"],
  settings: ["5445347129155419150", "⚙️"],
  info: ["5247236071795754971", "ℹ️"],
  delete: ["5445005936953424165", "🗑"],
  edit: ["5445128296276718145", "✍️"],
  lock: ["5447420365703773550", "💼"],
  unlock: ["5447320219951332670", "💼"],
  clock: ["5445350406215465190", "⏰"],
  back: ["5445365692004071819", "↪️"],
  ok: ["5447242579827523388", "✔️"],
  done: ["5447298551841322535", "📄"],
  warn: ["5447381715293074599", "⚠️"],
  stop: ["5447647474984449520", "🚫"],
  web: ["5445326466067754897", "🌐"],
  bolt: ["5219943216781995020", "⚡"],
  search: ["5444989577422993015", "🔍"],
  tag: ["5447460764166158313", "🔖"],
  key: ["5447311106030726740", "👨‍🦰"],
  share: ["5445059250382469069", "📲"],
  download: ["5444961234933806330", "⬇️"],
  copy: ["5447421246172069841", "📄"],
  filters: ["5445260044398524944", "📋"],
  verified: ["5219899949281453881", "✅"],
  refresh: ["5445365692004071819", "↪️"],
  star: ["5444931419270839381", "🏅"],
} as const;
export type IconName = keyof typeof ICONS;

export const RULE = "━━━━━━━━━━━━━━━━━━";

export const esc = (x: unknown) =>
  String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Premium emoji for message text (one per heading). */
export const em = (name: IconName) => `<tg-emoji emoji-id="${ICONS[name][0]}">${ICONS[name][1]}</tg-emoji>`;

/** Standard screen heading: icon + bold title (+ small code subtitle) + rule. */
export const head = (icon: IconName, title: string, sub?: string) =>
  `${em(icon)} <b>${esc(title)}</b>${sub ? `  <code>${esc(sub)}</code>` : ""}\n${RULE}\n`;

/** "Label · value" line. */
export const row = (label: string, value: unknown) => `${esc(label)} · <b>${esc(value)}</b>`;

export type Button = {
  text: string;
  callback_data?: string;
  url?: string;
  switch_inline_query?: string;
  copy_text?: { text: string };
  icon_custom_emoji_id?: string;
  style?: "primary" | "success" | "danger";
};

type BtnOpts = { icon?: IconName; style?: Button["style"] };

export const btn = (text: string, data: string, o: BtnOpts = {}): Button => ({
  text, callback_data: data,
  ...(o.icon ? { icon_custom_emoji_id: ICONS[o.icon][0] } : {}),
  ...(o.style ? { style: o.style } : {}),
});
export const urlBtn = (text: string, url: string, o: BtnOpts = {}): Button => ({
  text, url,
  ...(o.icon ? { icon_custom_emoji_id: ICONS[o.icon][0] } : {}),
  ...(o.style ? { style: o.style } : {}),
});
export const copyBtn = (text: string, value: string, o: BtnOpts = {}): Button => ({
  text, copy_text: { text: value.slice(0, 256) },
  ...(o.icon ? { icon_custom_emoji_id: ICONS[o.icon][0] } : {}),
  ...(o.style ? { style: o.style } : {}),
});
export const shareBtn = (text: string, query: string, o: BtnOpts = {}): Button => ({
  text, switch_inline_query: query,
  ...(o.icon ? { icon_custom_emoji_id: ICONS[o.icon][0] } : {}),
});

export const kb = (...rows: (Button | null | false | undefined)[][]) => ({
  inline_keyboard: rows.map((r) => r.filter(Boolean) as Button[]).filter((r) => r.length),
});

export const fmtNum = (n: number) => new Intl.NumberFormat("en-IN").format(n);
export const fmtDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "Never";
export const fmtSize = (b: number) =>
  b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : b >= 1024 ? `${(b / 1024).toFixed(0)} KB` : `${b} B`;
export const shortHost = (url: string, max = 48) => {
  const s = url.replace(/^https?:\/\/(www\.)?/, "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
