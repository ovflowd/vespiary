import { useEffect, useState } from "preact/hooks";

import { confirmAction, Modal } from "../components/dialog.js";
import { Icon } from "../components/icons.js";
import {
  ActionButton,
  Badge,
  Card,
  CheckField,
  ErrorNotice,
  Loading,
  PageHeader,
  SelectField,
  StateBadge,
  TextField,
  Time,
} from "../components/ui.js";
import { api, ApiError } from "../lib/api.js";
import { PROVIDERS } from "../lib/constants.js";
import { duration, plural } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href } from "../lib/router.js";
import { loadSection, patchSection } from "../lib/settings.js";
import { status } from "../lib/status.js";
import { toast } from "../lib/toast.js";

const ATTACH = "vespiary orchestrator attach";
const RAW_ATTACH = "tmux -L vespiary attach -r -t vespiary-orchestrator";

/**
 * Provider, model and mode of the orchestrator (settings section `orchestrator`); a change takes effect on restart.
 * @param {{ onSaved: () => void }} props
 */
function SwitchForm({ onSaved }) {
  const entry = useResource(() => loadSection("orchestrator"), []);
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(/** @type {string | null} */ (null));

  useEffect(() => {
    if (entry.data) setDraft(structuredClone(entry.data.value));
  }, [entry.data]);

  if (entry.loading || !draft) {
    return html`<${ErrorNotice}
        error=${entry.error}
        retry=${entry.reload}
      />${entry.error ? null : html`<${Loading} />`}`;
  }

  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await patchSection(
        "orchestrator",
        { provider: draft.provider, model: draft.model || null, mode: draft.mode, enabled: draft.enabled },
        entry.data?.version,
      );
      const restart = await confirmAction({
        title: "Saved. Restart the orchestrator now?",
        body: "The new provider, model or mode is used from the next start. Restarting interrupts its current turn; it resumes from the board, open requests and the queue.",
        confirmLabel: "Restart now",
      });
      if (restart) await api.post("/orchestrator/restart", {});
      toast(restart ? "Orchestrator restarting." : "Saved; it applies on the next restart.", "ok");
      await entry.reload();
      onSaved();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    } finally {
      setBusy(false);
    }
  };

  /** @param {string} key @param {unknown} value */
  const set = (key, value) => setDraft({ ...draft, [key]: value });

  return html`<form class="form" onSubmit=${submit}>
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${draft.provider}
        onChange=${(/** @type {string} */ value) => set("provider", value)}
        options=${PROVIDERS.map((item) => ({ value: item.id, label: item.label }))}
      />
      <${TextField}
        label="Model"
        value=${draft.model ?? ""}
        onInput=${(/** @type {string} */ value) => set("model", value)}
        placeholder="provider default"
      />
      <${SelectField}
        label="Mode"
        value=${draft.mode}
        onChange=${(/** @type {string} */ value) => set("mode", value)}
        options=${[
          { value: "tmux", label: "tmux (long-lived session)" },
          { value: "headless", label: "headless (one turn per wake-up)" },
        ]}
      />
    </div>
    <${CheckField}
      label="Run the orchestrator"
      checked=${draft.enabled}
      onChange=${(/** @type {boolean} */ value) => set("enabled", value)}
    />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      <a class="button" href=${href("/settings/orchestrator")}>All orchestrator settings</a>
      <button type="submit" class="primary" disabled=${busy} aria-busy=${busy ? "true" : undefined}>Save</button>
    </div>
  </form>`;
}

/** @param {{ attach?: { socket: string, session: string } }} props */
function PaneSnapshot({ attach }) {
  const [live, setLive] = useState(true);
  const pane = useResource((signal) => api.get("/orchestrator/pane", { signal }), [], {
    intervalMs: live ? 5000 : undefined,
  });
  const data = /** @type {any} */ (pane.data);
  const text = typeof data === "string" ? data : (data?.text ?? "");
  return html`<${Card}
    title="Pane"
    actions=${html`<${CheckField} label="Refresh every 5 s" checked=${live} onChange=${setLive} />
      <${ActionButton} class="small" onClick=${pane.reload}><${Icon} name="refresh" />Refresh<//>`}
  >
    ${
      pane.error instanceof ApiError && pane.error.status === 503
        ? html`<p class="muted">${pane.error.message}.</p>`
        : html`<${ErrorNotice} error=${pane.error} retry=${pane.reload} title="No pane snapshot" />`
    }
    ${
      pane.loading
        ? html`<${Loading} />`
        : pane.error
          ? null
          : html`<pre class="log tall" tabindex="0" aria-label="Orchestrator pane (read-only)">
${text || "(empty)"}</pre>`
    }
    <p class="muted small">
      Read-only snapshot. To type into the session, attach from the server: <code>${ATTACH}</code> (or
      <code>${attach ? `tmux -L ${attach.socket} attach -r -t ${attach.session}` : RAW_ATTACH}</code> to watch without
      typing).
    </p>
  <//>`;
}

export function OrchestratorPage() {
  const state = useResource((signal) => api.get("/orchestrator/status", { signal }), [], {
    events: ["orchestrator.*", "settings.changed"],
    intervalMs: 15_000,
  });
  const board = useResource((signal) => api.get("/board", { signal }), [], { events: ["board.updated"] });
  const [nudgeOpen, setNudgeOpen] = useState(false);
  const [nudgeText, setNudgeText] = useState("");
  const data = /** @type {any} */ (state.data);
  const boardData = /** @type {any} */ (board.data);
  const thisNode = status.value?.node;

  /** @param {'start' | 'stop' | 'restart'} action */
  const control = async (action) => {
    if (action !== "start") {
      const ok = await confirmAction({
        title: action === "stop" ? "Stop the orchestrator?" : "Restart the orchestrator?",
        body:
          action === "stop"
            ? "Queued jobs keep running on the swarm, but nobody coordinates them until it starts again."
            : "Its current turn is interrupted; it resumes from the board, open requests and the queue.",
        confirmLabel: action === "stop" ? "Stop" : "Restart",
        danger: action === "stop",
      });
      if (!ok) return;
    }
    if (action === "start") await api.post("/orchestrator/start", {});
    else if (action === "stop") await api.post("/orchestrator/stop", {});
    else await api.post("/orchestrator/restart", {});
    toast(`Orchestrator ${action === "stop" ? "stopping" : action === "start" ? "starting" : "restarting"}.`, "ok");
    await state.reload();
  };

  return html`<${PageHeader} title="Orchestrator" description="The agent that coordinates the swarm.">
      <${ActionButton} onClick=${() => control("start")}><${Icon} name="play" />Start<//>
      <${ActionButton} onClick=${() => control("restart")}><${Icon} name="refresh" />Restart<//>
      <${ActionButton} class="danger" onClick=${() => control("stop")}><${Icon} name="stop" />Stop<//>
      <button type="button" class="primary" onClick=${() => setNudgeOpen(true)}><${Icon} name="bell" />Nudge</button>
    <//>
    <div class="stack">
      <div class="grid wide">
        <${Card} title="State">
          <${ErrorNotice} error=${state.error} retry=${state.reload} title="The orchestrator module did not answer" />
          ${
            data
              ? html`<dl class="kv">
                  <dt>State</dt>
                  <dd>
                    <${StateBadge} state=${data.state} />
                    ${data.busy ? html` <${Badge} tone="info" plain=${true}>working<//>` : null}
                    ${data.dialog ? html` <${Badge} tone="warn" plain=${true}>waiting on a dialog<//>` : null}
                    ${data.enabled === false ? html` <${Badge} tone="warn" plain=${true}>disabled in settings<//>` : null}
                  </dd>
                  ${
                    data.since
                      ? html`<dt>Since</dt>
                          <dd><${Time} at=${data.since} /></dd>`
                      : null
                  }
                  <dt>Provider</dt>
                  <dd>${data.provider ?? "—"}${data.model ? ` · ${data.model}` : ""}</dd>
                  <dt>Mode</dt>
                  <dd>${data.mode ?? "—"}</dd>
                  <dt>Node</dt>
                  <dd>
                    ${thisNode && data.node === thisNode.id ? thisNode.name : (data.node ?? "—")}${data.leader ? " (leader)" : ""}
                  </dd>
                  ${
                    typeof data.idleSec === "number"
                      ? html`<dt>Idle</dt>
                          <dd>${duration(data.idleSec * 1000)}</dd>`
                      : null
                  }
                  ${
                    data.pending
                      ? html`<dt>Waiting for it</dt>
                          <dd>
                            ${plural(data.pending.requests ?? 0, "request")},
                            ${plural(data.pending.jobs ?? 0, "finished job")},
                            ${plural(data.pending.approvals ?? 0, "approval")}
                          </dd>`
                      : null
                  }
                  ${
                    data.lastNudgeAt
                      ? html`<dt>Last nudge</dt>
                          <dd><${Time} at=${data.lastNudgeAt} /></dd>`
                      : null
                  }
                  ${
                    data.lastRestartAt
                      ? html`<dt>Last restart</dt>
                          <dd><${Time} at=${data.lastRestartAt} /></dd>`
                      : null
                  }
                  ${
                    data.stoppedManually
                      ? html`<dt>Stopped</dt>
                          <dd>by hand; it stays stopped until you start it</dd>`
                      : null
                  }
                  ${
                    data.error
                      ? html`<dt>Last error</dt>
                          <dd class="error">${data.error}</dd>`
                      : null
                  }
                </dl>`
              : state.loading
                ? html`<${Loading} />`
                : null
          }
        <//>
        <${Card} title="Provider and model">
          <${SwitchForm} onSaved=${state.reload} />
        <//>
      </div>
      <${Card}
        title="Board"
        actions=${boardData?.updatedAt ? html`<span class="muted small">by ${boardData.updatedBy} · <${Time} at=${boardData.updatedAt} /></span>` : null}
      >
        <${ErrorNotice} error=${board.error} retry=${board.reload} />
        ${
          boardData
            ? boardData.text
              ? html`<pre class="prose">${boardData.text}</pre>`
              : html`<p class="muted">The orchestrator has not published a status yet.</p>`
            : html`<${Loading} />`
        }
      <//>
      <${PaneSnapshot} attach=${data?.attach} />
    </div>
    <${Modal}
      open=${nudgeOpen}
      title="Nudge the orchestrator"
      onClose=${() => setNudgeOpen(false)}
      onSubmit=${async () => {
        try {
          await api.post("/orchestrator/nudge", nudgeText.trim() ? { text: nudgeText.trim() } : {});
          toast("Nudged.", "ok");
          setNudgeOpen(false);
          setNudgeText("");
        } catch (error) {
          toast(/** @type {Error} */ (error).message, "danger");
        }
      }}
    >
      <${TextField}
        label="Message (optional)"
        value=${nudgeText}
        onInput=${setNudgeText}
        multiline=${true}
        rows=${3}
        hint="Typed into its session as a one-line wake-up. Empty sends the standard “check your inbox” nudge."
      />
      <div class="actions">
        <button type="button" onClick=${() => setNudgeOpen(false)}>Cancel</button>
        <button type="submit" class="primary">Nudge</button>
      </div>
    <//>`;
}
