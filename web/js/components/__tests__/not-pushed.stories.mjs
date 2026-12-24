import { expect, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { savedText } from '../../lib/push-outcome.mjs';
import { JobDetailsCard } from '../../pages/job/job-details.mjs';
import { JobHeader } from '../../pages/job/job-header.mjs';
import { PushNotice } from '../../pages/job/push-notice.mjs';
import { JobsTable } from '../../pages/queue.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { JobActions } from '../job-actions.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof PushNotice>} */
export default {
  title: 'Pages/NotPushed',
  component: PushNotice,
  decorators: [
    story =>
      html`<article>${story()}</article>
        <${ConfirmHost} />`,
  ],
};

const now = Date.now();
const PROJECT = {
  id: 'web',
  name: 'acme-web',
  sourceKind: 'git',
  source: 'https://git.example.internal/acme/web.git',
};

/** What Git and the daemon say for each cause. */
const REASONS = {
  certificate: 'git transport failed: certificate not trusted',
  login: 'git transport failed: authentication failed',
  network: 'git transport failed: network error',
  moved: 'git transport failed: non-fast-forward',
  rejected:
    'git transport failed: hook declined: GH006: Protected branch update failed. Changes must be made through a pull request.',
};

/**
 * A job that succeeded and whose commit stayed on its node.
 *
 * @param {string} reason - Why the push failed
 * @param {object} [fields] - What else differs
 * @returns {any} The job
 */
const unpushed = (reason, fields) => ({
  id: 'j_01ma29xsncq7zacrbqwq90',
  title: 'Fix the flaky checkout total test',
  state: 'succeeded',
  kind: 'task',
  projectId: PROJECT.id,
  provider: 'codex',
  mode: 'rw',
  branch: 'vespiary/j_01ma29xsncq7zacrbqwq90',
  baseRef: 'main',
  leaseNode: 'n_01ma29xsncq7zacrbqwq90',
  priority: 0,
  attempts: 1,
  maxAttempts: 3,
  labels: [],
  prompt: 'Fix the flaky checkout total test.',
  createdAt: now,
  finishedAt: now,
  createdBy: 'main',
  pushError: savedText({ node: 'hive-east', reason }),
  metadata: { pushed: false, commit: 'a1b2c3d'.padEnd(40, '0'), commits: 1 },
  ...fields,
});

/**
 * The page of a job whose push met a certificate Git does not trust: the
 * header flags it beside the state, and the notice says where the work is,
 * why, and what to do, with the docs as a link.
 *
 * @type {StoryObj<typeof PushNotice>}
 */
export const Certificate = {
  render: () => {
    const job = unpushed(REASONS.certificate);
    return html`<${JobHeader} job=${job}>
        <${JobActions} labelled job=${job} reload=${() => {}} />
      <//>
      <div class="stack">
        <${PushNotice} reason=${job.pushError} commit=${job.metadata.commit} />
        <${JobDetailsCard} job=${job} project=${PROJECT} />
      </div>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const header = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.job-header')
    );
    await expect(within(header).getByText('Succeeded')).toBeVisible();
    await expect(within(header).getByText('Not pushed')).toBeVisible();
    await expect(
      canvas.getByText('Work saved on node hive-east, not pushed')
    ).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'docs/git-hosts.md' })
    ).toHaveAttribute('href', expect.stringMatching(/#private-hosts-and-tls$/));
    await expect(canvas.queryByText(/Sign in/)).toBeNull();
    // A badge is never as tall as the buttons beside it.
    const badge = within(header).getByText('Not pushed');
    for (const button of header.querySelectorAll('button')) {
      if (button.checkVisibility() && !button.classList.contains('badge')) {
        await expect(badge.getBoundingClientRect().height).toBeLessThan(
          button.getBoundingClientRect().height
        );
      }
    }
  },
};

/**
 * One notice for each cause, and the text of a release before this one.
 *
 * @type {StoryObj<typeof PushNotice>}
 */
export const Causes = {
  render: () =>
    html`<div class="stack">
      ${Object.values(REASONS).map(
        reason =>
          html`<${PushNotice}
            reason=${savedText({ node: 'hive-east', reason })}
          />`
      )}
      <${PushNotice}
        reason=${savedText({ node: 'hive-west', reason: REASONS.network, elsewhere: true })}
      />
      <${PushNotice} reason="GH013: Commits must have verified signatures." />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole('status')).toHaveLength(7);
    await expect(
      canvas.getByText(/^Sign in to the Git host again with an account/)
    ).toBeVisible();
    await expect(
      canvas.getByText(
        "Once the Git host answers, use Push again on the job's page (CLI: vespiary jobs push)."
      )
    ).toBeVisible();
    await expect(
      canvas.getByText(
        'Once the Git host answers, run the job again: a satellite cannot push saved work later.'
      )
    ).toBeVisible();
    await expect(canvas.getByText(/Run the job again/)).toBeVisible();
    await expect(canvas.getByText('Branch not pushed')).toBeVisible();
  },
};

/**
 * The history: a job that succeeded without a push reads differently from one
 * that delivered, at a glance.
 *
 * @type {StoryObj<typeof JobsTable>}
 */
export const History = {
  render: () =>
    html`<div class="main">
      <${JobsTable}
        active=${false}
        list=${[
          unpushed(REASONS.certificate, { id: 'j_1' }),
          unpushed(REASONS.network, { id: 'j_2', title: 'Bump the lockfile' }),
          {
            ...unpushed(''),
            id: 'j_3',
            title: 'Tidy the docs',
            pushError: null,
            pushSkipped: 'project-disabled',
          },
          {
            ...unpushed(''),
            id: 'j_4',
            title: 'Move CI to Node 26',
            pushError: null,
            metadata: { pushed: true },
          },
        ]}
        projects=${[PROJECT]}
        reload=${() => {}}
      />
    </div>`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const badges = canvas.getAllByText('Not pushed');
    await expect(badges).toHaveLength(3);
    const rows = canvasElement.querySelectorAll('.job-row');
    await expect(
      within(/** @type {HTMLElement} */ (rows[3])).queryByText('Not pushed')
    ).toBeNull();
    await expect(badges[0]).toHaveTextContent(
      /certificate not trusted\. Work saved on node hive-east/
    );
  },
};
