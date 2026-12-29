import { api } from '../lib/api.mjs';
import { dateTime, providerLabel } from '../lib/format.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { patchSection } from '../lib/settings.mjs';
import { refreshStatus, status } from '../lib/status.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { CliCommands } from './cli-commands.mjs';
import { countWords } from './count-label.mjs';
import { PriorityBadge } from './job-priority.mjs';
import { Notice } from './notice.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup, Status, WaitingJob } from '../types.d.ts' */

/** Resume existing series without changing the policy for new reviews. */
const resume = async () => {
  await patchSection('swarm', { review: { paused: false } });
  await refreshStatus();
};

/** Let any node take a job that waits for one.
 * @param {string} id - Job */
const release = async id => {
  await api.post(`/jobs/${encodeURIComponent(id)}/node`, { nodeId: null });
  await refreshStatus();
};

/** Nobody here knows the accounts of another node, and adding one twice fails.
 * @param {string} provider - Provider that is signed out there
 * @returns {{ note: string; command: string }[]} Nobody here knows the accounts of another node, and adding one twice fails.
 */
const signInCommands = provider => [
  {
    note: 'If its account is signed out',
    command: `vespiary accounts login ${provider}/default`,
  },
  {
    note: 'If it has no account yet',
    command: `vespiary accounts add ${provider} --cli-login --login`,
  },
];

/** The step that ends the wait of one job.
 * @param {{item:WaitingJob}} props - Job and its node
 * @returns {Markup} A button, a link or a command */
const Step = ({ item: { id, title, provider, node, ...item } }) => {
  if (item.movable) {
    return html`<${ActionButton}
      class="small"
      label=${`Run on another node: ${title}`}
      onClick=${() => release(id)}
      >Run on another node<//
    >`;
  }
  if (!item.signedOut) {
    return null;
  }
  const label = `Sign in to ${providerLabel(provider)}`;
  return node.id === status.value?.node?.id
    ? html`<a class="button small" href=${href('/accounts')}>${label}</a>`
    : html`<span class="muted small">${label} there</span
        ><${CliCommands}
          label=${`${label} on ${node.name}`}
          hint=${`On ${node.name}`}
          onlyWay
          commands=${signInCommands(provider)}
        />`;
};

/** A job that waits for one node.
 * @param {{item:WaitingJob,admin:boolean}} props - Job, its node and whether the viewer may act
 * @returns {Markup} List item */
const Waiting = ({ item, admin }) =>
  html`<li class="row control-row" data-size="small">
    <a class="break-anywhere" href=${href(jobPath(item.id))}>${item.title}</a>
    <${PriorityBadge} priority=${item.priority} />
    ${typeof item.createdAt === 'number' && html`<${Time} at=${item.createdAt} event="Created" />`}
    ${item.bound ? html`<span class="muted small">Its work is saved only on ${item.node.name}.</span>` : null}
    ${admin ? html`<${Step} item=${item} />` : null}
  </li>`;

/** Jobs that no single node holds up have no step of their own.
 * @param {{held: NonNullable<Status['held']>}} props - Visible holds
 * @returns {Markup} A link to the accounts, if one is signed out */
const SignIn = ({ held: { waiting, reasons } }) =>
  !waiting?.length &&
  Object.keys(reasons).some(reason => reason.endsWith('is signed out'))
    ? html`<a class="button small" href=${href('/accounts')}>Sign in</a>`
    : null;

/**
 * @param {{held?: Status['held'], admin?:boolean}} props - Visible holds and setting access
 * @returns {Markup} Markup for the notice, or no content when hidden.
 */
export const HeldJobs = ({
  held = status.value?.held,
  admin = isAdmin(),
} = {}) => {
  if (!held?.total) {
    return null;
  }
  const reasons = Object.entries(held.reasons);
  const why = reasons
    .map(([reason, count]) =>
      reasons.length === 1 ? reason : `${count} ${reason}`
    )
    .join(', ');
  return html`<${Notice} tone="warn" role="status">
    <div class="row between">
      <strong
        >${held.total} ${countWords(held.total, 'job')} held: ${why}</strong
      >
      ${admin ? html`<${SignIn} held=${held} />` : null}
    </div>
    ${held.until ? html`<p>The first limit resets ${dateTime(held.until)}.</p>` : null}
    ${
      held.waiting?.length
        ? html`<ul class="held-jobs">
            ${held.waiting.map(item => html`<${Waiting} key=${item.id} item=${item} admin=${admin} />`)}
          </ul>`
        : null
    }
    ${admin && held.reasons['review autopilot is paused'] ? html`<${ActionButton} onClick=${resume}>Resume<//>` : null}
  <//>`;
};
