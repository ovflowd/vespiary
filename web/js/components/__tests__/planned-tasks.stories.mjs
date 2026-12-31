import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html, render } from '../../lib/html.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { toasts } from '../../lib/toast.mjs';
import { TasksPage } from '../../pages/tasks.mjs';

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

const TASKS = [
  task('Add a dark mode to the settings page', {
    body: 'Follow the system setting.',
    first: true,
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

/** What the daemon has, and what it was told. */
const daemon = {
  tasks: TASKS,
  sent: /** @type {{ method: string, path: string, body: any }[]} */ ([]),
  /** The answer to a Start, or nothing for a success. */
  refusal: '',
};

/**
 * @param {URL} url - The request
 * @param {string} method - Its method
 * @returns {Response} The answer about tasks
 */
const answer = (url, method) => {
  if (method === 'GET') {
    const open = daemon.tasks.filter(item => item.stage === 'open').length;

    return Response.json({
      tasks: daemon.tasks,
      total: daemon.tasks.length,
      offset: 0,
      open,
    });
  }

  if (url.pathname.endsWith('/start') && daemon.refusal) {
    return Response.json(
      { error: { code: 'E_CONFLICT', message: daemon.refusal } },
      { status: 409 }
    );
  }

  return Response.json({ task: daemon.tasks[0] });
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
    const real = globalThis.fetch;
    const stream = spyOn(api, 'stream').mockReturnValue(
      /** @type {EventSource} */ (
        Object.assign(new EventTarget(), {
          /** Closes the simulated stream. */
          close() {},
        })
      )
    );
    Object.assign(daemon, { tasks: TASKS, sent: [], refusal: '' }, state);
    navigate(`/tasks${query}`, { replace: true });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);
      const method = init?.method ?? 'GET';

      if (url.pathname.endsWith('/projects')) {
        return Response.json({ projects: PROJECTS });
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

      if (!url.pathname.includes('/tasks/planned')) {
        return real(input, init);
      }

      if (method !== 'GET') {
        daemon.sent.push({
          method,
          path: url.pathname.replace(/^.*\/tasks\/planned/, ''),
          body: JSON.parse(String(init?.body)),
        });
      }

      return answer(url, method);
    };

    return () => {
      render(null, canvasElement);
      globalThis.fetch = real;
      stream.mockRestore();
      navigate(`${before.path}?${before.query}`, { replace: true });
    };
  };

/** @type {Meta<typeof TasksPage>} */
export default {
  title: 'Pages/PlannedTasks',
  component: TasksPage,
  render: () => html`<${TasksPage} />`,
};

/**
 * The page opens on what somebody wrote down.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Planned = {
  beforeEach: open('?state=nonsense'),
  play: async ({ canvas }) => {
    const table = await canvas.findByRole('table');
    await expect(within(table).getAllByRole('row')).toHaveLength(6);
    await expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
      'Planned4'
    );
    for (const text of [
      'To do',
      'Running',
      'Needs you',
      'Done',
      'Its landing waits for a decision.',
      'You do it',
    ]) {
      await expect(within(table).getAllByText(text)[0]).toBeVisible();
    }
    await expect(
      within(table).getAllByRole('button', { name: /^Start / })
    ).toHaveLength(1);
  },
};

/**
 * Start queues the task as it was read.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Start = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const target = await canvas.findByRole('button', {
      name: /^Start Add a dark mode/,
    });
    await userEvent.click(target);
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: `/${TASKS[0].id}/start`,
          body: { revision: 1 },
        },
      ])
    );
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
    const button = await canvas.findByRole('button', {
      name: /^Start Add a dark mode/,
    });
    await userEvent.click(button);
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
    ).toEqual(['Edit', 'Mark as done', 'Move down', 'Leave out']);
    await userEvent.click(
      within(menu).getByRole('button', { name: 'Move down' })
    );
    await waitFor(() =>
      expect(daemon.sent.map(item => item.body)).toEqual([{ to: 'down' }])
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
    const table = await canvas.findByRole('table');
    await expect(
      within(table).queryByRole('button', { name: /^(Start|Actions) / })
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(table).getByRole('button', { name: /^Add a dark mode/ })
    );
    await expect(
      canvas.getByRole('dialog', { name: TASKS[0].title })
    ).toHaveTextContent('Follow the system setting.');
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
