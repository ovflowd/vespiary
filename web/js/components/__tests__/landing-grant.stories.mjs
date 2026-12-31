import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { GrantControls } from '../../pages/queue/grant-controls.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { entry, lane } from './merge-fixtures.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const titles = [
  'Keep filters when returning to the queue',
  'Fix initial load for large project histories',
  'Show check results beside the reviewed commit',
  'Prevent duplicate uploads on retry',
  'Update keyboard shortcuts for dialogs',
  'Keep restored work in the right queue',
];
const reasons = [
  undefined,
  'A later review asked for changes.',
  undefined,
  'A newer round superseded this work.',
  'You wrote this work.',
  undefined,
];
const entries = titles.map((title, i) =>
  entry(`job-${i}`, 'waiting', {
    title,
    head: (i + 12345678).toString(16).padStart(8, 'a').repeat(5),
    reviewedAt: Date.UTC(2026, 11, 24 + i),
    grantReview: 'waiting',
  })
);
const target = lane(entries, {
  name: 'acme-web',
  approvalMode: 'automatic',
  checks: [
    ['npm', 'run', 'lint'],
    ['npm', 'run', 'typecheck'],
    ['npm', 'test'],
  ],
  requiredChecks: ['build'],
  waitingScope: 'b'.repeat(64),
  grantPreview: {
    github: 'missing',
    reviews: entries.map(({ id }, i) => ({
      id,
      key: String(i).repeat(64),
      reason: reasons[i],
    })),
  },
});
const long = lane([], {
  ...target,
  entries: [],
  approvalMode: 'standing',
  approvalHours: 8,
  checks: Array.from({ length: 60 }, (_, i) => [
    'npm',
    'run',
    `checks:workspace-${i + 1}`,
  ]),
  grantPreview: { github: 'passing', reviews: [] },
});

/** @type {Meta<typeof GrantControls>} */
export default {
  title: 'Pages/LandingGrant',
  component: GrantControls,
  render: args => html`<${GrantControls} ...${args} /><${ConfirmHost} />`,
  args: { lane: target, reload: async () => {} },
  beforeEach: ({ args }) => {
    const auth = authState.peek();
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === '/auth/state' ? auth : [args.lane]
    );
    return () => {
      get.mockRestore();
    };
  },
};

/** @type {StoryObj<typeof GrantControls>} */
export const IncludeWaitingWork = {
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Automatic landing actions' })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Include waiting work (6)' })
    );
    const modal = await canvas.findByRole('alertdialog', {
      name: 'Include waiting work',
    });
    const dialog = within(modal);
    await expect(dialog.getByText('Local checks')).toBeVisible();
    await expect(dialog.getByText(/Add a required status check/)).toBeVisible();
    await expect(dialog.getAllByRole('listitem')).toHaveLength(6);
    await expect(dialog.getAllByRole('checkbox')).toHaveLength(3);
    for (const reason of reasons.filter(Boolean)) {
      await expect(dialog.getByText(`Excluded · ${reason}`)).toBeVisible();
    }
    const choice = dialog.getByRole('checkbox', {
      name: `Include ${titles[2]}`,
    });
    await expect(choice).toBeChecked();
    await userEvent.click(choice);
    await expect(choice).not.toBeChecked();
    dialog.getByRole('region', { name: 'Landing grant details' }).scrollTop = 0;
  },
};

/** @type {StoryObj<typeof GrantControls>} */
export const ManyLocalChecks = {
  args: { lane: long },
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Approve for 8 h' })
    );
    const modal = await canvas.findByRole('dialog', {
      name: 'Start standing approval for 8 hours',
    });
    const dialog = within(modal);
    const body = dialog.getByRole('region', { name: 'Landing grant details' });
    await expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    const actions = ['Cancel', 'Confirm with passkey'].map(name =>
      dialog.getByRole('button', { name })
    );
    for (const offset of [0, body.scrollHeight]) {
      body.scrollTop = offset;
      for (const button of actions) {
        const { top, bottom } = button.getBoundingClientRect();
        await expect(top).toBeGreaterThanOrEqual(0);
        await expect(bottom).toBeLessThanOrEqual(window.innerHeight);
        await expect(button).toBeVisible();
      }
    }
    body.scrollTop = 0;
    await expect(dialog.getByText(/current branch tip passes/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof GrantControls>} */
export const GrantsOnlyCheckedReviews = {
  play: async context => {
    const bytes = new Uint8Array([1]).buffer;
    const credential = spyOn(navigator.credentials, 'get').mockResolvedValue(
      /** @type {PublicKeyCredential} */ (
        /** @type {unknown} */ ({
          id: 'test',
          type: 'public-key',
          rawId: bytes,
          response: {
            authenticatorData: bytes,
            clientDataJSON: bytes,
            signature: bytes,
          },
          getClientExtensionResults: () => ({}),
        })
      )
    );
    const post = spyOn(api, 'post').mockImplementation(async path =>
      path === '/auth/login/options'
        ? { ceremonyId: 'test', options: { challenge: 'AQ' } }
        : {}
    );
    try {
      await IncludeWaitingWork.play?.(context);
      const dialog = within(context.canvas.getByRole('alertdialog'));
      await userEvent.click(
        dialog.getByRole('button', { name: 'Save landing grant' })
      );
      await waitFor(() =>
        expect(post).toHaveBeenLastCalledWith('/merge-queue', {
          id: target.project,
          base: target.base,
          action: 'grant',
          includeWaiting: true,
          hours: undefined,
          scope: target.waitingScope,
          reviewKeys: ['0'.repeat(64), '5'.repeat(64)],
        })
      );
    } finally {
      credential.mockRestore();
      post.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof GrantControls>} */
export const OrchestratorApproves = {
  args: { lane: lane([], { ...long, orchestratorApproves: true }) },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('The orchestrator may approve')
    ).toBeVisible();
    await expect(canvas.queryByText('Landing grant is off')).toBeNull();
  },
};

/** @param {object} ended - What the daemon recorded
 * @returns {object} The queue without a grant */
const off = ended => lane([], { ...long, grantEnded: ended });

/** A settings change ended it, and the card has the way back on.
 * @type {StoryObj<typeof GrantControls>} */
export const EndedByMergeChecks = {
  args: {
    lane: lane([], {
      ...target,
      entries: [],
      grantEnded: { why: 'settings', changed: ['merge checks'] },
    }),
  },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText('It ended because the merge checks changed.')
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Automatic landing actions' })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Enable automatic landing' })
    );
    const dialog = await canvas.findByRole('alertdialog', {
      name: 'Enable automatic landing',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof GrantControls>} */
export const Revoked = {
  args: { lane: off({ why: 'revoked', by: 'person:owner' }) },
  play: async ({ canvas }) => {
    await expect(canvas.getByText(/It was revoked by/)).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Approve for 8 h' })
    ).toBeVisible();
  },
};

/** Who may not grant reads why, and gets no button.
 * @type {StoryObj<typeof GrantControls>} */
export const EndedForViewer = {
  args: { lane: off({ why: 'rules' }) },
  parameters: { rights: { admin: false, actions: [], projects: null } },
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(/the landing approval rule changed/)
    ).toHaveTextContent('An owner can turn it on with a passkey.');
    await expect(canvas.queryByRole('button')).toBeNull();
  },
};
