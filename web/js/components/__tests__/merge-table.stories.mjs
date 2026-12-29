import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location as route } from '../../lib/router.mjs';
import { MergeList } from '../../pages/queue/merge-panel.mjs';
import { MergeTable, RetiredTable } from '../../pages/queue/merge-table.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { expectAttached } from './attached-pager.mjs';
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
 * @returns {VNode} Markup for the merge list.
 */
const page = lanes =>
  html`<${MergeList}
      projects=${[{ id: 'project', name: 'Dashboard', sourceKind: 'git', source: 'https://github.com/example/dashboard' }]}
      resource=${{ data: lanes, reload: async () => {} }}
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

export const Active = tab('', all, async ({ canvas }) => {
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
    document.querySelectorAll('.merge-work > .merge-line:first-child a'),
    title => Math.round(title.getBoundingClientRect().left)
  );
  await expect(document.querySelector('.merge-grip')).not.toBeNull();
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
  await expect(approve).toHaveTextContent('Approve Land');
  await expect(approve).toHaveClass('primary');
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
  await expect(
    dialog.getByRole('button', { name: 'Confirm with passkey' })
  ).toBeVisible();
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
    const reason = canvas.getByText(ownWork.split('. ')[0]);
    await expect(reason).toBeVisible();
    await expect(reason).toHaveClass('merge-reason');
    await userEvent.hover(reason);
    const tip = await canvas.findByRole('tooltip');
    await expect(tip).toHaveTextContent(ownWork);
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

/** One request and one confirmation cover the whole group.
 * @param {string} name - Button
 * @param {string} title - Dialog title
 * @param {string} confirm - Confirming button
 * @param {string} action - Queue command
 * @returns {StoryObj} Bulk change of the failed work */
const bulk = (name, title, confirm, action) => ({
  parameters: { entries: [...waiting, ...failed], query: '&state=failed' },
  render: (_, { parameters }) => page([lane(parameters.entries)]),
  play: async ({ canvas, canvasElement }) => {
    const post = spyOn(api, 'post').mockResolvedValue({ ok: true });
    try {
      await userEvent.click(canvas.getByRole('button', { name }));
      const screen = within(canvasElement.ownerDocument.body);
      const dialog = await screen.findByRole(
        action === 'remove-failed' ? 'alertdialog' : 'dialog',
        { name: title }
      );
      await expect(post).not.toHaveBeenCalled();
      await userEvent.click(
        within(dialog).getByRole('button', { name: confirm })
      );
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      const [path, body] = post.mock.calls[0];
      await expect(path).toBe('/merge-queue');
      await expect(body).toMatchObject({ action, id: 'project', base: 'main' });
    } finally {
      post.mockRestore();
    }
  },
});
export const RemoveAllFailed = bulk(
  'Remove all failed',
  'Remove 4 failed entries?',
  'Remove all failed',
  'remove-failed'
);
export const RetryAllFailed = bulk(
  'Retry all',
  'Retry 4 failed entries?',
  'Retry all',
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

const hour = 3600000;
const reviewedAt = Date.now() - 3 * hour;
const failedAt = reviewedAt + hour;
const stateAt = failedAt + hour / 2;
const clockRepair = {
  stage: 'parked',
  attempts: [],
  report: { files: ['app.mjs'] },
};
const failureClockCases = [
  {
    title: 'Legacy failure with a retention timestamp',
    fields: { failedAt },
    at: reviewedAt,
    event: 'Reviewed',
  },
  {
    title: 'Legacy failure with conflict details',
    fields: { failedAt, repair: clockRepair },
    at: reviewedAt,
    event: 'Reviewed',
  },
  {
    title: 'Failure with a recorded transition',
    fields: { failedAt, stateAt },
    at: stateAt,
    event: 'Failed',
  },
];
const removedFailure = retired('j_clock_removed', 'removed', {
  title: 'Removed failure with conflict details',
  reviewedAt,
  repair: clockRepair,
  stateAt,
});

export const LegacyFailureClocks = tab(
  'failed',
  [
    ...failureClockCases.map(({ title, fields }, i) =>
      entry(`j_clock_${i}`, 'failed', { title, reviewedAt, ...fields })
    ),
    removedFailure,
  ],
  async ({ canvas }) => {
    for (const { title, fields, at, event } of failureClockCases) {
      const row = canvas.getByRole('row', { name: new RegExp(title) });
      const clock = within(row).getByRole('time');
      await expect(clock).toHaveAttribute(
        'datetime',
        new Date(at).toISOString()
      );
      await userEvent.hover(clock);
      const tip = await canvas.findByRole('tooltip');
      await expect(tip).toHaveTextContent(new RegExp(`^${event} ·`));
      await userEvent.unhover(clock);
      if (fields.repair) {
        await expect(
          within(row).getByRole('button', { name: /^Conflict in 1 file/ })
        ).toBeVisible();
      }
    }

    await open(canvas, 'History');
    const row = await canvas.findByRole('row', {
      name: /Removed failure with conflict details/,
    });
    await expect(within(row).getByRole('time')).toHaveAttribute(
      'datetime',
      new Date(stateAt).toISOString()
    );
    await expect(within(row).getByText('Robin')).toBeVisible();
    await expect(within(row).queryByText('Time not recorded')).toBeNull();
    await userEvent.click(
      within(row).getByRole('button', { name: /^Conflict in 1 file/ })
    );
    const dialog = await within(document.body).findByRole('dialog', {
      name: 'Conflict in 1 file',
    });
    await expect(dialog).toHaveTextContent('app.mjs');
  }
);

const rejection =
  'The lightweight review rejected the result in CHANGELOG.md. Queue a fix or submit the change on the current target for a new review';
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
  await expect(
    removed.closest('tr')?.querySelector('.merge-work')
  ).toHaveTextContent('1h ago');
  await userEvent.hover(within(removed).getByText('Removed'));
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
    await expect(first.getByRole('switch', automatic)).toBeVisible();
    await expect(second.queryByRole('switch', automatic)).toBeNull();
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

/** Open every tab at one window width, and with less room beside a sidebar.
 * @param {number} width - Window width
 * @returns {StoryObj} Wide content in all tabs */
const atWidth = width => ({
  parameters: {
    entries: [...all, ...manyRetired(60)],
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
    await expect(canvas.getByRole('button', { name: 'Revoke' })).toBeVisible();
    await expect(
      canvas.getByRole('button', { name: /Approve all waiting/ })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof MergeTable>} */
export const ExpiredGrant = {
  render: () =>
    page([
      lane(
        [
          entry('j_review', 'needs decision', {
            title: 'Improve keyboard navigation',
          }),
        ],
        {
          approvalMode: 'standing',
          approvalHours: 8,
          grant: { actor: 'person:owner', until: 1 },
        }
      ),
    ]),
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText('Approval window expired')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Approve for 8 h' })
    );
    const screen = within(canvasElement.ownerDocument.body);
    const confirm = await screen.findByRole('button', {
      name: 'Confirm with passkey',
    });
    await expect(confirm).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  },
};

export const ConflictNeedsAPerson = tab(
  'failed',
  [
    entry('j_repair_stopped', 'failed', {
      title: 'Update the queue guide',
      stateAt: Date.now() - 6.5 * 3600000,
      priority: 901,
      reason:
        'Conflicts with main in docs/README.md, web/README.md, src/README.md.',
      work: {
        kind: 'fix',
        job: 'j_fix',
        state: 'cancelled',
        text: 'Fix cancelled',
        note: 'Run it again, or retry this entry.',
      },
      repair: {
        stage: 'parked',
        attempts: [],
        report: {
          hunks: ['docs', 'web', 'src'].map(dir => ({
            path: `${dir}/README.md`,
            main: 'old',
            incoming: 'new',
          })),
        },
      },
    }),
  ],
  async ({ canvas }) => {
    const row = canvas
      .getByRole('link', { name: 'Update the queue guide' })
      .closest('tr');
    const work = row?.querySelector('.merge-work');
    const status = row?.querySelector('.merge-state');
    if (!(status instanceof HTMLElement)) {
      throw new Error('Missing status');
    }
    await expect(work).toHaveTextContent('6h ago');
    await expect(work).toHaveTextContent('P0');
    await expect(work).not.toHaveTextContent(/conflict/i);
    await expect(status).toHaveTextContent('Fix cancelled');
    await expect(status).toHaveTextContent(
      'Run it again, or retry this entry.'
    );
    const conflicts = within(status).getByRole('button', {
      name: 'Conflicts with main in 3 files · stopped, needs a person',
    });
    await userEvent.click(conflicts);
    const dialog = canvas.getByRole('dialog', { name: 'Conflict in 3 files' });
    await expect(
      within(dialog).getByText('docs/README.md · 1 conflict')
    ).toBeVisible();
  }
);

const signingReason =
  "Conflicts with main in package-lock.json: only node n_test, which holds the project's signing key, may run the command that regenerates them, but it takes no jobs (drained). Let it take jobs and retry, or turn off requireSignature so that another node builds it.";

export const SigningNodeConflict = tab(
  'failed',
  [
    entry('j_generated_conflict', 'failed', {
      title: 'Update dependencies',
      reason: signingReason,
      repair: {
        stage: 'parked',
        attempts: [],
        report: { files: ['package-lock.json'], hunks: [] },
      },
    }),
  ],
  async ({ canvas }) => {
    await expect(
      canvas.getByText(
        'Let it take jobs and retry, or turn off requireSignature so that another node builds it.'
      )
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', {
        name: 'Conflicts with main in 1 file · stopped, needs a person',
      })
    );
    const dialog = canvas.getByRole('dialog', { name: 'Conflict in 1 file' });
    await expect(within(dialog).getByText(signingReason)).toBeVisible();
    await expect(
      within(dialog).getByText('package-lock.json', { selector: 'code' })
    ).toBeVisible();
  }
);
