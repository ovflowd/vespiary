import { useState } from 'preact/hooks';

import { BulkActionBar } from '../../components/bulk-action-bar.mjs';
import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { BulkConfirmation, confirmAction } from '../../components/dialog.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { RowAction } from '../../components/row-actions.mjs';
import { Toggletip } from '../../components/tooltip.mjs';
import { api } from '../../lib/api.mjs';
import { runBatch } from '../../lib/bulk.mjs';
import { useDraftValue } from '../../lib/draft-scope.mjs';
import { html } from '../../lib/html.mjs';
import { deniedReason, may } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';
import { bulkScope, siteOf } from './filters.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { BulkAction } from '../../components/bulk-action-bar.mjs' */
/** @import { BulkItem } from '../../components/bulk-confirmation.d.ts' */

/**
 * @param {{projectId?:string}} item - A finding
 * @returns {boolean} Whether the viewer may fix or dismiss it
 */
export const maySteer = item => may('steer', { id: item.projectId });

/** Match the open group partition in followup-groups.mjs across member changes.
 * @param {any} item - Full representative, including for compact groups
 * @returns {string} The draft identity shared by occurrences at the same
 * location
 */
function groupDraftKey(item) {
  const { location, class: category } = item.finding;
  return `group:${JSON.stringify([
    item.projectId,
    item.sourceDigest,
    item.privateContext,
    category,
    location.file,
    location.symbol || null,
    location.symbol ? null : location.line,
  ])}`;
}

/** @param {any[]} items - Findings to publish
 * @returns {string|null} Why they cannot become issues */
const exportDenied = items => {
  const unmanaged = items
    .map(item => deniedReason('manage', { id: item.projectId }))
    .find(Boolean);
  if (unmanaged) {
    return unmanaged;
  }
  if (
    bulkScope(
      items,
      items.map(item => item.id)
    ).exportable
  ) {
    return null;
  }
  return items.some(item => item.privateContext)
    ? 'Private findings cannot be published.'
    : 'Connect a GitHub or GitLab account to each project’s original repository in Git settings.';
};

/** One finding exports from its menu, several from a button.
 * @param {{items:any[],refresh:()=>void,bulk?:{enter?:()=>void,clear:()=>void,page:Markup,everything?:()=>Promise<void>},labelled?:boolean,name?:string,group?:any}} props - Open findings, whether the main action shows its name, and which finding the buttons name
 * @returns {Markup} Controls for fixing, exporting, or dismissing a finding
 */
export function FindingActions({
  items,
  refresh,
  bulk,
  labelled = false,
  name,
  group,
}) {
  const key = group ? groupDraftKey(group) : `finding:${items[0]?.id}`;
  const [reason, setReason] = useDraftValue(bulk ? 'bulk' : key, '');

  const [request, setRequest] = useState(/** @type {any[] | null} */ (null));
  const { queueable } = bulkScope(
    items,
    items.map(item => item.id)
  );
  /** @param {string} action - Visible text
   * @returns {string} The same with the finding it is about */
  const about = action => (name ? `${action} ${name}` : action);
  /** Dismiss with the reason, and forget it unless it changed meanwhile. */
  const dismiss = async () => {
    await perform('dismiss', items, reason, refresh);
    setReason(current => (current === reason ? '' : current));
  };
  if (bulk) {
    return html`<${SelectionToolbar}
      ...${{ items, refresh, bulk, dismiss, reason, setReason, queueable }}
    />`;
  }
  return html`<${RowAction}
      labelled=${labelled}
      label=${about('Fix with an agent')}
      title="Fix with an agent"
      icon="robot"
      opensDialog
      denied=${queueable ? null : 'Select up to 100 findings from one project.'}
      onClick=${() => setRequest(items)}
    />
    ${request && html`<${JobRequest} items=${request} close=${() => setRequest(null)} refresh=${refresh} />`}
    ${
      group &&
      may('manage', { id: group.projectId }) &&
      html`<${RowAction}
        icon="upload"
        title="Export as issue"
        label=${about('Export as issue')}
        opensDialog
        denied=${exportDenied(items)}
        onClick=${() => perform('export', items, '', refresh)}
      />`
    }
    <${DismissFinding}
      ...${{ items, label: about('Dismiss'), reason, setReason, dismiss }}
    />`;
}

/** @param {{items:any[],label:string,reason:string,setReason:(text:string)=>void,dismiss:()=>Promise<void>}} props - A finding or a grouped set
 * @returns {Markup} Dismissal controls for the affected findings
 */
function DismissFinding({ items, label, reason, setReason, dismiss }) {
  const [dismissing, ask] = useState(false);
  return items.length > 1
    ? html`<${RowAction}
          label=${label}
          icon="archive"
          opensDialog
          onClick=${() => ask(true)}
        />
        ${dismissing && html`<${DismissBulk} ...${{ items, reason, setReason, dismiss }} close=${() => ask(false)} />`}`
    : html`<${Toggletip}
        label=${label}
        icon=${html`<${Icon} name="archive" />`}
      >
        ${(/** @type {()=>void} */ close) => html`<${DismissPanel} ...${{ reason, setReason, dismiss, close }} />`}
      <//>`;
}

/** Leaving the panel with the keyboard closes it, so it never covers the rows
 * below while the focus is on one of them.
 * @param {{reason:string,setReason:(text:string)=>void,dismiss:()=>Promise<void>,close:()=>void}} props - Findings when there are several, the note and what closes the panel
 * @returns {Markup} The dismissal reason field and confirmation controls
 */
const DismissPanel = ({ reason, setReason, dismiss, close }) => {
  /** @param {FocusEvent} event - Focus moving on */
  const leave = event => {
    const panel = /** @type {HTMLElement} */ (event.currentTarget);
    const next = event.relatedTarget;
    const tip = panel.closest('.toggletip');
    if (
      tip &&
      next instanceof HTMLElement &&
      !panel.contains(next) &&
      next.getAttribute('aria-controls') !== tip?.id
    ) {
      close();
    }
  };
  return html`<div class="stack finding-dismiss" onFocusOut=${leave}>
    <${TextField}
      label="Reason (optional)"
      value=${reason}
      onInput=${(/** @type {string} */ text) => setReason(text.slice(0, 500))}
    />
    <${ActionButton} class="small" onClick=${dismiss}>Dismiss finding<//>
  </div>`;
};

/**
 * @param {{item:any,refresh?:()=>void}} props - Finding links, clipboard and, for an open one, its export
 * @returns {Markup} Secondary controls for the finding
 */
export const MoreActions = ({ item, refresh }) =>
  html`<${Toggletip}
    label=${`More actions for ${siteOf(item)}`}
    icon=${html`<${Icon} name="more" />`}
  >
    <div class="finding-menu">
      <a
        class="button small ghost"
        href=${href(`/followups/${encodeURIComponent(item.id)}`)}
        ><${Icon} name="followup" />Open follow-up</a
      >
      <${CopyButton}
        label="Copy finding"
        text=${[siteOf(item), item.finding.suggestion, item.finding.reproduction].filter(Boolean).join('\n\n')}
      />
      ${
        refresh &&
        may('manage', { id: item.projectId }) &&
        html`<${ActionButton}
          class="small ghost"
          opensDialog
          denied=${exportDenied([item])}
          onClick=${() => perform('export', [item], '', refresh)}
          ><${Icon} name="upload" />Export as issue<//
        >`
      }
    </div>
  <//>`;

/** @param {any} item - Finding and its source
 * @returns {BulkItem} Affected finding
 */
const reviewedFinding = item => ({
  title: item.site ?? siteOf(item),
  detail: item.finding?.suggestion ?? item.project,
});

/**
 * @param {{items:any[],reason:string,setReason:(text:string)=>void,dismiss:()=>Promise<void>,close:()=>void}} props - Reviewed findings and optional reason
 * @returns {Markup} Bulk dismissal confirmation
 */
function DismissBulk({ items, reason, setReason, dismiss, close }) {
  const submit = useSubmit(
    async () => {
      try {
        await dismiss();
      } catch (error) {
        // Refreshing can replace the group or selection that owns this dialog.
        toastError(error);
      }
    },
    { onSuccess: close }
  );
  return html`<${BulkConfirmation}
    title="Dismiss follow-ups?"
    description="These findings move out of the open follow-ups list."
    items=${items.map(reviewedFinding)}
    confirmLabel=${`Dismiss ${bulkQuantity(items.length, 'follow-up')}`}
    danger
    busy=${submit.busy}
    close=${close}
    submit=${submit.onSubmit}
  >
    <${TextField}
      label="Reason (optional)"
      value=${reason}
      onInput=${(/** @type {string} */ text) => setReason(text.slice(0, 500))}
    />
  <//>`;
}

/**
 * @param {{items:any[],close:()=>void,refresh:()=>void}} props - Selection captured when opening the job form
 * @returns {Markup} The confirmation form for requesting an agent fix
 */
function JobRequest({ items, close, refresh }) {
  const ids = items.map(item => item.id);
  const [note, setNote] = useDraftValue(
    `decision:${ids.toSorted().join(',')}`,
    ''
  );
  const invalid = note.trim().length > 2000;
  const submit = useSubmit(
    async () => {
      await api.post('/followups/job', { ids, ...(note && { note }) });
    },
    {
      /** Clear only the submitted draft, even if the row has unmounted.
       * @returns {void} No value
       */
      onSaved: () => setNote(current => (current === note ? '' : current)),
      /** Refresh the selection after the job is queued. */
      onSuccess: () => {
        close();
        refresh();
      },
    }
  );
  return html`<${BulkConfirmation}
    title="Fix with an agent?"
    description=${`One job in ${items[0].project} checks these findings, closes those already fixed and addresses the rest on one branch.`}
    items=${items.map(reviewedFinding)}
    confirmLabel="Queue job"
    busy=${submit.busy}
    disabled=${invalid || submit.busy}
    error=${submit.error}
    close=${close}
    submit=${(/** @type {SubmitEvent} */ event) => !invalid && submit.onSubmit(event)}
  >
    <div data-draft-retained>
      <${TextField}
        label="Your decision (optional)"
        hint="The agent gets this with the reports."
        multiline
        rows=${3}
        value=${note}
        onInput=${setNote}
        error=${invalid ? 'Use at most 2,000 characters.' : null}
      />
    </div>
  <//>`;
}

/** @param {'export'|'dismiss'} action - Apply only to the selection at confirmation time
 * @param {any[]} items - Selected rows
 * @param {string} reason - Dismissal note
 * @param {()=>void} refresh - Reload registry */
async function perform(action, items, reason, refresh) {
  const ids = items.map(item => item.id);
  if (action === 'export') {
    const confirmed = await confirmAction({
      title: 'Export as issue?',
      bulk: {
        description:
          'Each finding will be published as a separate issue in its repository.',
        items: items.map(reviewedFinding),
      },
      confirmLabel: `Export ${bulkQuantity(items.length, 'finding')}`,
    });
    if (!confirmed) {
      return;
    }
  }
  try {
    await runBatch(ids, async id => {
      if (action === 'export') {
        await api.post(`/followups/${encodeURIComponent(id)}/export`, {
          issue: true,
        });
      } else {
        await api.post(`/followups/${encodeURIComponent(id)}/dismiss`, {
          reason,
        });
      }
    });
  } finally {
    refresh();
  }
}

/** @param {any[]} items - Selected findings
 * @param {()=>void} refresh - Reloads them
 * @returns {BulkAction[]} The
 * export, for who manages a project */
const exporting = (items, refresh) =>
  may('manage')
    ? [
        {
          label: 'Export as issue',
          icon: 'upload',
          reason: exportDenied(items),
          run: perform.bind(null, 'export', items, '', refresh),
        },
      ]
    : [];

/** @param {{items:any[],refresh:()=>void,bulk:NonNullable<Parameters<typeof FindingActions>[0]['bulk']>,dismiss:()=>Promise<void>,reason:string,setReason:(text:string)=>void,queueable:boolean}} props - Open findings
 * @returns {Markup} Counted operations and their dialogs */
function SelectionToolbar({
  items,
  refresh,
  bulk,
  dismiss,
  reason,
  setReason,
  queueable,
}) {
  const [dismissing, ask] = useState(false);
  const [request, setRequest] = useState(/** @type {any[]|null} */ (null));
  return html`<${BulkActionBar}
      enter=${bulk.enter}
      clear=${bulk.clear}
      page=${bulk.page}
      count=${items.length}
      total=${items.length}
      more=${Boolean(bulk.everything)}
      selectAll=${bulk.everything}
      actions=${[
        {
          label: 'Fix with an agent',
          icon: 'robot',
          reason: queueable
            ? null
            : 'Select up to 100 findings from one project.',
          run: setRequest.bind(null, items),
        },
        ...exporting(items, refresh),
        { label: 'Dismiss', icon: 'archive', run: ask.bind(null, true) },
      ]}
    />
    ${request && html`<${JobRequest} items=${request} close=${() => setRequest(null)} refresh=${refresh} />`}
    ${dismissing && html`<${DismissBulk} ...${{ items, reason, setReason, dismiss }} close=${() => ask(false)} />`}`;
}
