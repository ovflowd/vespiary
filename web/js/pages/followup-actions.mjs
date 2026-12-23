import { useState } from 'preact/hooks';

import { ActionButton, CopyButton } from '../components/buttons.mjs';
import { DialogActions, Modal, confirmAction } from '../components/dialog.mjs';
import { TextField } from '../components/fields.mjs';
import { Icon } from '../components/icons.mjs';
import { RowAction } from '../components/row-actions.mjs';
import { Toggletip } from '../components/tooltip.mjs';
import { api } from '../lib/api.mjs';
import { useDraftValue } from '../lib/draft-scope.mjs';
import { useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { bulkScope } from './followup-filters.mjs';

/** Match the open group partition in followup-groups.mjs across member changes.
 * @param {any} item - Full representative, including for compact groups */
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

/** @param {{items:any[],refresh:()=>void,bulk?:boolean,labelled?:boolean,group?:any}} props - Open findings, and whether the main action shows its name */
export function FindingActions({
  items,
  refresh,
  bulk = false,
  labelled = bulk,
  group,
}) {
  const key = group ? groupDraftKey(group) : `finding:${items[0].id}`;
  const [reason, setReason] = useDraftValue(bulk ? 'bulk' : key, '');
  const [request, setRequest] = useState(/** @type {any[] | null} */ (null));
  const ids = items.map(item => item.id);
  const { queueable, exportable } = bulkScope(items, ids);
  const exportHint = items.some(item => item.privateContext)
    ? 'Private findings cannot be published.'
    : 'Connect a GitHub or GitLab account to each project’s original repository in Git settings.';
  /** @param {'export'|'dismiss'} action - Selected operation */
  const run = async action => {
    await perform(action, items, reason, refresh);
    if (action === 'dismiss') {
      setReason(current => (current === reason ? '' : current));
    }
  };
  return html`<${RowAction}
      primary=${bulk}
      labelled=${labelled}
      label="Fix with an agent"
      title="Fix with an agent"
      icon="robot"
      opensDialog
      denied=${queueable ? null : 'Select up to 100 findings from one project.'}
      onClick=${() => setRequest(items)}
    />
    ${request && html`<${JobRequest} items=${request} close=${() => setRequest(null)} refresh=${refresh} />`}
    <${RowAction}
      labelled=${bulk}
      icon="upload"
      title="Export as issue"
      label="Export as issue"
      opensDialog
      denied=${exportable ? null : exportHint}
      onClick=${() => run('export')}
    />
    <${Toggletip} label="Dismiss" icon=${html`<${Icon} name="archive" />`}>
      <div class="stack">
        <label
          >Reason (optional)<input
            maxlength="500"
            value=${reason}
            onInput=${(/** @type {any} */ e) => setReason(e.currentTarget.value)}
        /></label>
        <${ActionButton} onClick=${() => run('dismiss')}
          >Dismiss ${bulk || items.length > 1 ? items.length : 'finding'}<//
        >
      </div><//
    > `;
}

/** @param {{item:any}} props - Finding links and clipboard */
export const MoreActions = ({ item }) =>
  html`<${Toggletip} label="More actions" icon=${html`<${Icon} name="more" />`}>
    <div class="stack">
      <a href=${href(`/followups/${encodeURIComponent(item.id)}`)}
        >Open follow-up</a
      >
      <${CopyButton}
        label="Copy finding"
        text=${[`${item.finding.location.file}:${item.finding.location.line}`, item.finding.suggestion, item.finding.reproduction].filter(Boolean).join('\n\n')}
      /></div
  ><//>`;

/** @param {{items:any[],close:()=>void,refresh:()=>void}} props - Selection captured when opening the job form */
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
      /** Clear only the submitted draft, even if the row has unmounted. */
      onSaved: () => setNote(current => (current === note ? '' : current)),
      /** Refresh the selection after the job is queued. */
      onSuccess: () => {
        close();
        refresh();
      },
    }
  );
  return html`<${Modal}
    open
    title="Fix with an agent?"
    busy=${submit.busy}
    onClose=${close}
    onSubmit=${(/** @type {SubmitEvent} */ event) => !invalid && submit.onSubmit(event)}
  >
    <div class="stack" data-draft-retained>
      <p>
        One job in ${items[0].project} checks
        ${items.length === 1 ? 'this follow-up' : `these ${items.length} follow-ups`}
        against the code, closes what is fixed already and fixes the rest on one
        branch.
      </p>
      <${TextField}
        label="Your decision (optional)"
        hint="The agent gets this with the reports."
        multiline
        rows=${3}
        value=${note}
        onInput=${setNote}
        error=${invalid ? 'Use at most 2,000 characters.' : null}
      />
      ${submit.error && html`<div class="error" role="alert">${submit.error}</div>`}
      <${DialogActions}
        label="Queue job"
        disabled=${invalid || submit.busy}
        onCancel=${close}
      /></div
  ><//>`;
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
      body: `Publish ${items.length} finding(s) as separate issues in their connected repositories.`,
      confirmLabel: 'Export',
    });
    if (!confirmed) {
      return;
    }
  }
  try {
    for (const id of ids) {
      if (action === 'export') {
        await api.post(`/followups/${encodeURIComponent(id)}/export`, {
          issue: true,
        });
      } else {
        await api.post(`/followups/${encodeURIComponent(id)}/dismiss`, {
          reason,
        });
      }
    }
  } finally {
    refresh();
  }
}
