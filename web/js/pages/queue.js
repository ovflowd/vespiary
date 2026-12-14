import { useState } from "preact/hooks";

import { confirmAction, Modal } from "../components/dialog.js";
import { EnqueueForm } from "../components/forms.js";
import { Icon } from "../components/icons.js";
import { JobActions } from "../components/job-actions.js";
import {
  ActionButton,
  Card,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
  StateBadge,
  Tabs,
  Time,
} from "../components/ui.js";
import { api } from "../lib/api.js";
import { plural } from "../lib/format.js";
import { useResource } from "../lib/hooks.js";
import { html } from "../lib/html.js";
import { href, location, setQuery } from "../lib/router.js";
import { toast, toastError } from "../lib/toast.js";

const HISTORY_STATES = ["succeeded", "failed", "cancelled"];

/**
 * Inline priority editor: commits on Enter or blur.
 * @param {{ job: any, onSaved: () => void }} props
 */
function PriorityInput({ job, onSaved }) {
  const [value, setValue] = useState(String(job.priority));
  const commit = async () => {
    const priority = Number(value);
    if (!Number.isInteger(priority) || priority === job.priority) {
      setValue(String(job.priority));
      return;
    }
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/priority`, { priority });
      toast(`Priority of “${job.title}” set to ${priority}.`, "ok");
      onSaved();
    } catch (error) {
      setValue(String(job.priority));
      toastError(error);
    }
  };
  return html`<input
    type="number"
    class="small"
    min="-1000"
    max="1000"
    value=${value}
    aria-label=${`Priority of ${job.title}`}
    onInput=${(/** @type {any} */ event) => setValue(event.currentTarget.value)}
    onBlur=${commit}
    onKeyDown=${(/** @type {KeyboardEvent} */ event) => {
      if (event.key === "Enter") /** @type {HTMLInputElement} */ (event.currentTarget).blur();
    }}
  />`;
}

export function QueuePage() {
  const query = location.value.query;
  const view = query.get("view") === "history" ? "history" : "active";
  const project = query.get("project") ?? "";
  const stateFilter = query.get("state") ?? "";
  const [enqueueOpen, setEnqueueOpen] = useState(false);

  const projects = useResource((signal) => api.get("/projects", { signal }), []);
  const projectList = /** @type {any[]} */ (/** @type {any} */ (projects.data)?.projects ?? []);
  const projectName = (/** @type {string} */ id) => projectList.find((item) => item.id === id)?.name ?? id;

  const jobs = useResource(
    (signal) => {
      const params = new URLSearchParams();
      if (project) params.set("project", project);
      if (view === "active") {
        if (stateFilter) params.set("state", stateFilter);
        return api.get(`/queue?${params}`, { signal });
      }
      for (const state of stateFilter ? [stateFilter] : HISTORY_STATES) params.append("state", state);
      params.set("limit", "200");
      return api.get(`/jobs?${params}`, { signal });
    },
    [view, project, stateFilter],
    { events: ["job.*", "queue.*"] },
  );
  const list = /** @type {any[]} */ (/** @type {any} */ (jobs.data)?.jobs ?? []);

  const clearState = stateFilter === "parked" ? "parked" : "queued";
  const clearable = view === "active" ? list.filter((job) => job.state === clearState).length : 0;
  const clear = async () => {
    const ok = await confirmAction({
      title: project ? `Clear the queue of ${project}?` : "Clear the whole queue?",
      body: `${plural(clearable, `${clearState} job`)} will be cancelled. Running jobs keep running.`,
      confirmLabel: "Clear queue",
      danger: true,
      typed: "clear",
    });
    if (!ok) return;
    /** @type {any} */
    const result = await api.post("/queue/clear", { state: clearState, ...(project ? { project } : {}) });
    toast(`Cancelled ${plural(result?.cancelled ?? 0, "job")}.`, "ok");
    void jobs.reload();
  };

  const states = view === "active" ? ["", "queued", "leased", "running", "parked"] : ["", ...HISTORY_STATES];

  return html`<${PageHeader} title="Queue" description="Jobs for the swarm, in the order they will run.">
      <${ActionButton} class="danger" onClick=${clear} disabled=${clearable === 0}>
        ${clearState === "parked" ? "Clear parked" : "Clear queue"}
      <//>
      <button type="button" class="primary" onClick=${() => setEnqueueOpen(true)} disabled=${projectList.length === 0}>
        <${Icon} name="plus" />Queue job
      </button>
    <//>
    <${Tabs}
      label="Queue views"
      value=${view}
      onChange=${(/** @type {string} */ next) => setQuery({ view: next === "active" ? null : next, state: null })}
      tabs=${[
        { id: "active", label: "Active" },
        { id: "history", label: "History" },
      ]}
    />
    <div class="row" role="group" aria-label="Filters">
      <label class="row small">
        Project
        <select
          value=${project}
          onChange=${(/** @type {any} */ event) => setQuery({ project: event.currentTarget.value })}
        >
          <option value="">All projects</option>
          ${projectList.map((item) => html`<option value=${item.name}>${item.name}</option>`)}
        </select>
      </label>
      <label class="row small">
        State
        <select
          value=${stateFilter}
          onChange=${(/** @type {any} */ event) => setQuery({ state: event.currentTarget.value })}
        >
          ${states.map((state) => html`<option value=${state}>${state || "Any"}</option>`)}
        </select>
      </label>
    </div>
    <div role="tabpanel" id=${`panel-${view}`} aria-labelledby=${`tab-${view}`}>
      <${ErrorNotice} error=${jobs.error} retry=${jobs.reload} />
      ${
        jobs.loading
          ? html`<${Loading} />`
          : list.length === 0
            ? html`<${Card}
                ><${Empty} title=${view === "active" ? "The queue is empty" : "No finished jobs yet"}>
                  ${view === "active" ? html`<p>The orchestrator queues work here; you can too.</p>` : null}
                <//><//
              >`
            : html`<div class="card flush table-wrap">
                <table>
                  <caption class="sr-only">
                    ${view === "active" ? "Active jobs" : "Finished jobs"}
                  </caption>
                  <thead>
                    <tr>
                      ${view === "active" ? html`<th scope="col" class="num">#</th>` : null}
                      <th scope="col">Job</th>
                      <th scope="col">Project</th>
                      <th scope="col">State</th>
                      <th scope="col">Priority</th>
                      <th scope="col">Agent</th>
                      <th scope="col">${view === "active" ? "Created" : "Finished"}</th>
                      <th scope="col"><span class="sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    ${list.map(
                      (job) =>
                        html`<tr>
                          ${view === "active" ? html`<td class="num">${job.position ?? ""}</td>` : null}
                          <td>
                            <a href=${href(`/jobs/${job.id}`)}>${job.title}</a>
                            ${job.kind === "review" ? html` <span class="badge plain info">review</span>` : null}
                            ${job.attempts > 0 ? html`<div class="muted small">attempt ${job.attempts + 1} of ${job.maxAttempts}</div>` : null}
                          </td>
                          <td>${projectName(job.projectId)}</td>
                          <td><${StateBadge} state=${job.state} /></td>
                          <td>
                            ${
                              job.state === "queued" || job.state === "parked"
                                ? html`<${PriorityInput} job=${job} onSaved=${jobs.reload} />`
                                : job.priority
                            }
                          </td>
                          <td class="small">
                            ${job.provider}${job.model ? html`<div class="muted">${job.model}</div>` : null}
                          </td>
                          <td class="small"><${Time} at=${view === "active" ? job.createdAt : job.finishedAt} /></td>
                          <td class="actions-cell"><${JobActions} job=${job} reload=${jobs.reload} /></td>
                        </tr>`,
                    )}
                  </tbody>
                </table>
              </div>`
      }
    </div>
    <${Modal} open=${enqueueOpen} title="Queue a job" onClose=${() => setEnqueueOpen(false)} wide=${true}>
      ${
        enqueueOpen
          ? html`<${EnqueueForm}
              projects=${projectList}
              onDone=${() => {
                setEnqueueOpen(false);
                void jobs.reload();
              }}
              onCancel=${() => setEnqueueOpen(false)}
            />`
          : null
      }
    <//>`;
}
