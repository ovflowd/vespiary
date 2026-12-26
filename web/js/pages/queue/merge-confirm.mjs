import { confirmAction } from '../../components/dialog.mjs';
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
    confirmLabel: outcome === 'not-landed' ? 'Requeue' : 'Mark as landed',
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
    body: `This removes work from the merge queue for ${lane.name} → ${lane.base}. The jobs and branches are kept.`,
    confirmLabel: 'Remove',
    danger: true,
  });
}

/** @param {any} lane - Branch
 * @param {any} item - Tested entry
 * @returns {Promise<boolean>} Whether the owner wants to sign in for it */
export function confirmLanding(lane, item) {
  const others = item.batchWith?.length;
  return confirmAction({
    title: `Land “${mergeEntryName(item)}” on ${lane.base}?`,
    body: html`<div class="stack">
      ${others > 0 && html`<p>It lands together with ${plural(others, 'other change')}.</p>`}
      <${LandingChange} change=${item.change} commits=${item.commits} />
    </div>`,
    confirmLabel: 'Confirm with passkey',
  });
}

/** @param {any} lane - Branch
 * @returns {Promise<boolean>} Whether the owner lets work land without asking */
export function confirmGrant(lane) {
  const time = `${lane.approvalHours} h`;
  return confirmAction({
    title: `Let work land on ${lane.base} for ${time}?`,
    body: `Work for ${lane.name} → ${lane.base} that is reviewed in the next ${time} then lands without asking you.`,
    confirmLabel: `Approve for ${time}`,
  });
}

/** @param {any} lane - Branch
 * @param {string} action - Command for the whole group
 * @param {number} count - Failed entries it changes
 * @returns {Promise<boolean>} Whether the owner confirmed */
export function confirmFailed(lane, action, count) {
  const remove = action === 'remove-failed';
  const entries = plural(count, 'failed entry', 'failed entries');
  return confirmAction({
    title: `${remove ? 'Remove' : 'Retry'} ${entries}?`,
    body: remove
      ? `This removes all failed work from the merge queue for ${lane.name} → ${lane.base}. The jobs and branches are kept.`
      : `All failed work for ${lane.name} → ${lane.base} waits for a fresh integration, checks and landing approval.`,
    confirmLabel: remove ? 'Remove all failed' : 'Retry all',
    danger: remove,
  });
}
