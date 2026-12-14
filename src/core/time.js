const DURATION = /^(\d+)([mhdw])$/;
export const UNIT_MS = Object.freeze({ m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 });

/**
 * `since` may be ms since epoch, an ISO date, or a relative duration such as `24h`, `7d`.
 * @param {string | undefined} value
 * @param {number} now
 * @returns {number | undefined}  NaN when the value is none of those
 */
export function parseSince(value, now) {
  if (value === undefined || value === "") return undefined;
  if (/^\d{10,}$/.test(value)) return Number(value);
  const duration = DURATION.exec(value);
  if (duration) return now - Number(duration[1]) * UNIT_MS[/** @type {keyof typeof UNIT_MS} */ (duration[2])];
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}
