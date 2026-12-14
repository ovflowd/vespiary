import { pino } from "pino";

const SENSITIVE_KEY =
  /(token|secret|password|passwd|api[-_]?key|authorization|cookie|private[-_]?key|credential|master[-_]?key|setup[-_]?code)/i;

export const REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  "token",
  "apiKey",
  "secret",
  "password",
  "plaintext",
  "*.token",
  "*.apiKey",
  "*.secret",
  "*.secrets",
  "*.password",
  "*.plaintext",
  "*.authorization",
  "*.cookie",
];

/**
 * @param {{ level?: string, destination?: import('pino').DestinationStream, base?: Record<string, unknown> }} [options]
 * @returns {import('pino').Logger}
 */
export function createLogger(options = {}) {
  const config = {
    level: options.level ?? "info",
    base: options.base ?? null,
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return options.destination ? pino(config, options.destination) : pino(config);
}

/**
 * Deep copy with every value under a sensitive-looking key replaced, for audit rows and event payloads.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
export function redactDeep(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) && item !== null && item !== false ? "[redacted]" : redactDeep(item, depth + 1);
  }
  return out;
}
