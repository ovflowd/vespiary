import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html, render } from '../../lib/html.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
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
 * @returns {any} A task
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
  startable: false,
  first: false,
  last: false,
  goalId: 'go_site',
  needs: [],
  waits: null,
  ...fields,
});

/** A task as it looks once its job was queued. */
const started = { jobId: 'j_1', workId: 'j_1' };

const SITE_TASKS = [
  task('Set up the project and its checks', {
    ...started,
    stage: 'done',
    state: 'done',
  }),
  task('Home page', { ...started, state: 'running' }),
  task('Menu page', {
    ...started,
    state: 'needs-you',
    reason: 'Its job failed: The build broke in menu.css',
    startable: true,
  }),
  task('Opening hours, with the exceptions for public holidays', {
    needs: ['tk_menu_page', 'tk_price_list'],
    waits: 'Waits for "Menu page".',
  }),
  task('Ask the owner for photos', { personId: 'person_story' }),
];

/**
 * @param {string} id - Its id
 * @param {string} title - Its title
 * @param {Record<string, unknown>} fields - What differs
 * @returns {any} A goal
 */
const goal = (id, title, fields) => ({
  id,
  projectId: 'p_web',
  title,
  body: '',
  stage: 'draft',
  reason: null,
  createdBy: 'person:person_story',
  revision: 1,
  total: 2,
  done: 0,
  running: 0,
  needsYou: 0,
  leftOut: 0,
  ...fields,
});

const SITE = goal('go_site', 'Website for the bakery', {
  body: 'Four pages, in German and English, that work on a phone.',
  stage: 'open',
  total: 5,
  done: 1,
  running: 1,
  needsYou: 1,
});
const SHOP = goal('go_shop', 'Order bread online', {
  stage: 'paused',
  reason: '3 tasks in a row failed. Look at them before you resume.',
});
const NEWS = goal('go_news', 'A monthly newsletter', {});

const LOOSE = task('Fix the typo in the footer', {
  goalId: null,
  startable: true,
  first: true,
  last: true,
});

/** What the daemon has, and what it was told. */
const daemon = {
  goals: [SITE, SHOP, NEWS],
  finished: 0,
  sent: /** @type {{ method: string, path: string, body: any }[]} */ ([]),
};

const PLAN = {
  plan: 'abc',
  refusal: null,
  title: 'A monthly newsletter',
  body: 'One mail a month with what is new.',
  tasks: [
    {
      id: 'tk_form',
      title: 'Sign-up form',
      body: 'Name and email.',
      issueLink: {
        key: '7',
        project: 'web',
        label: 'GitHub',
        mark: 'github',
        url: 'https://github.com/acme/web/issues/7',
      },
      issue: { key: '7', url: 'https://github.com/acme/web/issues/7' },
      after: [],
      note: null,
    },
    {
      id: 'tk_mail',
      title: 'Send the mail',
      body: '',
      issue: null,
      after: ['Sign-up form'],
      note: null,
    },
  ],
};

/**
 * @param {URL} url - A request about goals
 * @returns {Response} The answer to a read
 */
const readGoals = url => {
  if (url.pathname.endsWith('/start')) {
    return Response.json({ preview: PLAN });
  }

  const id = /\/goals\/(go_\w+)$/.exec(url.pathname)?.[1];

  if (id) {
    const one = daemon.goals.find(item => item.id === id) ?? SITE;

    return Response.json({
      goal: {
        ...one,
        tasks: id === SITE.id ? SITE_TASKS : [],
        // One that a task still waits for after it left the goal.
        elsewhere:
          id === SITE.id
            ? [{ id: 'tk_price_list', title: 'Price list', stage: 'open' }]
            : [],
      },
    });
  }

  const done = url.searchParams.get('state') === 'done';

  return Response.json({
    goals: done
      ? [goal('go_logo', 'A new logo', { stage: 'done', done: 2 })]
      : daemon.goals,
    total: daemon.goals.length,
    offset: 0,
    finished: daemon.finished,
    grouped: {
      open: daemon.goals.length > 0 ? 4 : 0,
      done: daemon.goals.length > 0 ? 1 : 0,
      leftOut: 0,
    },
  });
};

/**
 * @param {string} pathname - Board route
 * @param {string} method - Request method
 * @returns {Response} Board creation, preview and save
 */
const boardResponse = (pathname, method) => {
  if (pathname.endsWith('/tasks/boards')) {
    const board = {
      id: 'bd_site',
      name: 'Bakery',
      membership: 'matching',
      layout: 'board',
      editable: true,
      shared: false,
      filter: {},
      revision: 1,
      columns: [{ id: 'later', name: 'Later', states: [] }],
    };
    return method === 'POST'
      ? Response.json({ board })
      : Response.json({
          boards: daemon.sent.some(item => item.path === '/boards')
            ? [board]
            : [],
        });
  }
  if (pathname.endsWith('/boards/bd_site/tasks')) {
    return Response.json({
      columns: [{ name: 'Later', id: 'later', states: [], total: 0 }],
      tasks: [],
      total: 0,
    });
  }
  return Response.json({ board: {} });
};
/**
 * @param {URL} url - The request
 * @param {string} method - Its method
 * @returns {Response | null} The answer, or null for another request
 */
const answer = (url, method) => {
  const { pathname } = url;

  if (pathname.endsWith('/projects')) {
    return Response.json({ projects: PROJECTS });
  }

  if (pathname.endsWith('/people')) {
    return Response.json({ people: [] });
  }

  if (pathname.includes('/tasks/boards')) {
    return boardResponse(pathname, method);
  }
  if (pathname.includes('/tasks/goals')) {
    return method === 'GET'
      ? readGoals(url)
      : Response.json({ goal: { ...NEWS, tasks: [] } });
  }

  if (pathname.endsWith('/tasks/planned') && method === 'GET') {
    const open = daemon.goals.length > 0 ? 1 : 0;

    return Response.json({
      tasks: open ? [LOOSE] : [],
      total: open,
      offset: 0,
      open,
      done: 0,
      leftOut: 0,
    });
  }

  if (pathname.includes('/tasks/planned')) {
    return Response.json({ task: LOOSE });
  }

  return pathname.endsWith('/tasks')
    ? Response.json({
        tasks: [],
        total: 0,
        offset: 0,
        counts: { 'in-progress': 0, 'needs-attention': 0, finished: 0 },
      })
    : null;
};

/**
 * Opens the page on a daemon with goals.
 *
 * @param {Partial<typeof daemon>} [state] - What the daemon has
 * @returns {(context: { canvasElement: HTMLElement }) => () => void} Sets the
 * story up
 */
const open =
  (state = {}) =>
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
    Object.assign(daemon, {
      goals: [SITE, SHOP, NEWS],
      finished: 0,
      sent: [],
      ...state,
    });
    navigate('/tasks?state=goals', { replace: true });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);
      const method = init?.method ?? 'GET';

      if (method !== 'GET') {
        daemon.sent.push({
          method,
          path: url.pathname.replace(/^.*\/tasks/, ''),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
      }

      return answer(url, method) ?? real(input, init);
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
  title: 'Pages/TaskGoals',
  component: TasksPage,
  render: () => html`<${TasksPage} /><${ConfirmHost} />`,
};

/**
 * @param {any} canvas - The story's queries
 * @param {string} title - A goal
 * @returns {Promise<HTMLElement>} Its card
 */
const card = async (canvas, title) => {
  const button = await canvas.findByRole('button', { name: title });

  return button.closest('li');
};

/**
 * Each goal says how far it is. The one that needs somebody is unfolded, with
 * its tasks in order and why each waits, and the other tasks stand below.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Goals = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const site = await card(canvas, 'Website for the bakery');
    await expect(site).toHaveTextContent('1 of 5 done');
    await expect(site).toHaveTextContent('1 running');
    await expect(site).toHaveTextContent('1 needs you');
    await expect(
      within(site).findByText('Waits for "Menu page".')
    ).resolves.toBeVisible();
    await expect(
      within(site).getByText('Its job failed: The build broke in menu.css')
    ).toBeVisible();
    const shop = await card(canvas, 'Order bread online');
    await expect(shop).toHaveTextContent('3 tasks in a row failed.');
    await expect(
      within(shop).getByRole('button', { name: /^Resume/ })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('heading', { name: 'No goal' })
    ).not.toBeInTheDocument();
    await expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
      'Goals'
    );
    await userEvent.click(within(site).getByRole('button', { name: /^Pause/ }));
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        { method: 'POST', path: '/goals/go_site/pause', body: {} },
      ])
    );
  },
};

/**
 * Start shows every task and what it waits for, and agrees to exactly that.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const StartGoal = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Start A monthly newsletter',
    });
    await expect(button).toHaveClass('icon', 'primary');
    await expect(button).toHaveTextContent(/^$/);
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog', {
      name: 'Start this goal?',
    });
    await expect(dialog).toHaveTextContent('Sign-up form');
    await expect(dialog).toHaveTextContent('After Sign-up form');
    await expect(
      within(dialog).getByRole('link', {
        name: 'Open issue #7 of web on GitHub (new tab)',
      })
    ).toBeVisible();
    await expect(dialog).toHaveTextContent('comment on its linked issue');
    await expect(dialog).toHaveTextContent('you vouch for this text');
    await expect(daemon.sent).toEqual([]);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Start' })
    );
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '/goals/go_news/start',
          body: { plan: 'abc' },
        },
      ])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const NewGoal = {
  beforeEach: open({ goals: [] }),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'More ways to add tasks',
    });
    await userEvent.click(menu);
    const button = canvas.getByRole('button', { name: 'New goal' });
    // Enabled once the projects are read.
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog', { name: 'New goal' });
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Title/ }),
      'A shop'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Create goal' })
    );
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '/goals',
          body: { project: 'web', title: 'A shop', body: '' },
        },
      ])
    );
  },
};

/**
 * A task added from a goal's menu goes into it, and can wait for its others.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const AddToGoal = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'Actions for goal Website for the bakery',
    });
    await userEvent.click(menu);
    const add = await canvas.findByRole('button', { name: 'Add a task' });
    await userEvent.click(add);
    const dialog = await canvas.findByRole('dialog', { name: 'Add task' });
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Title/ }),
      'Contact page'
    );
    const home = await within(dialog).findByRole('checkbox', {
      name: 'Home page',
    });
    await userEvent.click(home);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Add task' })
    );
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '/planned',
          body: {
            project: 'web',
            title: 'Contact page',
            body: '',
            goal: 'go_site',
            needs: ['tk_home_page'],
          },
        },
      ])
    );
  },
};

/**
 * A task still waits for one that left the goal, and can be told not to.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const WaitsOutsideGoal = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: /^Actions for Opening hours/,
    });
    await userEvent.click(menu);
    const edit = await canvas.findByRole('button', { name: 'Edit' });
    await userEvent.click(edit);
    const dialog = await canvas.findByRole('dialog', { name: 'Edit task' });
    const left = await within(dialog).findByRole('checkbox', {
      name: 'Price list (not in this goal)',
    });
    await expect(left).toBeChecked();
    await userEvent.click(left);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(daemon.sent[0]?.body.needs).toEqual(['tk_menu_page'])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const Finished = {
  beforeEach: open({ finished: 1 }),
  play: async ({ canvas }) => {
    const show = await canvas.findByRole('button', {
      name: 'Show 1 finished goal',
    });
    await userEvent.click(show);
    await expect(
      canvas.findByRole('button', { name: 'A new logo' })
    ).resolves.toBeVisible();
  },
};

/**
 * A board of one's own can be narrowed to a goal.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const BoardOfGoal = {
  beforeEach: open(),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'New board' });
    await userEvent.click(button);
    const dialog = await canvas.findByRole('dialog', { name: 'New board' });
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Name/ }),
      'Bakery'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Create board' })
    );
    await canvas.findByRole('region', { name: 'Later' });
    if (matchMedia('(max-width: 600px)').matches) {
      await userEvent.click(canvas.getByRole('button', { name: 'Filters' }));
    }
    await userEvent.click(
      canvas.getByRole('button', { name: 'Board filters' })
    );
    const goals = await canvas.findByRole('combobox', { name: 'Goal' });
    await userEvent.selectOptions(goals, 'go_site');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(daemon.sent[1]?.body.filter).toEqual({ goal: 'go_site' })
    );
  },
};
