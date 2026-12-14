import { z } from "zod";

import { invalid } from "../core/errors.js";

export const PROVIDER_IDS = /** @type {const} */ (["claude", "codex", "opencode", "grok", "perplexity"]);
export const PLATFORMS = /** @type {const} */ (["whatsapp", "telegram", "discord", "slack"]);
export const SECRET_REF = /^secret:[a-z]+_[0-9a-z]+$/;

const providerId = z.enum(PROVIDER_IDS);
const nonNegativeInt = z.number().int().min(0);
const positiveInt = z.number().int().min(1);
const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "lower-case letters, digits, - and _ only");
const envMap = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({});
const extraArgs = z.array(z.string()).default([]);
/** Plaintext on input; the settings service swaps it for a `secret:<id>` ref before storing. */
const secretValue = z.string().min(1);

const timezone = z.string().refine((value) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: value }));
  } catch {
    return false;
  }
}, "unknown IANA time zone");

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" || url.protocol === "http:");
  } catch {
    return false;
  }
}, "must be an origin such as https://vespiary.example.com (no path or trailing slash)");

export const instanceSchema = z
  .strictObject({
    name: z.string().min(1).max(64).default("vespiary"),
    publicUrl: z
      .url({ protocol: /^https?$/ })
      .nullable()
      .default(null),
    timezone: timezone.default("UTC"),
    // Base URL that `#123` in chat messages links to, e.g. https://github.com/org/repo/issues/
    issueBase: z
      .url({ protocol: /^https$/ })
      .nullable()
      .default(null),
  })
  .prefault({});

export const orchestratorSchema = z
  .strictObject({
    provider: providerId.default("claude"),
    model: z.string().min(1).nullable().default(null),
    account: z.string().min(1).nullable().default(null),
    mode: z.enum(["tmux", "headless"]).default("tmux"),
    enabled: z.boolean().default(true),
    promptAppend: z.string().max(20_000).default(""),
    guard: z
      .strictObject({
        nudgeAfterIdleSec: positiveInt.default(300),
        nudgeCooldownSec: positiveInt.default(900),
        restartAfterIdleSec: positiveInt.default(2100),
        restartMinIntervalSec: positiveInt.default(3600),
        heartbeatAfterMin: z.array(positiveInt).max(16).default([30, 60, 120, 240]),
      })
      .prefault({}),
  })
  .prefault({});

export const swarmSchema = z
  .strictObject({
    provider: providerId.default("codex"),
    model: z.string().min(1).nullable().default(null),
    maxConcurrentJobs: nonNegativeInt.max(256).default(3),
    maxAttempts: positiveInt.max(20).default(3),
    defaultMode: z.enum(["rw", "ro"]).default("rw"),
    jobTimeoutMin: positiveInt.max(7 * 24 * 60).default(240),
    review: z
      .strictObject({
        enabled: z.boolean().default(true),
        provider: providerId.nullable().default(null),
        maxRounds: positiveInt.max(20).default(5),
      })
      .prefault({}),
  })
  .prefault({});

const providerCommon = {
  enabled: z.boolean().default(true),
  extraArgs,
  env: envMap,
};

export const providersSchema = z
  .strictObject({
    claude: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default("claude"),
        permissionMode: z
          .enum(["auto", "default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"])
          .default("auto"),
      })
      .prefault({}),
    codex: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default("codex"),
        sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).default("workspace-write"),
        networkAccess: z.boolean().default(true),
      })
      .prefault({}),
    opencode: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default("opencode"),
      })
      .prefault({}),
    grok: z
      .strictObject({
        ...providerCommon,
        command: z.string().min(1).default("grok"),
        via: z.enum(["auto", "cli", "opencode"]).default("auto"),
        model: z.string().min(1).nullable().default(null),
      })
      .prefault({}),
    perplexity: z
      .strictObject({
        ...providerCommon,
        model: z.string().min(1).default("sonar-pro"),
      })
      .prefault({}),
  })
  .prefault({});

export const channelSchema = z.strictObject({
  id: slug,
  platform: z.enum(PLATFORMS),
  enabled: z.boolean().default(true),
  label: z.string().max(120).default(""),
  group: z.string().min(1).nullable().default(null),
  progress: z.boolean().default(true),
  commands: z.boolean().default(true),
  dm: z.boolean().default(true),
  secrets: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), secretValue).default({}),
  options: z.record(z.string(), z.unknown()).default({}),
});

export const messagingSchema = z
  .strictObject({
    channels: z
      .array(channelSchema)
      .max(32)
      .default([])
      .refine((channels) => new Set(channels.map((channel) => channel.id)).size === channels.length, {
        message: "channel ids must be unique",
      }),
    progress: z
      .strictObject({
        level: z.enum(["quiet", "normal", "verbose"]).default("normal"),
        dailyBrief: z
          .string()
          .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM (24 h)")
          .nullable()
          .default("11:00"),
      })
      .prefault({}),
    approvals: z
      .strictObject({
        timeoutSec: positiveInt.max(86_400).default(600),
        inDm: z.boolean().default(false),
        reactions: z.boolean().default(true),
      })
      .prefault({}),
    attachments: z
      .strictObject({
        maxBytes: positiveInt.max(1024 * 1024 * 1024).default(15_728_640),
        types: z
          .array(z.string().regex(/^[a-z0-9]{1,10}$/))
          .default([
            "pdf",
            "png",
            "jpg",
            "webp",
            "txt",
            "md",
            "csv",
            "json",
            "docx",
            "xlsx",
            "ogg",
            "opus",
            "mp3",
            "m4a",
            "wav",
          ]),
      })
      .prefault({}),
    voice: z
      .strictObject({
        transcriber: z.enum(["none", "openai", "whisperCpp"]).default("none"),
        openai: z
          .strictObject({
            model: z.string().min(1).default("whisper-1"),
            baseUrl: z
              .url({ protocol: /^https?$/ })
              .nullable()
              .default(null),
            apiKey: secretValue.nullable().default(null),
          })
          .prefault({}),
        whisperCpp: z
          .strictObject({
            binary: z.string().min(1).default("whisper-cli"),
            model: z.string().min(1).nullable().default(null),
          })
          .prefault({}),
      })
      .prefault({}),
    rateLimit: z.strictObject({ perHour: positiveInt.max(10_000).default(30) }).prefault({}),
  })
  .prefault({});

export const dashboardSchema = z
  .strictObject({
    rpId: z
      .string()
      .regex(/^[a-z0-9.-]+$/i, "a host name such as vespiary.example.com")
      .nullable()
      .default(null),
    rpName: z.string().min(1).max(64).default("Vespiary"),
    origins: z.array(origin).max(16).default([]),
    sessionTtlHours: positiveInt.max(24 * 365).default(168),
  })
  .prefault({});

export const executorSchema = z
  .strictObject({
    launcher: z.enum(["auto", "systemd", "detached"]).default("auto"),
    gitUser: z
      .strictObject({
        name: z.string().min(1).default("Vespiary"),
        email: z.email().nullable().default(null),
      })
      .prefault({}),
    // Commits made by Vespiary are signed through the commit signer (`vespiary signer setup`), which holds the key.
    signing: z
      .strictObject({
        enabled: z.boolean().default(false),
        socket: z.string().startsWith("/", "an absolute path").default("/run/vespiary-signer/sign.sock"),
        publicKey: z
          .string()
          .regex(
            /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]+( .*)?$/,
            "an SSH public key line",
          )
          .nullable()
          .default(null),
      })
      .refine((value) => !value.enabled || value.publicKey !== null, {
        message: "set publicKey (printed by `vespiary signer setup`) before enabling signing",
        path: ["publicKey"],
      })
      .prefault({}),
  })
  .prefault({});

export const securitySchema = z
  .strictObject({
    gate: z
      .strictObject({
        enabled: z.boolean().default(true),
        extraAsk: z.array(z.string().min(1)).default([]),
        extraDeny: z.array(z.string().min(1)).default([]),
      })
      .prefault({}),
  })
  .prefault({});

export const janitorSchema = z
  .strictObject({
    worktreeIdleHours: z.array(z.number().positive()).min(1).max(8).default([12, 6, 3]),
    logRetentionDays: positiveInt.default(21),
    eventRetentionDays: positiveInt.default(30),
    sampleRetentionDays: positiveInt.default(7),
    auditRetentionDays: positiveInt.default(365),
    diskPressurePct: positiveInt.max(99).default(75),
    diskCriticalPct: positiveInt.max(100).default(90),
    docker: z
      .strictObject({
        enabled: z.boolean().default(false),
        buildCacheMaxGb: z.number().positive().default(10),
      })
      .prefault({}),
  })
  .refine((value) => value.diskCriticalPct > value.diskPressurePct, {
    message: "diskCriticalPct must be above diskPressurePct",
    path: ["diskCriticalPct"],
  })
  .prefault({});

export const SECTION_SCHEMAS = Object.freeze({
  instance: instanceSchema,
  orchestrator: orchestratorSchema,
  swarm: swarmSchema,
  providers: providersSchema,
  messaging: messagingSchema,
  dashboard: dashboardSchema,
  executor: executorSchema,
  security: securitySchema,
  janitor: janitorSchema,
});

/** @typedef {keyof typeof SECTION_SCHEMAS} SettingsSection */
/** @typedef {{ [K in SettingsSection]: z.output<(typeof SECTION_SCHEMAS)[K]> }} Settings */

export const SETTINGS_SECTIONS = /** @type {SettingsSection[]} */ (Object.keys(SECTION_SCHEMAS));

/**
 * @param {string} section
 * @returns {section is SettingsSection}
 */
export function isSettingsSection(section) {
  return Object.hasOwn(SECTION_SCHEMAS, section);
}

/**
 * @param {string} section
 * @returns {SettingsSection}
 */
export function assertSection(section) {
  if (!isSettingsSection(section)) {
    throw invalid(`unknown settings section ${JSON.stringify(section)} (one of ${SETTINGS_SECTIONS.join(", ")})`);
  }
  return section;
}

/** @returns {Settings} */
export function defaultSettings() {
  return /** @type {Settings} */ (
    Object.fromEntries(SETTINGS_SECTIONS.map((section) => [section, SECTION_SCHEMAS[section].parse(undefined)]))
  );
}

/**
 * Paths (key arrays) inside a section's value that hold secrets, so the service can swap plaintext for refs.
 * @param {string} section
 * @param {any} value
 * @returns {(string | number)[][]}
 */
export function secretPaths(section, value) {
  if (section !== "messaging" || !value || typeof value !== "object") return [];
  /** @type {(string | number)[][]} */
  const paths = [];
  if (Array.isArray(value.channels)) {
    value.channels.forEach((/** @type {any} */ channel, /** @type {number} */ index) => {
      if (channel?.secrets && typeof channel.secrets === "object") {
        for (const key of Object.keys(channel.secrets)) paths.push(["channels", index, "secrets", key]);
      }
    });
  }
  if (value.voice?.openai && Object.hasOwn(value.voice.openai, "apiKey")) paths.push(["voice", "openai", "apiKey"]);
  return paths;
}

/**
 * RFC 7396-style merge: objects merge recursively, arrays and scalars replace, `null` sets null.
 * @param {unknown} target
 * @param {unknown} patch
 * @returns {unknown}
 */
export function mergePatch(target, patch) {
  if (!isPlainObject(patch)) return structuredClone(patch);
  const base = isPlainObject(target) ? { .../** @type {Record<string, unknown>} */ (target) } : {};
  for (const [key, value] of Object.entries(/** @type {Record<string, unknown>} */ (patch))) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    base[key] = isPlainObject(value) ? mergePatch(base[key], value) : structuredClone(value);
  }
  return base;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
