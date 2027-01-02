import { useState } from 'preact/hooks';
import { expect, spyOn, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { setQuery } from '../../lib/router.mjs';
import { toasts } from '../../lib/toast.mjs';
import { FollowupsList, FollowupsPage } from '../../pages/followups.mjs';
import { ConfirmHost, openDialogs } from '../dialog.mjs';
import { Toasts } from '../toasts.mjs';
import { expectAttached } from './attached-pager.mjs';
import { restoreSpies } from './restore-spies.mjs';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

export default {
  title: 'Jobs/ReviewFollowups',
  component: FollowupsPage,
};

const item = {
  id: 'a'.repeat(64),
  project: 'Dashboard',
  projectId: 'web',
  createdAt: Date.now() - 3600000,
  canExport: true,
  workId: 'j_work',
  reviewId: 'j_review',
  rule: 'concurrent-actors',
  fileUrl: 'https://github.com/example/dashboard/blob/main/editor.mjs#L12',
  finding: {
    class: 'stale-write',
    severity: 'medium',
    location: { file: 'editor.mjs', line: 12 },
    suggestion: 'Preserve the draft when the server reports a conflict.',
    reproduction: 'Edit the same draft in two tabs and save both.',
  },
};

/** @type {StoryObj} */
export const Registered = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ items: [item] });
    setQuery({ view: 'agents' });
    return () => {
      get.mockRestore();
      setQuery({ view: null });
    };
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    const file = await canvas.findByRole('link', { name: 'editor.mjs:12' });
    await expect(file).toHaveAttribute('href', item.fileUrl);
    await expect(canvas.getByRole('link', { name: 'Work item' })).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Review report' })
    ).toBeVisible();
  },
};

const detail = {
  ...item,
  finding: { ...item.finding, suggestion: 'Verify the saved draft.' },
};

function FollowupsNavigation() {
  const [id, setId] = useState(/** @type {string|undefined} */ (undefined));
  return html`
    ${!id && html`<button onClick=${() => setId(item.id)}>Open follow-up</button>`}
    <div
      onClick=${(/** @type {MouseEvent} */ event) => {
        if (
          event.target instanceof HTMLAnchorElement &&
          event.target.textContent === 'All follow-ups'
        ) {
          event.preventDefault();
          setId(undefined);
        }
      }}
    >
      <${FollowupsPage} id=${id} />
    </div>
  `;
}

/** @type {StoryObj} */
export const RouteNavigation = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path =>
      path === `/followups/${item.id}` ? detail : { items: [item] }
    );
    return () => get.mockRestore();
  },
  render: () => html`<${FollowupsNavigation} />`,
  play: async ({ canvas, userEvent }) => {
    await canvas.findByText(item.finding.suggestion);
    for (const [role, label, expected] of [
      ['button', 'Open follow-up', detail.finding.suggestion],
      ['link', 'All follow-ups', item.finding.suggestion],
    ]) {
      await userEvent.click(canvas.getByRole(role, { name: label }));
      const finding = await canvas.findByText(expected, {
        selector: '.finding-title',
      });
      await expect(finding).toBeVisible();
      if (role === 'button') {
        await expect(
          canvas.getByText(/Dashboard · Overwritten change/)
        ).toBeVisible();
      }
    }
  },
};

/**
 * @param {any[]} items - Example findings
 * @returns {VNode} Markup for the followups list.
 */
const list = items =>
  html`<${FollowupsList}
    items=${items}
    refresh=${() => {}}
    review=${{ enabled: false, convergence: 'strict' }}
  />`;
export const Empty = { render: () => list([]) };
/** @type {StoryObj} */
export const Many = {
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    const selectPage = canvas.getByLabelText('Select page');
    await expect(selectPage).toBeVisible();
    await userEvent.click(canvas.getByLabelText('Select editor.mjs:1'));
    await expect(selectPage).toBePartiallyChecked();
    await userEvent.click(selectPage);
    await expect(canvas.getByText('25 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await expect(canvas.queryByText('25 selected')).toBeNull();
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await userEvent.click(canvas.getByLabelText('Select page'));
    await expect(canvas.getByText('3 selected')).toBeVisible();
    const all = canvas.queryByRole('button', { name: 'Select all matching' });
    if (!all) {
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
    }
    await userEvent.click(
      all ?? canvas.getByRole('menuitem', { name: 'Select all matching' })
    );
    await expect(canvas.getByText('28 selected')).toBeVisible();
  },

  render: () =>
    list(
      Array.from({ length: 28 }, (_, index) => ({
        ...item,
        id: String(index),
        workTitle: 'Improve draft recovery',
        finding: {
          ...item.finding,
          class: index % 2 ? 'draft-loss' : 'stale-write',
          location: { ...item.finding.location, line: index + 1 },
        },
      }))
    ),
};
/** @type {StoryObj} */
export const PagerUnderTable = {
  render: Many.render,
  play: async ({ canvas, canvasElement, userEvent }) => {
    await expectAttached(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('26–28 of 28');
    await expectAttached(canvasElement);
  },
};
export const NoGitHost = {
  render: () => list([{ ...item, canExport: false }]),
};

const longFinding = {
  ...item.finding,
  class: 'failing-check',
  severity: 'critical',
  suggestion: item.finding.suggestion.repeat(6),
  location: { file: `${'deeply-nested/'.repeat(12)}editor.mjs`, line: 12 },
};

/** @type {StoryObj} */
export const WideTableActions = {
  globals: { viewport: { value: 'large' } },
  render: () =>
    list([
      {
        ...item,
        finding: longFinding,
        workTitle: 'Long work title '.repeat(12),
      },
    ]),
  play: async ({ canvas, userEvent, globals }) => {
    const table = canvas.getByRole('table', { name: 'Review follow-ups' });
    const card = /** @type {HTMLElement} */ (table.parentElement);
    const title = canvas.getByText(longFinding.suggestion, {
      selector: '.finding-title',
    });
    const row = /** @type {HTMLElement} */ (title.closest('tr'));
    const actions = within(row);
    const bounds = card.getBoundingClientRect();
    await expect(card.scrollWidth).toBe(card.clientWidth);
    for (const badge of row.querySelectorAll('.badge')) {
      await expect(badge.getBoundingClientRect().height).toBeLessThan(24);
    }
    const links = /** @type {HTMLElement} */ (
      row.querySelector('.finding-source .row-actions')
    );
    await expect(
      Number.parseFloat(getComputedStyle(links).columnGap)
    ).toBeGreaterThan(0);
    const severity = actions.getByText('Critical');
    const category = actions.getByText('Failing check');
    await expect(
      Math.abs(
        severity.getBoundingClientRect().top -
          category.getBoundingClientRect().top
      )
    ).toBeLessThan(2);
    const viewport = globals.viewport.value;
    await expect(row.getBoundingClientRect().height).toBeLessThan(
      viewport === 'large' ? 76 : 200
    );
    const path = `${longFinding.location.file}:12`;
    // Each name says which finding, so a list of buttons can be told apart.
    for (const name of [
      `Fix with an agent ${path}`,
      `Dismiss ${path}`,
      `More actions for ${path}`,
      `Details of ${path}`,
    ]) {
      const button = actions.getByRole('button', { name });
      await expect(button).toBeVisible();
      const rect = button.getBoundingClientRect();
      await expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
      await expect(rect.right).toBeLessThanOrEqual(bounds.right);
    }

    const location = actions.getByRole('link', { name: path });
    for (const [trigger, value] of /** @type {const} */ ([
      [title, longFinding.suggestion],
      [location, path],
    ])) {
      if (trigger === title) {
        await expect(trigger.scrollHeight).toBeGreaterThan(
          trigger.clientHeight
        );
      } else {
        await expect(trigger.scrollWidth).toBeGreaterThan(trigger.clientWidth);
      }
      await userEvent.hover(trigger);
      const tooltip = await canvas.findByRole('tooltip');
      await expect(tooltip).toHaveTextContent(value);
      await userEvent.unhover(trigger);
    }
    await userEvent.click(
      actions.getByRole('button', { name: /^More actions/ })
    );
    const entries = [
      actions.getByRole('link', { name: 'Open follow-up' }),
      actions.getByRole('button', { name: 'Copy finding' }),
      actions.getByRole('button', { name: 'Export as issue' }),
    ];
    const sizes = entries.map(entry => entry.getBoundingClientRect());
    for (const [index, entry] of entries.entries()) {
      await expect(entry).toBeVisible();
      await expect(sizes[index].height).toBe(sizes[0].height);
      const icon = entry.querySelector('svg')?.getBoundingClientRect();
      await expect(icon?.left).toBe(
        entries[0].querySelector('svg')?.getBoundingClientRect().left
      );
    }
  },
};

export const ScreenshotWidthActions = {
  ...WideTableActions,
  parameters: {
    viewport: {
      options: {
        screenshot: {
          name: 'Screenshot (645 × 502)',
          styles: { width: '645px', height: '502px' },
          type: 'desktop',
        },
      },
    },
  },
  globals: { viewport: { value: 'screenshot' } },
};

export const PhoneWidthActions = {
  ...WideTableActions,
  globals: { viewport: { value: 'compact' } },
};

/** @type {StoryObj} */
export const Dismissed = {
  render: () =>
    list([
      {
        ...item,
        dismissedAt: Date.now(),
        dismissedBy: 'owner',
        dismissalReason: 'Already covered',
      },
    ]),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Closed' }));
    await expect(canvas.getByText('Already covered')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: /^Details/ }));
    await expect(canvas.getByText(/Closed by/)).toBeVisible();
  },
};
/** @type {StoryObj} */
export const Exported = {
  render: () =>
    list([
      { ...item, issueUrl: 'https://github.com/example/dashboard/issues/1' },
    ]),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Exported' }));
    await expect(canvas.getByText('Exported issue')).toBeVisible();
  },
};

/** @type {StoryObj} */
export const DismissalDrafts = {
  render: Many.render,
  play: async ({ canvas, userEvent }) => {
    const search = canvas.getByLabelText('Search');
    const select = (/** @type {number} */ line) =>
      userEvent.click(canvas.getByLabelText(`Select editor.mjs:${line}`));
    const click = (/** @type {string} */ name) =>
      userEvent.click(canvas.getByRole('button', { name }));
    const reason = () =>
      canvas.getByRole('textbox', { name: 'Reason (optional)' });
    for (const [scenario, navigate] of /** @type {const} */ ([
      [
        'filter',
        async () => {
          await userEvent.type(search, 'no-match');
          await expect(canvas.queryByLabelText('Select page')).toBeNull();
          await userEvent.clear(search);
        },
      ],
      [
        'pagination',
        async () => {
          await click('Next');
          await click('Previous');
        },
      ],
      [
        'selection',
        async () => {
          await select(2);
          await click('Clear selection');
          await click('Select');
          await select(2);
        },
      ],
    ])) {
      const bulk = scenario === 'selection';
      if (bulk) {
        await click('Select');
        await select(1);
      }
      const open = async () => {
        if (bulk) {
          await click('Actions');
          await userEvent.click(
            canvas.getByRole('menuitem', { name: /Dismiss/ })
          );
          return;
        }
        const container = bulk
          ? canvas.getByRole('group', { name: 'Bulk actions' })
          : canvas
              .getByRole('button', {
                name: `Dismiss editor.mjs:${scenario === 'pagination' ? 2 : 1}`,
              })
              .closest('tr');
        await userEvent.click(
          within(/** @type {HTMLElement} */ (container)).getByRole('button', {
            name: /^Dismiss/,
          })
        );
      };
      await open();
      await expect(reason()).toHaveValue('');
      await userEvent.type(reason(), scenario);
      await userEvent.keyboard('{Escape}');
      await navigate();
      await open();
      await expect(reason()).toHaveValue(scenario);
      await userEvent.keyboard('{Escape}');
    }
  },
};

/**
 * The panel holds its field and gets out of the way of the rows below it.
 *
 * @type {StoryObj}
 */
export const DismissPanel = {
  render: Many.render,
  play: async ({ canvas, userEvent }) => {
    const button = canvas.getByRole('button', { name: 'Dismiss editor.mjs:1' });
    await userEvent.click(button);
    const field = canvas.getByRole('textbox', { name: 'Reason (optional)' });
    const panel = /** @type {HTMLElement} */ (field.closest('.toggletip'));
    await userEvent.click(field);
    await expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    await expect(panel.scrollLeft).toBe(0);
    const [label] = /** @type {HTMLInputElement} */ (field).labels ?? [];
    await expect(label.getBoundingClientRect().bottom).toBeLessThan(
      field.getBoundingClientRect().top
    );
    await userEvent.tab();
    await expect(
      canvas.getByRole('button', { name: 'Dismiss finding' })
    ).toHaveFocus();
    await userEvent.tab();
    await waitFor(() => expect(panel).not.toBeVisible());
    await userEvent.click(button);
    await expect(panel).toBeVisible();
    await userEvent.click(button);
    await expect(panel).not.toBeVisible();
  },
};

/** @type {StoryObj} */
export const FilterAfterResize = {
  render: Many.render,
  play: async ({ canvas, userEvent }) => {
    await userEvent.selectOptions(canvas.getByLabelText('Rows per page'), '10');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('11–20 of 28');
    await userEvent.type(canvas.getByLabelText('Search'), 'draft-loss');
    await canvas.findByText('1–10 of 14');
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await canvas.findByText('11–14 of 14');
  },
};

/** @type {StoryObj} */
export const Repeated = {
  render: () =>
    list([
      { ...item, groupId: 'g' },
      {
        ...item,
        id: 'second',
        groupId: 'g',
        finding: { ...item.finding, suggestion: 'Recover changes on retry.' },
      },
    ]),
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByText('2 findings')).toBeVisible();
    // The button counts what it dismisses.
    await userEvent.click(
      canvas.getByRole('button', { name: 'Dismiss editor.mjs:12' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Dismiss 2 follow-ups' })
    ).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await userEvent.click(canvas.getByLabelText('Select group editor.mjs:12'));
    await expect(canvas.getByText('2 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: /^Details/ }));
    await expect(canvas.getByText(item.finding.suggestion)).toBeVisible();
    await userEvent.type(canvas.getByLabelText('Search'), 'retry');
    await expect(canvas.getByText('Recover changes on retry.')).toBeVisible();
    await expect(canvas.getByText('1 matching')).toBeVisible();
    await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
    await userEvent.click(canvas.getByLabelText('Select page'));
    await expect(canvas.getByText('1 selected')).toBeVisible();
    await expect(
      canvas.getByLabelText('Select group editor.mjs:12')
    ).toBePartiallyChecked();
  },
};
export const NarrowGroup = {
  ...Repeated,
  globals: { viewport: { value: 'compact' } },
};

/**
 * @param {'group'|'selection'} scope - Where the dismissal starts
 * @returns {StoryObj} Partial failure feedback after the group collapses
 */
function partialDismissal(scope) {
  const first = { ...item, groupId: 'g' };
  const second = {
    ...first,
    id: 'b'.repeat(64),
    workTitle: 'Surviving finding',
  };
  return {
    beforeEach: () => {
      // The toast host follows the top dialog. Start with this story's canvas.
      openDialogs.value = [];
      toasts.value = [];
      return () => {
        toasts.value = [];
      };
    },
    render: function PartialDismissal() {
      const [items, setItems] = useState([first, second]);
      return html`<${FollowupsList}
          items=${items}
          refresh=${() => setItems([second])}
          admin
        /><${Toasts} />`;
    },
    play: async ({ canvas, userEvent }) => {
      const post = spyOn(api, 'post');
      post
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('Dismissal refused'));
      try {
        await expect(canvas.getByText('2 findings')).toBeVisible();
        if (scope === 'group') {
          await userEvent.click(
            canvas.getByRole('button', { name: 'Dismiss editor.mjs:12' })
          );
        } else {
          await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
          await userEvent.click(canvas.getByLabelText('Select page'));
          await userEvent.click(
            canvas.getByRole('button', { name: 'Actions' })
          );
          await userEvent.click(
            canvas.getByRole('menuitem', { name: 'Dismiss 2' })
          );
        }
        await userEvent.click(
          canvas.getByRole('button', { name: 'Dismiss 2 follow-ups' })
        );
        await waitFor(() =>
          expect(canvas.queryByText('2 findings')).toBeNull()
        );
        const messages = await canvas.findByRole('list', { name: 'Messages' });
        const feedback = await within(messages).findByText(
          /Item 2 of 2 failed\. 1 completed\. Dismissal refused/
        );
        await expect(feedback).toBeVisible();
        await expect(post.mock.calls.map(([path]) => path)).toEqual([
          `/followups/${first.id}/dismiss`,
          `/followups/${second.id}/dismiss`,
        ]);
      } finally {
        post.mockRestore();
      }
    },
  };
}

export const PartialGroupDismissal = partialDismissal('group');
export const PartialSelectionDismissal = partialDismissal('selection');

/**
 * @param {'group'|'page'|'all'} scope - How the compact selection is made
 * @param {'Dismiss'|'Export as issue'|'Fix with an agent'} action - Action to review
 * @returns {StoryObj} Each finding keeps its own location in the confirmation
 */
function compactConfirmation(scope, action) {
  const secondId = 'b'.repeat(64);
  const secondSite = scope === 'all' ? 'writer.mjs:34' : 'editor.mjs:34';
  return {
    beforeEach: () => {
      const get = spyOn(api, 'get').mockImplementation(async path => {
        const all = String(path).includes('grouped=selection');
        const compact = all || scope !== 'all';
        return {
          items: [
            {
              ...item,
              ...(scope !== 'all' && {
                finding: {
                  ...item.finding,
                  location: { ...item.finding.location, symbol: 'save' },
                },
              }),
              groupId: item.id,
              selection: compact ? [item.id, secondId] : [item.id],
              selectionSites: {
                [item.id]: 'editor.mjs:12',
                ...(compact && { [secondId]: secondSite }),
              },
            },
          ],
          total: scope === 'all' ? 26 : 1,
          counts: { Open: 2 },
        };
      });
      const post = spyOn(api, 'post').mockResolvedValue([[item.id, secondId]]);
      return () => {
        post.mockRestore();
        get.mockRestore();
      };
    },
    render: () => html`<${FollowupsPage} /><${ConfirmHost} />`,
    play: async ({ canvas, userEvent }) => {
      if (scope === 'group') {
        const dismiss = await canvas.findByRole('button', {
          name: 'Dismiss editor.mjs:save',
        });
        await userEvent.click(dismiss);
      } else {
        const select = await canvas.findByRole('button', { name: 'Select' });
        await userEvent.click(select);
        await userEvent.click(canvas.getByLabelText('Select page'));
        if (scope === 'all') {
          const all = canvas.queryByRole('button', {
            name: 'Select all matching',
          });
          if (!all) {
            await userEvent.click(
              canvas.getByRole('button', { name: 'Actions' })
            );
          }
          await userEvent.click(
            all ?? canvas.getByRole('menuitem', { name: 'Select all matching' })
          );
        }
        await canvas.findByText('2 selected');
        await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
        await userEvent.click(
          canvas.getByRole('menuitem', { name: `${action} 2` })
        );
      }
      const affected = await canvas.findByRole('list', {
        name: 'Affected items 2',
      });
      await expect(within(affected).getByText('editor.mjs:12')).toBeVisible();
      await expect(within(affected).getByText(secondSite)).toBeVisible();
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    },
  };
}

export const CompactGroupDismiss = compactConfirmation('group', 'Dismiss');
export const CompactPageDismiss = compactConfirmation('page', 'Dismiss');
export const AllMatchingDismiss = compactConfirmation('all', 'Dismiss');
export const AllMatchingExport = compactConfirmation('all', 'Export as issue');
export const AllMatchingAgentFix = compactConfirmation(
  'all',
  'Fix with an agent'
);

/** @type {StoryObj} */
export const ServerGroup = {
  beforeEach: () => {
    const second = {
      ...item,
      id: 'b'.repeat(64),
      workTitle: 'Retry conflicted saves',
    };
    const get = spyOn(api, 'get').mockImplementation(async path => ({
      items: String(path).includes('groupId=')
        ? [item, second]
        : [{ ...item, groupId: item.id, selection: [item.id, second.id] }],
      total: 1,
      counts: { Open: 2 },
      facets: { project: [item.project] },
    }));
    setQuery({ view: 'agents' });
    return () => {
      get.mockRestore();
      setQuery({ view: null });
    };
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas, userEvent }) => {
    const button = await canvas.findByRole('button', { name: /^Details/ });
    await expect(canvas.queryByText('Retry conflicted saves')).toBeNull();
    await userEvent.click(button);
    const title = await canvas.findByText('Retry conflicted saves');
    await expect(title).toBeVisible();
  },
};

/** @param {boolean} compact - Compact symbol group or full line group
 * @returns {StoryObj} Browser regression */
function groupDismissalDraft(compact) {
  return {
    beforeEach: () => {
      const members = ['a', 'b', 'c'].map((letter, index) => ({
        ...item,
        id: letter.repeat(64),
        finding: {
          ...item.finding,
          suggestion: `Finding ${letter}`,
          location: compact
            ? { file: 'editor.mjs', symbol: 'save', line: 12 + index }
            : item.finding.location,
        },
      }));
      const get = spyOn(api, 'get').mockImplementation(async path => {
        const groupId = members[0].id;
        const rows = members.map(member => ({ ...member, groupId }));
        return {
          items:
            compact && !String(path).includes('groupId=')
              ? [{ ...rows[0], selection: members.map(member => member.id) }]
              : rows,
          total: 1,
          counts: { Open: rows.length },
        };
      });
      const post = spyOn(api, 'post').mockImplementation(async path => {
        await expect(path).toBe(`/followups/${item.id}/dismiss`);
        members.shift();
        return {};
      });
      return restoreSpies(get, post);
    },
    render: () => html`<${FollowupsPage} />`,
    play: async ({ canvas, userEvent }) => {
      const open = async (/** @type {string} */ label) => {
        const target = await canvas.findByText(label);
        const row = /** @type {HTMLElement} */ (target.closest('tr'));
        await userEvent.click(
          within(row).getByRole('button', { name: /^Dismiss/ })
        );
        return canvas.getByRole('textbox', { name: 'Reason (optional)' });
      };
      const details = await canvas.findByRole('button', { name: /^Details/ });
      await userEvent.click(details);
      const draft = await open('3 findings');
      await userEvent.type(draft, 'Keep this draft');
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
      const individual = await open('Finding a');
      await expect(individual).toHaveValue('');
      await userEvent.click(
        canvas.getByRole('button', { name: 'Dismiss finding' })
      );
      const restored = await open('2 findings');
      await expect(restored).toHaveValue('Keep this draft');
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    },
  };
}

export const SymbolGroupDraft = groupDismissalDraft(true);
export const LineGroupDraft = groupDismissalDraft(false);

const security = {
  ...item,
  id: 'c'.repeat(64),
  needsPerson: 'A high-severity security problem. Fix it now or accept it.',
  reports: 3,
  seenAt: Date.now() - 600_000,
  finding: {
    ...item.finding,
    class: 'access-control',
    severity: 'high',
    location: { file: 'src/api/tokens.mjs', symbol: 'revoke', line: 48 },
    suggestion: 'Check the owner before a token is revoked.',
  },
};
const asked = {
  ...item,
  id: 'd'.repeat(64),
  needsPerson:
    'An agent asks: Should drafts older than a week be kept after an upgrade?',
};
const cleanUps = [
  { projectId: 'web', project: 'Dashboard', open: 14, jobId: null },
  { projectId: 'cli', project: 'Command line', open: 0, jobId: 'j_clean' },
];

/** Serve the page as the daemon does.
 * @param {any[]} items - Records of the view
 * @param {{waitingLoops?:number,open?:{person:number,agents:number},automatic?:boolean,cleanUps?:any[]}} [options] - Page data
 * @returns {() => void} Cleanup callback that restores the original test state.
 */
const serve = (items, options = {}) => {
  const get = spyOn(api, 'get').mockResolvedValue({
    items,
    total: items.length,
    counts: { Open: items.length, 'Job queued': 4, Dismissed: 312 },
    facets: {
      project: items.length ? ['Dashboard'] : [],
      category: [],
      severity: [],
    },
    waitingLoops: options.waitingLoops,
    open: options.open ?? { person: 2, agents: 17 },
    cleanUps: options.cleanUps ?? cleanUps,
    review: {
      enabled: true,
      convergence: 'converge',
      autoCleanUp: options.automatic ?? false,
    },
  });
  const post = spyOn(api, 'post').mockResolvedValue({ jobId: 'j_clean' });
  return () => {
    get.mockRestore();
    post.mockRestore();
    setQuery({ view: null });
  };
};

/** @type {StoryObj} */
export const NeedsYou = {
  beforeEach: () => serve([security, asked]),
  render: () => html`<${FollowupsPage} /><${ConfirmHost} />`,
  play: async ({ canvas, userEvent }) => {
    const tab = await canvas.findByRole('tab', { name: 'Needs you 2' });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(api.get).toHaveBeenCalledWith(
      expect.stringContaining('for=person'),
      expect.anything()
    );
    const decision = canvas.getByText(security.needsPerson);
    await expect(decision).toBeVisible();
    await expect(decision.parentElement?.textContent).toContain(
      security.finding.suggestion + security.needsPerson
    );
    await expect(canvas.queryByLabelText('Search')).toBeNull();
    const row = /** @type {HTMLElement} */ (
      canvas.getByText(asked.needsPerson).closest('tr')
    );
    await userEvent.click(
      within(row).getByRole('button', { name: /^Fix with an agent/ })
    );
    const modal = await canvas.findByRole('dialog', {
      name: 'Fix with an agent?',
    });
    const dialog = within(modal);
    await userEvent.type(
      dialog.getByLabelText('Your decision (optional)'),
      'Drop them.'
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Queue job' }));
    await expect(api.post).toHaveBeenCalledWith('/followups/job', {
      ids: [asked.id],
      note: 'Drop them.',
    });
  },
};

/** @type {StoryObj} */
export const NothingNeedsYou = {
  beforeEach: () => serve([], { open: { person: 0, agents: 17 } }),
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    await canvas.findByText('Nothing needs you');
    await expect(
      canvas.getByRole('link', { name: '17 open for agents' })
    ).toBeVisible();
  },
};

/** @type {StoryObj} */
export const FixInReview = {
  beforeEach: () => {
    const restore = serve([
      {
        ...item,
        jobId: 'j_fix',
        jobTitle: 'Preserve conflicting edits',
        jobState: 'reviewing',
      },
    ]);
    setQuery({ view: 'agents' });
    return restore;
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    const fix = await canvas.findByRole('link', {
      name: 'Preserve conflicting edits',
    });
    await expect(fix).toHaveAttribute('href', expect.stringContaining('j_fix'));
    await expect(fix.parentElement).toHaveTextContent('Reviewing');
    await expect(
      canvas.queryByRole('button', { name: /Fix with an agent/ })
    ).toBeNull();
  },
};

/** @param {'registry'|'detail'|'members'} view - View showing the fix
 * @returns {StoryObj} Refreshes a visible fix as it leases and runs */
function liveFixStatus(view) {
  const events = new EventTarget();
  let jobState = 'queued';
  const fixed = () => ({
    ...item,
    jobId: 'j_fix',
    jobTitle: 'Preserve the draft',
    jobState,
  });
  return {
    beforeEach: () => {
      jobState = 'queued';
      const other = { ...fixed(), id: 'b'.repeat(64), jobTitle: 'Another fix' };
      const get = spyOn(api, 'get').mockImplementation(async path => {
        if (path === `/followups/${item.id}`) {
          return fixed();
        }
        const params = new URL(path, 'https://example.test').searchParams;
        /** @type {(ReturnType<typeof fixed> & {groupId?: string, selection?: string[]})[]} */
        let items = [];
        if (params.get('groupId')) {
          items = [other, fixed()];
        } else if (
          params.get('status') === 'Job queued' &&
          view === 'members'
        ) {
          items = [
            { ...other, groupId: item.id, selection: [other.id, item.id] },
          ];
        } else if (params.get('status') === 'Job queued') {
          items = [fixed()];
        }
        return {
          items,
          total: items.length,
          counts: { 'Job queued': 2 },
          facets: { project: [item.project] },
        };
      });
      const stream = spyOn(api, 'stream').mockReturnValue(
        /** @type {EventSource} */ (Object.assign(events, { close() {} }))
      );
      setQuery({ view: 'agents' });
      connectLive();
      return () => {
        disconnectLive();
        stream.mockRestore();
        get.mockRestore();
        setQuery({ view: null });
      };
    },
    render: () =>
      html`<${FollowupsPage} id=${view === 'detail' ? item.id : undefined} />`,
    play: async ({ canvas, userEvent }) => {
      if (view !== 'detail') {
        const queued = await canvas.findByRole('button', {
          name: 'Job queued',
        });
        await userEvent.click(queued);
        await expect(queued).toHaveAttribute('aria-pressed', 'true');
      }
      if (view === 'members') {
        const expand = await canvas.findByRole('button', { name: /^Details/ });
        await userEvent.click(expand);
      }
      const fix = await canvas.findByRole('link', {
        name: 'Preserve the draft',
      });
      await expect(fix.parentElement).toHaveTextContent('Queued');
      for (const [type, status, label] of [
        ['job.leased', 'leased', 'Leased'],
        ['job.started', 'running', 'Running'],
      ]) {
        jobState = status;
        events.dispatchEvent(
          new MessageEvent(type, { data: JSON.stringify({ type }) })
        );
        await waitFor(() =>
          expect(
            canvas.getByRole('link', { name: 'Preserve the draft' })
              .parentElement
          ).toHaveTextContent(label)
        );
      }
    },
  };
}

export const LiveFixRegistry = liveFixStatus('registry');
export const LiveFixDetail = liveFixStatus('detail');
export const LiveFixMembers = liveFixStatus('members');

/** @type {StoryObj} */
export const ForAgents = {
  beforeEach: () => {
    const restore = serve([
      { ...item, reports: 2, seenAt: Date.now() - 60_000 },
    ]);
    setQuery({ view: 'agents' });
    return restore;
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole('link', { name: 'Clean-up running' });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Clean up Dashboard with an agent' })
    );
    await expect(api.post).toHaveBeenCalledWith('/followups/clean-up', {
      project: 'web',
    });
    await expect(canvas.getByLabelText('Search')).toBeVisible();
    const strip = canvas.getByRole('group', { name: 'Status' });
    await expect(strip).toHaveTextContent(/^Open1Job queuedExportedClosed$/);
    await expect(strip.scrollWidth).toBeLessThanOrEqual(strip.clientWidth);
  },
};

/** @type {StoryObj} */
export const SelectedPage = {
  beforeEach: () =>
    serve(
      [security, asked, { ...item, needsPerson: 'Choose a retry policy.' }],
      { open: { person: 3, agents: 17 } }
    ),
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas, userEvent }) => {
    const select = await canvas.findByRole('button', { name: 'Select' });
    await userEvent.click(select);
    await userEvent.click(canvas.getByLabelText('Select page'));
    const bar = canvas.getByRole('group', { name: 'Bulk actions' });
    const controls = within(bar);
    await expect(controls.getByText('3 selected')).toBeVisible();
    const menu = controls.getByRole('button', { name: 'Actions' });
    const name = 'Fix with an agent (3)';
    await expect(menu).toBeVisible();
    if (window.matchMedia('(min-width: 900px)').matches) {
      const primary = controls.getByRole('button', { name });
      await expect(primary).toBeVisible();
      await expect(menu.getBoundingClientRect().left).toBe(
        primary.getBoundingClientRect().right
      );
      await expect(getComputedStyle(primary).borderInlineEndWidth).toBe('0px');
      await expect(getComputedStyle(menu).borderInlineStartWidth).toBe('1px');
    } else if (window.matchMedia('(max-width: 600px)').matches) {
      await expect(controls.queryByRole('button', { name })).toBeNull();
    }
  },
};

/** @type {StoryObj} */
export const ForAgentsReadOnly = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  beforeEach: () => {
    const restore = serve([item], { automatic: true });
    setQuery({ view: 'agents' });
    return restore;
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    await canvas.findByText(/runs by itself, once a day/);
    await expect(canvas.queryByRole('button', { name: /Clean up/ })).toBeNull();
  },
};

/** @type {StoryObj} */
export const DecisionDrafts = {
  render: () =>
    list([
      { ...item, groupId: 'g' },
      { ...item, groupId: 'g', id: 'second' },
      {
        ...item,
        id: 'third',
        finding: { ...item.finding, location: { file: 'editor.mjs', line: 3 } },
      },
    ]),
  play: async ({ canvas, userEvent }) => {
    const post = spyOn(api, 'post').mockImplementation(async (_path, body) => {
      const { ids, preview } = /** @type {{ids:string[],preview?:boolean}} */ (
        body
      );
      return preview ? [ids] : { jobId: 'j_clean' };
    });
    try {
      await canvas.findByRole('button', { name: 'Select' });
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      const single = canvas.getByLabelText('Select editor.mjs:3');
      const group = canvas.getByLabelText('Select group editor.mjs:12');
      for (const [target, ids] of /** @type {const} */ ([
        [single, ['third']],
        [group, [item.id, 'second']],
        [null, [item.id, 'second', 'third']],
      ])) {
        const open = async (reopen = false) => {
          if (!target) {
            const enter = canvas.queryByRole('button', { name: 'Select' });
            if (enter) {
              await userEvent.click(enter);
            }
          }
          if (!target && !reopen) {
            await userEvent.click(canvas.getByLabelText('Select page'));
          }
          const container = target
            ? canvas
                .getByLabelText(target.getAttribute('aria-label') ?? '')
                .closest('tr')
            : canvas.getByRole('group', { name: 'Bulk actions' });
          if (!target) {
            await userEvent.click(
              canvas.getByRole('button', { name: 'Actions' })
            );
            await userEvent.click(
              canvas.getByRole('menuitem', { name: /Fix with an agent/ })
            );
            return;
          }
          const button = within(
            /** @type {HTMLElement} */ (container)
          ).getByRole('button', { name: /^Fix with an agent/ });
          await userEvent.click(button);
        };
        await open();
        const modal = await canvas.findByRole('dialog');
        const dialog = within(modal);
        const field = dialog.getByLabelText('Your decision (optional)');
        const queue = dialog.getByRole('button', { name: 'Queue job' });
        await waitFor(() => expect(queue).toBeEnabled());
        const note = 'x'.repeat(2000);
        await userEvent.click(field);
        await userEvent.paste(`${note}!`);
        await expect(queue).toBeDisabled();
        await expect(field).toHaveValue(`${note}!`);
        await userEvent.keyboard('{Backspace}');
        post.mockRejectedValueOnce(new Error('Queue unavailable'));
        await userEvent.click(queue);
        const alert = await dialog.findByRole('alert');
        await expect(alert).toHaveTextContent('Queue unavailable');
        await expect(field).toHaveValue(note);
        await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
        await open(true);
        const reopened = await canvas.findByRole('dialog');
        const retry = within(reopened);
        await expect(
          retry.getByLabelText('Your decision (optional)')
        ).toHaveValue(note);
        const again = retry.getByRole('button', { name: 'Queue job' });
        await waitFor(() => expect(again).toBeEnabled());
        await userEvent.click(again);
        await expect(post).toHaveBeenCalledTimes(ids.length > 1 ? 4 : 2);
        await expect(post).toHaveBeenLastCalledWith('/followups/job', {
          ...(ids.length > 1 && {
            expected: [expect.arrayContaining([...ids])],
          }),
          ids: expect.arrayContaining([...ids]),
          note,
        });
        await expect(canvas.queryByRole('dialog')).toBeNull();
        if (target) {
          await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
        }
        await open();
        await expect(
          canvas.getByLabelText('Your decision (optional)')
        ).toHaveValue('');
        const fresh = canvas.getByRole('button', { name: 'Queue job' });
        await waitFor(() => expect(fresh).toBeEnabled());
        await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
        await expect(post).toHaveBeenCalledTimes(ids.length > 1 ? 5 : 2);
        post.mockClear();
      }
    } finally {
      post.mockRestore();
    }
  },
};

/** @type {StoryObj} */
export const ReviewDecision = {
  beforeEach: () =>
    serve([], { open: { person: 0, agents: 5 }, waitingLoops: 2 }),
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', {
      name: /2 review loops waiting/,
    });
    await expect(link).toHaveAttribute('href', '#/review-loops');
    await expect(canvas.queryByText('Nothing needs you')).toBeNull();
  },
};

/** @param {boolean} submit - Whether to show the outcome
 * @returns {StoryObj} A selected page needs two fixes */
function separateJobs(submit) {
  const cases = [
    item,
    ...['reader.mjs', 'writer.mjs'].map((file, index) => ({
      ...item,
      id: String(index + 1).repeat(64),
      finding: { ...item.finding, location: { file, line: 34 } },
    })),
  ];
  const groups = [[item.id, cases[1].id], [cases[2].id]];
  return {
    beforeEach: () => {
      const post = spyOn(api, 'post')
        .mockResolvedValueOnce(groups)
        .mockResolvedValue({
          count: 2,
          groups: [
            { ids: groups[0], jobId: 'j_edit' },
            {
              ids: groups[1],
              error:
                'A fix for this function has no branch yet. Wait for it to start and try again.',
            },
          ],
        });
      return () => post.mockRestore();
    },
    render: () => list(cases),
    play: async ({ canvas, userEvent }) => {
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      await userEvent.click(canvas.getByLabelText('Select page'));
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(
        canvas.getByRole('menuitem', { name: /Fix with an agent/ })
      );
      const queue = await canvas.findByRole('button', { name: 'Queue 2 jobs' });
      const jobs = within(
        canvas.getByRole('list', { name: 'Jobs 2' })
      ).getAllByRole('listitem');
      await expect(jobs[0]).toHaveTextContent('editor.mjs:12');
      await expect(jobs[0]).toHaveTextContent('reader.mjs:34');
      await expect(jobs[1]).toHaveTextContent('writer.mjs:34');
      if (submit) {
        await userEvent.click(queue);
        const result = await canvas.findByRole('dialog', {
          name: '1 of 2 jobs queued',
        });
        await expect(result).toHaveTextContent('Not queued');
        await expect(result).toHaveTextContent('Wait for it to start');
        await expect(
          within(result).getByRole('button', { name: 'Done' })
        ).toBeVisible();
      }
    },
  };
}

export const SeparateJobs = separateJobs(false);
export const PartialQueue = separateJobs(true);

const writer = {
  ...item,
  id: 'b'.repeat(64),
  finding: { ...item.finding, location: { file: 'writer.mjs', line: 34 } },
};

/** @param {'failed'|'partial'} outcome - How much of the batch saved
 * @returns {StoryObj} A decision draft can be retried after reading results */
function retainedDecision(outcome) {
  const partial = outcome === 'partial';
  const failure = 'The project source changed since these findings were filed.';
  const groups = [[item.id], [writer.id]];
  return {
    beforeEach: () => {
      const post = spyOn(api, 'post').mockImplementation(async (_path, body) =>
        /** @type {{preview?:boolean}} */ (body).preview
          ? groups
          : {
              count: partial ? 1 : 0,
              groups: [
                partial
                  ? { ids: groups[0], jobId: 'j_edit' }
                  : { ids: groups[0], error: failure },
                { ids: groups[1], error: failure },
              ],
            }
      );
      return () => post.mockRestore();
    },
    render: () => list([item, writer]),
    play: async ({ canvas, userEvent }) => {
      /** Reopen the same selection when neither group saved. */
      const openBatch = async () => {
        await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
        await userEvent.click(canvas.getByLabelText('Select page'));
        await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
        await userEvent.click(
          canvas.getByRole('menuitem', { name: /Fix with an agent/ })
        );
      };
      await openBatch();
      const queue = await canvas.findByRole('button', { name: 'Queue 2 jobs' });
      const note = 'Keep both formats.';
      await userEvent.type(
        canvas.getByLabelText('Your decision (optional)'),
        note
      );
      await userEvent.click(queue);
      const result = await canvas.findByRole('dialog', {
        name: `${partial ? 1 : 0} of 2 jobs queued`,
      });
      await userEvent.click(
        within(result).getByRole('button', { name: 'Done' })
      );
      if (partial) {
        await userEvent.click(
          canvas.getByRole('button', {
            name: 'Fix with an agent writer.mjs:34',
          })
        );
      } else {
        await openBatch();
      }
      await expect(
        canvas.getByLabelText('Your decision (optional)')
      ).toHaveValue(note);
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    },
  };
}

export const AllFailedDecision = retainedDecision('failed');
export const PartialDecision = retainedDecision('partial');

/** @param {'missing'|'edited'|'cleared'} retry - Existing decision for the remaining group
 * @param {'failed'|'unknown'} [remaining] - Which open group to retry after refresh
 * @returns {StoryObj} A smaller retry can reuse the batch decision */
function decisionAfterUnknownCommit(retry, remaining = 'failed') {
  const reader = {
    ...item,
    id: 'c'.repeat(64),
    finding: { ...item.finding, location: { file: 'reader.mjs', line: 12 } },
  };
  const groups = [[item.id], [writer.id], [reader.id]];
  const open = remaining === 'failed' ? writer : reader;
  const refreshedItems = remaining === 'failed' ? [writer] : [writer, reader];
  const { file, line } = open.finding.location;
  const note = 'Keep both formats.';
  const retryNote = 'Keep the writer format.';
  return {
    beforeEach: () => {
      const post = spyOn(api, 'post')
        .mockResolvedValueOnce(groups)
        .mockResolvedValueOnce({
          count: 1,
          groups: [
            { ids: groups[0], jobId: 'j_edit' },
            { ids: groups[1], error: 'Queue unavailable' },
            { ids: groups[2], error: 'Lost commit reply', unknown: true },
          ],
        });
      return () => post.mockRestore();
    },
    render: () => {
      const [refreshed, setRefreshed] = useState(false);
      return html`<${FollowupsList}
        items=${refreshed ? refreshedItems : [item, writer, reader]}
        refresh=${() => setRefreshed(true)}
      />`;
    },
    play: async ({ canvas, userEvent }) => {
      /** Open the group that remains after the refresh. */
      const openRetry = async () => {
        const button = await canvas.findByRole('button', {
          name: `Fix with an agent ${file}:${line}`,
        });
        await userEvent.click(button);
      };
      if (retry !== 'missing') {
        await openRetry();
        const field = canvas.getByLabelText('Your decision (optional)');
        await userEvent.type(field, retryNote);
        if (retry === 'cleared') {
          await userEvent.clear(field);
        }
        await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
      }
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      await userEvent.click(canvas.getByLabelText('Select page'));
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(
        canvas.getByRole('menuitem', { name: /Fix with an agent/ })
      );
      const queue = await canvas.findByRole('button', { name: 'Queue 3 jobs' });
      await userEvent.type(
        canvas.getByLabelText('Your decision (optional)'),
        note
      );
      await userEvent.click(queue);
      const result = await canvas.findByRole('dialog', {
        name: '1 of 3 jobs queued',
      });
      await expect(result).toHaveTextContent('Outcome unknown');
      await userEvent.click(
        within(result).getByRole('button', { name: 'Done' })
      );
      await expect(
        canvas.queryByRole('link', { name: 'editor.mjs:12' })
      ).toBeNull();
      if (remaining === 'failed') {
        await expect(
          canvas.queryByRole('link', { name: 'reader.mjs:12' })
        ).toBeNull();
      }
      await openRetry();
      await expect(
        canvas.getByLabelText('Your decision (optional)')
      ).toHaveValue({ missing: note, edited: retryNote, cleared: '' }[retry]);
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    },
  };
}

export const RetryAfterUnknownCommit = decisionAfterUnknownCommit('missing');
export const EditedRetryAfterUnknownCommit =
  decisionAfterUnknownCommit('edited');
export const ClearedRetryAfterUnknownCommit =
  decisionAfterUnknownCommit('cleared');
export const RetryUnconfirmedGroup = decisionAfterUnknownCommit(
  'missing',
  'unknown'
);

/** @param {'missing'|'edited'|'cleared'|'failed'|'unknown'} retry - Retry draft or second outcome
 * @returns {StoryObj} A decision survives changes to the retry selection */
function decisionAfterSelectionShrinks(retry) {
  const reader = {
    ...item,
    id: 'c'.repeat(64),
    finding: { ...item.finding, location: { file: 'reader.mjs', line: 12 } },
  };
  const unknown = {
    ...item,
    id: 'd'.repeat(64),
    finding: { ...item.finding, location: { file: 'unknown.mjs', line: 12 } },
  };
  const corrected = retry === 'failed' || retry === 'unknown';
  const initial = corrected
    ? [item, writer, reader]
    : [item, writer, reader, unknown];
  const original = 'Original decision.';
  const correction = 'Corrected decision.';
  const edited = 'Decision for both remaining findings.';
  const expected = { edited, cleared: '' };
  return {
    beforeEach: () => {
      const post = spyOn(api, 'post').mockImplementation(
        async (_path, body) => {
          const { ids, preview, note } =
            /** @type {{ids:string[],preview?:boolean,note?:string}} */ (body);
          const groups = ids.map(id => [id]);
          if (preview) {
            return groups;
          }
          await expect(note).toBe(
            ids.length === initial.length ? original : correction
          );
          return {
            count: 1,
            groups: ids.map(id => {
              if (id === item.id || (id === writer.id && ids.length === 2)) {
                return { ids: [id], jobId: 'j_edit' };
              }
              if (
                id === unknown.id ||
                (id === reader.id && ids.length === 2 && retry === 'unknown')
              ) {
                return { ids: [id], error: 'Lost commit reply', unknown: true };
              }
              return { ids: [id], error: 'Queue unavailable' };
            }),
          };
        }
      );
      return () => post.mockRestore();
    },
    render: () => {
      const [refreshes, setRefreshes] = useState(0);
      return html`<${FollowupsList}
        items=${[initial, [writer, reader], [reader]][refreshes]}
        refresh=${() => setRefreshes(count => count + 1)}
      />`;
    },
    play: async ({ canvas, userEvent }) => {
      /** @param {string[]} [sites] - Select these rows, or the whole page. */
      const openBatch = async sites => {
        const select = canvas.queryByRole('button', { name: 'Select' });
        if (select) {
          await userEvent.click(select);
        }
        for (const site of sites ?? ['page']) {
          const box = /** @type {HTMLInputElement} */ (
            canvas.getByLabelText(`Select ${site}`)
          );
          if (!box.checked) {
            await userEvent.click(box);
          }
        }
        await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
        await userEvent.click(
          canvas.getByRole('menuitem', { name: /Fix with an agent/ })
        );
      };
      /** @param {number} count - How many groups to submit. */
      const submit = async count => {
        const queue = await canvas.findByRole('button', {
          name: `Queue ${count} jobs`,
        });
        await userEvent.click(queue);
        const result = await canvas.findByRole('dialog', {
          name: `1 of ${count} jobs queued`,
        });
        await expect(result).toHaveTextContent(
          count === 4 || (count === 2 && retry === 'unknown')
            ? 'Outcome unknown'
            : 'Not queued'
        );
        await userEvent.click(
          within(result).getByRole('button', { name: 'Done' })
        );
      };
      /** @returns {HTMLElement} The open decision field */
      const field = () => canvas.getByLabelText('Your decision (optional)');
      if (retry === 'edited' || retry === 'cleared') {
        await openBatch(['writer.mjs:34', 'reader.mjs:12']);
        await userEvent.type(field(), edited);
        if (retry === 'cleared') {
          await userEvent.clear(field());
        }
        await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
      }
      await openBatch();
      await userEvent.type(field(), original);
      await submit(initial.length);
      await expect(
        canvas.queryByRole('link', { name: 'unknown.mjs:12' })
      ).toBeNull();
      await openBatch();
      await expect(field()).toHaveValue(
        retry === 'edited' || retry === 'cleared' ? expected[retry] : original
      );
      if (corrected) {
        await userEvent.clear(field());
        await userEvent.type(field(), correction);
        await submit(2);
        const fix = await canvas.findByRole('button', {
          name: 'Fix with an agent reader.mjs:12',
        });
        await userEvent.click(fix);
        await expect(field()).toHaveValue(correction);
      }
      await userEvent.click(canvas.getByRole('button', { name: 'Cancel' }));
    },
  };
}

export const RetrySubsetAfterUnknownCommit =
  decisionAfterSelectionShrinks('missing');
export const EditedRetrySubsetAfterUnknownCommit =
  decisionAfterSelectionShrinks('edited');
export const ClearedRetrySubsetAfterUnknownCommit =
  decisionAfterSelectionShrinks('cleared');
export const CorrectedRetryAfterFailure =
  decisionAfterSelectionShrinks('failed');
export const CorrectedRetryAfterUnknownOutcome =
  decisionAfterSelectionShrinks('unknown');

/** @param {'page-clamp'|'empty-registry'} refresh - What the live reload removes
 * @returns {StoryObj} The result survives the registry refresh */
function partialQueueAfterLiveRefresh(refresh) {
  const empty = refresh === 'empty-registry';
  return {
    beforeEach: () => {
      const events = new EventTarget();
      const cases = Array.from({ length: 25 }, (_, index) => ({
        ...item,
        id: String(index).padStart(64, '0'),
        finding: {
          ...item.finding,
          location: { file: 'editor.mjs', line: index + 1 },
        },
      }));
      const groups = [cases.map(finding => finding.id), [writer.id]];
      let queued = false;
      const get = spyOn(api, 'get').mockImplementation(async path => {
        if (path.startsWith('/followups/')) {
          return item;
        }
        const params = new URLSearchParams(path.split('?')[1]);
        let items = cases;
        if (params.get('grouped') === 'selection') {
          items = [...cases, writer];
        } else if (params.get('offset') === '25') {
          items = queued ? [] : [writer];
        }
        const exhausted = queued && empty;
        return {
          items: exhausted ? [] : items,
          facets: {
            project: exhausted ? [] : [item.project],
            category: [],
            severity: [],
          },
          total: exhausted ? 0 : cases.length + Number(!queued),
        };
      });
      const post = spyOn(api, 'post').mockImplementation(
        async (_path, body) => {
          if (/** @type {{preview?:boolean}} */ (body).preview) {
            return groups;
          }
          queued = true;
          events.dispatchEvent(
            new MessageEvent('job.queued', {
              data: JSON.stringify({ type: 'job.queued' }),
            })
          );
          return {
            count: 1,
            groups: [
              {
                ids: groups[0],
                unknown: true,
                error: 'Check the findings before retrying.',
              },
              { ids: groups[1], jobId: 'j_queued' },
            ],
          };
        }
      );
      const stream = spyOn(api, 'stream').mockReturnValue(
        /** @type {EventSource} */ (Object.assign(events, { close() {} }))
      );
      connectLive();
      return () => {
        disconnectLive();
        stream.mockRestore();
        post.mockRestore();
        get.mockRestore();
      };
    },
    render: () => html`<${FollowupsPage} />`,
    play: async ({ canvas, userEvent }) => {
      const next = await canvas.findByRole('button', { name: 'Next' });
      await userEvent.click(next);
      await canvas.findByRole('link', { name: 'writer.mjs:34' });
      await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
      const selectAll = canvas.queryByRole('button', {
        name: 'Select all matching',
      });
      if (!selectAll) {
        await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      }
      await userEvent.click(
        selectAll ??
          canvas.getByRole('menuitem', { name: 'Select all matching' })
      );
      await canvas.findByText('26 selected');
      await userEvent.click(canvas.getByRole('button', { name: 'Actions' }));
      await userEvent.click(
        canvas.getByRole('menuitem', { name: /Fix with an agent/ })
      );
      const queue = await canvas.findByRole('button', { name: 'Queue 2 jobs' });
      await userEvent.click(queue);
      if (empty) {
        await canvas.findByText('No follow-ups yet');
      } else {
        await canvas.findByRole('link', { name: 'editor.mjs:1' });
      }
      const result = canvas.getByRole('dialog', { name: '1 of 2 jobs queued' });
      await expect(result).toHaveTextContent('Outcome unknown');
      await expect(result).toHaveTextContent(
        'Check the findings before retrying.'
      );
      await userEvent.click(
        within(result).getByRole('button', { name: 'Done' })
      );
      await expect(canvas.queryByRole('dialog')).toBeNull();
    },
  };
}

export const PartialQueueAfterPageClamp =
  partialQueueAfterLiveRefresh('page-clamp');
export const PartialQueueAfterRegistryEmpties =
  partialQueueAfterLiveRefresh('empty-registry');
