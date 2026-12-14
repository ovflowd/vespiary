import { useState } from "preact/hooks";

import { api, ApiError, fieldErrors } from "../lib/api.js";
import { AUTH_KIND_LABELS, PERSON_ROLES, PLATFORMS, PROVIDERS } from "../lib/constants.js";
import { numberInput } from "../lib/format.js";
import { html } from "../lib/html.js";
import { toast } from "../lib/toast.js";
import { CheckField, ChipsField, SelectField, TextField } from "./ui.js";

/**
 * Submit handling shared by the forms: busy state, inline field errors from E_INVALID, a general error otherwise.
 * @param {() => Promise<void>} action
 */
function useSubmit(action) {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState(/** @type {Record<string, string>} */ ({}));
  const [error, setError] = useState(/** @type {string | null} */ (null));
  /** @param {SubmitEvent} event */
  const onSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    setError(null);
    try {
      await action();
    } catch (caught) {
      const fields = caught instanceof ApiError ? fieldErrors(caught.details) : {};
      setErrors(fields);
      setError(/** @type {Error} */ (caught).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, errors, error, onSubmit };
}

/**
 * @param {{ busy: boolean, label: string, onCancel?: () => void, error: string | null }} props
 */
function FormFooter({ busy, label, onCancel, error }) {
  return html`${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      ${onCancel ? html`<button type="button" onClick=${onCancel}>Cancel</button>` : null}
      <button type="submit" class="primary" disabled=${busy} aria-busy=${busy ? "true" : undefined}>
        ${busy ? html`<span class="spinner" aria-hidden="true"></span>` : null}${label}
      </button>
    </div>`;
}

/**
 * Adds a provider account (API key, OAuth token or CLI login). POST /accounts.
 * @param {{ onDone: (account: any) => void, onCancel?: () => void, provider?: string }} props
 */
export function AccountForm({ onDone, onCancel, provider: initialProvider = "claude" }) {
  const [provider, setProvider] = useState(initialProvider);
  const info = PROVIDERS.find((item) => item.id === provider) ?? PROVIDERS[0];
  const kinds = Object.keys(info?.auth ?? {});
  const [authKind, setAuthKind] = useState(kinds[0] ?? "api_key");
  const kind = kinds.includes(authKind) ? authKind : (kinds[0] ?? "api_key");
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [weight, setWeight] = useState("1");

  const form = useSubmit(async () => {
    const account = await api.post("/accounts", {
      provider,
      label: label.trim() || `${info?.label ?? provider} ${AUTH_KIND_LABELS[kind]}`,
      authKind: kind,
      secret: kind === "cli_login" ? null : secret,
      weight: numberInput(weight, 1),
    });
    toast("Account added.", "ok");
    setSecret("");
    onDone(account);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${provider}
        onChange=${setProvider}
        options=${PROVIDERS.map((item) => ({ value: item.id, label: item.label }))}
      />
      <${SelectField}
        label="Credential"
        value=${kind}
        onChange=${setAuthKind}
        options=${kinds.map((item) => ({ value: item, label: AUTH_KIND_LABELS[item] ?? item }))}
        error=${form.errors.authKind}
      />
    </div>
    <p class="hint muted small">${info?.auth[/** @type {'api_key'} */ (kind)]}</p>
    <div class="form-grid">
      <${TextField}
        label="Label"
        value=${label}
        onInput=${setLabel}
        placeholder="e.g. team key"
        error=${form.errors.label}
      />
      <${TextField}
        label="Weight"
        type="number"
        min=${1}
        max=${1000}
        value=${weight}
        onInput=${setWeight}
        hint="Accounts with a higher weight are picked more often."
        error=${form.errors.weight}
      />
    </div>
    ${
      kind === "cli_login"
        ? null
        : html`<${TextField}
            label=${kind === "api_key" ? "API key" : "OAuth token"}
            type="password"
            value=${secret}
            onInput=${setSecret}
            required=${true}
            autocomplete="new-password"
            mono=${true}
            hint="Stored encrypted with the master key; it is never shown again."
            error=${form.errors.secret}
          />`
    }
    <${FormFooter} busy=${form.busy} label="Add account" onCancel=${onCancel} error=${form.error} />
  </form>`;
}

/**
 * Registers a project (git URL or local folder). POST /projects.
 * @param {{ onDone: (project: any) => void, onCancel?: () => void }} props
 */
export function ProjectForm({ onDone, onCancel }) {
  const [name, setName] = useState("");
  const [sourceKind, setSourceKind] = useState("git");
  const [source, setSource] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("");
  const [setupCommand, setSetupCommand] = useState("");
  const [pushBranches, setPushBranches] = useState(false);
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));

  const form = useSubmit(async () => {
    const project = await api.post("/projects", {
      name: name.trim(),
      sourceKind,
      source: source.trim(),
      defaultBranch: defaultBranch.trim() || null,
      setupCommand: setupCommand.trim() || null,
      pushBranches,
      labels,
    });
    toast(`Project ${name.trim()} added.`, "ok");
    onDone(project);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <div class="form-grid">
      <${TextField}
        label="Name"
        value=${name}
        onInput=${(/** @type {string} */ value) => setName(value.toLowerCase())}
        required=${true}
        placeholder="my-app"
        hint="Lower-case letters, digits, . - and _."
        error=${form.errors.name}
      />
      <${SelectField}
        label="Source"
        value=${sourceKind}
        onChange=${setSourceKind}
        options=${[
          { value: "git", label: "Git repository (cloned on each node)" },
          { value: "path", label: "Local folder on the node" },
        ]}
      />
    </div>
    <${TextField}
      label=${sourceKind === "git" ? "Repository URL" : "Absolute path"}
      value=${source}
      onInput=${setSource}
      required=${true}
      mono=${true}
      placeholder=${sourceKind === "git" ? "git@github.com:org/repo.git or https://…" : "/srv/projects/my-app"}
      hint=${
        sourceKind === "git"
          ? "SSH or HTTPS. Private repositories need a deploy key or credential helper on every node."
          : "Jobs get their own git worktree when the folder is a git repository; otherwise only read-only jobs run."
      }
      error=${form.errors.source}
    />
    <div class="form-grid">
      <${TextField}
        label="Default branch"
        value=${defaultBranch}
        onInput=${setDefaultBranch}
        placeholder="main"
        hint="Leave empty to use the repository's default."
        error=${form.errors.defaultBranch}
      />
      <${TextField}
        label="Setup command"
        value=${setupCommand}
        onInput=${setSetupCommand}
        placeholder="npm ci"
        mono=${true}
        hint="Runs in each new worktree before the agent starts."
        error=${form.errors.setupCommand}
      />
    </div>
    <${ChipsField}
      label="Labels"
      values=${labels}
      onChange=${setLabels}
      placeholder="gpu, large"
      hint="Jobs only run on nodes whose labels match."
    />
    <${CheckField}
      label="Push job branches to the remote"
      checked=${pushBranches}
      onChange=${setPushBranches}
      hint="Needed in a cluster so work done on one node is visible to the others."
    />
    <${FormFooter} busy=${form.busy} label="Add project" onCancel=${onCancel} error=${form.error} />
  </form>`;
}

/**
 * Creates a person or edits one. POST /people, PATCH /people/:id.
 * @param {{ person?: any, onDone: (person: any) => void, onCancel?: () => void }} props
 */
export function PersonForm({ person, onDone, onCancel }) {
  const [name, setName] = useState(person?.name ?? "");
  const [roles, setRoles] = useState(/** @type {string[]} */ (person?.roles ?? ["member"]));
  const [preferDm, setPreferDm] = useState(Boolean(person?.preferDm));
  const [identities, setIdentities] = useState(
    /** @type {Record<string, string[]>} */ (structuredClone(person?.identities ?? {})),
  );

  const form = useSubmit(async () => {
    const body = { name: name.trim(), roles, preferDm, identities };
    const request = person ? api.patch(`/people/${encodeURIComponent(person.id)}`, body) : api.post("/people", body);
    const saved = await request;
    toast(person ? "Saved." : `${name.trim()} added.`, "ok");
    onDone(saved);
  });

  /** @param {string} role @param {boolean} on */
  const toggleRole = (role, on) =>
    setRoles(on ? [...new Set([...roles, role])] : roles.filter((item) => item !== role));

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField} label="Name" value=${name} onInput=${setName} required=${true} error=${form.errors.name} />
    <fieldset>
      <legend>Roles</legend>
      ${PERSON_ROLES.map(
        (role) =>
          html`<${CheckField}
            label=${role}
            checked=${roles.includes(role)}
            onChange=${(/** @type {boolean} */ on) => toggleRole(role, on)}
            hint=${
              {
                owner: "Full control from chat; their messages reach the orchestrator immediately.",
                approver: "May approve or deny risky actions.",
                member: "May ask questions and give information.",
                observer: "Receives progress, cannot command.",
              }[role]
            }
          />`,
      )}
      ${form.errors.roles ? html`<span class="error">${form.errors.roles}</span>` : null}
    </fieldset>
    <fieldset>
      <legend>Chat identities</legend>
      <p class="muted small">
        The platform user id of this person. Easier: save, then send them a link code and they reply
        <code>/link CODE</code> from the chat app.
      </p>
      ${PLATFORMS.map(
        (platform) =>
          html`<${ChipsField}
            label=${platform.label}
            values=${identities[platform.id] ?? []}
            onChange=${(/** @type {string[]} */ values) => setIdentities({ ...identities, [platform.id]: values })}
            placeholder=${{ whatsapp: "4915112345678", telegram: "123456789", discord: "80351110224678912", slack: "U0123ABCD" }[platform.id]}
          />`,
      )}
    </fieldset>
    <${CheckField}
      label="Prefer direct messages"
      checked=${preferDm}
      onChange=${setPreferDm}
      hint="Questions for this person go to a DM, with an informational copy in the group."
    />
    <${FormFooter} busy=${form.busy} label=${person ? "Save" : "Add person"} onCancel=${onCancel} error=${form.error} />
  </form>`;
}

/**
 * The title `vespiary queue add` derives when none is given: the prompt's first line.
 * @param {string} prompt
 */
const titleFromPrompt = (prompt) => (prompt.trim().split("\n")[0] ?? "").slice(0, 120);

/**
 * Queues a job for the swarm. POST /queue.
 * @param {{ projects: any[], onDone: (job: any) => void, onCancel?: () => void }} props
 */
export function EnqueueForm({ projects, onDone, onCancel }) {
  const [project, setProject] = useState(projects[0]?.name ?? "");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [mode, setMode] = useState("");
  const [priority, setPriority] = useState("0");
  const [baseRef, setBaseRef] = useState("");
  const [labels, setLabels] = useState(/** @type {string[]} */ ([]));

  const form = useSubmit(async () => {
    const job = await api.post("/queue", {
      project,
      title: title.trim() || titleFromPrompt(prompt),
      prompt,
      priority: numberInput(priority, 0),
      labels,
      ...(provider ? { provider } : {}),
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(mode ? { mode } : {}),
      ...(baseRef.trim() ? { baseRef: baseRef.trim() } : {}),
    });
    toast("Job queued.", "ok");
    onDone(job);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <div class="form-grid">
      <${SelectField}
        label="Project"
        value=${project}
        onChange=${setProject}
        required=${true}
        options=${projects.map((item) => ({ value: item.name, label: item.name }))}
        error=${form.errors.project}
      />
      <${TextField}
        label="Title (optional)"
        value=${title}
        onInput=${setTitle}
        hint="Defaults to the first line of the prompt."
        error=${form.errors.title}
      />
    </div>
    <${TextField}
      label="Prompt"
      multiline=${true}
      rows=${8}
      value=${prompt}
      onInput=${setPrompt}
      required=${true}
      hint=${"What the worker agent should do. It runs in its own worktree on branch vespiary/<job id>."}
      error=${form.errors.prompt}
    />
    <div class="form-grid">
      <${SelectField}
        label="Provider"
        value=${provider}
        onChange=${setProvider}
        options=${[{ value: "", label: "Swarm default" }, ...PROVIDERS.map((item) => ({ value: item.id, label: item.label }))]}
      />
      <${TextField}
        label="Model"
        value=${model}
        onInput=${setModel}
        placeholder="provider default"
        error=${form.errors.model}
      />
      <${SelectField}
        label="Mode"
        value=${mode}
        onChange=${setMode}
        options=${[
          { value: "", label: "Swarm default" },
          { value: "rw", label: "Read-write" },
          { value: "ro", label: "Read-only" },
        ]}
      />
      <${TextField}
        label="Priority"
        type="number"
        min=${-1000}
        max=${1000}
        value=${priority}
        onInput=${setPriority}
        hint="Higher runs first (-1000 to 1000)."
        error=${form.errors.priority}
      />
      <${TextField}
        label="Base ref"
        value=${baseRef}
        onInput=${setBaseRef}
        placeholder="default branch"
        error=${form.errors.baseRef}
      />
    </div>
    <${ChipsField}
      label="Labels"
      values=${labels}
      onChange=${setLabels}
      hint="Only nodes with these labels pick it up."
    />
    <${FormFooter} busy=${form.busy} label="Queue job" onCancel=${onCancel} error=${form.error} />
  </form>`;
}
