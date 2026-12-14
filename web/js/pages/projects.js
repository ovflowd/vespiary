import { useState } from "preact/hooks";

import { confirmAction, Modal } from "../components/dialog.js";
import { ProjectForm } from "../components/forms.js";
import { Icon } from "../components/icons.js";
import {
  ActionButton,
  Badge,
  Card,
  CheckField,
  ChipsField,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  TextField,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href } from "../lib/router.js";
import { toast } from "../lib/toast.js";

/**
 * @param {{ project: any, onDone: () => void, onCancel: () => void }} props
 */
function EditProject({ project, onDone, onCancel }) {
  const [source, setSource] = useState(project.source);
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch ?? "");
  const [setupCommand, setSetupCommand] = useState(project.setupCommand ?? "");
  const [pushBranches, setPushBranches] = useState(project.pushBranches);
  const [labels, setLabels] = useState(/** @type {string[]} */ (project.labels));
  const [error, setError] = useState(/** @type {string | null} */ (null));

  /** @param {SubmitEvent} event */
  const submit = async (event) => {
    event.preventDefault();
    setError(null);
    try {
      await api.patch(`/projects/${encodeURIComponent(project.id)}`, {
        source: source.trim(),
        defaultBranch: defaultBranch.trim() || null,
        setupCommand: setupCommand.trim() || null,
        pushBranches,
        labels,
      });
      toast("Project saved.", "ok");
      onDone();
    } catch (caught) {
      setError(/** @type {Error} */ (caught).message);
    }
  };

  return html`<form class="form" onSubmit=${submit}>
    <${TextField}
      label=${project.sourceKind === "git" ? "Repository URL" : "Path"}
      value=${source}
      onInput=${setSource}
      mono=${true}
    />
    <div class="form-grid">
      <${TextField}
        label="Default branch"
        value=${defaultBranch}
        onInput=${setDefaultBranch}
        placeholder="repository default"
      />
      <${TextField} label="Setup command" value=${setupCommand} onInput=${setSetupCommand} mono=${true} />
    </div>
    <${ChipsField} label="Labels" values=${labels} onChange=${setLabels} />
    <${CheckField} label="Push job branches to the remote" checked=${pushBranches} onChange=${setPushBranches} />
    ${error ? html`<div class="notice danger" role="alert"><p>${error}</p></div>` : null}
    <div class="actions">
      <button type="button" onClick=${onCancel}>Cancel</button>
      <button type="submit" class="primary">Save</button>
    </div>
  </form>`;
}

export function ProjectsPage() {
  const projects = useResource((signal) => api.get("/projects", { signal }), []);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(/** @type {any} */ (null));
  const list = /** @type {any[]} */ (/** @type {any} */ (projects.data)?.projects ?? []);

  /** @param {any} project */
  const remove = async (project) => {
    const ok = await confirmAction({
      title: `Remove ${project.name}?`,
      body: "Vespiary forgets the project and its clone. Jobs still running for it must finish or be cancelled first.",
      confirmLabel: "Remove project",
      danger: true,
      typed: project.name,
    });
    if (!ok) return;
    await api.del(`/projects/${encodeURIComponent(project.id)}`);
    toast(`${project.name} removed.`, "ok");
    await projects.reload();
  };

  return html`<${PageHeader} title="Projects" description="Repositories and folders the swarm works in.">
      <button type="button" class="primary" onClick=${() => setAdding(true)}><${Icon} name="plus" />Add project</button>
    <//>
    <${ErrorNotice} error=${projects.error} retry=${projects.reload} />
    ${
      projects.loading
        ? html`<${Loading} />`
        : list.length === 0
          ? html`<${Card}
              ><${Empty} title="No projects yet">Add a git repository or a local folder to start queueing work.<//><//
            >`
          : html`<div class="card flush table-wrap">
              <table>
                <caption class="sr-only">
                  Projects
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Source</th>
                    <th scope="col">Branch</th>
                    <th scope="col">Options</th>
                    <th scope="col">Added</th>
                    <th scope="col"><span class="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  ${list.map(
                    (project) =>
                      html`<tr>
                        <th scope="row">
                          <a href=${href(`/queue?project=${encodeURIComponent(project.name)}`)}>${project.name}</a>
                        </th>
                        <td class="small">
                          <code>${project.source}</code>
                          <div class="muted">${project.sourceKind === "git" ? "git" : "local folder"}</div>
                        </td>
                        <td>${project.defaultBranch ?? html`<span class="muted">default</span>`}</td>
                        <td class="row">
                          ${project.pushBranches ? html`<${Badge} tone="info" plain=${true}>pushes branches<//>` : null}
                          ${project.setupCommand ? html`<${Badge} plain=${true} title=${project.setupCommand}>setup command<//>` : null}
                          ${project.labels.map((/** @type {string} */ label) => html`<${Badge} plain=${true}>${label}<//>`)}
                        </td>
                        <td class="small"><${Time} at=${project.createdAt} /></td>
                        <td class="actions-cell">
                          <button
                            type="button"
                            class="small"
                            onClick=${() => setEditing(project)}
                            aria-label=${`Edit ${project.name}`}
                          >
                            Edit
                          </button>
                          <${ActionButton}
                            class="small danger"
                            label=${`Remove ${project.name}`}
                            onClick=${() => remove(project)}
                            ><${Icon} name="trash"
                          /><//>
                        </td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>`
    }
    <${Modal} open=${adding} title="Add a project" onClose=${() => setAdding(false)} wide=${true}>
      ${
        adding
          ? html`<${ProjectForm}
              onDone=${() => {
                setAdding(false);
                void projects.reload();
              }}
              onCancel=${() => setAdding(false)}
            />`
          : null
      }
    <//>
    <${Modal}
      open=${Boolean(editing)}
      title=${`Edit ${editing?.name ?? ""}`}
      onClose=${() => setEditing(null)}
      wide=${true}
    >
      ${
        editing
          ? html`<${EditProject}
              project=${editing}
              onDone=${() => {
                setEditing(null);
                void projects.reload();
              }}
              onCancel=${() => setEditing(null)}
            />`
          : null
      }
    <//>`;
}
