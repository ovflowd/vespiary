import { useEffect, useState } from "preact/hooks";

import { ChannelForm, GroupPicker, PairingPanel } from "../components/channels.js";
import { AccountForm, ProjectForm } from "../components/forms.js";
import { PeoplePanel } from "../components/people.js";
import { ProviderStatus } from "../components/providers.js";
import { Badge, Card, ErrorNotice, Loading, PageHeader, SelectField, TextField } from "../components/ui.js";
import { api } from "../lib/api.js";
import { AUTH_KIND_LABELS, platformLabel, PROVIDERS, providerLabel } from "../lib/constants.js";
import { numberInput } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, navigate } from "../lib/router.js";
import { loadSection } from "../lib/settings.js";
import { toast } from "../lib/toast.js";

const STEPS = [
  { id: "passkey", label: "Passkey" },
  { id: "providers", label: "Agents" },
  { id: "accounts", label: "Accounts" },
  { id: "project", label: "First project" },
  { id: "messaging", label: "Chat channel" },
  { id: "people", label: "People" },
  { id: "done", label: "Done" },
];

/**
 * @param {{ step: string, canContinue?: boolean, nextLabel?: string, skippable?: boolean }} props
 */
function StepFooter({ step, canContinue = true, nextLabel = "Continue", skippable }) {
  const index = STEPS.findIndex((item) => item.id === step);
  const previous = STEPS[index - 1];
  const next = STEPS[index + 1];
  return html`<div class="actions">
    ${previous && previous.id !== "passkey" ? html`<a class="button" href=${href(`/setup/${previous.id}`)}>Back</a>` : null}
    ${skippable && next ? html`<a class="button ghost" href=${href(`/setup/${next.id}`)}>Skip for now</a>` : null}
    ${
      next
        ? html`<button
            type="button"
            class="primary"
            disabled=${!canContinue}
            onClick=${() => navigate(`/setup/${next.id}`)}
          >
            ${nextLabel}
          </button>`
        : null
    }
  </div>`;
}

function AgentsStep() {
  const orchestrator = useResource(() => loadSection("orchestrator"), []);
  const swarm = useResource(() => loadSection("swarm"), []);
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (orchestrator.data && swarm.data && !draft) {
      setDraft({
        orchestratorProvider: orchestrator.data.value.provider,
        orchestratorModel: orchestrator.data.value.model ?? "",
        mode: orchestrator.data.value.mode,
        swarmProvider: swarm.data.value.provider,
        swarmModel: swarm.data.value.model ?? "",
        maxConcurrentJobs: String(swarm.data.value.maxConcurrentJobs),
        savedMaxConcurrentJobs: swarm.data.value.maxConcurrentJobs,
      });
    }
  }, [orchestrator.data, swarm.data]);

  if (!draft) {
    return html`<${ErrorNotice}
        error=${orchestrator.error ?? swarm.error}
      />${orchestrator.error || swarm.error ? null : html`<${Loading} />`}`;
  }

  /** @param {string} key */
  const set = (key) => (/** @type {string} */ value) => {
    setDraft({ ...draft, [key]: value });
    setSaved(false);
  };

  /** @param {SubmitEvent} event */
  const save = async (event) => {
    event.preventDefault();
    setError(null);
    try {
      await api.patch("/settings", {
        orchestrator: {
          provider: draft.orchestratorProvider,
          model: draft.orchestratorModel.trim() || null,
          mode: draft.mode,
        },
        swarm: {
          provider: draft.swarmProvider,
          model: draft.swarmModel.trim() || null,
          maxConcurrentJobs: numberInput(draft.maxConcurrentJobs, draft.savedMaxConcurrentJobs),
        },
      });
      setSaved(true);
      toast("Agents saved.", "ok");
      navigate("/setup/accounts");
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  const options = PROVIDERS.map((item) => ({ value: item.id, label: item.label }));
  return html`<form class="form" onSubmit=${save}>
    <p>
      Pick the agent that <strong>coordinates</strong> (talks to you, plans, reviews) and the agents that
      <strong>do the work</strong> in parallel. They can differ, e.g. Claude Code orchestrating a Codex swarm.
    </p>
    <fieldset>
      <legend>Orchestrator</legend>
      <div class="form-grid">
        <${SelectField}
          label="Provider"
          value=${draft.orchestratorProvider}
          onChange=${set("orchestratorProvider")}
          options=${options}
        />
        <${TextField}
          label="Model"
          value=${draft.orchestratorModel}
          onInput=${set("orchestratorModel")}
          placeholder="provider default"
        />
        <${SelectField}
          label="Runs as"
          value=${draft.mode}
          onChange=${set("mode")}
          options=${[
            { value: "tmux", label: "tmux session" },
            { value: "headless", label: "Headless" },
          ]}
          hint="tmux (recommended) keeps one long-lived session you can attach to; headless runs one turn per event."
        />
      </div>
    </fieldset>
    <fieldset>
      <legend>Swarm</legend>
      <div class="form-grid">
        <${SelectField}
          label="Provider"
          value=${draft.swarmProvider}
          onChange=${set("swarmProvider")}
          options=${options}
        />
        <${TextField}
          label="Model"
          value=${draft.swarmModel}
          onInput=${set("swarmModel")}
          placeholder="provider default"
        />
        <${TextField}
          label="Jobs at once per node"
          type="number"
          min=${0}
          max=${256}
          required=${true}
          value=${draft.maxConcurrentJobs}
          onInput=${set("maxConcurrentJobs")}
          hint="Each job is a full agent: budget about 1 CPU core and 1–2 GiB of memory per job. 0 pauses the swarm."
        />
      </div>
    </fieldset>
    <${ProviderStatus} />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      <button type="submit" class="primary">${saved ? "Saved, continue" : "Save and continue"}</button>
    </div>
  </form>`;
}

function AccountsStep() {
  const accounts = useResource((signal) => api.get("/accounts", { signal }), []);
  const list = /** @type {any[]} */ (/** @type {any} */ (accounts.data)?.accounts ?? []);
  return html`<div class="stack">
    <p>Give the agents credentials. Add one per provider you picked; add several to spread rate limits.</p>
    ${
      list.length > 0
        ? html`<ul class="bar-list">
            ${list.map(
              (account) =>
                html`<li class="row between">
                  <span>${account.label}</span>
                  <span class="muted small"
                    >${providerLabel(account.provider)} · ${AUTH_KIND_LABELS[account.authKind]}</span
                  >
                </li>`,
            )}
          </ul>`
        : null
    }
    <${Card} title=${list.length > 0 ? "Add another account" : "Add an account"}>
      <${AccountForm} onDone=${() => void accounts.reload()} />
    <//>
    <${StepFooter} step="accounts" canContinue=${list.length > 0} skippable=${true} />
  </div>`;
}

function ProjectStep() {
  const projects = useResource((signal) => api.get("/projects", { signal }), []);
  const list = /** @type {any[]} */ (/** @type {any} */ (projects.data)?.projects ?? []);
  return html`<div class="stack">
    <p>
      A project is a git repository (cloned on each node) or a folder on the node. Every job runs in its own worktree of
      it, on its own branch.
    </p>
    ${
      list.length > 0
        ? html`<ul class="bar-list">
            ${list.map((project) => html`<li class="row between"><strong>${project.name}</strong><code class="small">${project.source}</code></li>`)}
          </ul>`
        : null
    }
    <${Card} title=${list.length > 0 ? "Add another project" : "Add your first project"}>
      <${ProjectForm} onDone=${() => void projects.reload()} />
    <//>
    <${StepFooter} step="project" canContinue=${list.length > 0} skippable=${true} />
  </div>`;
}

function MessagingStep() {
  const messaging = useResource((signal) => api.get("/messaging/channels", { signal }), []);
  const [channel, setChannel] = useState(/** @type {any} */ (null));
  const [phase, setPhase] = useState(/** @type {'form' | 'pair' | 'group' | 'ready'} */ ("form"));
  const existing = /** @type {any[]} */ (/** @type {any} */ (messaging.data)?.channels ?? []);

  if (messaging.loading) return html`<${Loading} />`;
  return html`<div class="stack">
    <p>Chat is how Vespiary reaches you: progress, questions and approvals in a group, and you can message it back.</p>
    ${
      existing.length > 0 && phase === "form"
        ? html`<div class="notice ok">
            <strong>Already configured</strong>
            <p>
              ${existing.map((item) => `${item.label || item.id} (${platformLabel(item.platform)})`).join(", ")}. Add
              another or continue.
            </p>
          </div>`
        : null
    }
    ${
      phase === "form"
        ? html`<${Card} title="Add a channel">
            <${ChannelForm}
              existingIds=${existing.map((item) => item.id)}
              onDone=${(/** @type {any} */ saved) => {
                setChannel(saved);
                setPhase(saved.platform === "whatsapp" ? "pair" : "group");
                void messaging.reload();
              }}
            />
          <//>`
        : null
    }
    ${
      phase === "pair" && channel
        ? html`<${Card} title="Pair WhatsApp">
            <${PairingPanel} channelId=${channel.id} onPaired=${() => setTimeout(() => setPhase("group"), 1500)} />
            <div class="actions"><button type="button" onClick=${() => setPhase("group")}>I'll pair later</button></div>
          <//>`
        : null
    }
    ${
      phase === "group" && channel
        ? html`<${Card} title="Pick the group">
            <${GroupPicker} channel=${channel} onDone=${() => setPhase("ready")} />
            <div class="actions">
              <button type="button" class="ghost" onClick=${() => setPhase("ready")}>Pick it later</button>
            </div>
          <//>`
        : null
    }
    ${
      phase === "ready"
        ? html`<div class="notice ok" role="status">
            <strong>${channel?.label || channel?.id} is set up</strong>
            <p>Test it from the Messaging page at any time.</p>
            <button type="button" class="small" onClick=${() => setPhase("form")}>Add another channel</button>
          </div>`
        : null
    }
    <${StepFooter} step="messaging" skippable=${existing.length === 0} />
  </div>`;
}

function PeopleStep() {
  return html`<div class="stack">
    <p>
      Add yourself as <strong>owner</strong>, and anyone else who should talk to Vespiary. Then press
      <em>Link code</em> and send <code>/link CODE</code> from the chat app to prove the chat account is yours.
    </p>
    <${PeoplePanel} compact=${true} />
    <${StepFooter} step="people" nextLabel="Finish" />
  </div>`;
}

function DoneStep() {
  return html`<div class="stack">
    <div class="notice ok">
      <strong>Vespiary is ready</strong>
      <p>
        The orchestrator picks up messages from chat and from the Requests page. Queue work yourself from the Queue
        page.
      </p>
    </div>
    <ul class="nav">
      <li><a href=${href("/")}>Overview</a></li>
      <li><a href=${href("/queue")}>Queue a job</a></li>
      <li><a href=${href("/security?tab=invites")}>Invite another passkey (phone, second laptop)</a></li>
      <li><a href=${href("/settings")}>Fine-tune settings</a></li>
    </ul>
    <p class="muted small">
      Everything here is also scriptable: <code>vespiary init --non-interactive …</code> sets up the same in one
      command, and every page has a matching <code>vespiary</code> subcommand.
    </p>
  </div>`;
}

/** @param {{ step?: string }} props */
export function SetupPage({ step }) {
  const current =
    STEPS.some((item) => item.id === step) && step !== "passkey" ? /** @type {string} */ (step) : "providers";
  const index = STEPS.findIndex((item) => item.id === current);
  const titles = /** @type {Record<string, string>} */ ({
    providers: "Choose your agents",
    accounts: "Add provider accounts",
    project: "Register a project",
    messaging: "Connect a chat channel",
    people: "Add people",
    done: "All set",
  });

  return html`<${PageHeader}
      title="Setup"
      description="A few steps to a working hive. You can come back here at any time."
    />
    <div class="wizard">
      <nav aria-label="Setup steps">
        <ol class="steps">
          ${STEPS.map((item, position) => {
            const done = position < index;
            const body = html`${item.label}${done ? html`<span class="sr-only"> (done)</span>` : null}`;
            return html`<li>
              ${
                item.id === "passkey"
                  ? html`<span data-done="true">${body}</span>`
                  : html`<a
                      href=${href(`/setup/${item.id}`)}
                      data-done=${done ? "true" : undefined}
                      aria-current=${item.id === current ? "step" : undefined}
                      >${body}</a
                    >`
              }
            </li>`;
          })}
        </ol>
      </nav>
      <${Card}
        title=${titles[current] ?? ""}
        actions=${html`<${Badge} plain=${true}>Step ${index + 1} of ${STEPS.length}<//>`}
      >
        ${current === "providers" ? html`<${AgentsStep} />` : null}
        ${current === "accounts" ? html`<${AccountsStep} />` : null}
        ${current === "project" ? html`<${ProjectStep} />` : null}
        ${current === "messaging" ? html`<${MessagingStep} />` : null}
        ${current === "people" ? html`<${PeopleStep} />` : null} ${current === "done" ? html`<${DoneStep} />` : null}
      <//>
    </div>`;
}
