import { useState } from "preact/hooks";

import { isSecretRef, PROVIDERS } from "../lib/constants.js";
import { html } from "../lib/html.js";
import { CheckField, ChipsField, SelectField, TextField } from "./ui.js";

/** Extra explanations for settings whose meaning is not obvious from the name (keyed by dotted path). */
const HINTS = /** @type {Record<string, string>} */ ({
  "instance.publicUrl": "The dashboard's public address; used in invite links and chat messages.",
  "instance.timezone": "IANA time zone for the daily brief and dates in chat, e.g. Europe/Berlin.",
  "orchestrator.account": "Account id to run the orchestrator with; empty picks one automatically.",
  "orchestrator.promptAppend": "Your own instructions, appended to the built-in orchestrator prompt.",
  "orchestrator.guard.nudgeAfterIdleSec": "Idle this long with pending work → the orchestrator is nudged.",
  "orchestrator.guard.restartAfterIdleSec": "Still idle this long → it is restarted with --continue.",
  "orchestrator.guard.heartbeatAfterMin": "Minutes of silence after which humans get a heartbeat message.",
  "swarm.maxConcurrentJobs": "Per node; a node can override it with its own capacity.",
  "swarm.review.provider": "Provider for adversarial review jobs; empty uses the swarm provider.",
  "swarm.review.maxRounds": "Review rounds before the orchestrator must decide.",
  "dashboard.rpId": "Passkey relying-party id (a host name). Changing it invalidates existing passkeys.",
  "dashboard.origins":
    "Every origin the dashboard is opened from, e.g. https://vespiary.example.com. Empty: loopback only.",
  "dashboard.sessionTtlHours": "Sessions expire after this long without use.",
  "messaging.progress.dailyBrief": "HH:MM in the instance time zone; empty turns the daily brief off.",
  "messaging.approvals.inDm": "Also accept approval replies in direct messages, not only in the group.",
  "messaging.attachments.maxBytes": "Larger attachments are refused.",
  "messaging.rateLimit.perHour": "Outgoing messages per hour per channel.",
  "executor.launcher": "systemd runs jobs as transient user units (cgroup accounting, survive restarts).",
  "security.gate.extraAsk": "Extra command patterns that need a human approval.",
  "security.gate.extraDeny": "Extra command patterns that are always refused.",
  "janitor.worktreeIdleHours": "Idle worktrees are removed after these many hours (normal, low disk, critical disk).",
});

/** Fields edited on their own pages rather than in the generic form. */
export const MANAGED_ELSEWHERE = /** @type {Record<string, { label: string, href: string }>} */ ({
  "messaging.channels": { label: "Messaging page", href: "#/messaging" },
});

const LABELS = /** @type {Record<string, string>} */ ({
  rpId: "Relying party ID",
  rpName: "Relying party name",
  inDm: "Accept in direct messages",
  openai: "OpenAI",
  whisperCpp: "whisper.cpp",
  maxBytes: "Max size",
  ...Object.fromEntries(PROVIDERS.map((provider) => [provider.id, provider.label])),
});

const WORDS = /** @type {Record<string, string>} */ ({
  Api: "API",
  Url: "URL",
  Id: "ID",
  Sec: "(s)",
  Min: "(min)",
  Pct: "(%)",
  Mb: "MB",
  Gb: "GB",
  Dm: "DM",
  Ttl: "TTL",
});

/** Integer byte counts are edited in MiB. */
const MIB = 1024 * 1024;

/** @param {string} name */
const isByteCount = (name) => name.endsWith("Bytes");

/**
 * Label for a settings key or section name: `apiKey` → "API Key", `diskPressurePct` → "Disk Pressure (%)".
 * @param {string} key
 */
export const humanize = (key) =>
  LABELS[key] ??
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (first) => first.toUpperCase())
    .replace(/\b(Api|Url|Id|Sec|Min|Pct|Mb|Gb|Dm|Ttl)\b/g, (word) => WORDS[word] ?? word);

/**
 * A byte count as the MiB text shown in its field, and back.
 */
export const mebibytes = {
  /** @param {number | null | undefined} value */
  show: (value) => (value === null || value === undefined ? "" : String(Math.round((value / MIB) * 100) / 100)),
  /** @param {string} text */
  parse: (text) => Math.round(Number(text) * MIB),
};

/**
 * @param {any} schema
 * @returns {{ schema: any, nullable: boolean }}
 */
function unwrapNullable(schema) {
  if (Array.isArray(schema?.anyOf)) {
    const branches = schema.anyOf.filter((/** @type {any} */ branch) => branch.type !== "null");
    if (branches.length === 1 && branches.length < schema.anyOf.length) {
      return { schema: { ...branches[0], default: schema.default }, nullable: true };
    }
  }
  return { schema, nullable: false };
}

/**
 * key=value lines ⇄ record of strings (environment maps).
 * @param {{ label: string, value: Record<string, string>, onChange: (value: Record<string, string>) => void, hint?: any }} props
 */
function RecordField({ label, value, onChange, hint }) {
  const [text, setText] = useState(
    Object.entries(value ?? {})
      .map(([key, item]) => `${key}=${item}`)
      .join("\n"),
  );
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** @param {string} next */
  const update = (next) => {
    setText(next);
    /** @type {Record<string, string>} */
    const out = {};
    for (const line of next.split("\n")) {
      if (!line.trim()) continue;
      const index = line.indexOf("=");
      if (index <= 0) {
        setError(`“${line}” is not KEY=value`);
        return;
      }
      out[line.slice(0, index).trim()] = line.slice(index + 1);
    }
    setError(null);
    onChange(out);
  };
  return html`<${TextField}
    label=${label}
    value=${text}
    onInput=${update}
    multiline=${true}
    rows=${3}
    mono=${true}
    placeholder="KEY=value"
    hint=${hint}
    error=${error}
  />`;
}

/**
 * @param {{ path: string, name: string, schema: any, value: any, onChange: (value: any) => void }} props
 */
function SchemaField({ path, name, schema: raw, value, onChange }) {
  const { schema, nullable } = unwrapNullable(raw);
  const label = humanize(name);
  const hint = html`${HINTS[path] ? html`${HINTS[path]} ` : null}<code>${path}</code>`;
  const managed = MANAGED_ELSEWHERE[path];

  if (managed) {
    return html`<p class="small">${label}: managed on the <a href=${managed.href}>${managed.label}</a>.</p>`;
  }
  if (schema.type === "object" && schema.properties) {
    return html`<fieldset>
      <legend>${label}</legend>
      ${Object.entries(schema.properties).map(
        ([key, child]) =>
          html`<${SchemaField}
            path=${`${path}.${key}`}
            name=${key}
            schema=${child}
            value=${value?.[key]}
            onChange=${(/** @type {any} */ next) => onChange({ ...value, [key]: next })}
          />`,
      )}
    </fieldset>`;
  }
  if (schema.type === "object") {
    return html`<${RecordField} label=${label} value=${value ?? {}} onChange=${onChange} hint=${hint} />`;
  }
  if (schema.type === "boolean") {
    return html`<${CheckField} label=${label} checked=${Boolean(value)} onChange=${onChange} hint=${hint} />`;
  }
  if (Array.isArray(schema.enum)) {
    const options = [
      ...(nullable ? [{ value: "", label: "(none)" }] : []),
      ...schema.enum.map((/** @type {string} */ item) => ({ value: item, label: item })),
    ];
    return html`<${SelectField}
      label=${label}
      value=${value ?? ""}
      onChange=${(/** @type {string} */ next) => onChange(next === "" && nullable ? null : next)}
      options=${options}
      hint=${hint}
    />`;
  }
  if (schema.type === "array" && ["string", "integer", "number"].includes(schema.items?.type)) {
    const numeric = schema.items.type !== "string";
    return html`<${ChipsField}
      label=${label}
      values=${(value ?? []).map(String)}
      onChange=${(/** @type {string[]} */ next) =>
        onChange(numeric ? next.map(Number).filter((item) => !Number.isNaN(item)) : next)}
      hint=${hint}
    />`;
  }
  if (schema.type === "integer" && isByteCount(name)) {
    return html`<${TextField}
      label=${`${label} (MiB)`}
      type="number"
      step="any"
      value=${mebibytes.show(value)}
      onInput=${(/** @type {string} */ next) =>
        onChange(next === "" ? (nullable ? null : undefined) : mebibytes.parse(next))}
      hint=${hint}
    />`;
  }
  if (schema.type === "integer" || schema.type === "number") {
    return html`<${TextField}
      label=${label}
      type="number"
      value=${value === null || value === undefined ? "" : String(value)}
      onInput=${(/** @type {string} */ next) => onChange(next === "" ? (nullable ? null : undefined) : Number(next))}
      hint=${hint}
    />`;
  }
  if (schema.type === "string") {
    const secret = isSecretRef(value) || /apiKey|token|secret|password/i.test(name);
    if (secret) {
      return html`<${TextField}
        label=${label}
        type="password"
        value=${isSecretRef(value) ? "" : (value ?? "")}
        placeholder=${isSecretRef(value) ? "stored (leave empty to keep)" : ""}
        onInput=${(/** @type {string} */ next) => onChange(next === "" ? (isSecretRef(value) ? value : null) : next)}
        autocomplete="new-password"
        hint=${hint}
      />`;
    }
    const long = (schema.maxLength ?? 0) > 500;
    return html`<${TextField}
      label=${label}
      value=${value ?? ""}
      onInput=${(/** @type {string} */ next) => onChange(next === "" && nullable ? null : next)}
      multiline=${long}
      rows=${long ? 6 : undefined}
      placeholder=${nullable ? "(none)" : ""}
      hint=${hint}
    />`;
  }
  return html`<p class="small muted">${label}: edit with <code>vespiary config set ${path} …</code></p>`;
}

/**
 * Form generated from a settings section's JSON Schema (served by GET /settings/schema).
 * @param {{ section: string, schema: any, value: any, onChange: (value: any) => void }} props
 */
export function SchemaForm({ section, schema, value, onChange }) {
  return html`<div class="form">
    ${Object.entries(schema.properties ?? {}).map(
      ([key, child]) =>
        html`<${SchemaField}
          path=${`${section}.${key}`}
          name=${key}
          schema=${child}
          value=${value?.[key]}
          onChange=${(/** @type {any} */ next) => onChange({ ...value, [key]: next })}
        />`,
    )}
  </div>`;
}
