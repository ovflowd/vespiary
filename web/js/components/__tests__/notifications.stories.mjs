import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { inboxOpen } from '../../lib/chat/state.mjs';
import { html } from '../../lib/html.mjs';
import {
  DeliveryLink,
  NotificationToolbar,
  PanelHeader,
  Occurrences,
} from '../notification-controls.mjs';
import { Bell, Inbox, Notifications } from '../notifications.mjs';
import { TermsHost } from '../terms.mjs';
import {
  notificationCanvas,
  openNotificationMenu,
} from './notification-canvas.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const items = Array.from({ length: 50 }, (_, i) => ({
  key: String(i),
  title: ['Update available', 'Job failed', 'Work finished'][i % 3],
  detail: 'Build service · production',
  at: Date.now() - i * 60000,
  kind: ['update', 'job', 'activity'][i % 3],
  actionable: i % 3 === 1,
  severity: ['info', 'critical', 'info'][i % 3],
  path: '/',
  read: i % 3 === 2,
}));
const mixed = [
  ...items.slice(0, 2),
  items[2],
  {
    ...items[3],
    title: 'Build failed',
    kind: 'alert',
    severity: 'critical',
    actionable: true,
    occurrences: 7,
  },
  {
    ...items[4],
    title: 'Review deployment',
    kind: 'approval',
    severity: 'warning',
    path: '/approvals?ref=123',
    at: Date.now() - 86400000,
  },
  {
    ...items[5],
    kind: 'account',
    title: `Account ${'Long text '.repeat(20)}`,
    detail: 'A long description '.repeat(30),
    at: Date.now() - 200000000,
  },
];
export default {
  beforeEach: notificationCanvas,
  title: 'Components/Notifications',
  component: Inbox,
  subcomponents: {
    PanelHeader,
    Occurrences,
    DeliveryLink,
    NotificationToolbar,
  },
  args: { items: mixed, change: fn() },
};
/** @type {StoryObj<typeof Inbox>} */
export const Mixed = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const more = canvas.getByRole('button', {
      name: 'More options for Job failed',
    });
    await openNotificationMenu(more);
    await userEvent.click(canvas.getByRole('button', { name: 'Mark read' }));
    await expect(args.change).toHaveBeenCalledWith('read', '1');
    await userEvent.click(
      within(/** @type {HTMLElement} */ (more.closest('tr'))).getByRole(
        'button',
        { name: 'Dismiss' }
      )
    );
    await expect(args.change).toHaveBeenCalledWith('dismiss', '1');
  },
};
export const Loading = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    const get = api.get;
    const pending = Promise.withResolvers();
    api.get = () => pending.promise;
    inboxOpen.value = true;
    return () => {
      inboxOpen.value = false;
      api.get = get;
      pending.resolve({ items: [] });
    };
  },
  render: () => html`<${Notifications} />`,
};
/** An unread failure is as red as a read one, not amber like the rest.
 * @type {StoryObj<typeof Inbox>} */
export const UnreadSeverity = {
  args: {
    items: [
      { ...mixed[3], key: 'unread', title: 'Unread failure', read: false },
      { ...mixed[3], key: 'read', title: 'Read failure', read: true },
      { ...mixed[4], key: 'warning', title: 'Unread warning', read: false },
    ],
  },
  play: async ({ canvas }) => {
    const [unread, read, warning] = [
      'Unread failure',
      'Read failure',
      'Unread warning',
    ].map(title => {
      const row = /** @type {HTMLElement} */ (
        canvas.getByText(title).closest('.inbox-row')
      );
      return row.querySelector('.badge')?.textContent;
    });
    await expect(unread).toBe(read);
    await expect(unread).not.toBe(warning);
  },
};
/** @type {StoryObj<typeof Inbox>} */
export const SettingsNotice = {
  args: {
    items: [
      {
        ...items[0],
        kind: 'doctor',
        actionable: true,
        path: '/settings/messaging/approvals',
        title: 'Approvals can now be answered in private messages',
        detail:
          'Since 0.3.0 for people who may approve, only from their own linked chat account.',
      },
    ],
  },
  play: async ({ canvas }) => {
    const link = canvas.getByRole('link', { name: 'Open settings' });
    await expect(link).toHaveAttribute(
      'href',
      '#/settings/messaging/approvals'
    );
  },
};
/** @type {StoryObj<typeof Inbox>} */
export const AccountFailures = {
  args: {
    items: ['auth', 'network'].map((lastErrorClass, i) => ({
      ...items[i],
      actionable: true,
      kind: 'account',
      path: '/accounts',
      title: lastErrorClass,
      account: { authKind: 'cli_login', provider: 'codex', lastErrorClass },
    })),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() =>
      expect(canvas.getByRole('link', { name: 'Sign in' })).toBeVisible()
    );
    await expect(
      canvas.getByRole('link', { name: 'Sign in' }).closest('tr')
    ).toHaveTextContent('auth');
    await expect(
      canvas.getByRole('link', { name: 'Open' }).closest('tr')
    ).toHaveTextContent('network');
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const Approval = {
  args: {
    items: [
      {
        ...items[0],
        kind: 'approval',
        actionable: true,
        title: 'Publish release',
        detail: 'git.push',
        requestedBy: 'passkey:Laptop',
        requesterPersonId: 'person_story',
      },
    ],
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByRole('link', { name: 'Claudio' })).toHaveAttribute(
      'href',
      '#/people?person=person_story'
    );
  },
};

export const Empty = { args: { items: [] } };
export const LongList = { args: { items } };
export const Snoozed = { args: { items: items.slice(1, 3) } };
/** @type {StoryObj<typeof Inbox>} */
export const SmallScreen = {
  parameters: { layout: 'fullscreen' },
  beforeEach: () => {
    inboxOpen.value = false;
    const get = api.get;
    api.get = async url => ({
      unconfirmedChats: ['telegram'],
      count: 2,
      critical: 1,
      next: null,
      unread: 2,
      items: items
        .slice(0, 3)
        .filter(row =>
          row.title
            .toLowerCase()
            .includes(
              new URL(url, 'https://example.org').searchParams.get('query') ??
                ''
            )
        ),
    });
    return () => {
      inboxOpen.value = false;
      api.get = get;
    };
  },
  render: () => html`<${Bell} /><${Notifications} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 2 need attention',
    });
    await userEvent.click(bell);
    const expand = await canvas.findByRole('button', {
      name: 'Search notifications',
    });
    await userEvent.click(expand);
    const search = await canvas.findByRole('searchbox');
    await userEvent.type(search, 'failed');
    await waitFor(() => expect(canvas.getByText('Job failed')).toBeVisible());
    await waitFor(() => expect(canvas.queryByText('Work finished')).toBeNull());
    await userEvent.clear(search);
    const link = canvas.getByRole('link', { name: 'Delivery settings' });
    await expect(link).toHaveAttribute('href', '#/profile/notifications');
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const SearchFromFilter = {
  ...SmallScreen,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 2 need attention',
    });
    await userEvent.click(bell);
    const expand = await canvas.findByRole('button', {
      name: 'Search notifications',
    });
    await userEvent.click(expand);
    await userEvent.click(canvas.getByRole('button', { name: 'Filter' }));
    await expect(canvas.getByLabelText('Kind')).toHaveFocus();
    const search = canvas.getByRole('searchbox');
    await userEvent.click(search);
    await expect(canvas.queryByLabelText('Kind')).toBeNull();
    await userEvent.keyboard('failed');
    await expect(search).toHaveValue('failed');
  },
};

/** A busy browser draws late. The panel must not move the focus of a person who
 * is already in it by then.
 * @type {StoryObj<typeof Inbox>} */
export const LateFrame = {
  ...SmallScreen,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 2 need attention',
    });
    const request = spyOn(
      globalThis,
      'requestAnimationFrame'
    ).mockImplementation(frame => window.setTimeout(frame, 100));
    try {
      await userEvent.click(bell);
      const expand = await canvas.findByRole('button', {
        name: 'Search notifications',
      });
      expand.focus();
      await new Promise(resolve => setTimeout(resolve, 400));
      await expect(expand).toHaveFocus();
    } finally {
      request.mockRestore();
    }
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const Center = {
  ...SmallScreen,
  beforeEach: () => {
    inboxOpen.value = false;
    const get = api.get;
    api.get = async url => {
      const params = new URL(url, 'https://example.org').searchParams;
      const start = Number(params.get('cursor'));
      const rows = mixed.filter(row => !params.has('unread') || !row.read);
      return {
        count: 4,
        critical: 2,
        unread: 4,
        items: rows.slice(start, start + 3),
        next: start + 3 < rows.length ? start + 3 : null,
      };
    };
    return () => {
      inboxOpen.value = false;
      api.get = get;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const bell = await canvas.findByRole('button', {
      name: 'Notifications, 4 need attention',
    });
    await userEvent.click(bell);
    await canvas.findByText(/×7/);
    const review = await canvas.findByRole('link', { name: 'Review approval' });
    await expect(review).toHaveAttribute('href', '#/approvals?ref=123');
    const only = canvas.getByRole('checkbox', { name: 'Unread only' });
    await userEvent.click(only);
    await waitFor(() => expect(canvas.queryByText('Work finished')).toBeNull());
    await userEvent.click(only);
    await canvas.findByText('Work finished');
    await canvas.findByText(/×7/);
  },
};

const activity = {
  ...items[2],
  title: '**Progress**',
  detail: 'Done `j_214` on _main_',
  summary: '2 jobs finished in the last hour',
  occurrences: 2,
  history: [{ ...items[3], title: 'Earlier build', detail: 'Done `j_213`' }],
};

/** News is a quiet line whose title is the link, beside what needs a person.
 * @type {StoryObj<typeof Inbox>} */
export const News = {
  args: {
    items: [
      {
        ...mixed[4],
        title: 'Publish release',
        requestedBy: 'token=[redacted]',
      },
      {
        ...items[0],
        title: 'Claude Code',
        detail: 'mac-mini · 2.1.0 → 2.1.3',
        path: '/updates',
        occurrences: 6,
        summary: '6 updates available',
        history: [
          { ...items[3], title: 'Codex', detail: 'mac-mini · 0.42 → 0.43' },
        ],
      },
      { ...activity, at: Date.now() - 1000, read: false, path: '/queue' },
      { ...items[2], title: 'Speed up the package build', path: '/jobs/j_1' },
    ],
  },
  play: async ({ canvas, args }) => {
    const update = canvas.getByRole('link', { name: 'Claude Code' });
    await expect(update).toHaveAttribute('href', '#/updates');
    await expect(canvas.queryByText('View updates')).toBeNull();
    await expect(canvas.getByText('6 updates available')).toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Review approval' })
    ).toBeVisible();
    await expect(canvas.getByText('a token')).toBeVisible();
    update.addEventListener('click', event => event.preventDefault(), {
      once: true,
    });
    await userEvent.click(update);
    await expect(args.change).toHaveBeenCalledWith('read', '0');
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const GroupedActivity = {
  args: { items: [activity] },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Progress')).toBeVisible();
    await expect(canvas.getByText('j_214').tagName).toBe('CODE');
    await expect(canvas.getByText('main').tagName).toBe('EM');
    await expect(canvas.queryByText('Open')).toBeNull();
    const more = canvas.getByRole('button', { name: /More options/ });
    await openNotificationMenu(more);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Show earlier activity' })
    );
    await expect(canvas.getByText('Earlier build')).toBeVisible();
    await expect(more).toHaveFocus();
    await openNotificationMenu(more);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Hide earlier activity' })
    );
    await expect(canvas.queryByText('Earlier build')).toBeNull();
    await expect(more).toHaveFocus();
  },
};
export const ActionItems = {
  args: {
    items: [
      mixed[4],
      {
        ...items[1],
        kind: 'request',
        title: 'Choose a branch',
        path: '/requests/one',
      },
      { ...items[4], kind: 'security', title: 'Security advisory' },
    ],
  },
};
export const LongText = {
  args: {
    items: [{ ...items[2], detail: `Build output \`${'a'.repeat(160)}\`` }],
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const Terms = {
  beforeEach: () => {
    const post = spyOn(api, 'post').mockResolvedValue({ challengeId: 'inbox' });
    return () => post.mockRestore();
  },
  args: {
    items: [
      {
        ...items[0],
        title: 'Review GitHub Copilot terms',
        kind: 'terms',
        actionable: true,
        detail: 'Daily · Terms version 2026-12-19',
        review: { id: 'agent:day', kind: 'copilot', name: 'Daily' },
      },
    ],
  },
  render: args => html`<${Inbox} ...${args} /><${TermsHost} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.queryByRole('button', { name: 'Mark read' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Review terms' }));
    const dialog = await canvas.findByRole('dialog');
    await expect(within(dialog).getByRole('checkbox')).not.toBeChecked();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const JobProjects = {
  args: {
    items: [
      { ...items[1], projectId: 'p_build' },
      { ...items[2], projectId: 'p_deleted' },
    ],
  },
  beforeEach: () => {
    const get = api.get;
    api.get = async () => ({
      projects: [
        {
          id: 'p_build',
          name: 'build-service',
          sourceKind: 'git',
          source: 'git@github.com:org/build.git',
        },
      ],
    });
    return () => {
      api.get = get;
    };
  },
  play: async ({ canvas }) => {
    const project = await canvas.findByRole('link', { name: 'build-service' });
    await expect(project).toHaveAttribute('href', '#/projects?project=p_build');
    await expect(canvas.queryByRole('link', { name: 'p_deleted' })).toBeNull();
    await waitFor(() => expect(canvas.getByText(/p_deleted/)).toBeVisible());
  },
};

const longProject = {
  id: 'p_deploy',
  name: 'production-platform-release-and-deployment-infrastructure',
  sourceKind: 'git',
  source: 'https://example.org/platform/deploy.git',
};

const destinations = [
  ['ci', '/queue', 'View CI failure', 'Production build failed'],
  ['security', '/system', 'View security alert', 'Dependency advisory'],
  ['approval', '/approvals', 'Review approval', 'Approve emergency rollout'],
  ['request', '/requests/one', 'View request', 'Choose a release branch'],
  ['job', '/jobs/j_1', 'Open job', 'Publish release binaries'],
  ['terms', '/integrations/installed', 'Review terms', 'Review provider terms'],
  [
    'account',
    '/accounts?reauthorize=one',
    'Re-authorize',
    'Account access expired',
  ],
  ['update', '/updates', 'View updates', 'Runner update available'],
  ['node', '/nodes', 'View nodes', 'Runner heartbeat overdue'],
  ['doctor', '/settings', 'Open settings', 'Check approval delivery settings'],
  ['alert', '/logs', 'View details', 'Release agent stopped'],
  ['store', '/logs', 'View details', 'Notification store reported an error'],
  [
    'activity',
    '/queue',
    'Show earlier activity',
    'Release preparation finished',
  ],
];

const criticalKinds = new Set(['ci', 'security', 'alert', 'store']);

const layoutItems = destinations.map(([kind, path, , title], index) => {
  const item = {
    key: kind,
    kind,
    path,
    title: `${title} for the production deployment of the international customer portal`,
    detail: 'Release infrastructure · Production',
    at: Date.now() - index * 60000,
    actionable: kind !== 'activity',
    severity: kind === 'activity' ? 'info' : 'warning',
    projectId: longProject.id,
    projectName: longProject.name,
    read: false,
  };
  return {
    ...item,
    ...(criticalKinds.has(kind) && { severity: 'critical' }),
    ...(kind === 'terms' && {
      review: { id: 'agent:day', kind: 'copilot', name: 'Daily' },
    }),
    ...(kind === 'ci' && {
      ci: {
        project: longProject.id,
        name: longProject.name,
        sha: 'abc123',
        url: 'https://example.org/runs/1',
        steps: ['s_1'],
      },
    }),
    ...(kind === 'activity' && { history: [{ ...item, key: 'earlier' }] }),
  };
});

/**
 * Check the actual text fragments, including overflow that a button's own
 * bounding box would miss.
 * @param {HTMLElement} action - Labelled action
 * @param {boolean} singleLine - Whether the label should fit on one line
 */
async function expectLabelInside(action, singleLine) {
  const range = document.createRange();
  // A range over the action also counts the button's progress slot.
  const text = document.createTreeWalker(action, NodeFilter.SHOW_TEXT);
  const fragments = [];
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    range.selectNodeContents(node);
    fragments.push(...range.getClientRects());
  }
  await expect(fragments.length).toBeGreaterThan(0);
  const bounds = action.getBoundingClientRect();
  if (singleLine) {
    await expect(new Set(fragments.map(rect => rect.top)).size).toBe(1);
  }
  for (const rect of fragments) {
    await expect(rect.left).toBeGreaterThan(bounds.left);
    await expect(rect.right).toBeLessThan(bounds.right);
    await expect(rect.top).toBeGreaterThan(bounds.top);
    await expect(rect.bottom).toBeLessThan(bounds.bottom);
  }
}

/**
 * Keep long notification copy readable when icon actions fit beside it.
 * @param {HTMLElement} title - The notification title
 * @param {HTMLElement} project - The project link in the same row
 * @param {HTMLElement[]} controls - The row's action link and buttons
 */
async function expectCopyFits(title, project, controls) {
  const content = title.closest('.inbox-row-content');
  const width = content?.getBoundingClientRect().width ?? 0;
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize
  );
  const minimum = Math.min(width, 12 * rem);
  for (const element of [title, project]) {
    const copy = element.getBoundingClientRect();
    await expect(copy.width).toBeGreaterThanOrEqual(minimum - 1);
    for (const control of controls) {
      const rect = control.getBoundingClientRect();
      await expect(rect.left >= copy.right || rect.top >= copy.bottom).toBe(
        true
      );
    }
  }
}

/** @type {StoryObj<typeof Inbox>} */
export const LongActions = {
  ...SmallScreen,
  beforeEach: () => {
    inboxOpen.value = false;
    const get = api.get;
    api.get = async url =>
      url === '/projects'
        ? { projects: [longProject] }
        : {
            count: destinations.length - 1,
            critical: criticalKinds.size,
            unread: destinations.length,
            next: null,
            items: layoutItems,
          };
    return () => {
      inboxOpen.value = false;
      api.get = get;
    };
  },
  render: () => html`<div class="shell"><${Bell} /><${Notifications} /></div>`,
  play: async ({ canvas }) => {
    const bell = await canvas.findByRole('button', {
      name: `Notifications, ${destinations.length - 1} need attention`,
    });
    await userEvent.click(bell);
    const projects = await canvas.findAllByRole('link', {
      name: longProject.name,
    });
    await expect(projects).toHaveLength(destinations.length);
    for (const [index, [kind, , label]] of destinations.entries()) {
      const title = canvas.getByText(layoutItems[index].title);
      const row = /** @type {HTMLElement} */ (title.closest('tr'));
      const scope = within(row);
      await expect(getComputedStyle(title).webkitLineClamp).toBe('2');
      if (kind === 'activity') {
        const more = scope.getByRole('button', { name: /^More options for/ });
        await openNotificationMenu(more);
        const action = scope.getByRole('button', { name: label });
        await expectLabelInside(action, false);
        await userEvent.click(more);
        continue;
      }
      const action = scope.getByRole(kind === 'terms' ? 'button' : 'link', {
        name: label,
      });
      const controls = [
        ...new Set([action, ...scope.queryAllByRole('button')]),
      ];
      if (kind === 'terms') {
        await expectLabelInside(action, true);
      } else {
        await expect(action).toHaveClass('icon');
        await expect(action).toHaveTextContent(/^$/);
        const project = scope.getByRole('link', { name: longProject.name });
        await expectCopyFits(title, project, controls);
      }
      const bounds = row.getBoundingClientRect();
      for (const control of controls) {
        const rect = control.getBoundingClientRect();
        await expect(rect.left).toBeGreaterThan(bounds.left);
        await expect(rect.right).toBeLessThan(bounds.right);
      }
    }
    const dock = canvas.queryByRole('complementary', { name: 'Notifications' });
    if (dock) {
      const terms = canvas.getByRole('button', { name: 'Review terms' });
      const title = canvas.getByText(layoutItems[5].title);
      await expect(terms.getBoundingClientRect().left).toBeGreaterThan(
        title.getBoundingClientRect().right
      );
    }
    const ci = canvas.getByRole('button', {
      name: /More options for Production build/,
    });
    await openNotificationMenu(ci);
    await expect(canvas.getByRole('link', { name: 'Open run' })).toBeVisible();
    await userEvent.click(ci);
    const inbox = /** @type {HTMLElement} */ (
      canvas.getByText(layoutItems[0].title).closest('.inbox-scroll')
    );
    await expect(inbox.scrollWidth).toBe(inbox.clientWidth);
    inbox.scrollTop = 0;
  },
};

/**
 * @param {HTMLElement} element - Story canvas
 * @returns {Promise<ReturnType<typeof within>>} Scoped queries for the rendered story controls.
 */
async function openSheet(element) {
  const canvas = within(element);
  const bell = await canvas.findByRole('button', {
    name: 'Notifications, 2 need attention',
  });
  await userEvent.click(bell);
  await canvas.findByText('Job failed');
  await expect(canvas.queryByRole('checkbox', { name: /^Select / })).toBeNull();
  await expect(
    canvas.getAllByRole('button', { name: /More options/ })
  ).toHaveLength(3);
  return canvas;
}

/**
 * @param {HTMLElement} element - Story canvas
 * @returns {Promise<ReturnType<typeof within>>} Scoped queries for the rendered story controls.
 */
async function selectSheet(element) {
  const canvas = await openSheet(element);
  await userEvent.click(canvas.getByRole('button', { name: 'Select' }));
  await expect(
    canvas.queryByRole('button', { name: /More options/ })
  ).toBeNull();
  await userEvent.click(
    canvas.getByRole('checkbox', { name: 'Select Job failed' })
  );
  await canvas.findByText('1 selected');
  await userEvent.click(canvas.getByLabelText('Select page'));
  await canvas.findByText('3 selected');
  return canvas;
}

/** @type {StoryObj<typeof Inbox>} */
export const NormalSheet = {
  ...SmallScreen,
  play: async ({ canvasElement }) => {
    await openSheet(canvasElement);
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const SelectionMode = {
  globals: { viewport: { value: 'compact' } },
  ...SmallScreen,
  play: async ({ canvasElement }) => {
    const canvas = await selectSheet(canvasElement);
    const bar = canvas.getByRole('group', { name: 'Bulk actions' });
    const buttons = within(bar).getAllByRole('button');
    const clear = within(bar).getByRole('button', { name: 'Clear selection' });
    const count = await within(bar).findByText('3 selected');
    const bounds = bar.getBoundingClientRect();
    const countBounds = count.getBoundingClientRect();
    const buttonBounds = buttons.map(button => button.getBoundingClientRect());
    for (const rect of buttonBounds) {
      await expect(rect.top).toBeLessThan(countBounds.bottom);
      await expect(rect.bottom).toBeGreaterThan(countBounds.top);
      await expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
      await expect(rect.right).toBeLessThanOrEqual(bounds.right);
    }
    await userEvent.click(clear);
    await expect(canvas.queryByLabelText('Select page')).toBeNull();
    await expect(canvas.getByRole('button', { name: 'Select' })).toHaveFocus();
  },
};

/** @type {StoryObj<typeof Inbox>} */
export const FilterWithSelection = {
  ...SmallScreen,
  play: async ({ canvasElement }) => {
    const canvas = await selectSheet(canvasElement);
    const filter = canvas.getByRole('button', { name: 'Filter' });
    await userEvent.click(filter);
    await userEvent.keyboard('{Escape}');
    await expect(filter).toHaveFocus();
    await expect(canvas.queryByLabelText('Kind')).toBeNull();
    await userEvent.click(filter);
    await userEvent.click(canvas.getByText('3 selected'));
    await expect(canvas.queryByLabelText('Kind')).toBeNull();
    await userEvent.click(filter);
    const kind = canvas.getByLabelText('Kind');
    await expect(kind).toHaveFocus();
    const panel = /** @type {HTMLElement} */ (kind.parentElement);
    const bar = canvas.getByRole('group', { name: 'Bulk actions' });
    await expect(panel.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      filter.getBoundingClientRect().bottom
    );
    await expect(panel.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      bar.getBoundingClientRect().top
    );
    await expect(bar.scrollWidth).toBe(bar.clientWidth);
    await expect(window.getSelection()?.toString()).toBe('');
  },
};
