import { useEffect, useState } from "preact/hooks";

import { api } from "../lib/api.js";
import { isSecretRef, PLATFORMS, platformLabel } from "../lib/constants.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { subscribe } from "../lib/live.js";
import { toast } from "../lib/toast.js";
import { confirmAction, Modal } from "./dialog.js";
import { Icon } from "./icons.js";
import {
  ActionButton,
  Badge,
  CheckField,
  ErrorNotice,
  Loading,
  SelectField,
  StateBadge,
  TextField,
  Time,
} from "./ui.js";

/** @param {string} value */
const slugify = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

/** @param {string} id */
const channelPath = (id) => encodeURIComponent(id);

/** @param {any} event */
const eventChannel = (event) => event.data?.channelId ?? event.subject?.id;

/**
 * @param {{ platform: string }} props
 */
export function PlatformGuide({ platform }) {
  const info = PLATFORMS.find((item) => item.id === platform);
  if (!info) return null;
  return html`<div class="notice">
    <strong>Set up ${info.label}</strong>
    <ol class="guide">
      ${info.steps.map((step) => html`<li>${step}</li>`)}
    </ol>
  </div>`;
}

/**
 * Adds or edits a messaging channel. Tokens go in as plaintext and are stored encrypted; stored ones show as
 * “stored” and are kept unless replaced.
 * @param {{ channel?: any, existingIds: string[], onDone: (channel: any) => void, onCancel?: () => void,
 *   platform?: string }} props
 */
export function ChannelForm({ channel, existingIds, onDone, onCancel, platform: initialPlatform }) {
  const [platform, setPlatform] = useState(channel?.platform ?? initialPlatform ?? "whatsapp");
  const [label, setLabel] = useState(channel?.label ?? "");
  const [id, setId] = useState("");
  const [secrets, setSecrets] = useState(/** @type {Record<string, string>} */ ({}));
  const [progress, setProgress] = useState(channel?.progress ?? true);
  const [commands, setCommands] = useState(channel?.commands ?? true);
  const [dm, setDm] = useState(channel?.dm ?? true);
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const info = PLATFORMS.find((item) => item.id === platform);
  const suggestedId = slugify(label) || platform;

  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      /** @type {Record<string, string>} */
      const typed = {};
      for (const field of info?.secrets ?? []) {
        const value = secrets[field.key]?.trim();
        if (value) typed[field.key] = value;
        else if (!channel?.secrets?.[field.key]) throw new Error(`${field.label} is required.`);
      }
      const common = { label: label.trim(), enabled, progress, commands, dm };
      let saved;
      if (channel) {
        saved = await api.patch(`/messaging/channels/${channelPath(channel.id)}`, {
          ...common,
          ...(Object.keys(typed).length > 0 ? { secrets: typed } : {}),
        });
        toast("Channel saved.", "ok");
      } else {
        const wanted = id || suggestedId;
        saved = await api.post("/messaging/channels", {
          ...common,
          platform,
          secrets: typed,
          ...(existingIds.includes(wanted) ? {} : { id: wanted }),
        });
        toast(`${info?.label ?? platform} channel added.`, "ok");
      }
      onDone(saved);
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    } finally {
      setBusy(false);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    ${
      channel
        ? null
        : html`<${SelectField}
            label="Platform"
            value=${platform}
            onChange=${setPlatform}
            options=${PLATFORMS.map((item) => ({ value: item.id, label: item.label }))}
          />`
    }
    <${PlatformGuide} platform=${platform} />
    <div class="form-grid">
      <${TextField} label="Label" value=${label} onInput=${setLabel} placeholder=${`${info?.label ?? ""} team`} />
      ${
        channel
          ? null
          : html`<${TextField}
              label="Channel id"
              value=${id}
              onInput=${(/** @type {string} */ value) => setId(slugify(value))}
              placeholder=${suggestedId}
              hint=${"Used by the CLI, e.g. vespiary messaging test <id>."}
              mono=${true}
            />`
      }
    </div>
    ${info?.secrets.map(
      (field) =>
        html`<${TextField}
          label=${field.label}
          type="password"
          value=${secrets[field.key] ?? ""}
          onInput=${(/** @type {string} */ value) => setSecrets({ ...secrets, [field.key]: value })}
          placeholder=${isSecretRef(channel?.secrets?.[field.key]) ? "stored (leave empty to keep)" : field.placeholder}
          autocomplete="new-password"
          mono=${true}
        />`,
    )}
    <fieldset>
      <legend>Behaviour</legend>
      <${CheckField} label="Enabled" checked=${enabled} onChange=${setEnabled} />
      <${CheckField} label="Post progress (job and approval updates)" checked=${progress} onChange=${setProgress} />
      <${CheckField} label="Accept commands (/status, /queue, …)" checked=${commands} onChange=${setCommands} />
      <${CheckField} label="Allow direct messages" checked=${dm} onChange=${setDm} />
    </fieldset>
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      ${onCancel ? html`<button type="button" onClick=${onCancel}>Cancel</button>` : null}
      <button type="submit" class="primary" disabled=${busy} aria-busy=${busy ? "true" : undefined}>
        ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}${channel ? "Save channel" : "Add channel"}
      </button>
    </div>
  </form>`;
}

/**
 * Live WhatsApp pairing: starts pairing, shows the QR code (rendered as SVG by the API) as the platform rotates
 * it, until the channel reports `connected`. Alternatively links by phone number with an 8-character code.
 * @param {{ channelId: string, onPaired?: () => void }} props
 */
export function PairingPanel({ channelId, onPaired }) {
  const [info, setInfo] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {Error | null} */ (null));
  const [paired, setPaired] = useState(false);
  const [phone, setPhone] = useState("");
  const [byPhone, setByPhone] = useState(false);
  const path = channelPath(channelId);

  useEffect(() => {
    let stopped = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @param {any} next */
    const show = (next) => {
      setInfo(next);
      setError(null);
      if (next?.status === "connected") {
        stopped = true;
        clearTimeout(timer);
        setPaired(true);
        onPaired?.();
      }
    };
    const poll = async () => {
      if (stopped) return;
      try {
        const next = await api.get(`/messaging/channels/${path}/qr?format=svg`);
        if (!stopped) show(next);
      } catch (caught) {
        if (!stopped) setError(/** @type {Error} */ (caught));
      }
      if (!stopped) timer = setTimeout(() => void poll(), 3000);
    };
    const start = async () => {
      try {
        const started = await api.post(`/messaging/channels/${path}/pair`, { format: "svg" });
        if (!stopped) show(started);
      } catch (caught) {
        if (!stopped) setError(/** @type {Error} */ (caught));
      }
      timer = setTimeout(() => void poll(), 3000);
    };
    void start();
    const unsubscribe = subscribe("messaging.status", (event) => {
      if (eventChannel(event) !== channelId || stopped) return;
      if (event.data.status === "connected") {
        show({ status: "connected" });
      } else {
        clearTimeout(timer);
        void poll();
      }
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }, [channelId]);

  /** @param {SubmitEvent} event */
  const requestCode = async (event) => {
    event.preventDefault();
    try {
      const pairing = await api.post(`/messaging/channels/${path}/pair`, { phone: phone.trim(), format: "svg" });
      setInfo(pairing);
      setError(null);
    } catch (caught) {
      setError(/** @type {Error} */ (caught));
    }
  };

  if (paired) {
    return html`<div class="notice ok" role="status">
      <strong>Paired</strong>
      <p>WhatsApp is linked. Pick the group next.</p>
    </div>`;
  }
  return html`<div class="stack" aria-live="polite">
    <${ErrorNotice} error=${error} title="Pairing is not available" />
    ${
      info?.code
        ? html`<div class="notice">
            <strong>Pairing code</strong>
            <p class="mono big">${info.code}</p>
            <p class="small">
              On the phone: WhatsApp → Linked devices → Link a device → Link with phone number instead, and type this
              code.
            </p>
          </div>`
        : info?.svg
          ? html`<div class="qr">
                <img
                  src=${`data:image/svg+xml;charset=utf-8,${encodeURIComponent(info.svg)}`}
                  alt="WhatsApp pairing QR code: scan it from WhatsApp → Linked devices → Link a device"
                />
              </div>
              <p class="muted small">
                The code refreshes by itself. Scan it with the phone that should be Vespiary's number.
              </p>`
          : error
            ? null
            : html`<${Loading} label="Waiting for a QR code…" />`
    }
    ${
      byPhone
        ? html`<form class="row" onSubmit=${requestCode}>
            <${TextField}
              label="Phone number, with country code"
              value=${phone}
              onInput=${setPhone}
              placeholder="+49 151 2345678"
              type="tel"
            />
            <button type="submit" disabled=${!phone.trim()}>Get a code</button>
          </form>`
        : html`<button type="button" class="ghost small" onClick=${() => setByPhone(true)}>
            Can't scan? Link with a phone number
          </button>`
    }
  </div>`;
}

/**
 * Lists the groups or channels the bot can see and saves the chosen one as the channel's group.
 * @param {{ channel: any, onDone: () => void }} props
 */
export function GroupPicker({ channel, onDone }) {
  const path = channelPath(channel.id);
  const groups = useResource((signal) => api.get(`/messaging/channels/${path}/groups`, { signal }), [channel.id]);
  const [value, setValue] = useState(channel.group ?? "");
  const [manual, setManual] = useState(false);
  const list = /** @type {{ id: string, name?: string, size?: number | null }[]} */ (
    /** @type {any} */ (groups.data)?.groups ?? []
  );
  const hint = PLATFORMS.find((item) => item.id === channel.platform)?.groupHint;

  const save = async () => {
    await api.post(`/messaging/channels/${path}/group`, { group: value.trim() || null });
    toast("Group saved.", "ok");
    onDone();
  };

  if (groups.loading) return html`<${Loading} label="Asking the platform for groups…" />`;
  return html`<div class="stack">
    <${ErrorNotice} error=${groups.error} retry=${groups.reload} title="Could not list groups" />
    ${
      list.length === 0 && !groups.error
        ? html`<p class="muted">
            No groups yet. Add the bot (or the linked WhatsApp number) to a group, then refresh.
          </p>`
        : null
    }
    ${
      list.length > 0 && !manual
        ? html`<${SelectField}
            label="Group used for progress, commands and approvals"
            value=${value}
            onChange=${setValue}
            options=${[
              { value: "", label: "None" },
              ...list.map((group) => ({
                value: group.id,
                label: `${group.name ?? group.id}${group.size ? ` (${group.size} members)` : ""}`,
              })),
            ]}
          />`
        : html`<${TextField}
            label="Group id"
            value=${value}
            onInput=${setValue}
            hint=${hint ? `Enter ${hint}.` : undefined}
            mono=${true}
          />`
    }
    <div class="actions">
      ${
        list.length > 0
          ? html`<button type="button" class="ghost" onClick=${() => setManual(!manual)}>
              ${manual ? "Pick from the list" : "Enter an id"}
            </button>`
          : null
      }
      <${ActionButton} onClick=${groups.reload}><${Icon} name="refresh" />Refresh<//>
      <${ActionButton} class="primary" onClick=${save}>Save group<//>
    </div>
  </div>`;
}

/**
 * One configured channel (as listed by GET /messaging/channels, status included): connect/disconnect, pairing,
 * test message, group, edit and remove.
 * @param {{ channel: any, allIds: string[], onChanged: () => void }} props
 */
export function ChannelCard({ channel, allIds, onChanged }) {
  const [dialog, setDialog] = useState(/** @type {null | 'edit' | 'pair' | 'groups' | 'test'} */ (null));
  const [testText, setTestText] = useState("Hello from Vespiary");
  const path = channelPath(channel.id);
  const state = channel.status ?? (channel.enabled ? "unknown" : "disabled");

  /** @param {'connect' | 'disconnect' | 'logout'} action */
  const run = async (action) => {
    if (action === "logout") {
      const ok = await confirmAction({
        title: "Unlink this WhatsApp number?",
        body: "Vespiary logs out of WhatsApp and forgets the session. You need to pair again to use it.",
        confirmLabel: "Unlink",
        danger: true,
      });
      if (!ok) return;
    }
    if (action === "connect") await api.post(`/messaging/channels/${path}/connect`, {});
    else if (action === "disconnect") await api.post(`/messaging/channels/${path}/disconnect`, {});
    else await api.post(`/messaging/channels/${path}/logout`, {});
    onChanged();
  };

  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${channel.label || channel.id}?`,
      body: "Vespiary disconnects from this channel and forgets its tokens and session.",
      confirmLabel: "Remove channel",
      danger: true,
    });
    if (!ok) return;
    await api.del(`/messaging/channels/${path}`);
    toast("Channel removed.", "ok");
    onChanged();
  };

  const toggle = async () => {
    await api.patch(`/messaging/channels/${path}`, { enabled: !channel.enabled });
    onChanged();
  };

  return html`<article class="card stack" aria-labelledby=${`channel-${channel.id}`}>
    <div class="row between">
      <div>
        <h3 id=${`channel-${channel.id}`}>${channel.label || channel.id}</h3>
        <span class="muted small">${platformLabel(channel.platform)} · <code>${channel.id}</code></span>
      </div>
      <${StateBadge} state=${state} />
    </div>
    ${channel.detail ? html`<p class="muted small">${channel.detail}</p>` : null}
    <dl class="kv small">
      ${
        channel.account
          ? html`<dt>Account</dt>
              <dd>${channel.account}</dd>`
          : null
      }
      <dt>Group</dt>
      <dd>${channel.group ? html`<code>${channel.group}</code>` : html`<span class="muted">not picked yet</span>`}</dd>
      <dt>Does</dt>
      <dd>
        ${
          [channel.progress && "progress", channel.commands && "commands", channel.dm && "DMs"]
            .filter(Boolean)
            .join(", ") || "nothing"
        }
      </dd>
      ${
        channel.since
          ? html`<dt>Since</dt>
              <dd><${Time} at=${channel.since} /></dd>`
          : null
      }
      ${
        channel.enabled
          ? null
          : html`<dt>State</dt>
              <dd><${Badge} tone="warn">disabled<//></dd>`
      }
    </dl>
    <div class="row">
      ${
        channel.platform === "whatsapp"
          ? html`<button type="button" class="small" onClick=${() => setDialog("pair")}>Pair</button>`
          : null
      }
      <button type="button" class="small" onClick=${() => setDialog("groups")}>Pick group</button>
      <button type="button" class="small" onClick=${() => setDialog("test")}>Test message</button>
      ${
        channel.enabled
          ? state === "connected" || state === "connecting"
            ? html`<${ActionButton} class="small" onClick=${() => run("disconnect")}>Disconnect<//>`
            : html`<${ActionButton} class="small" onClick=${() => run("connect")}>Connect<//>`
          : null
      }
      ${
        channel.platform === "whatsapp" && state === "connected"
          ? html`<${ActionButton} class="small" onClick=${() => run("logout")}>Unlink<//>`
          : null
      }
      <span class="spacer"></span>
      <${ActionButton} class="small" onClick=${toggle}>${channel.enabled ? "Disable" : "Enable"}<//>
      <button type="button" class="small" onClick=${() => setDialog("edit")}>Edit</button>
      <${ActionButton} class="small danger" onClick=${remove} label=${`Remove ${channel.id}`}
        ><${Icon} name="trash"
      /><//>
    </div>

    <${Modal}
      open=${dialog === "edit"}
      title=${`Edit ${channel.label || channel.id}`}
      onClose=${() => setDialog(null)}
      wide=${true}
    >
      ${
        dialog === "edit"
          ? html`<${ChannelForm}
              channel=${channel}
              existingIds=${allIds}
              onDone=${() => {
                setDialog(null);
                onChanged();
              }}
              onCancel=${() => setDialog(null)}
            />`
          : null
      }
    <//>
    <${Modal} open=${dialog === "pair"} title="Pair WhatsApp" onClose=${() => setDialog(null)}>
      ${dialog === "pair" ? html`<${PairingPanel} channelId=${channel.id} onPaired=${onChanged} />` : null}
    <//>
    <${Modal} open=${dialog === "groups"} title="Pick the group" onClose=${() => setDialog(null)}>
      ${
        dialog === "groups"
          ? html`<${GroupPicker}
              channel=${channel}
              onDone=${() => {
                setDialog(null);
                onChanged();
              }}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${dialog === "test"}
      title="Send a test message"
      onClose=${() => setDialog(null)}
      onSubmit=${async () => {
        try {
          const result = /** @type {any} */ (
            await api.post(`/messaging/channels/${path}/test`, { text: testText.trim() || undefined })
          );
          toast(
            result?.detail ?? (result?.ok === false ? "The test failed." : "Test message sent."),
            result?.ok === false ? "danger" : "ok",
          );
          setDialog(null);
        } catch (caught) {
          toast(/** @type {Error} */ (caught).message, "danger");
        }
      }}
    >
      <${TextField} label="Message" value=${testText} onInput=${setTestText} multiline=${true} rows=${3} />
      <p class="muted small">Sent to the channel's group${channel.group ? "" : " (pick one first)"}.</p>
      <div class="actions">
        <button type="button" onClick=${() => setDialog(null)}>Cancel</button>
        <button type="submit" class="primary">Send</button>
      </div>
    <//>
  </article>`;
}
