import { api } from "../lib/api.js";
import { html } from "../lib/html.js";
import { toast } from "../lib/toast.js";
import { confirmAction } from "./dialog.js";
import { Icon } from "./icons.js";
import { ActionButton } from "./ui.js";

const MOVES = /** @type {const} */ ([
  ["top", "Move to top"],
  ["up", "Move up"],
  ["down", "Move down"],
  ["bottom", "Move to bottom"],
]);

/**
 * Queue controls for one job; which ones show depends on its state.
 * @param {{ job: any, reload: () => void }} props
 */
export function JobActions({ job, reload }) {
  const id = encodeURIComponent(job.id);
  /** @param {() => Promise<unknown>} fn @param {string} done */
  const act = (fn, done) => async () => {
    await fn();
    toast(done, "ok");
    reload();
  };
  const cancel = async () => {
    const ok = await confirmAction({
      title: `Cancel “${job.title}”?`,
      body: job.state === "running" ? "The running agent is stopped (SIGTERM, then SIGKILL after 10 s)." : null,
      confirmLabel: "Cancel job",
      danger: true,
    });
    if (!ok) return;
    await api.post(`/jobs/${id}/cancel`, {});
    toast("Job cancelled.", "ok");
    reload();
  };
  return html`<div class="row end">
    ${
      job.state === "queued"
        ? MOVES.map(
            ([to, label]) =>
              html`<${ActionButton}
                class="small icon ghost"
                label=${`${label}: ${job.title}`}
                onClick=${act(() => api.post(`/jobs/${id}/move`, { to }), `Moved ${to}.`)}
                ><${Icon} name=${to}
              /><//>`,
          )
        : null
    }
    ${
      job.state === "queued"
        ? html`<${ActionButton}
            class="small"
            label=${`Park ${job.title}`}
            onClick=${act(() => api.post(`/jobs/${id}/park`, {}), "Job parked.")}
            >Park<//
          >`
        : null
    }
    ${
      job.state === "parked"
        ? html`<${ActionButton}
            class="small"
            label=${`Resume ${job.title}`}
            onClick=${act(() => api.post(`/jobs/${id}/resume`, {}), "Job resumed.")}
            >Resume<//
          >`
        : null
    }
    ${
      ["failed", "parked", "cancelled"].includes(job.state)
        ? html`<${ActionButton}
            class="small"
            label=${`Retry ${job.title}`}
            onClick=${act(() => api.post(`/jobs/${id}/retry`, {}), "Job queued again.")}
            >Retry<//
          >`
        : null
    }
    ${
      ["queued", "leased", "running", "parked"].includes(job.state)
        ? html`<${ActionButton} class="small danger" label=${`Cancel ${job.title}`} onClick=${cancel}>Cancel<//>`
        : null
    }
  </div>`;
}
