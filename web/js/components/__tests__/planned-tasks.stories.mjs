import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html, render } from '../../lib/html.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { toasts } from '../../lib/toast.mjs';
import { TasksPage } from '../../pages/tasks.mjs';
import { ConfirmHost } from '../dialog.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PROJECTS = [
  {
    id: 'p_web',
    name: 'web',
    source: 'https://github.com/acme/web.git',
    sourceKind: 'git',
  },
];

/**
 * @param {string} title - Its title
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {any} A task of GET /tasks/planned
 */
const task = (title, fields = {}) => ({
  id: `tk_${title.toLowerCase().replaceAll(/\W+/g, '_')}`,
  projectId: 'p_web',
  title,
  body: '',
  stage: 'open',
  personId: null,
  issue: null,
  jobId: null,
  createdBy: 'person:person_story',
  revision: 1,
  state: 'todo',
  reason: null,
  workId: null,
  startable: true,
  first: false,
  last: false,
  ...fields,
});

/** A task as it looks once its job was queued. */
const underWay = { startable: false, jobId: 'j_1', workId: 'j_1' };

/**
 * @param {string} key - Issue number
 * @returns {object} The link returned by the daemon
 */
const issueLink = key => ({
  key,
  project: 'web',
  label: 'GitHub',
  mark: 'github',
  url: `https://github.com/acme/web/issues/${key}`,
});
const linkName = 'Open issue #12 of web on GitHub (new tab)';

const TASKS = [
  task('Add a dark mode to the settings page', {
    body: 'Follow the system setting.',
    first: true,
    issueLink: issueLink('12'),
    issue: {
      url: 'https://github.com/acme/web/issues/12',
      key: '12',
      path: 'acme/web',
    },
  }),
  task('Show the total of an order before it is paid', {
    ...underWay,
    state: 'running',
  }),
  task('Upload large files in parts', {
    ...underWay,
    state: 'needs-you',
    reason: 'Its landing waits for a decision.',
  }),
  task('Ask a lawyer about the privacy text', {
    personId: 'person_story',
    startable: false,
    last: true,
  }),
  task('Send one email per order', {
    stage: 'done',
    state: 'done',
    startable: false,
    jobId: 'j_2',
    workId: 'j_2',
  }),
];

const ISSUES = [
  {
    key: '12',
    issueLink: issueLink('12'),
    url: 'https://github.com/acme/web/issues/12',
    title: 'Settings page is unreadable at night',
    taskId: 'tk_known',
  },
  {
    key: '31',
    issueLink: issueLink('31'),
    url: 'https://github.com/acme/web/issues/31',
    title: 'The export button does nothing on Safari',
    taskId: null,
  },
];

/** The jobs of the first task, and those it could take. */
const DETAIL = {
  jobs: [
    { id: 'j_9', title: 'Try a theme switch', state: 'failed', linked: true },
  ],
  jobCount: 1,
};
const CANDIDATES = [
  { id: 'j_7', title: 'Colours for the night', state: 'running' },
];

/**
 * @param {URL} url - A list request
 * @returns {Record<string, unknown>} The page, as the daemon narrows it
 */
const listed = url => {
  const { tasks } = daemon;
  const open = tasks.filter(item => item.stage === 'open');
  const done = tasks.filter(item => item.stage === 'done');
  const left = tasks.filter(item => item.stage === 'dropped');
  const counted = {
    open: open.length,
    done: done.length,
    leftOut: left.length,
  };
  const show = url.searchParams.get('state');
  const shown = { done, 'left-out': left }[show ?? ''] ?? open;
  const columns = {
    todo: open.filter(item => item.state === 'todo').length,
    active: open.filter(item => ['running', 'done'].includes(item.state))
      .length,
    'needs-you': open.filter(item => item.state === 'needs-you').length,
  };

  // A card of the board comes without its text.
  const cards = open.map(({ body: _body, ...card }) => card);

  return {
    tasks: url.searchParams.get('view') === 'board' ? cards : shown,
    total: shown.length,
    offset: 0,
    columns,
    ...counted,
  };
};

/** Where the signed-in story person's choice of view is kept. */
const VIEW_KEY = 'vespiary.tasks.view.person_story';

/** What the daemon has, and what it was told. */
const daemon = {
  tasks: TASKS,
  writes: false,
  sent: /** @type {{ method: string, path: string, body: any }[]} */ ([]),
  /** The answer to a Start, or nothing for a success. */
  refusal: '',
  /** What somebody rewrites just before the first Start arrives. */
  rewrite: /** @type {Record<string, unknown> | null} */ (null),
  /** The words of a task's issue, as the Git host gives them. */
  written:
    /** @type {{ title: string, body: string, outside: boolean } | null} */ (
      null
    ),
};

/**
 * @param {any} item - A task
 * @returns {Response} What Start would queue of it
 */
const preview = ({
  revision,
  startable,
  title,
  body,
  fromIssue,
  issue,
  issueLink: link,
}) =>
  Response.json({
    preview: {
      revision,
      startable,
      title,
      body,
      issueLink: link,
      issue: fromIssue ? issue : null,
      linked: fromIssue ? null : issue,
      written: fromIssue ? daemon.written : null,
    },
  });

/** @returns {Response | null} The refusal of a Start, if it is refused */
const refusedStart = () => {
  const { refusal, rewrite } = daemon;

  if (rewrite) {
    daemon.tasks = [{ ...daemon.tasks[0], ...rewrite }];
    daemon.rewrite = null;
  }

  const message = rewrite ? 'This task changed meanwhile.' : refusal;

  return message
    ? Response.json({ error: { code: 'E_CONFLICT', message } }, { status: 409 })
    : null;
};

/**
 * @param {string} method - The request
 * @returns {Response} The preview or the task with its new issue
 */
const taskIssue = method => {
  if (method === 'POST') {
    const linked = {
      ...TASKS[1],
      issue: ISSUES[1],
      issueLink: issueLink('31'),
    };
    daemon.tasks = daemon.tasks.map(item =>
      item.id === linked.id ? linked : item
    );

    return Response.json({ task: linked });
  }

  return Response.json({
    preview: {
      title: TASKS[1].title,
      body: 'Before checkout.\n\n<!-- vespiary-task:tk_example -->',
      repository: 'https://github.com/acme/web',
      visibility: 'public',
      digest: 'a'.repeat(64),
    },
  });
};

/**
 * @param {URL} url - The request
 * @param {string} method - Its method
 * @returns {Response} The answer about tasks
 */
const answer = (url, method) => {
  if (url.pathname.endsWith('/issue')) {
    return taskIssue(method);
  }

  if (method === 'GET' && url.pathname.endsWith('/jobs')) {
    return Response.json({ jobs: CANDIDATES, page: 1, more: false });
  }

  if (method === 'GET' && url.pathname.endsWith('/issues')) {
    return Response.json({ issues: ISSUES, page: 1, more: true });
  }

  if (method === 'GET' && url.pathname.endsWith('/start')) {
    const id = url.pathname.split('/').at(-2);

    return preview(daemon.tasks.find(item => item.id === id));
  }

  if (method === 'GET' && /\/planned\/tk_[\w-]+$/.test(url.pathname)) {
    const id = url.pathname.split('/').at(-1);
    const one = daemon.tasks.find(item => item.id === id);

    return Response.json({ task: { ...one, ...DETAIL } });
  }

  if (method === 'GET') {
    return Response.json(listed(url));
  }

  const refused = url.pathname.endsWith('/start') && refusedStart();

  if (refused) {
    return refused;
  }

  const jobs = url.pathname.includes('/jobs') ? DETAIL : {};

  return Response.json({ task: { ...daemon.tasks[0], ...jobs } });
};

/**
 * Opens the page on a daemon with some written tasks.
 *
 * @param {string} [query] - The page's query string
 * @param {Partial<typeof daemon>} [state] - What the daemon has
 * @returns {(context: { canvasElement: HTMLElement }) => () => void} Sets the
 * story up
 */
const open =
  (query = '', state = {}) =>
  (/** @type {{ canvasElement: HTMLElement }} */ { canvasElement }) => {
    const before = route.peek();
    const view = localStorage.getItem(VIEW_KEY);
    localStorage.removeItem(VIEW_KEY);
    const real = globalThis.fetch;
    const stream = spyOn(api, 'stream').mockReturnValue(
      /** @type {EventSource} */ (
        Object.assign(new EventTarget(), {
          /** Closes the simulated stream. */
          close() {},
        })
      )
    );
    Object.assign(
      daemon,
      {
        tasks: TASKS,
        writes: false,
        sent: [],
        refusal: '',
        rewrite: null,
        written: null,
      },
      state
    );
    navigate(`/tasks${query}`, { replace: true });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);
      const method = init?.method ?? 'GET';

      if (url.pathname.endsWith('/projects')) {
        return Response.json({
          projects: PROJECTS.map(project => ({
            ...project,
            providerOverrides: { issues: { writes: daemon.writes } },
          })),
        });
      }

      if (url.pathname.endsWith('/people')) {
        return Response.json({ people: [] });
      }

      if (url.pathname.endsWith('/tasks')) {
        return Response.json({
          tasks: [],
          total: 0,
          offset: 0,
          counts: { 'in-progress': 0, 'needs-attention': 0, finished: 0 },
        });
      }

      if (url.pathname.endsWith('/tasks/goals')) {
        return Response.json({
          goals: [],
          total: 0,
          offset: 0,
          finished: 0,
          grouped: { open: 0, done: 0, leftOut: 0 },
        });
      }

      if (url.pathname.endsWith('/tasks/boards')) {
        return Response.json({ boards: [] });
      }

      if (!url.pathname.includes('/tasks/planned')) {
        return real(input, init);
      }

      if (method !== 'GET') {
        daemon.sent.push({
          method,
          path: url.pathname.replace(/^.*\/tasks\/planned/, ''),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
      }

      return answer(url, method);
    };

    return () => {
      render(null, canvasElement);
      globalThis.fetch = real;
      stream.mockRestore();
      if (view === null) {
        localStorage.removeItem(VIEW_KEY);
      } else {
        localStorage.setItem(VIEW_KEY, view);
      }
      navigate(`${before.path}?${before.query}`, { replace: true });
    };
  };

/** @type {Meta<typeof TasksPage>} */
export default {
  title: 'Pages/PlannedTasks',
  component: TasksPage,
  render: () => html`<${TasksPage} /><${ConfirmHost} />`,
};

/**
 * The page opens on what somebody wrote down.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Planned = {
  beforeEach: open('?state=nonsense'),
  play: async ({ canvas }) => {
    await canvas.findByText('In progress');
    await expect(canvas.getAllByRole('table')).toHaveLength(3);
    const link = canvas.getByRole('link', { name: linkName });
    await expect(link).toHaveAttribute('href', TASKS[0].issue.url);
    await expect(
      canvas.getAllByRole('link', { name: /Open issue/ })
    ).toHaveLength(1);
    await expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(
      innerWidth <= 768 ? 32 : 24
    );
    await expect(
      canvas.getByText('Done').closest('details')
    ).not.toHaveAttribute('open');
    await expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
      'All tasks1'
    );
    for (const text of [
      'To do',
      'Running',
      'Needs you',
      'Its landing waits for a decision.',
      'You do it',
    ]) {
      await expect(canvas.getAllByText(text)[0]).toBeVisible();
    }
    await expect(
      canvas.getAllByRole('button', { name: /^Start / })
    ).toHaveLength(1);
    const start = canvas.getByRole('button', {
      name: `Start ${TASKS[0].title}`,
    });
    await expect(start).toHaveClass('icon', 'primary');
    await expect(start).toHaveTextContent(/^$/);
    await expect(start).toHaveAttribute('aria-haspopup', 'dialog');
    start.focus();
    const tooltip = await canvas.findByRole('tooltip');
    await expect(tooltip).toHaveTextContent('Start');
    await userEvent.keyboard('{Escape}');
  },
};

/**
 * @param {any} canvas - The story's queries
 * @param {string} [body] - The text it has to show
 * @returns {Promise<HTMLElement>} The dialog Start opens, once it says it
 */
const startDialog = async (canvas, body = 'Follow the system setting.') => {
  await waitFor(() =>
    expect(canvas.getByRole('dialog')).toHaveTextContent(body)
  );

  return canvas.getByRole('dialog', { name: 'Start this task?' });
};

/**
 * @param {any} canvas - The story's queries
 * @returns {Promise<void>} Once Start of the first task was pressed
 */
const pressStart = async canvas => {
  const button = await canvas.findByRole('button', {
    name: /^Start Add a dark mode/,
  });
  await userEvent.click(button);
};

/**
 * @param {HTMLElement} dialog - The open dialog
 * @param {string} name - One of its buttons
 * @returns {Promise<void>} Once pressed
 */
const answerWith = async (dialog, name) => {
  await userEvent.click(within(dialog).getByRole('button', { name }));
};

/** @param {number[]} revisions - What the Starts have to name */
const expectStarted = async revisions => {
  await waitFor(() =>
    expect(daemon.sent).toEqual(
      revisions.map(revision => ({
        method: 'POST',
        path: `/${TASKS[0].id}/start`,
        body: { revision },
      }))
    )
  );
};

/**
 * Start shows the title and text, and queues the task as it was shown.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Start = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await expect(dialog).toHaveTextContent(TASKS[0].title);
    await expect(dialog).toHaveTextContent('you vouch for this text');
    await expect(dialog).not.toHaveTextContent('untrusted');
    await expect(
      within(dialog).getByRole('link', { name: linkName })
    ).toBeVisible();
    await expect(dialog).toHaveTextContent('may comment on it and close it');
    await expect(daemon.sent).toEqual([]);
    await answerWith(dialog, 'Start');
    await expectStarted([1]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const StartTurnedDown = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await answerWith(dialog, 'Cancel');
    await waitFor(() =>
      expect(canvas.queryByRole('dialog')).not.toBeInTheDocument()
    );
    await expect(daemon.sent).toEqual([]);
  },
};

/**
 * A card has no text, so Start reads it first.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const StartFromBoard = {
  beforeEach: open('?view=board'),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await answerWith(dialog, 'Start');
    await expectStarted([1]);
  },
};

/** A task added from an issue, whose own text somebody wrote. */
const IMPORTED = { ...TASKS[0], fromIssue: true };

const OUTSIDE_WORDS = {
  title: 'Settings page is unreadable at night',
  body: 'White on white.\nSteps: open <Settings> after sunset.\\u202e',
  outside: true,
};

/** @type {StoryObj<typeof TasksPage>} */
export const StartFromIssue = {
  beforeEach: open('', {
    tasks: [{ ...IMPORTED, body: '' }],
    written: OUTSIDE_WORDS,
  }),
  play: async ({ canvas }) => {
    const table = await canvas.findByRole('table');
    await expect(within(table).getByText('From issue')).toBeVisible();
    await pressStart(canvas);
    const dialog = await startDialog(canvas, OUTSIDE_WORDS.title);
    const warning = within(dialog).getByText(
      /Issue #12 is untrusted data from outside Vespiary/
    );
    await expect(warning).toHaveTextContent(
      'By starting, you vouch for the text'
    );
    await expect(warning).toHaveTextContent('The job reads the issue again');
    await expect(warning).toHaveTextContent('A person must approve landing');
    const quote = within(dialog).getByRole('blockquote');
    await expect(
      Array.from(quote.children, child => child.textContent)
    ).toEqual([OUTSIDE_WORDS.title, OUTSIDE_WORDS.body]);
    await expect(dialog).not.toHaveTextContent(IMPORTED.title);
    await expect(dialog).not.toHaveTextContent('has no text');
    await expect(daemon.sent).toEqual([]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const StartIssueWithTitleOnly = {
  beforeEach: open('', {
    tasks: [IMPORTED],
    written: { ...OUTSIDE_WORDS, body: '', outside: false },
  }),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    const quote = within(dialog).getByRole('blockquote');
    await expect(quote.textContent).toBe(OUTSIDE_WORDS.title);
    await expect(dialog).toHaveTextContent('Issue #12 is untrusted data');
    await expect(dialog).not.toHaveTextContent('A person must approve landing');
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const StartIssueUnread = {
  beforeEach: open('', { tasks: [IMPORTED] }),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await expect(dialog).toHaveTextContent('Issue #12 could not be read');
  },
};

/**
 * A task rewritten while it was read is shown again, and not started before
 * somebody agrees to what it says now.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const StartRewritten = {
  beforeEach: open('', {
    rewrite: { body: 'Delete every page.', revision: 2 },
  }),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await answerWith(dialog, 'Start');
    const again = await startDialog(canvas, 'Delete every page.');
    await expect(again).toHaveTextContent(
      'This task changed while you read it'
    );
    await expectStarted([1]);
    await answerWith(again, 'Start');
    await expectStarted([1, 2]);
  },
};

/**
 * A Start that nothing could land says what to turn on.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const StartRefused = {
  beforeEach: open('', { refusal: 'Nothing would land this work.' }),
  play: async ({ canvas }) => {
    await pressStart(canvas);
    const dialog = await startDialog(canvas);
    await answerWith(dialog, 'Start');
    await waitFor(() =>
      expect(toasts.value.at(-1)?.text).toBe('Nothing would land this work.')
    );
  },
};

/**
 * The rest of what can be done with a task is in its menu.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Actions = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const target = await canvas.findByRole('button', {
      name: /^Actions for Add a dark mode/,
    });
    await userEvent.click(target);
    const menu = canvas.getByRole('group', {
      name: /^Actions for Add a dark mode/,
    });
    await expect(
      within(menu)
        .getAllByRole('button')
        .map(button => button.textContent)
    ).toEqual(['Edit', 'Link a job', 'Mark as done', 'Move down', 'Leave out']);
    await userEvent.click(
      within(menu).getByRole('button', { name: 'Move down' })
    );
    await waitFor(() =>
      expect(daemon.sent.map(item => item.body)).toEqual([
        { after: TASKS[3]?.id },
      ])
    );
  },
};

/**
 * A new task goes to the chosen project.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Add = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'Add task' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    const dialog = canvas.getByRole('dialog', { name: 'Add task' });
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Title/ }),
      'Add a sitemap'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Add task' })
    );
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '',
          body: { project: 'web', title: 'Add a sitemap', body: '' },
        },
      ])
    );
  },
};

/**
 * Editing sends only what the person could change, with the copy they read.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Edit = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const target = await canvas.findByRole('button', {
      name: /^Add a dark mode/,
    });
    await userEvent.click(target);
    const dialog = canvas.getByRole('dialog', { name: 'Edit task' });
    await expect(
      within(dialog).getByRole('link', { name: linkName })
    ).toBeVisible();
    await expect(
      within(dialog).getByRole('textbox', { name: /^What should happen/ })
    ).toHaveValue('Follow the system setting.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(daemon.sent.map(item => item.body)).toEqual([
        {
          revision: 1,
          title: TASKS[0].title,
          body: 'Follow the system setting.',
        },
      ])
    );
  },
};

/**
 * Somebody who may only ask reads the tasks and has no buttons for them.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const OnlyReading = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  beforeEach: open(),
  play: async ({ canvas }) => {
    const tables = await canvas.findAllByRole('table');
    const table = /** @type {HTMLElement} */ (tables[0]);
    await expect(
      canvas.getByRole('button', { name: 'Add task' })
    ).toHaveAttribute('aria-disabled', 'true');
    await expect(
      canvas.queryByRole('button', { name: 'New board' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: /^(Start|Actions) / })
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(table).getByRole('button', { name: /^Add a dark mode/ })
    );
    await expect(
      canvas.findByRole('dialog', { name: TASKS[0].title })
    ).resolves.toHaveTextContent('Follow the system setting.');
    const dialog = canvas.getByRole('dialog');
    await expect(
      within(dialog).getByRole('link', { name: linkName })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const Nothing = {
  beforeEach: open('', { tasks: [] }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByText('Nothing planned yet')
    ).resolves.toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const OldView = {
  beforeEach: open('?view=board&show=done&column=unknown'),
  play: async ({ canvas }) => {
    const done = await canvas.findByText('Done');
    await expect(canvas.getAllByRole('table')).toHaveLength(3);
    await expect(canvas.queryByRole('group', { name: 'View' })).toBeNull();
    await userEvent.click(done);
    await expect(
      canvas.findByRole('button', { name: /^Send one email/ })
    ).resolves.toBeVisible();
    await userEvent.click(done);
    await waitFor(() =>
      expect(
        canvas.queryByRole('button', { name: /^Send one email/ })
      ).toBeNull()
    );
  },
};
/**
 * Work that just landed stays in sight until its task is moved to Done.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const JustLanded = {
  beforeEach: open('?view=board', {
    tasks: [
      ...TASKS,
      task('Rename the export', { ...underWay, state: 'done' }),
    ],
  }),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: /^Rename the export/,
    });
    const column = /** @type {HTMLElement} */ (button.closest('details'));
    await expect(column).toHaveTextContent('In progress');
    await expect(within(column).getByText('Done')).toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const AddMany = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'More ways to add tasks',
    });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Add many' }));
    const titles = canvas.getByRole('textbox', { name: /Task titles/ });
    await userEvent.type(titles, 'First{Enter}{Enter}Second');
    await userEvent.click(canvas.getByRole('button', { name: 'Add tasks' }));
    await waitFor(() =>
      expect(daemon.sent.map(item => item.body.title)).toEqual([
        'First',
        'Second',
      ])
    );
  },
};

/**
 * A job of the project is linked to a task, and unlinked again.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const LinkJobs = {
  beforeEach: open(`?task=${TASKS[0].id}`),
  play: async ({ canvas }) => {
    const dialog = await canvas.findByRole('dialog', { name: /^Jobs of/ });
    const link = await within(dialog).findByRole('button', {
      name: 'Link Colours for the night',
    });
    await userEvent.click(link);
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: 'Unlink Try a theme switch',
      })
    );
    await waitFor(() =>
      expect(daemon.sent.map(({ method, path }) => [method, path])).toEqual([
        ['POST', `/${TASKS[0].id}/jobs`],
        ['DELETE', `/${TASKS[0].id}/jobs/j_9`],
      ])
    );
  },
};

/**
 * An open issue becomes a task, and one that is one says so.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const FromIssues = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'More ways to add tasks',
    });
    await userEvent.click(menu);
    const button = canvas.getByRole('button', { name: 'From issues' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    const dialog = canvas.getByRole('dialog', {
      name: 'Add tasks from issues',
    });
    const add = await within(dialog).findByRole('button', {
      name: 'Add issue #31',
    });
    await userEvent.click(add);
    await expect(within(dialog).getAllByText('Added')).toHaveLength(2);
    await expect(
      within(dialog).getByText(/unless everyone who wrote it is on Vespiary/)
    ).toBeVisible();
    await expect(daemon.sent.map(item => item.body)).toEqual([
      { project: 'web', issue: ISSUES[1].url },
    ]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const LeftOut = {
  beforeEach: open('', {
    tasks: [
      ...TASKS,
      task('Retire old page', {
        state: 'left-out',
        stage: 'dropped',
        startable: false,
      }),
    ],
  }),
  play: async ({ canvas }) => {
    const summary = await canvas.findByText('Left out');
    await expect(summary.closest('details')).not.toHaveAttribute('open');
    await userEvent.click(summary);
    await expect(
      canvas.findByRole('button', { name: 'Retire old page' })
    ).resolves.toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const MakeIssue = {
  beforeEach: open('', { writes: true }),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: /^Actions for Show the total/,
    });
    await userEvent.click(button);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Make an issue' })
    );
    const dialog = await canvas.findByRole('dialog', {
      name: 'Make an issue?',
    });
    await expect(dialog).toHaveTextContent('public');
    await expect(dialog).toHaveTextContent(TASKS[1].title);
    await expect(dialog).toHaveTextContent(
      'Before checkout. <!-- vespiary-task:tk_example -->'
    );
    await expect(daemon.sent).toEqual([]);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Publish issue' })
    );
    const link = await canvas.findByRole('link', {
      name: 'Open issue #31 of web on GitHub (new tab)',
    });
    await expect(link).toHaveAttribute('href', ISSUES[1].url);
    await expect(daemon.sent).toEqual([
      {
        method: 'POST',
        path: `/${TASKS[1].id}/issue`,
        body: { confirm: true, digest: 'a'.repeat(64) },
      },
    ]);
  },
};
