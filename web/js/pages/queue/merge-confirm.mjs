import { bulkQuantity } from '../../components/bulk-confirmation.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { LandingChange } from '../../components/landing-change.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @param {string} id - Reviewed job
 * @param {object} extra - Target branch and candidate
 * @returns {Promise<'landed' | 'landed-descendant' | 'not-landed' | undefined>}
 * The confirmed verification outcome, or undefined on cancellation
 */
export async function confirmOutcome(id, extra) {
  const { tip, outcome, explanation } = await api.post('/merge-queue', {
    action: 'inspect',
    id,
    ...extra,
  });
  const confirmed = await confirmAction({
    title: `Reconcile ${id}?`,
    body: html`<p>Remote tip <code>${tip}</code></p>
      <p>Verified outcome <code>${outcome}</code></p>
      <p>${explanation}</p>`,
    confirmLabel:
      outcome === 'not-landed'
        ? 'Requeue'
        : html`<${Icon} name="git-merge" />Mark as landed`,
  });
  return confirmed ? outcome : undefined;
}

/** @param {any} lane - Branch
 * @param {any[]} items - Entries to remove
 * @returns {Promise<boolean>} Whether the owner confirmed */
export function confirmRemoval(lane, items) {
  return confirmAction({
    title:
      items.length === 1
        ? `Remove “${mergeEntryName(items[0])}”?`
        : `Remove ${items.length} selected entries?`,
    body:
      items.length === 1
        ? `This removes work from the merge queue for ${lane.name} → ${lane.base}. The jobs and branches are kept.`
        : undefined,
    bulk:
      items.length > 1
        ? {
            description: `Entries leave ${lane.name} → ${lane.base}, keeping their jobs and branches.`,
            items: items.map(entry => ({
              title: mergeEntryName(entry),
              detail: entry.state,
            })),
          }
        : undefined,
    confirmLabel:
      items.length === 1
        ? 'Remove'
        : `Remove ${bulkQuantity(items.length, 'entry', 'entries')}`,
    danger: true,
  });
}

/** @param {any} lane - Branch
 * @param {any} item - Tested entry
 * @returns {Promise<boolean>} Whether the owner wants it landed */
export function confirmLanding(lane, item) {
  const others = item.batchWith?.length;
  return confirmAction({
    title: `Land “${mergeEntryName(item)}” on ${lane.base}?`,
    body: html`<div class="stack">
      ${item.branchWarning && html`<p>${item.branchWarning}</p>`}
      ${others > 0 && html`<p>It lands together with ${plural(others, 'other change')}.</p>`}
      <${LandingChange} change=${item.change} commits=${item.commits} />
    </div>`,
    confirmLabel: html`<${Icon} name="git-merge" />Land`,
  });
}

/** @param {any} lane - Branch
 * @param {string} action - Command for the whole group
 * @param {any[]} items - Failed entries shown in the group
 * @returns {Promise<boolean>} Whether the owner confirmed */
export function confirmFailed(lane, action, items) {
  const remove = action === 'remove-failed';
  const label = `${remove ? 'Remove' : 'Retry'} ${bulkQuantity(items.length, 'failed entry', 'failed entries')}`;
  return confirmAction({
    title: `${label}?`,
    bulk: {
      description: remove
        ? `Failed work leaves ${lane.name} → ${lane.base}, keeping the jobs and branches.`
        : `Failed work for ${lane.name} → ${lane.base} gets fresh integration, checks and landing approval.`,
      items: items.map(entry => ({
        title: mergeEntryName(entry),
        detail: entry.reason,
      })),
    },
    confirmLabel: label,
    danger: remove,
  });
}
