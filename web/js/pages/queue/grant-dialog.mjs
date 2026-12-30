import { confirmAction } from '../../components/dialog.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { calendarDate, plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { signIn } from '../../lib/session.mjs';
import { mergeEntryName } from './merge-entry-name.mjs';

/** @import {Markup} from '../../types.d.ts' */
/** @typedef {{id:string,key:string,reason?:string}} ReviewChoice */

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

/** @param {{entries:any[],reviews:ReviewChoice[],selected:Set<string>}} props - Waiting work and eligible choices
 * @returns {Markup} A compact checklist with title, commit and review date */
function WaitingReviews({ entries, reviews, selected }) {
  return html`<section class="grant-section">
    <h3>Waiting reviews</h3>
    <ul class="grant-reviews" role="list">
      ${reviews.map(({ id, key, reason }) => {
        const entry = entries.find(item => item.id === id);
        const title = mergeEntryName(entry);
        const choiceId = `grant-${key}`;
        const reviewedOn = new Date(entry.reviewedAt)
          .toISOString()
          .slice(0, 10);
        return html`<li key=${key} class="grant-review">
          ${
            reason
              ? null
              : html`<input
                  type="checkbox"
                  id=${choiceId}
                  aria-label=${`Include ${title}`}
                  checked
                  onChange=${(/** @type {Event} */ event) => {
                    if (
                      /** @type {HTMLInputElement} */ (event.currentTarget)
                        .checked
                    ) {
                      selected.add(key);
                    } else {
                      selected.delete(key);
                    }
                  }}
                />`
          }
          ${
            reason
              ? html`<span class="grant-review-title">${title}</span>`
              : html`<label class="grant-review-title" for=${choiceId}
                  >${title}</label
                >`
          }
          <code>${entry.head.slice(0, 8)}</code>
          <time dateTime=${reviewedOn}>${calendarDate(reviewedOn)}</time>
          ${reason ? html`<span class="grant-review-reason">Excluded · ${reason}</span>` : null}
        </li>`;
      })}
    </ul>
  </section>`;
}

/** @param {{target:any,duration:string,includeWaiting:boolean,reviews:ReviewChoice[],selected:Set<string>}} props - What the grant covers
 * @returns {Markup} Grant terms for the confirmation dialog */
function GrantDetails({ target, duration, includeWaiting, reviews, selected }) {
  const covered = target.entries.filter(
    (/** @type {any} */ e) => e.grantReview === 'covered'
  ).length;
  return html`<div
    class="landing-grant"
    tabindex="0"
    role="region"
    aria-label="Landing grant details"
  >
    <p>Eligible new reviews can land automatically ${duration}.</p>
    ${target.approvalMode !== 'automatic' && html`<p>The approval window starts when the grant is saved.</p>`}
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
    ${
      includeWaiting &&
      (reviews.length
        ? html`<${WaitingReviews}
            entries=${target.entries}
            reviews=${reviews}
            selected=${selected}
          />`
        : html`<p>No waiting reviews remain.</p>`)
    }
  </div>`;
}

/** @param {any} lane - Saved project and branch
 * @param {boolean} includeWaiting - Offer coverage for earlier reviews
 * @param {()=>Promise<void>} reload - Refresh a queue whose rules changed
 * @returns {Promise<Set<string>|undefined>} Jobs of the earlier reviews the
 * saved grant covers, or nothing if none was saved */
export async function activateGrant(lane, includeWaiting, reload) {
  const params = new URLSearchParams({
    grantProject: lane.project,
    grantBase: lane.base,
  });
  const queues = await api.get(`/merge-queue?${params}`);
  const target = queues.find(
    (/** @type {any} */ item) =>
      item.project === lane.project && item.base === lane.base
  );
  const preview = target?.grantPreview;
  if (!preview) {
    await reload();
    throw new Error('The saved landing rules changed. Open the grant again.');
  }
  const automatic = target.approvalMode === 'automatic';
  const duration = automatic
    ? 'until revoked'
    : `for ${target.approvalHours} hours`;
  const reviews = /** @type {ReviewChoice[]} */ (preview.reviews);
  const selected = new Set(
    reviews.filter(item => !item.reason).map(item => item.key)
  );
  const ok = await confirmAction({
    title: dialogTitle(target, includeWaiting),
    body: html`<${GrantDetails}
      ...${{ target, duration, includeWaiting, reviews, selected }}
    />`,
    confirmLabel: 'Confirm with passkey',
    danger: automatic || target.requiredChecks?.length === 0,
  });
  if (!ok) {
    return;
  }
  await signIn();
  await api.post('/merge-queue', {
    id: target.project,
    base: target.base,
    action: 'grant',
    scope: includeWaiting ? target.waitingScope : target.scope,
    includeWaiting,
    ...(includeWaiting && { reviewKeys: [...selected] }),
    hours: automatic ? undefined : target.approvalHours,
  });
  return new Set(
    includeWaiting
      ? reviews.filter(item => selected.has(item.key)).map(item => item.id)
      : []
  );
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
