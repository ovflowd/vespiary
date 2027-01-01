import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location as route } from '../../lib/router.mjs';
import { authState } from '../../lib/session.mjs';
import { MergeList } from '../../pages/queue/merge-panel.mjs';
import { MergeTable, RetiredTable } from '../../pages/queue/merge-table.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { expectAttached } from './attached-pager.mjs';
import { breaks, flaky } from './check-fixtures.mjs';
import {
  entry,
  expectNoOverflow,
  landingChange,
  lane,
  longReport,
  longTitle,
  manyRetired,
  openQueue,
  outcomes,
  refused,
  retired,
} from './merge-fixtures.mjs';

/** @import { VNode } from 'preact' */
/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const waiting = Array.from({ length: 4 }, (_, i) =>
  entry(`j_wait_${i}`, 'waiting', {
    queuedBehind: i + 3,
    priority: 4 - i,
    ...(i === 1 && { depends: ['j_wait_0'] }),
  })
);
const landing = [
  entry('j_run_1', 'landing', { candidate: '26dab488'.repeat(5) }),
  entry('j_run_2', 'checking', {
    checks: ['j_base', 'j_candidate'],
    integration: 'j_integration',
    ci: { state: 'running' },
  }),
  entry('j_run_3', 'needs decision', {
    candidate: '26dab488'.repeat(5),
    change: landingChange,
  }),
];
const failed = [
  'VespiaryError: Automatic reintegration disabled',
  'VespiaryError: INTEGRATED\nEQUIVALENCE: COMPLETE',
  'VespiaryError: Target kept moving. Retry when the branch is quieter.',
  longReport,
].map((reason, i) =>
  entry(`j_failed_${i}`, 'failed', {
    reason,
    status: `Blocked · ${reason}`,
    tries: { used: 4, limit: 4 },
    unchanged: i === 1,
    parentId: 'j_parent',
    ci: { state: 'none' },
  })
);
const wide = [
  entry('j_wide_1', 'waiting', {
    title: longTitle,
    parentId: 'j_parent',
    queuedBehind: 7,
  }),
  entry('j_wide_2', 'failed', {
    title: longTitle,
    reason: longReport,
    repair: {
      stage: 'parked',
      attempts: [
        { target: 'codex:mini', status: 'rejected', tokens: 610, duration: 90 },
      ],
      report: {
        diff: 'diff --git a/file b/file\n@@ -1 +1 @@\n-before\n+after\n',
        hunks: [
          {
            path: 'CHANGELOG.md',
            main: '- Dashboard fields have Write and Preview tabs, shortcuts and a link to the guide.\n'.repeat(
              12
            ),
            incoming: '- Jobs can be filtered.',
          },
          {
            path: 'CHANGELOG.md',
            main: '',
            incoming: '- Queue counts are live.',
          },
          {
            path: 'src/features/project-picker/keyboard-navigation.mjs',
            main: 'const limit = 5;',
            incoming: 'const limit = 8;',
            resolution: 'const limit = 8;',
          },
        ],
      },
    },
  }),
  retired('j_wide_3', 'removed', { title: longTitle, reason: longReport }),
  retired('j_wide_4', 'superseded', {
    title: longTitle,
    supersededBy: 'j_wide_1',
  }),
];
const all = [...landing, ...waiting, ...failed, ...outcomes, ...wide];

/**
 * @param {any[]} lanes - Queues on the page
 * @param {()=>Promise<void>} [reload] - Refresh after a queue action
 * @returns {VNode} Markup for the merge list.
 */
const page = (lanes, reload = async () => {}) =>
  html`<${MergeList}
      projects=${[{ id: 'project', name: 'Dashboard', sourceKind: 'git', source: 'https://github.com/example/dashboard' }]}
      resource=${{ data: lanes, reload }}
    /><${ConfirmHost} />`;

/** @type {Meta<typeof MergeTable>} */
export default {
  title: 'Pages/MergeQueueTable',
  component: MergeTable,
  subcomponents: { RetiredTable },
  beforeEach: ({ parameters, canvasElement }) =>
    openQueue(canvasElement, parameters.entries ?? all, parameters.query),
  render: (_, { parameters }) => page([lane(parameters.entries ?? all)]),
};

/**
 * @param {HTMLElement} root - Story canvas
 * @returns {Promise<void>} Resolves when the story content has finished loading.
 */
const loaded = root =>
  waitFor(() =>
    expect(root.querySelector('tbody tr:not(.sk-row)')).not.toBeNull()
  );

/** @param {HTMLElement} root - Story canvas
 * @returns {(string|undefined)[]} Titles of the rows shown */
const titles = root =>
  [...root.querySelectorAll('.merge-work a.truncate')].map(link =>
    link.textContent?.trim()
  );

/** @param {ReturnType<typeof within>} canvas - Story or one queue
 * @param {string} name - Tab
 * @returns {Promise<void>} Settles once the tab is chosen */
const open = async (canvas, name) => {
  const chips = within(canvas.getByRole('group', { name: 'Queue status' }));
  await userEvent.click(
    chips.getByRole('button', { name: new RegExp(`^${name}`) })
  );
};

/** @param {string} state - Tab in the URL
 * @param {any[]} [entries] - Queue
 * @param {StoryObj['play']} [play] - Further checks
 * @returns {StoryObj} Open tab */
const tab = (state, entries = all, play = undefined) => ({
  parameters: { entries, query: state && `&state=${state}` },
  play: async context => {
    const { canvasElement } = context;
    await loaded(canvasElement);
    await expectNoOverflow(canvasElement);
    await play?.(context);
  },
});

export const Active = tab('', all, async ({ canvas, canvasElement }) => {
  await expect(
    canvas.getByText('Waiting for an owner to approve landing', {
      selector: '.merge-reason',
    })
  ).toBeVisible();
  await expect(
    canvas.getByRole('button', {
      name: 'Approve Land Refresh the navigation 3',
    })
  ).toBeVisible();
  // Where the line is cut, its tooltip says the same.
  const reason = /automatic rebuilding is off/;
  const line = { selector: '.merge-reason' };
  await expect(canvas.queryByText(reason, line)).toBeNull();
  // Failed work shows on its own tab only.
  await expect(
    canvas.queryByRole('button', { name: 'Remove all failed' })
  ).toBeNull();
  // With or without a handle, titles start at one edge.
  const edges = Array.from(
    canvasElement.querySelectorAll(
      '.merge-work-content > .merge-line:first-child a'
    ),
    title => Math.round(title.getBoundingClientRect().left)
  );
  await expect(canvasElement.querySelector('.merge-grip')).not.toBeNull();
  await expect(new Set(edges).size).toBe(1);
  await open(canvas, 'Failed');
  const shown = await canvas.findByText(reason, line);
  await expect(shown).toBeVisible();
});
export const Approve = tab('landing', landing, async ({ canvas }) => {
  const post = spyOn(api, 'post');
  const buttons = canvas.getAllByRole('button', { name: /^Actions for/ });
  await expect(
    new Set(buttons.map(button => button.getBoundingClientRect().left)).size
  ).toBe(1);
  const approve = canvas.getByRole('button', { name: /^Approve Land/ });
  await expect(approve).toHaveTextContent('');
  await expect(approve).toHaveClass('icon', 'primary');
  await expect(
    approve.querySelector(
      'svg[aria-hidden="true"] path[d="M6 7v10M6 7c0 5 5 8 10 8"]'
    )
  ).toBeInTheDocument();
  const name = 'See the change on GitHub';
  await expect(
    canvas.getByRole('link', { name: 'View on GitHub' })
  ).toHaveAttribute('href', landingChange.url);
  await userEvent.click(canvas.getByRole('button', { name: /^Approve Land/ }));
  const box = await canvas.findByRole('dialog');
  const dialog = within(box);
  await expect(dialog.getByRole('link', { name })).toHaveAttribute(
    'href',
    landingChange.url
  );
  await expect(dialog.getByText(/^Look at it there before/)).toBeVisible();
  const land = dialog.getByRole('button', { name: 'Land' });
  await expect(land).toBeVisible();
  await expect(land.querySelectorAll('svg path')).toHaveLength(2);
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect(post).not.toHaveBeenCalled();
  post.mockRestore();
});

const ownWork =
  'You wrote this work, so another person has to approve it. Ben could until recently, so you can approve it yourself in 23 hours.';
export const OwnWork = tab(
  'landing',
  [
    entry('j_own', 'needs decision', {
      candidate: '26dab488'.repeat(5),
      change: landingChange,
      landingDenied: ownWork,
    }),
    landing[2],
  ],
  async ({ canvas, canvasElement }) => {
    const reason = canvas.getByText(ownWork);
    await expect(reason).toBeVisible();
    await expect(reason).toHaveClass('merge-reason');
    await expect(reason).not.toHaveClass('truncate');
    await expect(reason.scrollWidth).toBeLessThanOrEqual(reason.clientWidth);
    // Only the entry without a reason of its own waits for an owner.
    await expect(
      canvas.getAllByText('Waiting for an owner to approve landing')
    ).toHaveLength(1);
    await expectNoOverflow(canvasElement);
    // Only the other entry offers it.
    await expect(
      canvas.getAllByRole('button', { name: /^Approve Land/ })
    ).toHaveLength(1);
  }
);

const approvedAt = new Date(2026, 0, 5, 10, 42).getTime();
/** Two approvals are needed: one is given, and somebody turned the other down. */
export const Approvals = tab(
  'landing',
  [
    entry('j_1', 'needs decision', {
      candidate: '26dab488'.repeat(5),
      counted: [{ name: 'Ada', at: approvedAt }],
      needed: 2,
    }),
    entry('j_2', 'needs decision', {
      candidate: '26dab488'.repeat(5),
      needed: 2,
      turnedDown: ['Bea'],
      landingDenied: 'Bea turned this down. Withdraw that before you approve.',
    }),
  ],
  async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText(/^1 of 2 approvals \(Ada, /)).toBeVisible();
    await expect(canvas.getByText('0 of 2 approvals')).toBeVisible();
    await expect(
      canvas.getAllByRole('button', { name: /^Approve Land/ })
    ).toHaveLength(1);
    await userEvent.click(
      canvas.getByRole('button', { name: /^Actions for .*navigation 2/ })
    );
    const withdraw = await canvas.findByRole('button', {
      name: 'Withdraw rejection',
    });
    await expect(withdraw).toBeVisible();
    await expectNoOverflow(canvasElement);
  }
);

/** It stepped aside: the work behind it goes on, and nothing queues up behind
 * it. */
export const WaitingAside = tab(
  '',
  [
    entry('j_1', 'needs decision', {
      candidate: '26dab488'.repeat(5),
      aside: true,
      counted: [{ name: 'Ada', at: approvedAt }],
      needed: 2,
    }),
    // As the queue's summary sends rebuilt work that only waits for its push.
    entry('j_2', 'approved', {
      candidate: '26dab488'.repeat(5),
      ready: true,
    }),
    entry('j_3', 'checking'),
  ],
  async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText(/^1 of 2 approvals \(Ada, /)).toBeVisible();
    await expect(canvas.getByText('Approved, about to land')).toBeVisible();
    await expect(canvas.queryAllByText('Blocked')).toHaveLength(1);
    await expect(
      canvas.getAllByRole('button', { name: /^Approve Land/ })
    ).toHaveLength(1);
    await expect(canvas.queryByText(/^Behind /)).toBeNull();
    await expectNoOverflow(canvasElement);
  }
);

/** Confirm the server preview and send its exact IDs back.
 * @param {string} name - Button
 * @param {string} title - Dialog title
 * @param {string} confirm - Confirming button
 * @param {string} action - Queue command
 * @returns {StoryObj} Bulk change of the failed work */
const bulk = (name, title, confirm, action) => ({
  parameters: { entries: [...waiting, ...failed], query: '&state=failed' },
  render: (_, { parameters }) => page([lane(parameters.entries)]),
  play: async ({ canvas, canvasElement }) => {
    const entries = action === 'retry-failed' ? failed.slice(0, 3) : failed;
    const post = spyOn(api, 'post')
      .mockResolvedValueOnce({ entries })
      .mockResolvedValueOnce({ ok: true });
    try {
      await userEvent.click(canvas.getByRole('button', { name }));
      const screen = within(canvasElement.ownerDocument.body);
      const dialog = await screen.findByRole(
        action === 'remove-failed' ? 'alertdialog' : 'dialog',
        { name: title }
      );
      const target = { action, id: 'project', base: 'main' };
      await expect(post).toHaveBeenCalledExactlyOnceWith('/merge-queue', {
        ...target,
        previewFailed: true,
      });
      for (const row of entries) {
        await expect(within(dialog).getByText(row.title)).toBeVisible();
      }
      if (action === 'retry-failed') {
        await expect(within(dialog).queryByText(failed[3].title)).toBeNull();
      }
      await userEvent.click(
        within(dialog).getByRole('button', { name: confirm })
      );
      await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
      await expect(post).toHaveBeenNthCalledWith(2, '/merge-queue', {
        ...target,
        failedIds: entries.map(e => e.id),
      });
    } finally {
      post.mockRestore();
    }
  },
});
export const RemoveAllFailed = bulk(
  'Remove all failed',
  'Remove 4 failed entries?',
  'Remove 4 failed entries',
  'remove-failed'
);
export const RetryAllFailed = bulk(
  'Retry all',
  'Retry 3 failed entries?',
  'Retry 3 failed entries',
  'retry-failed'
);

const partly = [
  entry('j_partly', 'failed', {
    reason: 'Reviewed changes conflict with target',
    overlap: { files: 14, contained: 12 },
    tries: { used: 9, limit: 9 },
  }),
];
export const MostlyLanded = tab(
  'failed',
  partly,
  async ({ canvas, canvasElement }) => {
    await expect(
      canvas.getByText(/^Mostly on main: 12 of 14 files/)
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /^Remove Refresh the navigation/ })
    ).toBeVisible();
    await expect(canvas.getByText('Review: Approved')).toBeVisible();
    // The status says that it failed. Nothing else has to say so.
    await expect(canvas.queryByText(/not approved/)).toBeNull();
    await expect(canvasElement.querySelector('.merge-state')).not.toBeNull();
    await expect(canvas.getByText('Try 9 of 9')).toBeVisible();
  }
);
export const Waiting = tab('waiting', all, async ({ canvas }) => {
  await expect(canvas.getByText('Behind 3 other entries')).toBeVisible();
  await expect(
    canvas.getByText('Waits for Refresh the navigation 0')
  ).toBeVisible();
  const [, second] = canvas.getAllByRole('button', { name: /^Actions for/ });
  await userEvent.click(second);
  for (const name of [
    'Move up',
    'Move down',
    'Raise priority',
    'Lower priority',
  ]) {
    await expect(canvas.getByRole('button', { name })).toBeVisible();
  }
  await expect(canvas.getByRole('link', { name: 'View review' })).toBeVisible();
});
export const DragHandle = tab(
  'waiting',
  [...waiting.slice(0, 1), wide[0]],
  async ({ canvas }) => {
    const name = waiting[0].title;
    const grip = canvas.getByRole('button', { name: `Move ${name}, 1 of 2` });
    const title = canvas.getByRole('link', { name });
    const table = grip.closest('.merge-table');
    const cell = grip.closest('.merge-work');
    if (!table || !cell) {
      throw new Error('Missing merge queue work cell');
    }

    await userEvent.hover(grip);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(
      'Drag, or press the up and down arrow keys'
    );
    const hit = grip.getBoundingClientRect();
    const clip = table.getBoundingClientRect();
    await expect(hit.left).toBeGreaterThan(clip.left);
    // Both sides of the target must receive pointer events.
    for (const x of [hit.left + 2, hit.right - 2]) {
      await expect(
        grip.contains(document.elementFromPoint(x, hit.top + hit.height / 2))
      ).toBe(true);
    }
    await userEvent.unhover(grip);
    await userEvent.keyboard('{Escape}');

    title.focus();
    await userEvent.tab({ shift: true });
    await expect(grip).toHaveFocus();
    await expect(grip.matches(':focus-visible')).toBe(true);
    await expect(tip).toBeVisible();
    const { outlineStyle, outlineWidth, outlineOffset } =
      getComputedStyle(grip);
    await expect(outlineStyle).toBe('solid');
    await expect(Number.parseFloat(outlineWidth)).toBeGreaterThan(0);
    const ring =
      Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset);
    const box = grip.getBoundingClientRect();
    const work = cell.getBoundingClientRect();
    await expect(box.left - ring).toBeGreaterThan(work.left);
    await expect(box.right + ring).toBeLessThan(
      title.getBoundingClientRect().left
    );
    await expect(box.top - ring).toBeGreaterThan(work.top);
    await expect(box.bottom + ring).toBeLessThan(work.bottom);
    await userEvent.keyboard('{Escape}');
  }
);
export const Landing = tab('landing');
export const Failed = tab('failed', all, async ({ canvas, canvasElement }) => {
  await expect(canvas.queryByText(/VespiaryError/)).toBeNull();
  const reasons = within(canvasElement).getAllByText(/./, {
    selector: '.merge-reason',
  });
  await expect(reasons[0]).toHaveTextContent(/automatic rebuilding is off/);
  await expect(reasons[1]).toHaveTextContent(/may already be on the target/);
  await expect(reasons[2]).toHaveTextContent(/target branch kept moving/);
  await expect(reasons[3]).toHaveTextContent(/^The integration agent stopped/);
  await expect(
    canvas.getAllByText('No CI checks', { selector: '.badge' })[0]
  ).toBeVisible();
  // Trying again cannot change one of them, so it offers the next step instead.
  await expect(
    canvas.getAllByRole('button', { name: /^Retry (?!all)/ })
  ).toHaveLength(failed.length);
  await expect(
    canvas.getByRole('button', { name: 'Queue fix Refresh the navigation 1' })
  ).toBeVisible();
});

const rejection =
  'The lightweight review rejected the result in CHANGELOG.md. Queue a fix or submit the change on the current target for a new review';
const red = [
  ['j_work_0', 'New failures in checks 1'],
  ['j_work_1', 'New failures in checks 2'],
  ['j_work_2', 'New failures in checks 3'],
].map(([id, reason], i) =>
  entry(id, 'failed', { reason, checks: ['j_target', `j_red_${i}`] })
);
/** What is known about a failed check is beside it, by the check or its test.
 * @type {StoryObj<typeof MergeTable>} */
export const FailedKnownChecks = {
  parameters: { entries: red, query: '&state=failed' },
  beforeEach: () => {
    const real = api.get;
    const known = {
      checks: [flaky, breaks],
      failures: [
        { jobId: 'j_red_0', check: flaky.id, tests: ['test-cart'] },
        { jobId: 'j_red_1', check: breaks.id, tests: null },
        // Another test than the flaky one.
        { jobId: 'j_red_2', check: flaky.id, tests: ['test-export'] },
      ],
    };
    const get = spyOn(api, 'get').mockImplementation(async (path, options) =>
      path === '/projects/project/checks?failed=j_red_0%2Cj_red_1%2Cj_red_2'
        ? known
        : real(path, options)
    );
    return () => get.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    await loaded(canvasElement);
    await canvas.findByText(/The test “cart .*also failed by chance/);
    await expect(canvas.getAllByText('Known flaky')).toHaveLength(1);
    await expect(canvas.getAllByText('Breaks often')).toHaveLength(1);
    await expect(canvas.getAllByText('Failed').length).toBeGreaterThan(2);
    await expectNoOverflow(canvasElement);
  },
};
/** @param {number[]} numbers - Which of them failed
 * @returns {any[]} Entries of the queue */
const failing = numbers =>
  numbers.map(n =>
    entry(`j_work_${n}`, 'failed', {
      reason: 'New failures in checks 1',
      checks: ['j_target', `j_red_${n}`],
    })
  );
/** @returns {string[]} What was asked for beside failures */
const asked = () =>
  /** @type {any} */ (api.get).mock.calls.flatMap(
    (/** @type {[string]} */ [path]) => (path.includes('failed=') ? path : [])
  );
/** @type {{resolve:()=>void,reject:()=>void}} */
let answer = { resolve: () => {}, reject: () => {} };
/** The notes are read again when other entries fail. Those shown stay until
 * then, and also if that read fails.
 * @type {StoryObj<typeof MergeTable>} */
export const FailedOneMore = {
  parameters: { entries: [], query: '&state=failed' },
  beforeEach: () => {
    const real = api.get;
    let reads = 0;
    const get = spyOn(api, 'get').mockImplementation(async (path, options) => {
      if (!path.includes('/checks?failed=')) {
        return real(path, options);
      }
      reads += 1;
      if (reads > 1) {
        await new Promise((resolve, reject) => {
          answer = {
            resolve: () => resolve(undefined),
            reject: () => reject(new Error('No connection')),
          };
        });
      }
      const ids = decodeURIComponent(path.split('=')[1]).split(',');
      return {
        checks: [breaks],
        failures: ids.map(jobId => ({
          jobId,
          check: breaks.id,
          tests: null,
        })),
      };
    });
    return () => get.mockRestore();
  },
  render: () => {
    const [entries, show] = useState(failing([1]));
    return html`<button onClick=${() => show(failing([1, 0]))}>One more</button>
      <button onClick=${() => show(failing([0, 1]))}>Other order</button>
      <button onClick=${() => show(failing([0, 1, 2]))}>And another</button>
      ${page([lane(entries, { project: 'p one' })])}`;
  },
  play: async ({ canvas }) => {
    /** @param {string} name - Button */
    const click = async name => {
      await userEvent.click(canvas.getByRole('button', { name }));
    };
    await canvas.findByText('Breaks often');
    await click('One more');
    await waitFor(() =>
      expect(asked()).toEqual([
        '/projects/p%20one/checks?failed=j_red_1',
        '/projects/p%20one/checks?failed=j_red_0%2Cj_red_1',
      ])
    );
    await expect(canvas.getAllByText('Breaks often')).toHaveLength(1);
    answer.resolve();
    await waitFor(() =>
      expect(canvas.getAllByText('Breaks often')).toHaveLength(2)
    );
    await click('Other order');
    await click('And another');
    await waitFor(() => expect(asked()).toHaveLength(3));
    answer.reject();
    await new Promise(resolve => {
      setTimeout(resolve, 100);
    });
    await expect(canvas.getAllByText('Breaks often')).toHaveLength(2);
  },
};
export const LongReason = tab(
  'failed',
  [
    entry('j_rejected', 'failed', {
      reason: rejection,
      unchanged: true,
      ci: { state: 'none' },
    }),
  ],
  async ({ canvas }) => {
    const summary = canvas.getByText(
      'Lightweight review rejected CHANGELOG.md'
    );
    await expect(
      canvas.getByRole('button', { name: /^Queue fix/ })
    ).toHaveTextContent('Queue fix');
    summary.focus();
    const focused = await canvas.findByRole('tooltip');
    await expect(focused).toHaveTextContent(rejection);
    await userEvent.keyboard('{Escape}');
    await expect(canvas.queryByRole('tooltip')).toBeNull();
    await userEvent.click(summary);
    const tip = await canvas.findByRole('tooltip');
    await expect(
      tip.firstElementChild &&
        getComputedStyle(tip.firstElementChild).userSelect
    ).toBe('text');
    const box = tip.getBoundingClientRect();
    await expect(box.left).toBeGreaterThanOrEqual(0);
    await expect(box.right).toBeLessThanOrEqual(window.innerWidth);

    await userEvent.keyboard('{Escape}');
    await userEvent.hover(canvas.getByText('e17ca23'));
    const shaTip = await canvas.findByRole('tooltip');
    await expect(shaTip).toHaveTextContent('e17ca239'.repeat(5));
    await expect(shaTip.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    await userEvent.keyboard('{Escape}');
  }
);

export const History = tab('history', outcomes, async ({ canvasElement }) => {
  const canvas = within(canvasElement);
  /** @param {string} title - Row
   * @returns {HTMLElement} Its status cell */
  const status = title => {
    const cell = canvas
      .getByRole('link', { name: title })
      .closest('tr')
      ?.querySelector('.merge-state');
    if (!(cell instanceof HTMLElement)) {
      throw new Error('Missing status');
    }
    return cell;
  };
  await expect(canvas.queryByText('Pending')).toBeNull();
  await expect(canvas.queryByText('Review')).toBeNull();
  await expect(status('Add a branch selector')).toHaveTextContent(
    'Already on main'
  );
  await expect(status('Remember the last tab')).toHaveTextContent(
    'By the queue: its branch changed after the review'
  );
  const removed = status('Update the setup guide');
  await expect(removed).toHaveTextContent('By');
  await expect(removed).toHaveTextContent('Robin');
  await expect(removed).toHaveTextContent('1 hour ago');
  // A pointer only reaches what is on screen, and a phone shows this row
  // further down.
  const badge = within(removed).getByText('Removed');
  badge.scrollIntoView({ block: 'center', behavior: 'instant' });
  await userEvent.hover(badge);
  await waitFor(() =>
    expect(canvas.getByRole('tooltip')).toHaveTextContent(
      /Earlier failure: This change may already be on the target/
    )
  );
  const replacement = within(status('Polish the job filters')).getByRole(
    'link',
    { name: 'Show build times' }
  );
  await expect(replacement).toHaveAttribute(
    'href',
    '#/queue?view=merge&entry=j_landed&base=main'
  );
});

/** @type {StoryObj} */
export const Refused = {
  parameters: { entries: waiting },
  render: () => page([lane(waiting, { refused })]),
  play: async ({ canvas, canvasElement }) => {
    const list = within(
      canvas.getByRole('list', { name: 'Approved, but not queued' })
    );
    const [manual, dependent] = list.getAllByRole('listitem');
    await expect(manual).toHaveTextContent('Automatic queuing was off');
    await expect(
      within(manual).getByRole('link', { name: refused[0].title })
    ).toHaveAttribute('href', '#/jobs/j_manual');
    await expect(dependent).toHaveTextContent(
      'Work it depends on is not in the queue'
    );
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const HistoryWithoutAudit = {
  parameters: { entries: outcomes, query: '&state=history' },
  beforeEach: () => {
    const get = spyOn(api, 'get').mockRejectedValue(new Error('Audit offline'));
    return () => get.mockRestore();
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('Could not load who removed work and when');
    await expect(titles(canvasElement)).toHaveLength(outcomes.length);
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj} */
export const NoQueues = {
  render: () => page([]),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('link', { name: 'Merge queue settings' })
    ).toHaveAttribute('href', '#/settings/mergeQueue');
  },
};

/** @type {StoryObj} */
export const EmptyTabs = {
  parameters: { entries: [] },
  play: async ({ canvas }) => {
    for (const [name, text] of [
      ['History', 'Nothing has left the queue yet'],
      ['Failed', 'Nothing has failed'],
      ['Landing', 'Nothing is landing'],
      ['Waiting', 'Nothing is waiting'],
      ['Active', 'Nothing in the queue'],
    ]) {
      await open(canvas, name);
      await expect(canvas.getByText(text)).toBeVisible();
      await expect(canvas.queryByRole('navigation')).toBeNull();
    }
  },
};

export const OnePage = tab(
  'history',
  manyRetired(12),
  async ({ canvas, canvasElement }) => {
    await expect(canvas.queryByRole('navigation')).toBeNull();
    await expect(titles(canvasElement)).toHaveLength(12);
  }
);

export const SeveralPages = tab(
  'history',
  manyRetired(120),
  async ({ canvas, canvasElement }) => {
    // Newest retirement first, although it had the oldest review.
    await expect(titles(canvasElement)).toHaveLength(50);
    await expect(titles(canvasElement)[0]).toBe('Older change 0');
    await expect(canvas.getByText('1–50 of 120')).toBeVisible();
    await expectAttached(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('51–100 of 120');
    await expect(titles(canvasElement)[0]).toBe('Older change 50');
    await expect(route.value.query.get('page')).toBe('2');
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Rows per page' }),
      '10'
    );
    await canvas.findByText('1–10 of 120');
    await expect(route.value.query.get('rows')).toBe('10');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('11–20 of 120');
    await expectNoOverflow(canvasElement);
    await open(canvas, 'Active');
    await expect(route.value.query.has('page')).toBe(false);
    await open(canvas, 'History');
    await canvas.findByText('1–10 of 120');
  }
);

const queue = Array.from({ length: 60 }, (_, i) =>
  entry(`j_many_${i}`, 'waiting', {
    title: `Queued change ${i}`,
    queuedBehind: i,
  })
);
export const SelectAcrossPages = tab('', queue, async ({ canvas }) => {
  await canvas.findByRole('button', { name: 'Select' });
  await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
  await userEvent.click(
    canvas.getByRole('checkbox', { name: 'Select Queued change 1' })
  );
  await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
  await canvas.findByText('51–60 of 60');
  await expect(canvas.getByText('1 selected')).toBeVisible();
  await expect(canvas.getByText('#51')).toBeVisible();
  await userEvent.click(
    canvas.getByRole('checkbox', { name: 'Select all entries on this page' })
  );
  await expect(canvas.getByText('11 selected')).toBeVisible();
  const [first] = canvas.getAllByRole('button', { name: /^Actions for/ });
  await userEvent.click(first);
  // The row above it is on the previous page.
  await expect(canvas.getByRole('button', { name: 'Move up' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await userEvent.click(canvas.getByRole('button', { name: 'Previous' }));
  await canvas.findByText('1–50 of 60');
  await expect(
    canvas.getByRole('checkbox', { name: 'Select Queued change 1' })
  ).toBeChecked();
  await open(canvas, 'Waiting');
  await expect(canvas.queryByText(/ selected$/)).toBeNull();
});

/** @type {StoryObj} */
export const LinkedEntry = {
  parameters: {
    entries: manyRetired(120),
    query: '&entry=j_old_70&base=main',
  },
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByText('Older change 70');
    await expect(
      canvas.getByRole('button', { name: /^History/ })
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(canvas.getByText('51–100 of 120')).toBeVisible();
    const row = canvas.getByText('Older change 70').closest('tr');
    await waitFor(() => {
      const top = row?.getBoundingClientRect().top ?? -1;
      return expect(top > 0 && top < window.innerHeight).toBe(true);
    });
    await open(canvas, 'Active');
    await expect(canvas.getByText('Nothing in the queue')).toBeVisible();
    await expect(titles(canvasElement)).toHaveLength(0);
  },
};

/** A link to failed work opens the tab that has it.
 * @type {StoryObj} */
export const LinkedFailedEntry = {
  parameters: {
    entries: [...waiting, ...failed],
    query: '&entry=j_failed_1&base=main',
  },
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', {
      name: 'Refresh the navigation 1',
    });
    await expect(link).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /^Failed/ })
    ).toHaveAttribute('aria-pressed', 'true');
  },
};

/** @type {StoryObj} */
export const SeparateQueues = {
  parameters: { entries: manyRetired(60) },
  render: (_, { parameters }) =>
    page([
      lane(parameters.entries),
      lane(parameters.entries, {
        key: 'next',
        base: 'next',
        automatic: undefined,
      }),
    ]),
  play: async ({ canvasElement }) => {
    const [first, second] = [
      ...canvasElement.querySelectorAll('.merge-lane'),
    ].map(card => within(/** @type {HTMLElement} */ (card)));
    const automatic = { name: 'Queue reviewed work' };
    await expect(first.getByRole('button', automatic)).toBeVisible();
    await expect(second.queryByRole('button', automatic)).toBeNull();
    await open(first, 'History');
    await first.findByText('1–50 of 60');
    await userEvent.click(first.getByRole('button', { name: 'Next' }));
    await first.findByText('51–60 of 60');
    await expect(second.getByText('Nothing in the queue')).toBeVisible();
    await open(second, 'History');
    await second.findByText('1–50 of 60');
    await expect(first.getByText('51–60 of 60')).toBeVisible();
    await expectNoOverflow(canvasElement);
  },
};

export const LongText = tab('', wide, async ({ canvas, canvasElement }) => {
  await open(canvas, 'Failed');
  await userEvent.click(canvas.getByRole('button', { name: /^Conflict in/ }));
  await expect(canvas.getByText(/610 tokens/)).toBeVisible();
  const patch = canvas.getByRole('table', { name: 'Changes to file' });
  await expect(patch).toHaveStyle({ display: 'table', tableLayout: 'auto' });
  await expect(patch.querySelector('tr.add')).toHaveStyle({
    display: 'table-row',
  });
  await expectNoOverflow(canvasElement);
});

/** @param {number} width - Window width in CSS pixels
 * @param {StoryObj['parameters']} parameters - Parameters for the story
 * @returns {Pick<StoryObj, 'parameters' | 'globals'>} Fixed story viewport */
const viewportAt = (width, parameters) => ({
  parameters: {
    ...parameters,
    viewport: {
      options: {
        checked: {
          name: `${width} px`,
          styles: { width: `${width}px`, height: '800px' },
          type: width < 600 ? 'mobile' : 'desktop',
        },
      },
    },
  },
  globals: { viewport: { value: 'checked', isRotated: false } },
});

/** Open every tab at one window width, and with less room beside a sidebar.
 * @param {number} width - Window width
 * @returns {StoryObj} Wide content in all tabs */
const atWidth = width => ({
  ...viewportAt(width, {
    entries: [...all, ...manyRetired(60)],
  }),
  play: async ({ canvas, canvasElement }) => {
    await expect(window.innerWidth).toBe(width);
    const list = /** @type {HTMLElement} */ (canvasElement.firstElementChild);
    for (const name of ['Active', 'Waiting', 'Landing', 'Failed', 'History']) {
      await open(canvas, name);
      await loaded(canvasElement);
      for (const room of [0, 40, 250]) {
        if (width - room >= 300) {
          list.style.marginInlineEnd = `${room}px`;
          await expectNoOverflow(canvasElement);
        }
      }
      list.style.marginInlineEnd = '';
    }
  },
});
export const Width1280 = atWidth(1280);
export const Width900 = atWidth(900);
export const Width390 = atWidth(390);

const longBranch =
  'release/2027-01-keep-the-selected-project-in-the-picker-after-navigation';

/** A branch name longer than the card leaves the project's name whole and the
 * header's controls in view, and turning the grant on shares their row.
 * @type {StoryObj<typeof MergeTable>} */
export const LongBranchGrantOff = {
  ...viewportAt(390, { entries: [] }),
  render: () =>
    page([
      lane(
        [
          entry('j_review', 'waiting', { grantReview: 'waiting' }),
          entry('j_ask', 'needs decision', { decisionRef: 'LAND' }),
        ],
        { base: longBranch, approvalMode: 'standing', approvalHours: 8 }
      ),
    ]),
  play: async ({ canvas, canvasElement }) => {
    await expect(window.innerWidth).toBe(390);
    await expectNoOverflow(canvasElement);
    const project = canvasElement.querySelector('.merge-name h2 .truncate');
    await expect(project?.scrollWidth).toBe(project?.clientWidth);
    const turnOn = canvas.getByRole('button', { name: 'Approve for 8 h' });
    await expect(turnOn.parentElement).toBe(
      canvas.getByRole('button', { name: 'Include waiting work (1)' })
        .parentElement
    );
    const edge = canvasElement
      .querySelector('.merge-lane')
      ?.getBoundingClientRect().right;
    for (const control of canvasElement.querySelectorAll(
      '.merge-head button'
    )) {
      await expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(
        Number(edge)
      );
    }
  },
};

/** @param {number} width - Window width in CSS pixels
 * @returns {StoryObj} Job titles remain pointer targets in selection mode */
const selectedTitlesAt = width => {
  const entries = [landing[0], waiting[0], waiting[2]];
  return {
    ...viewportAt(width, { entries }),
    play: async ({ canvas, canvasElement }) => {
      await expect(window.innerWidth).toBe(width);
      await loaded(canvasElement);
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      await canvas.findByRole('checkbox', {
        name: 'Select all entries on this page',
      });
      for (const { title } of entries) {
        const link = canvas.getByRole('link', { name: title });
        link.scrollIntoView({ block: 'center' });
        const box = link.getBoundingClientRect();
        await expect(box.width, title).toBeGreaterThanOrEqual(96);
        await expect(
          link.contains(document.elementFromPoint(box.left + 4, box.top + 4))
        ).toBe(true);
      }
    },
  };
};
export const SelectedTitles780 = selectedTitlesAt(780);
export const SelectedTitles800 = selectedTitlesAt(800);

/** @type {StoryObj<typeof MergeTable>} */
export const AutomaticLanding = {
  render: () =>
    page([
      lane(
        [
          entry('j_review', 'needs decision', {
            title: 'Improve keyboard navigation',
            candidate: 'b'.repeat(40),
            decisionRef: 'LAND',
            change: landingChange,
            grantReview: 'waiting',
            grantReason:
              'Reviewed before approval. Include waiting work or approve this landing separately.',
          }),
        ],
        {
          approvalMode: 'automatic',
          requiredChecks: ['build', 'test'],
          grant: {
            actor: 'person:owner',
            automatic: true,
            until: Number.MAX_SAFE_INTEGER,
          },
        }
      ),
    ]),
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Automatic landing · On')).toBeVisible();
    await expect(canvas.getByText('1 local, 2 GitHub checks')).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Include waiting work (1)' })
    ).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: 'Revoke automatic landing' })
    ).toBeVisible();
    const approveAll = canvas.getByRole('button', {
      name: /Approve all waiting/,
    });
    await expect(approveAll).toBeVisible();
    await expect(approveAll.closest('.control-row')).not.toBeNull();
    await expect(approveAll.querySelectorAll('svg path')).toHaveLength(2);
  },
};

const expired = [
  lane(
    [
      entry('j_review', 'needs decision', {
        title: 'Improve keyboard navigation',
      }),
    ],
    {
      grantPreview: { github: 'passing', reviews: [] },
      approvalMode: 'standing',
      approvalHours: 8,
      grant: { actor: 'person:owner', until: 1 },
    }
  ),
];

/** @type {StoryObj<typeof MergeTable>} */
export const ExpiredGrant = {
  render: () => page(expired),
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue(expired);
    return () => {
      get.mockRestore();
    };
  },
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('Approval window expired')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Approve for 8 h' })
    );
    const screen = within(canvasElement.ownerDocument.body);
    const dialog = await screen.findByRole('dialog', {
      name: /Start standing approval.*for 8 hours/,
    });
    await expect(
      within(dialog).getByText(
        /The approval window starts when the grant is saved\./
      )
    ).toBeVisible();
    const confirm = await within(dialog).findByRole('button', {
      name: 'Start approval',
    });
    await expect(confirm).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  },
};

/** Who operates the project can stop a grant, and only an owner can give one.
 * @type {StoryObj<typeof MergeTable>} */
export const GrantForOperator = {
  parameters: {
    rights: { admin: false, actions: ['operate'], projects: null },
  },
  render: () =>
    page(
      [{ until: Number.MAX_SAFE_INTEGER }, { until: 1 }].map((grant, i) =>
        lane(
          [
            entry('j_review', 'needs decision', {
              decisionRef: 'LAND',
              landingDenied: 'Only an owner can approve landings here.',
              grantReview: 'waiting',
              grantReason: 'Reviewed before approval.',
            }),
          ],
          {
            key: `lane${i}`,
            base: i ? 'next' : 'main',
            approvalMode: 'automatic',
            grant: { actor: 'person:owner', automatic: true, ...grant },
          }
        )
      )
    ),
  play: async ({ canvas, canvasElement }) => {
    // Only the active grant can be revoked.
    await expect(
      canvas.getByRole('button', { name: 'Revoke automatic landing' })
    ).toBeVisible();
    await expect(
      canvasElement.querySelector('.merge-approval')
    ).toHaveTextContent(/Approved by .* until revoked/);
    await expect(canvas.getByText('Approval window expired')).toBeVisible();
    await expect(
      canvas.queryByRole('button', {
        name: /Enable automatic|Include waiting|Approve/,
      })
    ).toBeNull();
    await expect(
      canvas.getAllByText('Only an owner can approve landings here.')
    ).toHaveLength(2);
    await expectNoOverflow(canvasElement);
  },
};

/** @type {StoryObj<typeof MergeTable>} */
export const GrantForViewer = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  render: () =>
    page([
      lane([entry('j_review', 'waiting')], {
        approvalMode: 'automatic',
        grant: {
          actor: 'person:owner',
          automatic: true,
          until: Number.MAX_SAFE_INTEGER,
        },
      }),
    ]),
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Automatic landing · On')).toBeVisible();
    await expect(canvas.queryByRole('button', { name: /Revoke/ })).toBeNull();
  },
};

const blockedByGitHub =
  'The standing approval does not apply, so a person has to approve this. The protection of main names no required check. Add a required status check in a GitHub ruleset or classic branch protection, or turn off waitForRequiredCI for personal approvals.';
const candidate = 'b'.repeat(40);
const lastCheckNotice = 'No required GitHub checks at the last check';
const lastCheckResult =
  'GitHub reported no required status checks at the last check for this candidate.';
const coveredReview = entry('j_covered', 'needs decision', {
  title: 'Update the shortcuts guide',
  grantReview: 'covered',
  reason: blockedByGitHub,
  candidate,
  unproven: candidate,
});
const earlierReview = entry('j_earlier', 'waiting', {
  title: 'Fix focus in the search box',
  grantReview: 'waiting',
});
const standing = {
  approvalMode: 'standing',
  approvalHours: 168,
  grant: { actor: 'passkey:Robin', until: Date.now() + 2 * 3600000 },
  waitingScope: 'confirmed-waiting-scope',
};

/** @param {any} shown - Queue the page renders
 * @returns {any} The same queue as the grant preview answers it */
const previewed = shown => ({
  ...shown,
  grantPreview: {
    github: 'passing',
    reviews: shown.entries
      .filter((/** @type {any} */ row) => !row.approved)
      .map((/** @type {{id:string}} */ { id }) => ({
        id,
        key: id,
      })),
  },
});

/** @param {any} shown - Queue the page renders
 * @returns {() => void} Restores the API after answering the preview */
function answerPreview(shown) {
  const get = api.get;
  const spy = spyOn(api, 'get').mockImplementation((path, options) =>
    path.startsWith('/merge-queue?')
      ? Promise.resolve([previewed(shown)])
      : get(path, options)
  );
  return () => {
    spy.mockRestore();
  };
}

const renewable = lane(
  [
    coveredReview,
    ...Array.from({ length: 9 }, (_, i) =>
      entry(`j_waiting_${i}`, 'waiting', { grantReview: 'waiting' })
    ),
  ],
  {
    ...standing,
    checks: [
      ['npm', 'ci'],
      ['npm', 'test'],
      ['npm', 'run', 'lint'],
      ['npm', 'run', 'typecheck'],
      ['npm', 'run', 'build'],
    ],
  }
);

/** @type {StoryObj<typeof MergeTable>} */
export const StandingApproval = {
  render: () => page([renewable]),
  beforeEach: () => answerPreview(renewable),
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('5 local checks')).toBeVisible();
    await expect(canvas.getByText(lastCheckNotice)).toBeVisible();
    const renew = canvas.getByRole('button', { name: /^Renew until / });
    const include = canvas.getByRole('button', {
      name: 'Include waiting work (9)',
    });
    const revoke = canvas.getByRole('button', {
      name: 'Revoke standing approval',
    });
    await expect(renew.parentElement).toBe(include.parentElement);
    await expect(revoke.parentElement).not.toBe(include.parentElement);
    const includeBox = include.getBoundingClientRect();
    const revokeBox = revoke.getBoundingClientRect();
    await expect(
      revokeBox.left > includeBox.right || revokeBox.top > includeBox.bottom
    ).toBe(true);
    await expect(
      canvas.getByText(lastCheckNotice).parentElement
    ).toHaveTextContent(
      'Add a required status check in GitHub branch protection or a ruleset'
    );
    await expectNoOverflow(canvasElement);
    await userEvent.click(renew);
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      'dialog'
    );
    await expect(dialog).toHaveAccessibleName(
      /^Renew standing approval.*for 168 hours/
    );
    await expect(
      within(dialog).getByText(
        /The approval window starts when the grant is saved\./
      )
    ).toBeVisible();
    await expect(
      within(dialog).getByText(
        'The 1 waiting review covered by the current grant will need individual approval after renewal.'
      )
    ).toBeVisible();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof MergeTable>} */
export const StandingApprovalWithoutLocalChecks = {
  render: () => page([{ ...renewable, checks: [], requiredChecks: ['build'] }]),
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('No local checks run')).toBeVisible();
    await expect(canvas.getByText('1 GitHub check')).toBeVisible();
    await expectNoOverflow(canvasElement);
  },
};

const savedUntil = Date.now() + 168 * 3600000 + 5 * 60000;
const arrivedReview = entry('j_arrived', 'waiting', {
  title: 'Restore the last selected filter',
  grantReview: 'waiting',
});

/** Reproduce the refreshed queue after the server saves the included review.
 * @param {{approvalMode:string,allowBaselineFailures?:boolean,arrived:boolean}} props - Saved policy and whether another review joins before the preview
 * @returns {VNode} The replacement grant with its saved expiry */
function IncludesWaitingStory({
  approvalMode,
  allowBaselineFailures,
  arrived,
}) {
  const [included, setIncluded] = useState(false);
  let until = included ? savedUntil : standing.grant.until;
  if (approvalMode === 'automatic') {
    until = Number.MAX_SAFE_INTEGER;
  }
  return page(
    [
      lane(
        [
          coveredReview,
          included
            ? { ...earlierReview, grantReview: 'covered' }
            : earlierReview,
          ...(included && arrived
            ? [{ ...arrivedReview, grantReview: 'covered' }]
            : []),
        ],
        {
          ...standing,
          approvalMode,
          allowBaselineFailures,
          checks: allowBaselineFailures === undefined ? [] : [['npm', 'test']],
          grant: {
            ...standing.grant,
            until,
          },
        }
      ),
    ],
    async () => setIncluded(true)
  );
}

/** @param {'standing'|'automatic'} approvalMode - Grant to replace
 * @param {boolean} [allowBaselineFailures] - Local checks when specified
 * @param {boolean} [arrived] - Whether a new review joins before the preview
 * @returns {StoryObj<typeof MergeTable>} Confirmation and save of the complete snapshot */
const includesWaiting = (
  approvalMode,
  allowBaselineFailures,
  arrived = false
) => ({
  render: () =>
    html`<${IncludesWaitingStory}
      ...${{ approvalMode, allowBaselineFailures, arrived }}
    />`,
  beforeEach: () => {
    const previous = authState.peek();
    const get = api.get;
    const shown = lane(
      [coveredReview, earlierReview, ...(arrived ? [arrivedReview] : [])],
      {
        ...standing,
        approvalMode,
        allowBaselineFailures,
        checks: allowBaselineFailures === undefined ? [] : [['npm', 'test']],
      }
    );
    const state = spyOn(api, 'get').mockImplementation((path, options) => {
      if (path === '/auth/state') {
        return Promise.resolve({ authenticated: false });
      }
      return path.startsWith('/merge-queue?')
        ? Promise.resolve([previewed(shown)])
        : get(path, options);
    });
    const value = new Uint8Array([1]).buffer;
    const passkey = spyOn(navigator.credentials, 'get').mockResolvedValue(
      /** @type {Credential} */ ({
        id: 'test',
        type: 'public-key',
        rawId: value,
        response: {
          authenticatorData: value,
          clientDataJSON: value,
          signature: value,
        },
        getClientExtensionResults: () => ({}),
      })
    );
    const post = spyOn(api, 'post').mockImplementation(async (path, body) => {
      if (path === '/auth/login/options') {
        return { ceremonyId: 'test', options: { challenge: 'AQ' } };
      }
      if (path === '/auth/login/verify') {
        return { ok: true };
      }
      if (path === '/merge-queue') {
        await expect(body).toMatchObject({
          action: 'grant',
          includeWaiting: true,
          scope: standing.waitingScope,
          hours:
            approvalMode === 'standing' ? standing.approvalHours : undefined,
        });
        return { ok: true };
      }
      throw new Error(`Unexpected request to ${path}`);
    });
    return () => {
      post.mockRestore();
      passkey.mockRestore();
      state.mockRestore();
      authState.value = previous;
    };
  },
  play: async ({ canvas, canvasElement }) => {
    let policy =
      'Required GitHub checks must pass. GitHub must require at least one status check.';
    if (allowBaselineFailures !== undefined) {
      policy = allowBaselineFailures
        ? 'Local checks must pass or match existing failures on the target branch.'
        : 'Local checks must pass.';
    }
    await expect(
      canvas.getByText(
        allowBaselineFailures === undefined
          ? 'No local checks run'
          : '1 local check'
      )
    ).toBeVisible();
    await expectNoOverflow(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Include waiting work (1)' })
    );
    const dialog = await within(canvasElement.ownerDocument.body).findByRole(
      approvalMode === 'automatic' ? 'alertdialog' : 'dialog'
    );
    const confirmation = within(dialog);
    const listed = confirmation.getAllByRole('listitem');
    await expect(listed).toHaveLength(arrived ? 3 : 2);
    await expect(listed[0]).toHaveTextContent('Update the shortcuts guide');
    await expect(
      confirmation.getByRole('checkbox', { name: /Keep .* covered/ })
    ).toBeChecked();
    await expect(listed[1]).toHaveTextContent('Fix focus in the search box');
    await expect(
      confirmation.getByText(policy, { exact: false })
    ).toBeVisible();
    if (approvalMode === 'standing') {
      await expect(dialog).toHaveAccessibleName(
        /^Renew standing approval.*for 168 hours/
      );
      await expect(
        confirmation.getByText(
          /The approval window starts when the grant is saved\./
        )
      ).toBeVisible();
    }
    await userEvent.click(
      confirmation.getByRole('button', { name: 'Save landing grant' })
    );
    const notice = await canvas.findByText('Waiting work included');
    await expect(notice.parentElement).toHaveTextContent(policy);
    if (approvalMode === 'standing') {
      const expires = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(savedUntil);
      await expect(
        canvas.getByText(`until ${expires}`, { exact: false })
      ).toBeVisible();
    }
    await expect(
      canvas.getByText(
        arrived
          ? /includes 2 additional reviews/
          : /includes 1 additional review/
      )
    ).toBeVisible();
    await waitFor(() =>
      expect(
        canvas.queryByRole('button', { name: /Include waiting work/ })
      ).toBeNull()
    );
    await expect(canvas.getByText(lastCheckNotice)).toBeVisible();
  },
});
export const IncludesWaitingWork = includesWaiting('standing');
export const IncludesWaitingWorkAutomatic = includesWaiting('automatic');
export const IncludesNewlyWaitingReview = includesWaiting(
  'standing',
  undefined,
  true
);
export const IncludesWaitingWorkMatchingFailures = includesWaiting(
  'standing',
  true
);
export const IncludesWaitingWorkPassingChecks = includesWaiting(
  'standing',
  false
);

/** @param {'standing'|'automatic'} approvalMode - Active grant on reload
 * @param {boolean} approved - Whether an owner has since approved the candidate
 * @returns {StoryObj<typeof MergeTable>} A saved result after the host rules change */
const savedCheckResult = (approvalMode, approved) => {
  const shown = lane(
    [
      {
        ...coveredReview,
        base: 'a'.repeat(40),
        ...(approved && {
          approved: 'passkey:Robin',
          approvedBase: 'a'.repeat(40),
          approvedHead: candidate,
        }),
      },
      earlierReview,
    ],
    {
      ...standing,
      approvalMode,
      grant: { ...standing.grant, since: coveredReview.reviewedAt },
    }
  );
  return {
    render: () => page([shown]),
    beforeEach: () => answerPreview(shown),
    play: async ({ canvas, canvasElement }) => {
      await expect(
        canvas.getByText(
          `${approvalMode === 'automatic' ? 'Automatic landing' : 'Standing approval'} · On`
        )
      ).toBeVisible();
      if (approved) {
        await expect(canvas.queryByText(lastCheckNotice)).toBeNull();
      } else {
        const notice = canvas.getByText(lastCheckNotice).parentElement;
        await expect(notice).toHaveTextContent('Add a required status check');
        await expect(notice).toHaveTextContent(
          'This candidate still needs individual approval.'
        );
      }
      const row = await canvas.findByRole('row', {
        name: /Update the shortcuts guide/,
      });
      const work = within(row);
      await expect(
        work.getByText(lastCheckResult, { selector: '.merge-reason' })
      ).toBeVisible();
      await expect(work.queryByText('Standing landing approval')).toBeNull();
      if (approved) {
        await expect(work.getByText('Landing approved')).toBeVisible();
      } else {
        await expect(work.queryByText('Landing approved')).toBeNull();
      }
      const badge = work.getByText('Blocked', { selector: '.badge' });
      badge.focus();
      await expect(badge).toHaveFocus();
      const tooltip = await work.findByRole('tooltip');
      await expect(tooltip).toHaveTextContent(lastCheckResult);
      await expect(tooltip).not.toHaveTextContent(
        'Add a required status check'
      );
      const spoken = badge.querySelector('.sr-only');
      await expect(spoken).toHaveTextContent(lastCheckResult);
      await expect(spoken).not.toHaveTextContent('Add a required status check');
      await userEvent.keyboard('{Escape}');
      await expectNoOverflow(canvasElement);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Include waiting work (1)' })
      );
      const dialog = await within(canvasElement.ownerDocument.body).findByRole(
        approvalMode === 'automatic' ? 'alertdialog' : 'dialog'
      );
      await expect(dialog).toHaveAccessibleName(
        approvalMode === 'automatic'
          ? /^Include waiting work/
          : /^Renew standing approval.*for 168 hours/
      );
      await expect(dialog).toHaveTextContent(
        'GitHub must require at least one status check.'
      );
      await expect(dialog).not.toHaveTextContent('Add a required status check');
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Cancel' })
      );
    },
  };
};
export const SavedStandingCheckNeedsApproval = savedCheckResult(
  'standing',
  false
);
export const SavedStandingCheckAfterApproval = savedCheckResult(
  'standing',
  true
);
export const SavedAutomaticCheckNeedsApproval = savedCheckResult(
  'automatic',
  false
);
export const SavedAutomaticCheckAfterApproval = savedCheckResult(
  'automatic',
  true
);

const individualNotice = 'Some work needs individual approval';
const waitingNotice = 'Waiting for GitHub checks';

/** @param {object} state - Candidate check state on the queue row
 * @param {string} [notice] - Expected header notice, if any
 * @returns {StoryObj<typeof MergeTable>} Header uses the current candidate state */
const grantCheckState = (state, notice) => ({
  render: () =>
    page([
      lane(
        [
          entry('j_check', 'needs decision', {
            category: 'Waiting',
            grantReview: 'covered',
            candidate,
            checksWait: { candidate, since: 1 },
            ...state,
          }),
        ],
        standing
      ),
    ]),
  play: async ({ canvas }) => {
    const jump = canvas.queryByRole('button', { name: 'Show waiting entries' });
    if (notice) {
      await userEvent.click(/** @type {HTMLElement} */ (jump));
      await waitFor(() =>
        expect(
          canvas.getByRole('button', { name: /^Waiting/ })
        ).toHaveAttribute('aria-pressed', 'true')
      );
    } else {
      await expect(jump).toBeNull();
    }
    for (const title of [individualNotice, waitingNotice]) {
      if (title === notice) {
        await expect(canvas.getByText(title)).toBeVisible();
      } else {
        await expect(canvas.queryByText(title)).toBeNull();
      }
    }
  },
});
export const GrantCheckFailed = grantCheckState(
  {
    unproven: candidate,
    reason:
      'The standing approval does not apply, so a person has to approve this. Required CI failed.',
  },
  individualNotice
);
export const GrantCheckPending = grantCheckState(
  {
    reason: `The standing approval waits for the required checks of ${candidate}`,
  },
  waitingNotice
);
export const GrantSelectedCheckPending = grantCheckState(
  {
    checksWait: undefined,
    reason: 'Waiting for successful GitHub checks: build',
  },
  waitingNotice
);
export const GrantCheckHistory = grantCheckState({
  unproven: 'a'.repeat(40),
  checksWait: { candidate: 'a'.repeat(40), since: 1 },
});
export const GrantCheckSettled = grantCheckState({});

/** @param {boolean} pending - Whether the batch tip's checks are pending
 * @returns {StoryObj<typeof MergeTable>} Header for a batch with mixed approval */
const mixedApprovalBatch = pending => ({
  render: () =>
    page([
      lane(
        [
          entry('j_earlier', 'needs decision', {
            title: 'Fix focus in the search box',
            category: 'Waiting',
            grantReview: 'waiting',
            grantReason: 'Reviewed before approval.',
            decisionRef: 'decision-earlier',
          }),
          entry('j_individual', 'needs decision', {
            title: 'Update the shortcuts guide',
            category: 'Waiting',
            grantReview: 'covered',
            approved: 'passkey:Robin',
          }),
          entry('j_covered', 'needs decision', {
            title: 'Refresh the navigation',
            category: 'Waiting',
            grantReview: 'covered',
            candidate,
            reason: pending
              ? `The standing approval waits for the required checks of ${candidate}`
              : undefined,
          }),
        ],
        standing
      ),
    ]),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText(pending ? waitingNotice : individualNotice)
    ).toBeVisible();
    await expect(
      canvas.queryByText(pending ? individualNotice : waitingNotice)
    ).toBeNull();
  },
});
export const MixedApprovalChecksPending = mixedApprovalBatch(true);
export const MixedApprovalChecksPassed = mixedApprovalBatch(false);

/** @type {StoryObj} */
export const WaitingLandingResults = {
  parameters: {
    entries: ['4SQX', 'R73B', 'P91F'].map((ref, i) =>
      entry(`j_waiting_${i}`, 'needs decision', { decisionRef: ref })
    ),
  },
  render: (_, { parameters }) => {
    const [entries, setEntries] = useState(parameters.entries);
    return page([lane(entries)], async () => setEntries([]));
  },
  play: async ({ canvas, canvasElement }) => {
    const post = spyOn(api, 'post').mockResolvedValue({
      decided: ['4SQX'],
      skipped: [
        { id: 'R73B', reason: 'The tested candidate changed.' },
        { id: 'P91F', reason: 'This request was already decided.' },
      ],
    });
    try {
      const approve = await canvas.findByRole('button', {
        name: 'Approve all waiting landings (3)',
      });
      await userEvent.click(approve);
      const dialog = await within(canvasElement.ownerDocument.body).findByRole(
        'dialog',
        { name: 'Approve waiting landings?' }
      );
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Approve 3 landings' })
      );
      const report = await canvas.findByRole('region', {
        name: '1 landing approved, 2 skipped',
      });
      const results = within(report);
      await expect(
        results.getByRole('link', { name: 'Refresh the navigation 0' })
      ).toHaveAttribute('href', '#/jobs/j_waiting_0');
      await expect(
        results.getByText(/The tested candidate changed/)
      ).toBeVisible();
      await expect(
        results.getByText(/This request was already decided/)
      ).toBeVisible();
      await expect(approve).not.toBeInTheDocument();
      await userEvent.click(
        results.getByRole('button', { name: 'Dismiss results' })
      );
      await expect(report).not.toBeInTheDocument();
    } finally {
      post.mockRestore();
    }
  },
};
