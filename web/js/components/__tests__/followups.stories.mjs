import { useState } from 'preact/hooks';
import { expect, spyOn, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { FollowupsList, FollowupsPage } from '../../pages/followups.mjs';
import { expectAttached } from './attached-pager.mjs';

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

/** @type {import('@storybook/preact-vite').StoryObj} */
export const Registered = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockResolvedValue({ items: [item] });
    return () => get.mockRestore();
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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
    }
  },
};

/** @param {any[]} items - Example findings */
const list = items =>
  html`<${FollowupsList}
    items=${items}
    refresh=${() => {}}
    admin
    review=${{ enabled: false, convergence: 'strict' }}
  />`;
export const Empty = { render: () => list([]) };
/** @type {import('@storybook/preact-vite').StoryObj} */
export const Many = {
  play: async ({ canvas, userEvent }) => {
    const selectPage = canvas.getByLabelText('Select page');
    await expect(selectPage).toBeVisible();
    await userEvent.click(canvas.getByLabelText('Select editor.mjs:1'));
    await expect(selectPage).toBePartiallyChecked();
    await userEvent.click(selectPage);
    await expect(canvas.getByText('25 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await expect(canvas.queryByText('25 selected')).toBeNull();
    await userEvent.click(canvas.getByLabelText('Select page'));
    await expect(canvas.getByText('3 selected')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Select all matching' })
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
/** @type {import('@storybook/preact-vite').StoryObj} */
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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
    const severity = actions.getByText('critical');
    const category = actions.getByText('failing-check');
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
    for (const name of [
      'Create job',
      'Export as issue',
      'Dismiss',
      'More actions',
      'Details',
    ]) {
      const button = actions.getByRole('button', { name });
      await expect(button).toBeVisible();
      const rect = button.getBoundingClientRect();
      await expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
      await expect(rect.right).toBeLessThanOrEqual(bounds.right);
    }

    const path = `${longFinding.location.file}:12`;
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
      actions.getByRole('button', { name: 'More actions' })
    );
    await expect(
      actions.getByRole('link', { name: 'Open follow-up' })
    ).toBeVisible();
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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
    await userEvent.click(
      canvas.getByRole('button', { name: 'Dismissed (1)' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Details' }));
    await expect(canvas.getByText(/Already covered/)).toBeVisible();
  },
};
/** @type {import('@storybook/preact-vite').StoryObj} */
export const Exported = {
  render: () =>
    list([
      { ...item, issueUrl: 'https://github.com/example/dashboard/issues/1' },
    ]),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Exported (1)' }));
    await expect(canvas.getByText('Exported issue')).toBeVisible();
  },
};

/** @type {import('@storybook/preact-vite').StoryObj} */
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
          await select(2);
        },
      ],
    ])) {
      const bulk = scenario === 'selection';
      if (bulk) {
        await select(1);
      }
      const open = async () => {
        const container = bulk
          ? canvas.getByRole('group', { name: 'Bulk actions' })
          : canvas
              .getByLabelText(
                `Select editor.mjs:${scenario === 'pagination' ? 2 : 1}`
              )
              .closest('tr');
        await userEvent.click(
          within(/** @type {HTMLElement} */ (container)).getByRole('button', {
            description: 'Dismiss',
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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
    await userEvent.click(canvas.getByLabelText('Select group editor.mjs:12'));
    await expect(canvas.getByText('2 selected')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Details' }));
    await expect(canvas.getByText(item.finding.suggestion)).toBeVisible();
    await userEvent.type(canvas.getByLabelText('Search'), 'retry');
    await expect(canvas.getByText('Recover changes on retry.')).toBeVisible();
    await expect(canvas.getByText('1 matching')).toBeVisible();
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

/** @type {import('@storybook/preact-vite').StoryObj} */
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
    return () => get.mockRestore();
  },
  render: () => html`<${FollowupsPage} />`,
  play: async ({ canvas, userEvent }) => {
    const button = await canvas.findByRole('button', { name: 'Details' });
    await expect(canvas.queryByText('Retry conflicted saves')).toBeNull();
    await userEvent.click(button);
    const title = await canvas.findByText('Retry conflicted saves');
    await expect(title).toBeVisible();
  },
};
