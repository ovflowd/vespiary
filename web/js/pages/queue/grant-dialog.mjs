import { confirmAction } from '../../components/dialog.mjs';
import { Icon } from '../../components/icons.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { calendarDate, plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useTick } from '../../lib/use-poll.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { BulkItem } from '../../components/bulk-confirmation.d.ts' */
/** @typedef {{id:string,key:string,reason?:string}} ReviewChoice */

export const grantDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const githubPolicy =
  'Required GitHub checks must pass. GitHub must require at least one status check.';

/** @param {any} lane - Saved policy
 * @returns {string} What the local checks have to show, if there are any */
function localPolicy(lane) {
  if (!lane.checks.length) {
    return '';
  }
  if (lane.pauseOnRedBase || lane.allowBaselineFailures === false) {
    return 'Local checks must pass.';
  }
  if (lane.allowBaselineFailures === true) {
    return 'Local checks must pass or match existing failures on the target branch.';
  }
  return 'Local checks follow the saved queue policy.';
}

/** @param {any} lane - Saved policy
 * @returns {string} The checks that apply to landing under the grant */
export const checkPolicy = lane =>
  [githubPolicy, localPolicy(lane)].filter(Boolean).join(' ');

const status = {
  passing: 'The current branch tip passes.',
  missing:
    'Add a required status check in GitHub branch protection or a ruleset.',
  waiting:
    'Required checks on the current branch tip have yet to pass. Check GitHub for failures or missing results.',
  failing:
    'A required check failed on the current branch tip. Fix the failure and rerun the check.',
  unknown:
    'Vespiary could not verify the branch. Check the GitHub connection and its permissions, then reopen this dialog.',
};

/** @param {{github:keyof typeof status,requiredChecks?:string[]}} props - Advisory status of the target
 * @returns {Markup} The required checks and what the owner can do */
function GitHubNote({ github, requiredChecks }) {
  return html`<${Notice}
    title="GitHub checks"
    tone=${github === 'passing' ? 'ok' : 'warn'}
  >
    <p>${githubPolicy} ${status[github]}</p>
    ${requiredChecks?.length ? html`<p>Vespiary also requires ${requiredChecks.join(', ')}.</p>` : null}
  <//>`;
}

/** @param {any[]} entries - Waiting work
 * @param {ReviewChoice[]} reviews - Reviews and eligibility
 * @param {Set<string>} selected - Review keys to send with the grant
 * @returns {BulkItem[]} Reviews with their inclusion controls and evidence
 */
function waitingReviews(entries, reviews, selected) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  return reviews.map(({ id, key, reason }) => {
    const entry = byId.get(id);
    const title = mergeEntryName(entry);
    const covered = entry.grantReview === 'covered';
    const reviewedOn = new Date(entry.reviewedAt).toISOString().slice(0, 10);
    return {
      title,
      control: reason
        ? undefined
        : html`<input
            type="checkbox"
            aria-label=${covered ? `Keep ${title} covered` : `Include ${title}`}
            checked=${selected.has(key)}
            onChange=${(/** @type {Event} */ event) => {
              if (
                /** @type {HTMLInputElement} */ (event.currentTarget).checked
              ) {
                selected.add(key);
              } else {
                selected.delete(key);
              }
            }}
          />`,
      detail: html`<code>${entry.head.slice(0, 8)}</code> ·
        <time dateTime=${reviewedOn}>${calendarDate(reviewedOn)}</time>
        ${reason ? html`<span class="grant-review-reason">Excluded · ${reason}</span>` : covered && html`<span class="grant-review-reason">Already covered by the current grant</span>`}`,
    };
  });
}

/** @param {{hours:number}} props - Duration of the standing approval
 * @returns {Markup} An estimate that follows the clock while the dialog is open */
function GrantExpiry({ hours }) {
  useTick();
  const until = grantDateTime.format(Date.now() + hours * 3600000);
  return html`<p>
    The approval window starts when the grant is saved. If confirmed now, it
    ends around ${until}.
  </p>`;
}

/** @param {{target:any,duration:string,includeWaiting:boolean}} props - What the grant covers
 * @returns {Markup} Grant terms for the confirmation dialog */
function GrantDetails({ target, duration, includeWaiting }) {
  const covered = target.entries.filter(
    (/** @type {any} */ e) => e.grantReview === 'covered'
  ).length;
  return html`<div
    class="landing-grant"
    tabindex="0"
    role="region"
    aria-label="Landing grant details"
  >
    ${!includeWaiting && html`<p>Eligible new reviews can land automatically ${duration}.</p>`}
    ${target.approvalMode !== 'automatic' && html`<${GrantExpiry} hours=${target.approvalHours} />`}
    ${!includeWaiting && covered > 0 && html`<p>The ${plural(covered, 'waiting review')} covered by the current grant will need individual approval after renewal.</p>`}
    <p class="grant-target" tabindex="0">
      <strong>${target.name}</strong><span aria-hidden="true">→</span
      ><strong>${target.base}</strong>
    </p>
    <${GitHubNote}
      github=${target.grantPreview.github}
      requiredChecks=${target.requiredChecks}
    />
    <section class="grant-section">
      <h3>Local checks</h3>
      ${target.checks.length > 0 && html`<p>${localPolicy(target)}</p>`}
      ${target.checks.length ? html`<pre><code>${target.checks.map((/** @type {string[]} */ command) => command.join(' ')).join('\n')}</code></pre>` : html`<p>No local checks configured.</p>`}
    </section>
  </div>`;
}

/** @param {any} lane - Saved project and branch
 * @param {()=>Promise<void>} reload - Refresh a queue whose rules changed
 * @returns {Promise<any>} Fresh queue data and its grant preview */
async function loadGrantTarget(lane, reload) {
  const params = new URLSearchParams({
    grantProject: lane.project,
    grantBase: lane.base,
  });
  const queues = await api.get(`/merge-queue?${params}`);
  const target = queues.find(
    (/** @type {any} */ item) =>
      item.project === lane.project && item.base === lane.base
  );
  if (!target?.grantPreview) {
    await reload();
    throw new Error('The saved landing rules changed. Open the grant again.');
  }
  return target;
}

/** @param {any} lane - Saved project and branch
 * @param {boolean} includeWaiting - Offer coverage for earlier reviews
 * @param {()=>Promise<void>} reload - Refresh a queue whose rules changed
 * @returns {Promise<number|undefined>} Additional reviews covered by the
 * saved grant, or undefined if none was saved */
export async function activateGrant(lane, includeWaiting, reload) {
  const target = await loadGrantTarget(lane, reload);
  const automatic = target.approvalMode === 'automatic';
  const duration = automatic
    ? 'until revoked'
    : `for ${target.approvalHours} hours`;
  const reviews = /** @type {ReviewChoice[]} */ (target.grantPreview.reviews);
  const uncovered = new Set(
    target.entries
      .filter((/** @type {any} */ entry) => entry.grantReview === 'waiting')
      .map((/** @type {any} */ entry) => entry.id)
  );
  if (includeWaiting && !reviews.some(review => uncovered.has(review.id))) {
    await reload();
    throw new Error(
      'All waiting reviews are already covered or no longer waiting.'
    );
  }
  const selected = new Set(
    reviews.filter(item => !item.reason).map(item => item.key)
  );
  const ok = await confirmAction({
    title: dialogTitle(target, includeWaiting),
    bulk: includeWaiting
      ? {
          description: `With your passkey, allow selected waiting reviews and eligible new reviews to land automatically ${duration}.`,
          heading: 'Waiting reviews and existing coverage',
          items: waitingReviews(target.entries, reviews, selected),
        }
      : undefined,
    body: html`<${GrantDetails} ...${{ target, duration, includeWaiting }} />`,
    confirmLabel: html`<${Icon}
        name="git-merge"
      />${includeWaiting ? 'Save landing grant' : 'Start approval'}`,
    danger: automatic || target.requiredChecks?.length === 0,
  });
  if (!ok) {
    return;
  }
  await api.post('/merge-queue', {
    id: target.project,
    base: target.base,
    action: 'grant',
    scope: includeWaiting ? target.waitingScope : target.scope,
    includeWaiting,
    ...(includeWaiting && { reviewKeys: [...selected] }),
    hours: automatic ? undefined : target.approvalHours,
  });
  return includeWaiting
    ? reviews.filter(item => uncovered.has(item.id) && selected.has(item.key))
        .length
    : 0;
}

/** @param {any} target - Saved queue
 * @param {boolean} includeWaiting - Earlier reviews are on offer
 * @returns {string} What the owner confirms. The dialog shows the target. */
function dialogTitle(target, includeWaiting) {
  if (target.approvalMode === 'automatic') {
    return includeWaiting ? 'Include waiting work' : 'Enable automatic landing';
  }
  const verb = target.grant?.until > Date.now() ? 'Renew' : 'Start';
  return `${verb} standing approval for ${plural(target.approvalHours, 'hour')}`;
}
