import { useState } from "preact/hooks";

import { confirmAction, Modal } from "../components/dialog.js";
import { Icon } from "../components/icons.js";
import {
  ActionButton,
  Badge,
  Card,
  CheckField,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  SecretOnce,
  SelectField,
  TabPanel,
  Tabs,
  TextField,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { TOKEN_ROLES } from "../lib/constants.js";
import { dateTime, numberInput } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, location, setQuery } from "../lib/router.js";
import { describePasskeyError, passkeySupportProblem, refreshAuth, registerPasskey } from "../lib/session.js";
import { toast } from "../lib/toast.js";

const TABS = [
  { id: "passkeys", label: "Passkeys" },
  { id: "invites", label: "Invites" },
  { id: "sessions", label: "Sessions" },
  { id: "tokens", label: "API tokens" },
  { id: "gate", label: "Command gate" },
  { id: "signer", label: "Commit signing" },
  { id: "audit", label: "Audit log" },
];

const DECISION_TONES = /** @type {Record<string, 'ok' | 'warn' | 'danger' | 'neutral'>} */ ({
  allow: "ok",
  ask: "warn",
  deny: "danger",
  error: "danger",
});

const ROLE_HINTS = /** @type {Record<string, string>} */ ({
  admin: "Everything, like a passkey session. Keep it on a password manager.",
  orchestrator: "What the orchestrator agent may do: queue, reply, board, approvals.",
  agent: "What a worker may do: post requests, ask for approvals, report progress.",
  observer: "Read-only: status, queue, usage, metrics. Good for dashboards and Prometheus.",
  node: "For satellite nodes joining this one (vespiary init --join).",
});

/** @param {{ cli: string }} props */
function CliHint({ cli }) {
  return html`<p class="muted small">From the CLI: <code>${cli}</code></p>`;
}

function PasskeysPanel() {
  const passkeys = useResource((signal) => api.get("/auth/passkeys", { signal }), []);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const list = /** @type {any[]} */ (/** @type {any} */ (passkeys.data)?.passkeys ?? []);
  const problem = passkeySupportProblem();

  /** @param {SubmitEvent} event */
  const add = async (event) => {
    event.preventDefault();
    setBusy(true);
    try {
      await registerPasskey({ label: label.trim() || "passkey" });
      toast("Passkey added.", "ok");
      setLabel("");
      await passkeys.reload();
    } catch (error) {
      toast(describePasskeyError(error), "danger");
    } finally {
      setBusy(false);
    }
  };

  /** @param {any} passkey */
  const remove = async (passkey) => {
    const ok = await confirmAction({
      title: `Remove passkey “${passkey.label}”?`,
      body: passkey.current
        ? "This is the passkey you signed in with: you are signed out."
        : "Its sessions end and it can no longer sign in.",
      confirmLabel: "Remove passkey",
      danger: true,
    });
    if (!ok) return;
    await api.del(`/auth/passkeys/${encodeURIComponent(passkey.id)}`);
    toast("Passkey removed.", "ok");
    if (passkey.current) await refreshAuth();
    else await passkeys.reload();
  };

  return html`<div class="stack">
    <${Card} title="Add a passkey on this device">
      ${problem ? html`<div class="notice warn"><p>${problem}</p></div>` : null}
      <form class="row" onSubmit=${add}>
        <div class="spacer">
          <${TextField} label="Name" value=${label} onInput=${setLabel} placeholder="e.g. phone, YubiKey" />
        </div>
        <button
          type="submit"
          class="primary"
          disabled=${busy || Boolean(problem)}
          aria-busy=${busy ? "true" : undefined}
        >
          <${Icon} name="key" />Add passkey
        </button>
      </form>
      <p class="muted small">For another device, create an invite link instead.</p>
    <//>
    <${ErrorNotice} error=${passkeys.error} retry=${passkeys.reload} />
    ${
      passkeys.loading
        ? html`<${Loading} />`
        : html`<div class="card flush table-wrap">
            <table>
              <caption class="sr-only">
                Passkeys
              </caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Added</th>
                  <th scope="col">Last used</th>
                  <th scope="col">Transports</th>
                  <th scope="col"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                ${list.map(
                  (passkey) =>
                    html`<tr>
                      <th scope="row">
                        ${passkey.label}
                        ${passkey.current ? html`<${Badge} tone="info" plain=${true}>this session<//>` : null}
                      </th>
                      <td><${Time} at=${passkey.createdAt} /></td>
                      <td><${Time} at=${passkey.lastUsedAt} /></td>
                      <td class="small">${passkey.transports.join(", ") || "—"}</td>
                      <td class="actions-cell">
                        <${ActionButton}
                          class="small danger"
                          onClick=${() => remove(passkey)}
                          label=${`Remove passkey ${passkey.label}`}
                        >
                          <${Icon} name="trash" />
                        <//>
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`
    }
    <${CliHint} cli=${"vespiary auth passkeys · vespiary auth revoke <id>"} />
  </div>`;
}

function InvitesPanel() {
  const invites = useResource((signal) => api.get("/auth/invites", { signal }), []);
  const [label, setLabel] = useState("");
  const [ttlHours, setTtlHours] = useState("24");
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const list = /** @type {any[]} */ (/** @type {any} */ (invites.data)?.invites ?? []);

  /** @param {SubmitEvent} event */
  const create = async (event) => {
    event.preventDefault();
    try {
      const invite = await api.post("/auth/invites", { label: label.trim(), ttlHours: numberInput(ttlHours, 24) });
      setCreated(invite);
      setLabel("");
      await invites.reload();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, "danger");
    }
  };

  /** @param {{ idHash: string, label: string }} invite */
  const withdraw = async (invite) => {
    try {
      await api.del(`/auth/invites/${encodeURIComponent(invite.idHash)}`);
      toast("Invite withdrawn.", "ok");
      await invites.reload();
    } catch (error) {
      toast(/** @type {Error} */ (error).message, "danger");
    }
  };

  return html`<div class="stack">
    <${Card} title="Invite another device or person">
      <form class="form" onSubmit=${create}>
        <div class="form-grid">
          <${TextField}
            label="Name for the new passkey"
            value=${label}
            onInput=${setLabel}
            required=${true}
            placeholder="Ana's laptop"
          />
          <${SelectField}
            label="Valid for"
            value=${ttlHours}
            onChange=${setTtlHours}
            options=${[
              { value: "1", label: "1 hour" },
              { value: "24", label: "24 hours" },
              { value: "168", label: "7 days" },
            ]}
          />
        </div>
        <div class="actions">
          <button type="submit" class="primary" disabled=${!label.trim()}>Create invite link</button>
        </div>
      </form>
      <p class="muted small">
        Whoever opens the link can add a passkey with full admin rights, once. Send it privately.
      </p>
    <//>
    <${ErrorNotice} error=${invites.error} retry=${invites.reload} />
    ${
      list.length === 0
        ? html`<p class="muted">No open invites.</p>`
        : html`<ul class="bar-list">
            ${list.map(
              (invite) =>
                html`<li class="row between">
                  <span>${invite.label}</span>
                  <span class="row">
                    <span class="muted small">expires <${Time} at=${invite.expiresAt} /></span>
                    <button type="button" class="small" onClick=${() => withdraw(invite)}>Withdraw</button>
                  </span>
                </li>`,
            )}
          </ul>`
    }
    <${CliHint} cli=${'vespiary auth invite --label "my phone" · vespiary auth uninvite <id>'} />
    <${Modal} open=${Boolean(created)} title="Invite link" onClose=${() => setCreated(null)}>
      ${
        created
          ? html`<${SecretOnce}
                value=${created.url}
                note=${`Works once, until ${dateTime(created.expiresAt)}. It is not shown again.`}
              />
              <div class="actions">
                <button type="button" class="primary" onClick=${() => setCreated(null)}>Done</button>
              </div>`
          : null
      }
    <//>
  </div>`;
}

async function revokeAllSessions() {
  const ok = await confirmAction({
    title: "Sign out everywhere?",
    body: "Every dashboard session ends, including this one. API tokens are not affected.",
    confirmLabel: "Sign out everywhere",
    danger: true,
  });
  if (!ok) return;
  await api.post("/auth/sessions/revoke-all", {});
  await refreshAuth();
}

function SessionsPanel() {
  const sessions = useResource((signal) => api.get("/auth/sessions", { signal }), []);
  const list = /** @type {any[]} */ (/** @type {any} */ (sessions.data)?.sessions ?? []);

  /** @param {any} session */
  const revoke = async (session) => {
    await api.del(`/auth/sessions/${encodeURIComponent(session.id)}`);
    toast("Session ended.", "ok");
    if (session.current) await refreshAuth();
    else await sessions.reload();
  };

  return html`<div class="stack">
    <div class="row end"><${ActionButton} class="danger" onClick=${revokeAllSessions}>Sign out everywhere<//></div>
    <${ErrorNotice} error=${sessions.error} retry=${sessions.reload} />
    ${
      sessions.loading
        ? html`<${Loading} />`
        : html`<div class="card flush table-wrap">
            <table>
              <caption class="sr-only">
                Sessions
              </caption>
              <thead>
                <tr>
                  <th scope="col">Passkey</th>
                  <th scope="col">Browser</th>
                  <th scope="col">Address</th>
                  <th scope="col">Last seen</th>
                  <th scope="col">Expires</th>
                  <th scope="col"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                ${list.map(
                  (session) =>
                    html`<tr>
                      <th scope="row">
                        ${session.label ?? "—"}
                        ${session.current ? html`<${Badge} tone="info" plain=${true}>this browser<//>` : null}
                      </th>
                      <td class="small truncate" title=${session.userAgent}>${session.userAgent ?? "—"}</td>
                      <td class="small">${session.ip ?? "—"}</td>
                      <td><${Time} at=${session.lastSeenAt} /></td>
                      <td><${Time} at=${session.expiresAt} /></td>
                      <td class="actions-cell">
                        <${ActionButton} class="small" onClick=${() => revoke(session)}
                          >${session.current ? "Sign out" : "End"}<//
                        >
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`
    }
    <${CliHint} cli="vespiary auth sessions · vespiary auth logout-all" />
  </div>`;
}

function TokensPanel() {
  const [showRevoked, setShowRevoked] = useState(false);
  const tokens = useResource(
    (signal) => (showRevoked ? api.get("/tokens?all=1", { signal }) : api.get("/tokens", { signal })),
    [showRevoked],
  );
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [role, setRole] = useState("observer");
  const [ttl, setTtl] = useState("");
  const [created, setCreated] = useState(/** @type {any} */ (null));
  const list = /** @type {any[]} */ (/** @type {any} */ (tokens.data)?.tokens ?? []);

  /** @param {any} token */
  const revoke = async (token) => {
    const ok = await confirmAction({
      title: `Revoke token “${token.label}”?`,
      body: "Anything using it loses access immediately.",
      confirmLabel: "Revoke",
      danger: true,
    });
    if (!ok) return;
    await api.del(`/tokens/${encodeURIComponent(token.id)}`);
    toast("Token revoked.", "ok");
    await tokens.reload();
  };

  return html`<div class="stack">
    <div class="row between">
      <${CheckField} label="Show revoked and expired tokens" checked=${showRevoked} onChange=${setShowRevoked} />
      <button type="button" class="primary" onClick=${() => setOpen(true)}><${Icon} name="plus" />Create token</button>
    </div>
    <${ErrorNotice} error=${tokens.error} retry=${tokens.reload} />
    ${
      tokens.loading
        ? html`<${Loading} />`
        : list.length === 0
          ? html`<${Card}
              ><${Empty} title="No API tokens">Tokens let scripts, MCP clients and other nodes reach this API.<//><//
            >`
          : html`<div class="card flush table-wrap">
              <table>
                <caption class="sr-only">
                  API tokens
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Label</th>
                    <th scope="col">Role</th>
                    <th scope="col">Created</th>
                    <th scope="col">Last used</th>
                    <th scope="col">Expires</th>
                    <th scope="col"><span class="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  ${list.map(
                    (token) =>
                      html`<tr>
                        <th scope="row">
                          ${token.label}${token.scope ? html`<div class="muted small">${token.scope}</div>` : null}
                        </th>
                        <td>
                          <${Badge} plain=${true} tone=${token.role === "admin" ? "warn" : "neutral"}>${token.role}<//>
                        </td>
                        <td><${Time} at=${token.createdAt} /></td>
                        <td><${Time} at=${token.lastUsedAt} /></td>
                        <td>${token.expiresAt ? html`<${Time} at=${token.expiresAt} />` : "never"}</td>
                        <td class="actions-cell">
                          ${
                            token.revoked
                              ? html`<${Badge}>revoked<//>`
                              : html`<${ActionButton} class="small danger" onClick=${() => revoke(token)}>Revoke<//>`
                          }
                        </td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>`
    }
    <${CliHint} cli="vespiary tokens create --role observer --label grafana" />
    <${Modal}
      open=${open}
      title=${created ? "Token created" : "Create an API token"}
      onClose=${() => {
        setOpen(false);
        setCreated(null);
      }}
      onSubmit=${async () => {
        if (created) {
          setOpen(false);
          setCreated(null);
          return;
        }
        try {
          const hours = Number(ttl);
          const result = await api.post("/tokens", {
            label: label.trim(),
            role,
            ...(hours > 0 ? { ttlSec: Math.round(hours * 3600) } : {}),
          });
          setCreated(result);
          setLabel("");
          await tokens.reload();
        } catch (error) {
          toast(/** @type {Error} */ (error).message, "danger");
        }
      }}
    >
      ${
        created
          ? html`<${SecretOnce} value=${created.token} />
              <p class="small">
                Use it as <code>Authorization: Bearer …</code>, or with the CLI:
                <code>VESPIARY_URL=${window.location.origin} VESPIARY_TOKEN=… vespiary status</code>.
              </p>
              <div class="actions"><button type="submit" class="primary">Done</button></div>`
          : html`<${TextField}
                label="Label"
                value=${label}
                onInput=${setLabel}
                required=${true}
                placeholder="grafana"
              />
              <${SelectField}
                label="Role"
                value=${role}
                onChange=${setRole}
                options=${TOKEN_ROLES}
                hint=${ROLE_HINTS[role]}
              />
              <${TextField}
                label="Expires after (hours)"
                type="number"
                value=${ttl}
                onInput=${setTtl}
                placeholder="never"
              />
              <div class="actions">
                <button type="button" onClick=${() => setOpen(false)}>Cancel</button>
                <button type="submit" class="primary" disabled=${!label.trim()}>Create</button>
              </div>`
      }
    <//>
  </div>`;
}

function GatePanel() {
  const audit = useResource((signal) => api.get("/security/gate/audit?tail=200", { signal }), []);
  const gate = useResource((signal) => api.get("/security/gate", { signal }), []);
  const [command, setCommand] = useState("");
  const [verdict, setVerdict] = useState(/** @type {{ decision: string | null, why: string | null } | null} */ (null));
  const entries = /** @type {any[]} */ (/** @type {any} */ (audit.data)?.entries ?? []).toReversed();
  const rules = /** @type {any} */ (gate.data)?.rules;

  /** @param {SubmitEvent} event */
  const check = async (event) => {
    event.preventDefault();
    try {
      const result = await api.post("/security/gate/check", { tool: "Bash", command: command.trim() });
      setVerdict(/** @type {any} */ (result));
    } catch (error) {
      toast(/** @type {Error} */ (error).message, "danger");
    }
  };

  return html`<div class="stack">
    <${Card} title="Try a command">
      <p class="muted small">
        Shows what the gate would decide for an agent's shell command, with the built-in rules and your
        <a href=${href("/settings/security")}>security.gate</a> patterns.
      </p>
      <form class="row" onSubmit=${check}>
        <div class="spacer">
          <${TextField}
            label="Command"
            value=${command}
            onInput=${setCommand}
            mono=${true}
            placeholder="git push --force origin main"
          />
        </div>
        <button type="submit" disabled=${!command.trim()}>Check</button>
      </form>
      ${
        verdict
          ? html`<p role="status">
              <${Badge} tone=${DECISION_TONES[verdict.decision ?? "allow"] ?? "neutral"}
                >${verdict.decision ?? "allow"}<//
              >
              ${verdict.why ? html` ${verdict.why}` : " no rule matches"}
            </p>`
          : null
      }
    <//>
    <${Card} title="Recent decisions" flush=${true}>
      <${ErrorNotice} error=${audit.error} retry=${audit.reload} />
      ${
        audit.loading
          ? html`<${Loading} />`
          : entries.length === 0
            ? html`<${Empty} title="No gated tool calls yet" />`
            : html`<div class="table-wrap">
                <table>
                  <caption class="sr-only">
                    Command gate decisions
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">When</th>
                      <th scope="col">Scope</th>
                      <th scope="col">Decision</th>
                      <th scope="col">Call</th>
                      <th scope="col">Why</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${entries.map(
                      (entry) =>
                        html`<tr>
                          <td class="small nowrap"><${Time} at=${Date.parse(entry.t)} /></td>
                          <td class="small">${entry.scope}</td>
                          <td>
                            <${Badge} tone=${DECISION_TONES[entry.decision] ?? "neutral"}>${entry.decision}<//>
                            ${entry.approval ? html`<div class="muted small">${entry.approval}${entry.by ? ` by ${entry.by}` : ""}</div>` : null}
                          </td>
                          <td class="small"><code>${entry.cmd}</code></td>
                          <td class="small">${entry.why}</td>
                        </tr>`,
                    )}
                  </tbody>
                </table>
              </div>`
      }
    <//>
    ${
      rules
        ? html`<details class="card">
            <summary>Built-in rules (${rules.deny.length} refused, ${rules.ask.length} need approval)</summary>
            <h3>Always refused</h3>
            <ul class="small">
              ${rules.deny.map((/** @type {any} */ rule) => html`<li>${rule.why}</li>`)}
            </ul>
            <h3>Need a human approval</h3>
            <ul class="small">
              ${rules.ask.map((/** @type {any} */ rule) => html`<li>${rule.why}</li>`)}
            </ul>
          </details>`
        : null
    }
  </div>`;
}

/** Whether this node reaches the commit signer that keeps the signing key away from the agents. */
function SignerPanel() {
  const signer = useResource((signal) => api.get("/security/signer", { signal }), []);
  const data = /** @type {any} */ (signer.data);
  return html`<div class="stack">
    <${Card} title="Commit signer">
      <${ErrorNotice} error=${signer.error} retry=${signer.reload} />
      ${
        signer.loading
          ? html`<${Loading} />`
          : data
            ? html`<dl class="kv">
                <dt>Signing</dt>
                <dd>
                  ${data.enabled ? html`<${Badge} tone="ok">on<//>` : html`<${Badge} tone="neutral">off<//>`}
                  <a class="small" href=${href("/settings/executor")}>executor.signing</a>
                </dd>
                <dt>Signer</dt>
                <dd>
                  ${
                    data.reachable
                      ? html`<${Badge} tone="ok">reachable<//>`
                      : html`<${Badge} tone=${data.enabled ? "danger" : "neutral"}>unreachable<//>`
                  }
                  <span class="muted small">${data.detail}</span>
                </dd>
                <dt>Socket</dt>
                <dd><code>${data.socket}</code></dd>
              </dl>`
            : null
      }
      <div class="row end">
        <${ActionButton} class="small" onClick=${signer.reload}>Check again<//>
      </div>
    <//>
    <${CliHint} cli="vespiary signer status" />
  </div>`;
}

function AuditPanel() {
  const [action, setAction] = useState("");
  const [actor, setActor] = useState("");
  const [applied, setApplied] = useState({ action: "", actor: "" });
  const audit = useResource(
    (signal) => {
      const params = new URLSearchParams({ limit: "200" });
      if (applied.action) params.set("action", applied.action);
      if (applied.actor) params.set("actor", applied.actor);
      return api.get(`/audit?${params}`, { signal });
    },
    [applied.action, applied.actor],
  );
  const entries = /** @type {any[]} */ (/** @type {any} */ (audit.data)?.entries ?? []);

  return html`<div class="stack">
    <form
      class="row"
      onSubmit=${(/** @type {SubmitEvent} */ event) => {
        event.preventDefault();
        setApplied({ action: action.trim(), actor: actor.trim() });
      }}
    >
      <${TextField} label="Action" value=${action} onInput=${setAction} placeholder="job.cancel" />
      <${TextField} label="Actor" value=${actor} onInput=${setActor} placeholder="passkey:laptop" />
      <button type="submit">Filter</button>
    </form>
    <${ErrorNotice} error=${audit.error} retry=${audit.reload} />
    ${
      audit.loading
        ? html`<${Loading} />`
        : entries.length === 0
          ? html`<${Card}><${Empty} title="No matching audit entries" /><//>`
          : html`<div class="card flush table-wrap">
              <table>
                <caption class="sr-only">
                  Audit log
                </caption>
                <thead>
                  <tr>
                    <th scope="col">When</th>
                    <th scope="col">Who</th>
                    <th scope="col">Action</th>
                    <th scope="col">Target</th>
                    <th scope="col">Data</th>
                  </tr>
                </thead>
                <tbody>
                  ${entries.map(
                    (entry) =>
                      html`<tr>
                        <td class="small nowrap" title=${dateTime(entry.at)}><${Time} at=${entry.at} /></td>
                        <td class="small">
                          ${entry.actor}
                          <div class="muted">${entry.via}</div>
                        </td>
                        <td><code>${entry.action}</code></td>
                        <td class="small">${entry.target ?? "—"}</td>
                        <td class="small">
                          ${
                            entry.data && Object.keys(entry.data).length
                              ? html`<details>
                                  <summary>show</summary>
                                  <pre class="mono">${JSON.stringify(entry.data, null, 2)}</pre>
                                </details>`
                              : "—"
                          }
                        </td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>`
    }
    <${CliHint} cli="vespiary audit --limit 200" />
  </div>`;
}

export function SecurityPage() {
  const requested = location.value.query.get("tab") ?? "passkeys";
  const tab = TABS.some((item) => item.id === requested) ? requested : "passkeys";
  const panels = /** @type {Record<string, () => any>} */ ({
    passkeys: () => html`<${PasskeysPanel} />`,
    invites: () => html`<${InvitesPanel} />`,
    sessions: () => html`<${SessionsPanel} />`,
    tokens: () => html`<${TokensPanel} />`,
    gate: () => html`<${GatePanel} />`,
    signer: () => html`<${SignerPanel} />`,
    audit: () => html`<${AuditPanel} />`,
  });
  return html`<${PageHeader}
      title="Security"
      description="Who can get in and what agents may do: passkeys, invites, sessions, API tokens, the command gate, commit signing and the audit trail."
    />
    <${Tabs}
      label="Security"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === "passkeys" ? null : next })}
    />
    <${TabPanel} id=${tab}>${panels[tab]?.()}<//>`;
}
