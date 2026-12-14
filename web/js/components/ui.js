import { useRef, useState } from "preact/hooks";

import { ago, dateTime, pct } from "../lib/format.js";
import { useTick } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { dismiss, toastError, toasts } from "../lib/toast.js";
import { Icon } from "./icons.js";

let idCounter = 0;
/** Stable unique id for label/description wiring. */
export function useId(prefix = "f") {
  const ref = useRef(/** @type {string | null} */ (null));
  ref.current ??= `${prefix}-${++idCounter}`;
  return ref.current;
}

/**
 * @param {{ title: string, description?: any, children?: any }} props
 */
export function PageHeader({ title, description, children }) {
  return html`<header class="page-header">
    <div>
      <h1 id="page-title" tabindex="-1">${title}</h1>
      ${description ? html`<p>${description}</p>` : null}
    </div>
    ${children ? html`<div class="row">${children}</div>` : null}
  </header>`;
}

/**
 * @param {{ title?: any, actions?: any, children?: any, flush?: boolean, id?: string, class?: string }} props
 */
export function Card({ title, actions, children, flush, id, class: extra }) {
  const headingId = useId("card");
  return html`<section
    class=${["card", flush ? "flush" : "", extra ?? ""].join(" ").trim()}
    id=${id}
    aria-labelledby=${title ? headingId : undefined}
  >
    ${
      title || actions
        ? html`<header>
            ${title ? html`<h2 id=${headingId}>${title}</h2>` : html`<span></span>`}
            ${actions ? html`<div class="row">${actions}</div>` : null}
          </header>`
        : null
    }
    ${children}
  </section>`;
}

/** @param {{ label?: string }} props */
export function Loading({ label = "Loading…" }) {
  return html`<div class="loading" role="status"><span class="spinner" aria-hidden="true"></span>${label}</div>`;
}

/**
 * @param {{ error: Error | null | undefined, retry?: () => void, title?: string }} props
 */
export function ErrorNotice({ error, retry, title = "Something went wrong" }) {
  if (!error) return null;
  return html`<div class="notice danger" role="alert">
    <strong>${title}</strong>
    <p>${error.message}</p>
    ${retry ? html`<button type="button" class="small" onClick=${retry}>Try again</button>` : null}
  </div>`;
}

/** @param {{ title: string, children?: any }} props */
export function Empty({ title, children }) {
  return html`<div class="empty"><strong>${title}</strong>${children}</div>`;
}

/**
 * @param {{ tone?: 'ok' | 'warn' | 'danger' | 'info' | 'neutral', plain?: boolean, children: any, title?: string }} props
 */
export function Badge({ tone = "neutral", plain, children, title }) {
  return html`<span class=${`badge ${tone}${plain ? " plain" : ""}`} title=${title}>${children}</span>`;
}

const STATE_TONES = /** @type {Record<string, 'ok' | 'warn' | 'danger' | 'info' | 'neutral'>} */ ({
  queued: "neutral",
  leased: "info",
  running: "info",
  succeeded: "ok",
  failed: "danger",
  cancelled: "neutral",
  parked: "warn",
  pending: "warn",
  approved: "ok",
  denied: "danger",
  expired: "neutral",
  open: "warn",
  closed: "neutral",
  working: "info",
  idle: "ok",
  starting: "info",
  stale: "warn",
  stopped: "neutral",
  connected: "ok",
  connecting: "info",
  needs_pairing: "warn",
  error: "danger",
  unknown: "neutral",
});

/** @param {{ state: string | null | undefined }} props */
export function StateBadge({ state }) {
  const value = state ?? "unknown";
  return html`<${Badge} tone=${STATE_TONES[value] ?? "neutral"}>${value.replaceAll("_", " ")}<//>`;
}

/** @param {{ at: number | null | undefined }} props */
export function Time({ at }) {
  useTick();
  if (!at) return html`<span class="muted">never</span>`;
  return html`<time datetime=${new Date(at).toISOString()} title=${dateTime(at)}>${ago(at)}</time>`;
}

/**
 * @param {{ label: string, value: number | null | undefined, detail?: string, max?: number }} props  value in %
 */
export function Meter({ label, value, detail, max = 100 }) {
  const known = typeof value === "number" && !Number.isNaN(value);
  return html`<div class=${`meter${known && value / max > 0.9 ? " high" : ""}`}>
    <div class="meter-head">
      <span>${label}</span><span class="muted">${detail ?? (known ? pct((value / max) * 100) : "—")}</span>
    </div>
    <progress max=${max} value=${known ? value : 0} aria-label=${label}></progress>
  </div>`;
}

/**
 * @param {{ label: string, value: any, href?: string, hint?: string }} props
 */
export function Stat({ label, value, href, hint }) {
  const body = html`<span class="label">${label}</span
    ><span class="value">${value}</span> ${hint ? html`<span class="muted small">${hint}</span>` : null}`;
  return href ? html`<a class="stat" href=${href}>${body}</a>` : html`<div class="stat">${body}</div>`;
}

/**
 * Field wrapper: label, control, hint and error, wired with ids for assistive tech.
 * @param {{ label: any, hint?: any, error?: string | null, children: (props: Record<string, any>) => any,
 *   required?: boolean }} props
 */
export function Field({ label, hint, error, children, required }) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;
  return html`<div class="field">
    <label for=${id}>${label}${required ? html`<span aria-hidden="true"> *</span>` : null}</label>
    ${children({ id, "aria-describedby": describedBy, "aria-invalid": error ? "true" : undefined, required })}
    ${hint ? html`<span class="hint" id=${hintId}>${hint}</span>` : null}
    ${error ? html`<span class="error" id=${errorId}>${error}</span>` : null}
  </div>`;
}

/**
 * @param {{ label: any, hint?: any, error?: string | null, value: string, onInput: (value: string) => void,
 *   type?: string, placeholder?: string, required?: boolean, autocomplete?: string, multiline?: boolean,
 *   rows?: number, inputmode?: string, spellcheck?: boolean, mono?: boolean, min?: number, max?: number,
 *   step?: string }} props
 */
export function TextField(props) {
  return html`<${Field} label=${props.label} hint=${props.hint} error=${props.error} required=${props.required}>
    ${(/** @type {Record<string, any>} */ wiring) =>
      props.multiline
        ? html`<textarea
            ...${wiring}
            class=${props.mono ? "mono" : undefined}
            rows=${props.rows ?? 5}
            value=${props.value}
            placeholder=${props.placeholder}
            spellcheck=${props.spellcheck ?? true}
            onInput=${(/** @type {any} */ event) => props.onInput(event.currentTarget.value)}
          ></textarea>`
        : html`<input
            ...${wiring}
            class=${props.mono ? "mono" : undefined}
            type=${props.type ?? "text"}
            min=${props.min}
            max=${props.max}
            step=${props.step}
            value=${props.value}
            placeholder=${props.placeholder}
            autocomplete=${props.autocomplete ?? "off"}
            inputmode=${props.inputmode}
            spellcheck=${props.spellcheck ?? false}
            onInput=${(/** @type {any} */ event) => props.onInput(event.currentTarget.value)}
          />`}
  <//>`;
}

/**
 * @param {{ label: any, hint?: any, error?: string | null, value: string, onChange: (value: string) => void,
 *   options: (string | { value: string, label: string })[], required?: boolean }} props
 */
export function SelectField(props) {
  return html`<${Field} label=${props.label} hint=${props.hint} error=${props.error} required=${props.required}>
    ${(/** @type {Record<string, any>} */ wiring) =>
      html`<select
        ...${wiring}
        value=${props.value}
        onChange=${(/** @type {any} */ event) => props.onChange(event.currentTarget.value)}
      >
        ${props.options.map((option) =>
          typeof option === "string"
            ? html`<option value=${option}>${option}</option>`
            : html`<option value=${option.value}>${option.label}</option>`,
        )}
      </select>`}
  <//>`;
}

/**
 * @param {{ label: any, hint?: any, checked: boolean, onChange: (checked: boolean) => void }} props
 */
export function CheckField({ label, hint, checked, onChange }) {
  const id = useId("check");
  return html`<div class="field">
    <label class="check" for=${id}>
      <input
        id=${id}
        type="checkbox"
        checked=${checked}
        aria-describedby=${hint ? `${id}-hint` : undefined}
        onChange=${(/** @type {any} */ event) => onChange(event.currentTarget.checked)}
      />
      <span>${label}</span>
    </label>
    ${hint ? html`<span class="hint" id=${`${id}-hint`}>${hint}</span>` : null}
  </div>`;
}

/**
 * Button running an async action: disabled and aria-busy while it runs, errors become a toast.
 * @param {{ onClick: () => Promise<unknown> | unknown, children: any, class?: string, label?: string,
 *   disabled?: boolean, type?: string, title?: string }} props
 */
export function ActionButton({ onClick, children, class: className, label, disabled, title }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await onClick();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return html`<button
    type="button"
    class=${className}
    aria-label=${label}
    title=${title ?? label}
    disabled=${disabled || busy}
    aria-busy=${busy ? "true" : undefined}
    onClick=${run}
  >
    ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}${children}
  </button>`;
}

/** @param {{ text: string, label?: string }} props */
export function CopyButton({ text, label = "Copy" }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toastError(new Error("The browser blocked the clipboard: select the text and copy it by hand."));
    }
  };
  return html`<button type="button" class="small" onClick=${copy} aria-live="polite">
    <${Icon} name=${copied ? "check" : "copy"} />${copied ? "Copied" : label}
  </button>`;
}

/**
 * A value shown once (new API token, invite link): copy it now, it is not retrievable later.
 * @param {{ value: string, note?: string }} props
 */
export function SecretOnce({ value, note = "Copy it now: it is not shown again." }) {
  return html`<div class="stack">
    <div class="secret-once"><code>${value}</code><${CopyButton} text=${value} /></div>
    <p class="muted small">${note}</p>
  </div>`;
}

/**
 * Accessible tablist (arrow keys move between tabs).
 * @param {{ tabs: { id: string, label: any }[], value: string, onChange: (id: string) => void, label: string }} props
 */
export function Tabs({ tabs, value, onChange, label }) {
  /** @param {KeyboardEvent} event */
  const onKeyDown = (event) => {
    const index = tabs.findIndex((tab) => tab.id === value);
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    const tab = tabs[next];
    if (!tab) return;
    onChange(tab.id);
    const target = /** @type {HTMLElement} */ (event.currentTarget).querySelector(`[data-tab="${tab.id}"]`);
    /** @type {HTMLElement | null} */ (target)?.focus();
  };
  return html`<div class="tabs" role="tablist" aria-label=${label} onKeyDown=${onKeyDown}>
    ${tabs.map(
      (tab) =>
        html`<button
          type="button"
          role="tab"
          id=${`tab-${tab.id}`}
          data-tab=${tab.id}
          aria-selected=${tab.id === value ? "true" : "false"}
          aria-controls=${`panel-${tab.id}`}
          tabindex=${tab.id === value ? 0 : -1}
          onClick=${() => onChange(tab.id)}
        >
          ${tab.label}
        </button>`,
    )}
  </div>`;
}

/**
 * @param {{ id: string, children: any }} props
 */
export function TabPanel({ id, children }) {
  return html`<div role="tabpanel" id=${`panel-${id}`} aria-labelledby=${`tab-${id}`} tabindex="0">${children}</div>`;
}

/**
 * Editable list of short strings (labels, identities).
 * @param {{ label: string, values: string[], onChange: (values: string[]) => void, placeholder?: string,
 *   hint?: string }} props
 */
export function ChipsField({ label, values, onChange, placeholder, hint }) {
  const [draft, setDraft] = useState("");
  const id = useId("chips");
  const add = () => {
    const value = draft.trim();
    if (value && !values.includes(value)) onChange([...values, value]);
    setDraft("");
  };
  return html`<div class="field">
    <label for=${id}>${label}</label>
    ${
      values.length > 0
        ? html`<ul class="chips" aria-label=${label}>
            ${values.map(
              (value) =>
                html`<li class="chip">
                  ${value}
                  <button
                    type="button"
                    aria-label=${`Remove ${value}`}
                    onClick=${() => onChange(values.filter((item) => item !== value))}
                  >
                    <${Icon} name="close" />
                  </button>
                </li>`,
            )}
          </ul>`
        : null
    }
    <div class="row">
      <input
        id=${id}
        value=${draft}
        placeholder=${placeholder}
        aria-describedby=${hint ? `${id}-hint` : undefined}
        onInput=${(/** @type {any} */ event) => setDraft(event.currentTarget.value)}
        onKeyDown=${(/** @type {KeyboardEvent} */ event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            add();
          }
        }}
      />
      <button type="button" class="small" onClick=${add} disabled=${!draft.trim()}>Add</button>
    </div>
    ${hint ? html`<span class="hint" id=${`${id}-hint`}>${hint}</span>` : null}
  </div>`;
}

export function Toasts() {
  return html`<ul class="toasts" aria-live="polite" aria-relevant="additions">
    ${toasts.value.map(
      (item) =>
        html`<li class=${`toast ${item.kind}`} role=${item.kind === "danger" ? "alert" : "status"}>
          <p>${item.text}</p>
          <button type="button" class="ghost icon small" aria-label="Dismiss" onClick=${() => dismiss(item.id)}>
            <${Icon} name="close" />
          </button>
        </li>`,
    )}
  </ul>`;
}
