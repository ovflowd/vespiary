import { createContext } from 'preact';
import { useContext, useState } from 'preact/hooks';

import { BulkTargets } from '../../components/bulk-confirmation.mjs';
import {
  BulkConfirmation,
  Modal,
  CancelButton,
} from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { LoadingStatus } from '../../components/skeleton.mjs';
import { api } from '../../lib/api.mjs';
import { DraftScope, useDraftSlot } from '../../lib/draft-scope.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { siteOf } from './filters.mjs';

/** @import {Markup,Resource} from '../../types.d.ts' */
/** @import {BulkItem,BulkReview} from '../../components/bulk-confirmation.d.ts' */

/** @param {any} item - Finding and its source
 * @returns {BulkItem} Affected finding
 */
export const reviewedFinding = item => ({
  title: item.site ?? siteOf(item),
  detail: item.finding?.suggestion ?? item.project,
});

/** @typedef {{ids:string[],jobId?:string,error?:string,unknown?:true}} JobResult */

/** @typedef {{edits:Map<string,string>,retained:Map<string,string>}} DecisionDrafts */

/** @typedef {{items:any[],refresh:()=>void}} Request */
const jobRequests = createContext(
  /** @type {(request:Request)=>void} */ (() => {})
);

/** Keep the dialog alongside the list so changing its rows cannot close it.
 * @param {{children:Markup}} props - Follow-up controls that can open a fix
 * @returns {Markup} The controls and their shared dialog */
export function JobRequestHost({ children }) {
  const [request, setRequest] = useState(/** @type {Request|null} */ (null));
  return html`<${DraftScope} name="followupDismissals"
    ><${jobRequests.Provider} value=${setRequest}>
      ${children}
      ${request && html`<${JobRequest} ...${request} close=${() => setRequest(null)} />`}
    <//><//
  >`;
}

/** @returns {(request:Request)=>void} Opens the shared fix dialog */
export const useJobRequest = () => useContext(jobRequests);

/** @param {string[]} ids - Selected findings
 * @returns {string} Key for their decision draft */
const decisionKey = ids => ids.toSorted().join(',');

/** @param {any[]} items - Reviewed findings
 * @param {JobResult[]} groups - Planned or completed jobs
 * @returns {BulkItem[]} Findings listed under their job */
function jobRows(items, groups) {
  const selected = new Map(items.map(item => [item.id, item]));
  return groups.map(({ ids, error, jobId, unknown }, index) => {
    const findings = ids.map(id => selected.get(id));
    let status = jobId ? ' · Queued' : '';
    if (unknown) {
      status = ' · Outcome unknown';
    } else if (error) {
      status = ' · Not queued';
    }
    return {
      title: `Job ${index + 1} · ${findings[0].project}${status}`,
      detail: html`${findings.map(item => html`<div>${reviewedFinding(item).title}</div>`)}
      ${error && html`<div class="error">${error}</div>`}`,
    };
  });
}

/** Retain the submitted note per finding and keep unsubmitted selection edits.
 * @param {string[]} ids - Selected findings
 * @returns {{note:string,setNote:(text:string)=>void,saved:(groups?:JobResult[])=>void}} The draft and its submission handler */
function useDecision(ids) {
  const drafts = useDraftSlot(
    'decisions',
    () =>
      /** @type {DecisionDrafts} */ ({ edits: new Map(), retained: new Map() })
  );
  const key = decisionKey(ids);
  const { edits, retained } = drafts.value;
  const edit = edits.get(key);
  const first = retained.get(ids[0]);
  // Prefill only when every finding retained the same submitted note.
  const note =
    edit ??
    (ids.every(id => retained.get(id) === first) ? first : undefined) ??
    '';
  /** @param {string} text - Edited decision */
  const setNote = text => {
    // An explicitly cleared note also takes precedence over a batch note.
    const current = drafts.peek();
    drafts.value = {
      ...current,
      edits: new Map(current.edits).set(key, text),
    };
  };
  /** @param {JobResult[]} [groups] - Batch outcomes once the request completes */
  const saved = groups => {
    const current = drafts.peek();
    const nextEdits = new Map(current.edits);
    const nextRetained = new Map(current.retained);
    if (nextEdits.get(key) === edit) {
      nextEdits.delete(key);
    }
    for (const id of ids) {
      nextRetained.delete(id);
    }
    for (const group of groups ?? []) {
      if (!group.jobId) {
        for (const id of group.ids) {
          nextRetained.set(id, note);
        }
      }
    }
    drafts.value = { edits: nextEdits, retained: nextRetained };
  };
  return { note, setNote, saved };
}

/**
 * @param {{items:any[],close:()=>void,refresh:()=>void}} props - Selection captured when opening the job form
 * @returns {Markup} The confirmation form for requesting an agent fix
 */
function JobRequest({ items, close, refresh }) {
  const ids = items.map(item => item.id);
  const { note, setNote, saved } = useDecision(ids);
  const [results, setResults] = useState(
    /** @type {JobResult[]|null} */ (null)
  );
  const { preview, groups } = usePreview(ids);
  const multiple = groups && groups.length > 1;
  const invalid = note.trim().length > 2000;
  const submit = useSubmit(
    async () => {
      const result = await api.post('/followups/job', {
        ids,
        ...(ids.length > 1 && { expected: groups }),
        ...(note && { note }),
      });
      const outcomes = /** @type {{groups?:JobResult[]}|undefined} */ (result);
      saved(outcomes?.groups);
      return outcomes;
    },
    {
      /** @param {{groups?:JobResult[]}|undefined} result - Queue outcomes */
      onSuccess: result => {
        if (result?.groups?.some(group => !group.jobId)) {
          setResults(result.groups);
          return;
        }
        const count = result?.groups?.length;
        toast(count ? `${count} jobs queued.` : 'Job queued.', 'ok');
        close();
        refresh();
      },
    }
  );
  if (results) {
    return html`<${JobResults} ...${{ items, results, close, refresh }} />`;
  }
  return html`<${BulkConfirmation}
    title="Fix with an agent?"
    ...${review(items, groups)}
    busy=${submit.busy}
    disabled=${!groups || invalid || submit.busy}
    error=${preview.error?.message ?? submit.error}
    close=${close}
    submit=${(/** @type {SubmitEvent} */ event) => groups && !invalid && submit.onSubmit(event)}
  >
    ${!groups && preview.loading && html`<${LoadingStatus} label="Checking which findings go together" />`}
    <div data-draft-retained>
      <${TextField}
        label="Your decision (optional)"
        hint=${multiple ? 'Every job gets this note.' : 'The agent gets this with the reports.'}
        multiline
        rows=${3}
        value=${note}
        onInput=${setNote}
        error=${invalid ? 'Use at most 2,000 characters.' : null}
      />
    </div>
  <//>`;
}

/** @param {{items:any[],results:JobResult[],close:()=>void,refresh:()=>void}} props - Completed submission
 * @returns {Markup} Outcome until the reader closes it */
function JobResults({ items, results, close, refresh }) {
  const queued = results.filter(group => group.jobId).length;
  /** Keep the selection mounted until the results have been read. */
  const done = () => {
    close();
    refresh();
  };
  return html`<${Modal}
    open
    focusTitle
    class="bulk-confirmation"
    title=${`${queued} of ${results.length} jobs queued`}
    onClose=${done}
  >
    <${BulkTargets} heading="Jobs" items=${jobRows(items, results)} />
    <${CancelButton} onCancel=${done}>Done<//>
  <//>`;
}

/** @param {any[]} items - Selected findings
 * @param {string[][]|undefined} groups - Preview while available
 * @returns {BulkReview & {confirmLabel:string}} Confirmation copy and targets */
function review(items, groups) {
  if (groups && groups.length > 1) {
    return {
      description: `These findings need ${groups.length} jobs. Each agent checks its findings and fixes what’s still open.`,
      heading: 'Jobs',
      items: jobRows(
        items,
        groups.map(ids => ({ ids }))
      ),
      confirmLabel: `Queue ${groups.length} jobs`,
    };
  }
  return {
    description: groups
      ? `One job in ${items[0].project} checks these findings, closes those already fixed and addresses the rest on one branch.`
      : 'Review the findings before queueing work.',
    items: items.map(reviewedFinding),
    confirmLabel: 'Queue job',
  };
}

/** @param {string[]} ids - Selection fixed when the dialog opened
 * @returns {{preview:Resource<string[][]>,groups?:string[][]}} Planned jobs */
function usePreview(ids) {
  const preview = useResource(
    signal =>
      ids.length > 1
        ? api.post('/followups/job', { ids, preview: true }, { signal })
        : Promise.resolve([ids]),
    []
  );
  /** @type {string[][]|undefined} */
  const groups = ids.length === 1 ? [ids] : preview.data;
  return { preview, groups };
}
