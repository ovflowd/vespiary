/**
 * Outgoing text styling. Agents write plain Markdown; every message is restyled for the platform it goes to. Code
 * spans and fenced blocks are never restyled, only escaped where the platform's markup needs it (Telegram HTML,
 * Slack's `<...>` controls). Ported from the legacy `style()` (WhatsApp) and generalized.
 */

/** @typedef {import('./model.js').PlatformName} PlatformName */

/** kind → [emoji, title]. Unknown kinds fall back to a notice. */
const KINDS = Object.freeze({
  approval: ["\u{1F510}", "Approval needed"],
  question: ["❓", "Question for you"],
  blocked: ["⛔", "Orchestrator blocked"],
  alert: ["⚠️", "Alert"],
  request: ["\u{1F4E8}", "Requests waiting"],
  approved: ["✅", "Approved"],
  rejected: ["\u{1F6AB}", "Rejected"],
  expired: ["⌛", "Approval expired"],
  progress: ["\u{1F4CA}", "Progress"],
  brief: ["☀️", "Daily brief"],
  "dm-info": ["\u{1F4E8}", "Question sent by private message"],
  test: ["\u{1F514}", "Test message"],
  info: ["ℹ️", "Notice"],
});

/** How much of the agent's text a message carries, before styling. */
const BODY_LIMITS = Object.freeze({ whatsapp: 3200, telegram: 3600, discord: 1700, slack: 3600, memory: 3600 });

/**
 * What a finished message may measure: the platforms' hard limits (Discord 2000, Telegram 4096, Slack 40 000,
 * WhatsApp 65 536) less room for the mention tags the adapters append.
 */
const MESSAGE_LIMITS = Object.freeze({
  whatsapp: 60_000,
  telegram: 3900,
  discord: 1900,
  slack: 39_000,
  memory: 3900,
});

const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
const OPTION = /(?:(?<=\s)|^)([A-D])\)\s/g;
const WORD = "[\\p{L}\\p{N}_]";

/**
 * Applies `fn` to the parts of `text` outside fenced blocks and code spans; `code` (if given) to the code parts.
 * @param {string} text
 * @param {(part: string) => string} fn
 * @param {(part: string) => string} [code]
 */
function outsideCode(text, fn, code = (part) => part) {
  return text
    .split(CODE)
    .map((part, index) => (index % 2 ? code(part) : fn(part)))
    .join("");
}

/**
 * "Options: A) one B) two" on one line → one option per line, the letter in bold.
 * @param {string} text
 * @param {(label: string) => string} emphasize
 */
function optionList(text, emphasize) {
  return text
    .split("\n")
    .map((line) => {
      const letters = [...line.matchAll(OPTION)].map((match) => match[1]);
      if (letters.length < 2 || letters[0] !== "A") return line;
      let out = line.replace(OPTION, (match) => `\n${match}`).replace(/[ \t]+(?=\n)/g, "");
      out = out.replace(/^\n+/, "");
      out = out.replace(/\n([A-D])\)\s/g, (_match, letter) => `\n- ${emphasize(`${letter})`)} `);
      return out.replace(/^([A-D])\)\s/, (_match, letter) => `- ${emphasize(`${letter})`)} `);
    })
    .join("\n");
}

/**
 * Shared Markdown → `*bold*` dialect steps (WhatsApp and Slack).
 * @param {string} text
 * @param {(label: string, url: string) => string} link
 */
function starMarkup(text, link) {
  return text
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*$/gm, "*$1*")
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(new RegExp(`(?<!${WORD})__(.+?)__(?!${WORD})`, "gu"), "_$1_")
    .replace(/~~(.+?)~~/g, "~$1~")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, label, url) => link(label, url))
    .replace(/^([ \t]*)\*[ \t]+(?=\S)/gm, "$1- ");
}

/**
 * `#32` → `#32 <base>32` when a link base such as https://github.com/ORG/REPO/issues/ is configured. `repo#7` of the
 * same repo is linked too; other repos, anchors and HTML entities are left alone.
 * @param {string} text
 * @param {string} base
 */
function linkify(text, base) {
  const segments = base.replace(/\/+$/, "").split("/");
  const repo = base.split("/").length - 1 >= 5 ? (segments.at(-2) ?? "") : "";
  const pattern = /(?<![\w/&#])([A-Za-z][\w.-]*)?#(\d{1,6})\b(?![\w-])(?! ?https?:\/\/)/g;
  return text.replace(pattern, (match, prefix, number) => {
    if (prefix && prefix.toLowerCase() !== repo.toLowerCase()) return match;
    return `#${number} ${base}${number}`;
  });
}

/** @param {string | null | undefined} base */
const validBase = (base) => (typeof base === "string" && base.startsWith("https://") ? base : null);

/**
 * The legacy WhatsApp styling, kept byte-for-byte compatible with its tests.
 * @param {string} text
 * @param {string | null} [base]
 */
export function style(text, base = null) {
  let out = outsideCode(text, (part) =>
    optionList(
      starMarkup(part, (label, url) => `${label}: ${url}`),
      (label) => `*${label}*`,
    ),
  );
  const link = validBase(base);
  if (link) out = outsideCode(out, (part) => linkify(part, link));
  return out;
}

/** @param {string} text */
const escapeHtml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** @param {string} text */
const escapeSlack = escapeHtml;

/**
 * @param {string} part
 * @param {string | null} base
 */
function telegramPart(part, base) {
  const linked = base ? linkify(part, base) : part;
  const html = escapeHtml(linked)
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*$/gm, "<b>$1</b>")
    .replace(/^([ \t]*)\*[ \t]+(?=\S)/gm, "$1- ")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(?<![*\w])\*([^*\n]+?)\*(?![*\w])/g, "<b>$1</b>")
    .replace(new RegExp(`(?<!${WORD})__(.+?)__(?!${WORD})`, "gu"), "<i>$1</i>")
    .replace(new RegExp(`(?<!${WORD})_([^_\\n]+?)_(?!${WORD})`, "gu"), "<i>$1</i>")
    .replace(/~~(.+?)~~/g, "<s>$1</s>")
    .replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
      (_match, label, url) => `<a href="${url.replaceAll('"', "&quot;")}">${label}</a>`,
    );
  return optionList(html, (label) => `<b>${label}</b>`);
}

/** @param {string} code */
function telegramCode(code) {
  if (code.startsWith("```")) {
    const inner = code.slice(3, -3).replace(/^[\w+-]*\n/, "");
    return `<pre>${escapeHtml(inner)}</pre>`;
  }
  return `<code>${escapeHtml(code.slice(1, -1))}</code>`;
}

/**
 * @param {string} part
 * @param {string | null} base
 */
function slackPart(part, base) {
  const linked = base ? linkify(part, base) : part;
  return optionList(
    starMarkup(escapeSlack(linked), (label, url) => `<${url}|${label}>`),
    (label) => `*${label}*`,
  );
}

/**
 * @param {string} part
 * @param {string | null} base
 */
function discordPart(part, base) {
  const linked = base ? linkify(part, base) : part;
  const marked = linked
    .replace(new RegExp(`(?<!${WORD})__(.+?)__(?!${WORD})`, "gu"), "_$1_")
    .replace(/^([ \t]*)\*[ \t]+(?=\S)/gm, "$1- ");
  return optionList(marked, (label) => `**${label}**`);
}

/**
 * Body text for one platform (no header or footer).
 * @param {PlatformName} platform
 * @param {string} text
 * @param {{ issueBase?: string | null }} [extra]
 */
export function renderText(platform, text, extra = {}) {
  const base = validBase(extra.issueBase);
  switch (platform) {
    case "whatsapp":
      return style(text, base);
    case "telegram":
      return outsideCode(text, (part) => telegramPart(part, base), telegramCode);
    case "slack":
      return outsideCode(text, (part) => slackPart(part, base), escapeSlack);
    case "discord":
      return outsideCode(text, (part) => discordPart(part, base));
    default:
      return base ? outsideCode(text, (part) => linkify(part, base)) : text;
  }
}

/**
 * @param {PlatformName} platform
 * @param {string} text  plain text
 */
export function bold(platform, text) {
  if (platform === "telegram") return `<b>${escapeHtml(text)}</b>`;
  if (platform === "discord") return `**${text}**`;
  if (platform === "slack") return `*${escapeSlack(text)}*`;
  return `*${text}*`;
}

/**
 * @param {PlatformName} platform
 * @param {string} text  plain text
 */
function italic(platform, text) {
  if (platform === "telegram") return `<i>${escapeHtml(text)}</i>`;
  if (platform === "slack") return `_${escapeSlack(text)}_`;
  return `_${text}_`;
}

/**
 * "14:05 UTC" in the instance time zone.
 * @param {number} at
 * @param {string} timezone
 */
export function stamp(at, timezone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: timezone,
    timeZoneName: "short",
  }).formatToParts(new Date(at));
  const get = (/** @type {string} */ type) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("hour")}:${get("minute")} ${get("timeZoneName")}`.trim();
}

/** @param {string} text @param {number} limit */
export function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/** @param {string} text */
export const oneLine = (text) => text.replace(/\s+/g, " ").trim();

/**
 * The last characters of an id, as chat shows job and request ids.
 * @param {string} id
 */
export const shortId = (id) => id.slice(-6);

/**
 * 1234 → "1.2k", 2_500_000 → "2.5M".
 * @param {number} value
 */
export function compact(value) {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`;
  if (value >= 1000) return `${Math.round(value / 100) / 10}k`;
  return String(value);
}

/**
 * @typedef {object} FormatOptions
 * @property {string} kind
 * @property {string} text          Markdown written by an agent or by Vespiary
 * @property {string | null} [ref]  only answerable messages (approvals) carry a ref
 * @property {string | null} [title]
 * @property {number} at
 * @property {string} [timezone]
 * @property {string | null} [issueBase]
 * @property {boolean} [header]     false: plain conversation text (DM replies)
 */

/**
 * @param {PlatformName} platform
 * @param {FormatOptions} options
 * @param {string} text
 */
function compose(platform, options, text) {
  const body = renderText(platform, text, { issueBase: options.issueBase });
  if (options.header === false) return body;
  const [emoji, defaultTitle] = KINDS[/** @type {keyof typeof KINDS} */ (options.kind)] ?? KINDS.info;
  const time = stamp(options.at, options.timezone ?? "UTC");
  const footer = italic(platform, options.ref ? `ref ${options.ref} · ${time}` : time);
  return `${emoji} ${bold(platform, options.title ?? defaultTitle)}\n${body}\n\n${footer}`;
}

/**
 * A complete message: `<emoji> <bold title>`, the styled body, then a footer with the time and, for answerable
 * messages only, the ref (a ref on every notice made people quote the wrong one). Styling, issue links and the
 * header grow the text, so the finished message is measured and the text cut further until it fits.
 * @param {PlatformName} platform
 * @param {FormatOptions} options
 */
export function formatMessage(platform, options) {
  const limit = MESSAGE_LIMITS[platform] ?? MESSAGE_LIMITS.memory;
  /** @type {number} */
  let budget = BODY_LIMITS[platform] ?? BODY_LIMITS.memory;
  let message = compose(platform, options, truncate(options.text, budget));
  while (message.length > limit && budget > 1) {
    budget = Math.max(1, Math.min(budget - 1, Math.floor((budget * limit) / message.length)));
    message = compose(platform, options, truncate(options.text, budget));
  }
  return message;
}
