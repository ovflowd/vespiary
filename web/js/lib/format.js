const numberFormat = new Intl.NumberFormat();
const compactFormat = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const currencyFormat = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});
const smallCurrencyFormat = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export const DASH = "—";

/** @param {number | null | undefined} value */
export const num = (value) => (value === null || value === undefined ? DASH : numberFormat.format(value));

/** @param {number | null | undefined} value */
export const compact = (value) => (value === null || value === undefined ? DASH : compactFormat.format(value));

/** @param {number | null | undefined} value */
export function usd(value) {
  if (value === null || value === undefined) return DASH;
  return value !== 0 && Math.abs(value) < 1 ? smallCurrencyFormat.format(value) : currencyFormat.format(value);
}

/** @param {number | null | undefined} value  0..100 */
export const pct = (value) =>
  value === null || value === undefined || Number.isNaN(value) ? DASH : `${value.toFixed(value < 10 ? 1 : 0)}%`;

/** @param {number | null | undefined} count */
export function bytes(count) {
  if (count === null || count === undefined || Number.isNaN(count)) return DASH;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = count;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

/** @param {number | null | undefined} ms */
export function duration(ms) {
  if (ms === null || ms === undefined || ms < 0) return DASH;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** @param {number | null | undefined} at  ms since epoch */
export function ago(at) {
  if (!at) return DASH;
  const seconds = Math.round((at - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return relativeFormat.format(seconds, "second");
  if (abs < 2700) return relativeFormat.format(Math.round(seconds / 60), "minute");
  if (abs < 64_800) return relativeFormat.format(Math.round(seconds / 3600), "hour");
  return relativeFormat.format(Math.round(seconds / 86_400), "day");
}

/** @param {number | null | undefined} at */
export const dateTime = (at) => (at ? dateTimeFormat.format(at) : DASH);

/** @param {number | null | undefined} at */
export const clock = (at) => (at ? timeFormat.format(at) : DASH);

/**
 * @param {number} count
 * @param {string} singular
 * @param {string} [many]
 */
export const plural = (count, singular, many = `${singular}s`) =>
  `${numberFormat.format(count)} ${count === 1 ? singular : many}`;

/** @param {string} text @param {number} [max] */
export const clip = (text, max = 120) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * Sum of every token kind in a usage totals row.
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number,
 *   reasoningTokens?: number } | null | undefined} totals
 */
export const totalTokens = (totals) =>
  totals
    ? (totals.inputTokens ?? 0) +
      (totals.outputTokens ?? 0) +
      (totals.cacheReadTokens ?? 0) +
      (totals.cacheWriteTokens ?? 0) +
      (totals.reasoningTokens ?? 0)
    : 0;

/**
 * The value of a numeric form field: `blank` when it is empty, otherwise the number as typed. A typed 0 stays 0 and an
 * out-of-range value is sent unchanged, so the server's validation reports it instead of the form replacing it.
 * @param {string} text
 * @param {number} blank
 */
export function numberInput(text, blank) {
  const trimmed = text.trim();
  return trimmed === "" ? blank : Number(trimmed);
}

/**
 * Who is signed in, for display: a passkey session's actor is `passkey:<label>`, and the label is what people chose.
 * @param {string | null | undefined} actor
 */
export const actorLabel = (actor) => (actor ? actor.replace(/^passkey:/, "") : "");
