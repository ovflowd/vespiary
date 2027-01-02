import {
  expect,
  fireEvent,
  spyOn,
  userEvent,
  waitFor,
  within,
} from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html, render } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { toasts } from '../../lib/toast.mjs';
import { TasksPage } from '../../pages/tasks.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { Toasts } from '../toasts.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const PROJECTS = [
  {
    id: 'p_web',
    name: 'web',
    source: 'https://github.com/acme/web.git',
    sourceKind: 'git',
  },
  {
    id: 'p_api',
    name: 'api',
    source: 'https://git.example/acme/api.git',
    sourceKind: 'git',
  },
];

const COLUMNS = [
  { id: 'bc_later', name: 'Later', states: [] },
  {
    id: 'bc_doing',
    name: 'Doing',
    states: ['queued', 'running', 'review', 'landing'],
  },
  { id: 'bc_blocked', name: 'Blocked', states: ['needs-you'] },
  { id: 'bc_shipped', name: 'Shipped', states: ['done'] },
];

/**
 * @param {string} id - The board
 * @param {string} name - Its name
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {any} A board of GET /tasks/boards
 */
const board = (id, name, fields = {}) => ({
  id,
  name,
  shared: true,
  membership: 'matching',
  projects: ['p_web', 'p_api'],
  filter: {},
  columns: COLUMNS,
  layout: 'board',
  revision: 3,
  mine: true,
  editable: true,
  ...fields,
});

const BOARDS = [
  board('bd_release', 'Release 2.0'),
  board('bd_week', 'This week', {
    shared: false,
    membership: 'added',
    projects: ['p_web'],
    layout: 'table',
  }),
];

/**
 * @param {string} title - Its title
 * @param {string} columnId - Where it stands
 * @param {Record<string, unknown>} [fields] - What differs
 * @returns {any} A task of a board
 */
const task = (title, columnId, fields = {}) => ({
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
  columnId,
  ...fields,
});

const underWay = { startable: false, jobId: 'j_1', workId: 'j_1' };

const apiIssue = {
  key: '58',
  url: 'https://git.example/acme/api/issues/58',
  path: 'acme/api',
};

const TASKS = [
  task('Add a dark mode to the settings page', 'bc_later'),
  task('Write the migration guide', 'bc_later', {
    projectId: 'p_api',
    issue: apiIssue,
    issueLink: { ...apiIssue, project: 'api', label: 'Gitea', mark: 'gitea' },
  }),
  task('Show the total of an order before it is paid', 'bc_doing', {
    ...underWay,
    state: 'running',
  }),
  task('Upload large files in parts', 'bc_blocked', {
    ...underWay,
    state: 'needs-you',
    reason: 'Its landing waits for a decision.',
  }),
  task('Send one email per order', 'bc_shipped', {
    stage: 'done',
    state: 'done',
    startable: false,
  }),
];

/** What the daemon has, and what it was told. */
const daemon = {
  full: false,
  discoveryFailure: '',
  listPlanned: false,
  boards: BOARDS,
  projects: PROJECTS,
  tasks: TASKS,
  picked: /** @type {string[]} */ ([]),
  sent: /** @type {{ method: string, path: string, body: any }[]} */ ([]),
  /** The queries the tasks of a board were read with. */
  read: /** @type {string[]} */ ([]),
  /** Changes are answered once this resolves. */
  held: /** @type {Promise<unknown>} */ (Promise.resolve()),
  events: new EventTarget(),
};

/** Tells the page that tasks or boards changed. */
const tellOfTasks = () => {
  const type = 'data.changed';
  const data = JSON.stringify({ type, data: { area: 'task' } });
  daemon.events.dispatchEvent(new MessageEvent(type, { data }));
};

/**
 * @param {URL} url - A request for the tasks of a board
 * @returns {Record<string, unknown>} The page, as the daemon narrows it
 */
const pageOf = url => {
  const id = url.pathname.split('/').at(-2);
  const shown = /** @type {any} */ (daemon.boards.find(item => item.id === id));
  const draft = JSON.parse(url.searchParams.get('preview') ?? '{}');
  const q = draft.filter?.q ?? url.searchParams.get('q') ?? '';
  const all = daemon.tasks.filter(
    item =>
      item.title.includes(q) &&
      (shown.membership !== 'added' || daemon.picked.includes(item.id))
  );
  const column = url.searchParams.get('column');
  const limit = Number(url.searchParams.get('limit'));
  const offset = Number(url.searchParams.get('offset'));
  const inColumn = all.filter(item => !column || item.columnId === column);
  const byColumn = shown.columns.flatMap((/** @type {any} */ one) =>
    inColumn.filter(item => item.columnId === one.id).slice(0, limit)
  );

  return {
    columns: shown.columns.map((/** @type {any} */ one) => ({
      ...one,
      total: all.filter(item => item.columnId === one.id).length,
    })),
    tasks:
      url.searchParams.get('view') === 'board'
        ? byColumn
        : inColumn.slice(offset, offset + limit),
    total: inColumn.length,
    offset: 0,
    unplaced: 0,
  };
};

/**
 * @param {string} path - A board, below the tasks
 * @param {string} method - The method
 * @param {any} body - What it sent
 * @returns {Response} The answer to making, changing or deleting a board
 */
const written = (path, method, body) => {
  if (method === 'DELETE') {
    daemon.boards = daemon.boards.slice(1);

    return Response.json({ removed: true });
  }

  const stored = daemon.boards.find(item => path === `/boards/${item.id}`);

  if (method === 'PATCH' && stored && body.revision !== stored.revision) {
    const error = {
      code: 'E_CONFLICT',
      message: 'This board changed meanwhile. Read it again.',
    };

    return Response.json({ error }, { status: 409 });
  }

  if (method === 'PATCH' && stored) {
    const updated = {
      ...stored,
      ...body,
      revision: stored.revision + 1,
      columns: (body.columns ?? stored.columns).map(
        (/** @type {any} */ item) => ({ id: 'bc_new', ...item })
      ),
    };
    daemon.boards = daemon.boards.map(item =>
      item === stored ? updated : item
    );
    return Response.json({ board: updated });
  }
  const made = board('bd_new', body.name ?? 'Release 2.0', {
    layout: body.layout,
  });

  if (method === 'POST') {
    daemon.boards = [...daemon.boards, made];
  }

  return Response.json({ board: made });
};

/**
 * @param {string} id - A task
 * @param {Record<string, unknown>} fields - What changes of it
 */
const change = (id, fields) => {
  daemon.tasks = daemon.tasks.map(item =>
    item.id === id ? { ...item, ...fields } : item
  );
};

/**
 * @param {string} id - A task
 * @param {{ before?: string, after?: string }} where - The task it goes beside
 */
const reorder = (id, { before, after }) => {
  const moved = daemon.tasks.find(item => item.id === id);
  const rest = daemon.tasks.filter(item => item.id !== id);
  const at = rest.findIndex(item => item.id === (before ?? after));
  daemon.tasks = rest.toSpliced(before ? at : at + 1, 0, moved);
};

/**
 * @param {string} path - A request that moves, starts or closes one card
 * @param {string} method - Its method
 * @param {any} body - What it sent
 * @returns {Response | null} The answer, or null for any other request
 */
const moved = (path, method, body) => {
  if (['POST /planned', 'POST /planned/issues'].includes(`${method} ${path}`)) {
    const created = task(
      path === '/planned' ? body.title : 'Repository issue',
      'bc_later',
      {
        projectId: `p_${body.project}`,
      }
    );
    daemon.tasks = [...daemon.tasks, created];
    return Response.json({ task: created });
  }

  const [, id = '', action] =
    /\/(?:planned|tasks)\/(tk_[^/]+)(?:\/(move|start))?$/.exec(path) ?? [];

  if (!id) {
    return null;
  }

  if (action === 'start' && method === 'GET') {
    const { title, revision } = /** @type {any} */ (
      daemon.tasks.find(item => item.id === id)
    );
    const preview = { title, body: '', revision, startable: true };

    return Response.json({ preview });
  }

  if (action === 'start') {
    change(id, { columnId: 'bc_doing', state: 'queued', startable: false });
  } else if (action === 'move' && body.column) {
    change(id, { columnId: body.column });
  } else if (action === 'move') {
    reorder(id, body);
  } else if (method === 'PATCH') {
    const updated = {
      columnId: body.stage === 'done' ? 'bc_shipped' : 'bc_later',
      stage: body.stage,
      state: body.stage === 'done' ? 'done' : 'todo',
      revision: body.revision + 1,
    };
    change(id, updated);
    return Response.json({ task: updated });
  } else {
    return null;
  }

  return Response.json({});
};

/**
 * @param {URL} url - The request
 * @param {string} method - Its method
 * @param {any} body - What it sent
 * @returns {Response} The answer about boards and tasks
 */
const answer = (url, method, body) => {
  const path = url.pathname.replace(/^.*?\/tasks/, '');

  if (method !== 'GET') {
    daemon.sent.push({ method, path, body });
  }

  const card = moved(path, method, body);

  if (card) {
    return card;
  }

  if (path === '/planned' && daemon.listPlanned) {
    return Response.json({
      tasks: daemon.tasks,
      columns: {
        todo: daemon.tasks.filter(item => item.state === 'todo').length,
        'needs-you': daemon.tasks.filter(item => item.state === 'needs-you')
          .length,
      },
      open: daemon.tasks.length,
      done: 0,
      leftOut: 0,
    });
  }

  if (path === '/boards' && method === 'GET') {
    return Response.json({ boards: daemon.boards });
  }

  if (path.endsWith('/tasks') && method === 'GET') {
    daemon.read.push(url.search);

    return Response.json(pageOf(url));
  }

  if (path === '/planned/issues') {
    const issue = {
      key: '12',
      url: 'https://github.com/acme/web/issues/12',
      title: 'Settings page is unreadable at night',
      taskId: TASKS[0].id,
    };

    const issues = [
      issue,
      ...['Fix the contrast of links', 'Support the system theme'].map(
        (title, i) => ({
          key: String(i + 13),
          title,
          url: `https://github.com/acme/web/issues/${i + 13}`,
        })
      ),
    ];
    return Response.json({ issues, page: 1, more: false });
  }

  if (path.endsWith('/candidates')) {
    const tasks = daemon.tasks.filter(
      item => !daemon.picked.includes(item.id) && item.stage === 'open'
    );

    return Response.json({ tasks, page: 1, more: false });
  }

  if (path.endsWith('/tasks') && method === 'POST') {
    daemon.picked = [...daemon.picked, body.task];

    return Response.json({ added: true });
  }

  if (path.startsWith('/boards')) {
    return written(path, method, body);
  }

  return Response.json({
    tasks: [],
    total: 0,
    offset: 0,
    open: daemon.tasks.filter(item => item.stage === 'open').length,
    done: 0,
    leftOut: 0,
  });
};

const DISCOVERY = [
  ['/tasks/goals', 'Goals'],
  ['/v1/tasks', 'Issues'],
];

/**
 * @param {string} path - The resource being read
 * @returns {Response | null} The discovered Goals or Issues tab
 */
const discovery = path => {
  const tab = DISCOVERY.find(([suffix]) => path.endsWith(suffix))?.[1];
  if (!tab) {
    return null;
  }
  if (daemon.discoveryFailure === tab) {
    return Response.json(
      { error: { message: 'Unavailable' } },
      { status: 503 }
    );
  }
  if (tab === 'Goals') {
    return Response.json({
      goals: daemon.full
        ? [
            {
              id: 'go_site',
              title: 'Launch',
              projectId: 'p_web',
              stage: 'draft',
              needsYou: 0,
            },
          ]
        : [],
      total: daemon.full ? 101 : 0,
      needsYou: daemon.full ? 1 : 0,
      offset: 0,
      finished: 0,
      grouped: { open: 0, done: 0, leftOut: 0 },
    });
  }

  return Response.json({
    tasks: [],
    total: daemon.full ? 2 : 0,
    offset: 0,
    counts: {
      'in-progress': 0,
      'needs-attention': daemon.full ? 2 : 0,
      finished: 0,
    },
  });
};

/**
 * Opens the page on a daemon with some boards.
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
    const preference = 'tasks.project.person_story';
    const last = localStorage.getItem(preference);
    localStorage.removeItem(preference);
    toasts.value = [];
    const real = globalThis.fetch;
    const events = Object.assign(new EventTarget(), {
      /** Closes the simulated stream. */
      close() {},
    });
    const stream = spyOn(api, 'stream').mockReturnValue(
      /** @type {EventSource} */ (events)
    );
    Object.assign(
      daemon,
      {
        full: false,
        discoveryFailure: '',
        listPlanned: false,
        boards: BOARDS,
        tasks: TASKS,
        picked: [],
        sent: [],
        read: [],
        events,
      },
      { projects: PROJECTS, held: Promise.resolve() },
      state
    );
    connectLive();
    navigate(`/tasks${query}`, { replace: true });
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);

      if (url.pathname.endsWith('/projects')) {
        return Response.json({ projects: daemon.projects });
      }

      const discovered = discovery(url.pathname);
      if (discovered) {
        return discovered;
      }

      if (url.pathname.endsWith('/people')) {
        return Response.json({ people: [] });
      }

      if (!url.pathname.includes('/tasks')) {
        return real(input, init);
      }

      const method = init?.method ?? 'GET';
      const found = answer(
        url,
        method,
        init?.body ? JSON.parse(String(init.body)) : undefined
      );

      if (method !== 'GET') {
        await daemon.held;
      }

      return found;
    };

    return () => {
      if (last === null) {
        localStorage.removeItem(preference);
      } else {
        localStorage.setItem(preference, last);
      }
      render(null, canvasElement);
      disconnectLive();
      toasts.value = [];
      globalThis.fetch = real;
      stream.mockRestore();
      navigate(`${before.path}?${before.query}`, { replace: true });
    };
  };

/** @type {Meta<typeof TasksPage>} */
export default {
  title: 'Pages/TaskBoards',
  component: TasksPage,
  render: () => html`<${TasksPage} /><${ConfirmHost} /><${Toasts} />`,
};

/**
 * With no board made, the page has just All tasks and New board.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoBoard = {
  beforeEach: open('', { boards: [] }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByRole('button', { name: 'New board' })
    ).resolves.toBeVisible();
    await expect(canvas.getAllByRole('tab')).toHaveLength(1);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const LinkedIssue = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', {
      name: 'Open issue #58 of api on Gitea (new tab)',
    });
    await expect(link).toHaveAttribute('href', apiIssue.url);
    await expect(link.querySelector('svg.brand-icon')).toBeVisible();
    await expect(link.getBoundingClientRect().height).toBeGreaterThanOrEqual(
      innerWidth <= 768 ? 32 : 24
    );
    await expect(
      canvas.getAllByRole('link', { name: /Open issue/ })
    ).toHaveLength(1);
  },
};

/**
 * A board's own columns, with the one of finished work folded away.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Columns = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const blocked = await canvas.findByRole('region', { name: 'Blocked' });
    await expect(
      within(blocked).getByRole('button', { name: /^Upload large files/ })
    ).toBeVisible();
    // The column says the state alone.
    await expect(
      within(blocked).queryByText('Needs you')
    ).not.toBeInTheDocument();
    const shipped = canvas.getByRole('region', { name: 'Shipped' });
    await expect(
      within(shipped).queryByRole('listitem')
    ).not.toBeInTheDocument();
    await userEvent.click(
      within(shipped).getByRole('button', { name: 'Show 1 in Shipped' })
    );
    await expect(within(shipped).getByRole('listitem')).toBeVisible();
    await userEvent.click(
      within(shipped).getByRole('button', { name: 'Hide 1 in Shipped' })
    );
  },
};

/** Enough tasks for a column to hold some back. */
const MANY = Array.from({ length: 30 }, (_, index) =>
  task(`Task number ${index + 1}`, 'bc_later')
);

/**
 * A column shows 25 cards, and more on demand.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const ShowMore = {
  beforeEach: open('?board=bd_release', { tasks: MANY }),
  play: async ({ canvas }) => {
    const later = await canvas.findByRole('region', { name: 'Later' });
    await expect(within(later).getAllByRole('listitem')).toHaveLength(25);
    await userEvent.click(
      within(later).getByRole('button', { name: 'Show more' })
    );
    await waitFor(() =>
      expect(within(later).getAllByRole('listitem')).toHaveLength(30)
    );
    // Cards, without the texts a table page carries.
    const more = new URLSearchParams(
      daemon.read.findLast(query => query.includes('column=bc_later'))
    );
    await expect(more.get('view')).toBe('board');
  },
};

/**
 * The same board as a table, which names the column of each task.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Table = {
  beforeEach: open('?board=bd_release&view=board&column=bc_later', {
    boards: [{ ...BOARDS[0], layout: 'table' }],
    tasks: [task('Write the scope', 'bc_later'), ...TASKS],
  }),
  play: async ({ canvas }) => {
    await canvas.findByText('Blocked');
    await expect(canvas.getAllByRole('table')).toHaveLength(3);
    await expect(
      canvas.getByText('Shipped').closest('details')
    ).not.toHaveAttribute('open');
    await expect(
      canvas.getByRole('tab', { selected: true, name: 'Release 2.0' })
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: /^Actions for Add a dark mode/ })
    );
    await expect(canvas.getByRole('button', { name: 'Move up' })).toBeVisible();
  },
};

/**
 * @param {string} query - All tasks or a saved table
 * @param {'up' | 'down'} step - Which visible neighbour to move beside
 * @returns {StoryObj<typeof TasksPage>} Moving across another group and project
 */
const groupedMove = (query, step) => {
  const first = task('Earlier in web', 'bc_later', { first: true });
  const last = task('Later in web', 'bc_later', { last: true });
  const moving = step === 'up' ? last : first;
  const neighbour = step === 'up' ? first : last;
  return {
    beforeEach: open(query, {
      boards: [{ ...BOARDS[0], layout: 'table' }],
      listPlanned: true,
      tasks: [
        first,
        TASKS[3],
        task('Another project', 'bc_later', { projectId: 'p_api' }),
        last,
      ],
    }),
    play: async ({ canvas }) => {
      const actions = await canvas.findByRole('button', {
        name: `Actions for ${moving.title}`,
      });
      await userEvent.click(actions);
      await userEvent.click(
        canvas.getByRole('button', { name: `Move ${step}` })
      );
      const expected =
        step === 'up' ? { before: neighbour.id } : { after: neighbour.id };
      await waitFor(() => {
        expect(daemon.sent.map(item => item.body)).toEqual([expected]);
        expect(
          canvas
            .getAllByRole('button', { name: /^(Earlier|Later) in web$/ })
            .map(row => row.textContent?.trim())
        ).toEqual([last.title, first.title]);
      });
    },
  };
};

export const MoveUpInAllTasks = groupedMove('', 'up');
export const MoveDownInSavedTable = groupedMove('?board=bd_release', 'down');

/**
 * Where the next task of the project may not show, only the move to the top is
 * offered, as a step would seem to do nothing.
 *
 * @param {string} query - A page that narrows a board's table
 * @param {Partial<typeof daemon>} [state] - What the daemon has
 * @returns {StoryObj<typeof TasksPage>} The story
 */
const noSteps = (query, state) => ({
  beforeEach: open(query, {
    boards: BOARDS.map(item => ({ ...item, layout: 'table' })),
    ...state,
  }),
  play: async ({ canvas }) => {
    const actions = await canvas.findByRole('button', {
      name: /^Actions for Add a dark mode/,
    });
    await userEvent.click(actions);
    await expect(
      canvas.getByRole('button', { name: 'Move to top' })
    ).toBeVisible();

    for (const name of ['Move up', 'Move down']) {
      await expect(
        canvas.queryByRole('button', { name })
      ).not.toBeInTheDocument();
    }
  },
});

export const MovesByHand = noSteps('?board=bd_week', {
  picked: [TASKS[0].id],
});

export const MovesInOneColumn = noSteps('?board=bd_week&column=bc_later', {
  picked: [TASKS[0].id],
});

export const MovesInASearch = noSteps('?board=bd_release&view=table&q=dark');

export const MovesOnAFilteredBoard = noSteps('?board=bd_release&view=table', {
  boards: [
    board('bd_release', 'Release 2.0', { layout: 'table', filter: { q: 'a' } }),
  ],
});

/**
 * A board filled by hand starts empty, and takes tasks from a search.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const ByHand = {
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByText(/Nothing is on this board yet/)
    ).resolves.toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Board options' })
    );
    await expect(
      canvas.queryByRole('button', { name: 'Duplicate' })
    ).toBeNull();
    await userEvent.click(canvas.getByRole('button', { name: 'Add to board' }));
    const dialog = canvas.getByRole('dialog', {
      name: 'Add tasks to This week',
    });
    const button = await within(dialog).findByRole('button', {
      name: 'Add Add a dark mode to the settings page',
    });
    await userEvent.click(button);
    await expect(within(dialog).getByText('Added')).toBeVisible();
    await expect(daemon.sent).toEqual([
      {
        method: 'POST',
        path: '/boards/bd_week/tasks',
        body: { task: TASKS[0].id },
      },
    ]);
  },
};

/**
 * A card of a board filled by hand can be taken off it.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const TakeOff = {
  beforeEach: open('?board=bd_week&view=board', { picked: [TASKS[0].id] }),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: /^Actions for Add a dark mode/,
    });
    await userEvent.click(button);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Take off this board' })
    );
    await waitFor(() =>
      expect(daemon.sent.map(({ method, path }) => [method, path])).toEqual([
        ['DELETE', `/boards/bd_week/tasks/${TASKS[0].id}`],
      ])
    );
  },
};

/**
 * A new table uses the same groups as All tasks.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NewBoard = {
  beforeEach: open('', { boards: [] }),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'New board' });
    await userEvent.click(button);
    const dialog = canvas.getByRole('dialog', { name: 'New board' });
    await userEvent.selectOptions(
      within(dialog).getByRole('combobox', { name: 'Layout' }),
      'table'
    );
    await userEvent.type(
      within(dialog).getByRole('textbox', { name: /^Name/ }),
      'Quarter'
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Create board' })
    );
    await waitFor(() => expect(daemon.sent).toHaveLength(1));
    await expect(daemon.sent[0]?.body).toEqual({
      name: 'Quarter',
      layout: 'table',
      columns: [
        { name: 'To do', states: [] },
        {
          name: 'In progress',
          states: ['queued', 'running', 'review', 'landing'],
        },
        { name: 'Needs you', states: ['needs-you'] },
        { name: 'Done', states: ['done'] },
        { name: 'Left out', states: ['left-out'] },
      ],
    });
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const ColumnStates = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'Options for Shipped',
    });
    menu.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(canvas.getByText('Work states'));
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Running' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(daemon.sent).toHaveLength(1));
    const { revision, columns, projects } = daemon.sent[0]?.body ?? {};
    await expect([revision, projects]).toEqual([3, undefined]);
    await expect(
      columns.map((/** @type {any} */ item) => [item.id, item.states])
    ).toEqual([
      ['bc_later', []],
      ['bc_doing', ['queued', 'review', 'landing']],
      ['bc_blocked', ['needs-you']],
      ['bc_shipped', ['done', 'running']],
    ]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const EditProjects = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    await canvas.findByRole('region', { name: 'Doing' });
    if (matchMedia('(max-width: 600px)').matches) {
      await userEvent.click(canvas.getByRole('button', { name: 'Filters' }));
    }
    await userEvent.click(
      canvas.getByRole('button', { name: 'Board filters' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Remove api' }));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(daemon.sent).toHaveLength(1));
    await expect(daemon.sent[0]?.body.projects).toEqual(['p_web']);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const PreviewFilters = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    await canvas.findByRole('region', { name: 'Doing' });
    const search = canvas.getByRole('searchbox', { name: 'Search tasks' });
    await userEvent.type(search, 'unmatched');
    const discard = await canvas.findByRole('button', { name: 'Discard' });
    await waitFor(() =>
      expect(
        canvas.queryByText('Add a dark mode to the settings page')
      ).toBeNull()
    );
    await expect(daemon.sent).toEqual([]);
    await userEvent.click(discard);
    await canvas.findByText('Add a dark mode to the settings page');
    await userEvent.type(search, 'dark');
    await canvas.findByRole('button', { name: 'Save' });
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const UnlistedProject = {
  beforeEach: open('?board=bd_old', {
    boards: [
      board('bd_old', 'Old work', { shared: false, projects: ['p_gone'] }),
    ],
  }),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Rename' }));
    await userEvent.type(
      canvas.getByRole('textbox', { name: /^Name/ }),
      ' again'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(daemon.sent).toHaveLength(1));
    await expect(daemon.sent[0]?.body).toEqual({
      revision: 3,
      name: 'Old work again',
    });
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const ChangedMeanwhile = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Rename' }));
    const dialog = canvas.getByRole('dialog', { name: 'Board options' });
    daemon.boards = [board('bd_release', 'Renamed', { revision: 4 })];
    tellOfTasks();
    await canvas.findByRole('tab', { name: 'Renamed', hidden: true });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await expect(within(dialog).findByRole('alert')).resolves.toHaveTextContent(
      'This board changed meanwhile'
    );
    await expect(daemon.sent[0]?.body.revision).toBe(3);
  },
};

/**
 * On a board filled by hand, an issue that has a task can still be put on it.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const FromIssues = {
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    await canvas.findByText(/Nothing is on this board yet/);
    await userEvent.click(
      canvas.getByRole('button', { name: 'More ways to add tasks' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'From issues' }));
    const dialog = canvas.getByRole('dialog', {
      name: 'Add tasks from issues',
    });
    const add = await within(dialog).findByRole('button', {
      name: 'Add issue #12',
    });
    await userEvent.click(add);
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '/boards/bd_week/tasks',
          body: { task: TASKS[0].id },
        },
      ])
    );
  },
};

/**
 * Opening a board drops a project filter it has no tasks of.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const LeavesAProjectBehind = {
  beforeEach: open('?project=api'),
  play: async ({ canvas }) => {
    const tab = await canvas.findByRole('tab', { name: 'This week' });
    await userEvent.click(tab);
    await waitFor(() => expect(route.value.query.get('board')).toBe('bd_week'));
    await expect(route.value.query.get('project')).toBeNull();
  },
};

/**
 * An address that names such a project shows the board's tasks all the same.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const PastedProject = {
  beforeEach: open('?board=bd_week&project=api', { picked: [TASKS[0].id] }),
  play: async ({ canvas }) => {
    await canvas.findByRole('table');
    await waitFor(() =>
      expect(new URLSearchParams(daemon.read.at(-1)).get('project')).toBeNull()
    );
    await expect(
      canvas.getByRole('combobox', { name: 'Project', hidden: true })
    ).toHaveValue('');
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const BoardMenu = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByText('Fields'));
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const NewBoardPopover = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', { name: 'New board' });
    await userEvent.click(button);
    await expect(canvas.getByRole('textbox', { name: /^Name/ })).toHaveFocus();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const ColumnMenu = {
  tags: ['touch'],
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', {
      name: 'Options for Later',
    });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByText('Work states'));
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const BoardDeletionPrompt = {
  tags: ['touch'],
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    const trigger = canvas.getByRole('button', { name: 'Delete board' });
    await userEvent.click(trigger);
    const panel = await canvas.findByRole('alertdialog', {
      name: 'Delete this board?',
    });
    await expect(panel.matches(':popover-open')).toBe(true);
    await expect(within(panel).getByText('Its tasks stay.')).toBeVisible();
    await expect(
      within(panel).getByRole('button', { name: 'Cancel' })
    ).toHaveFocus();
    const box = panel.getBoundingClientRect();
    await expect(box.left).toBeGreaterThanOrEqual(0);
    await expect(box.right).toBeLessThanOrEqual(innerWidth);
    await expect(box.bottom).toBeLessThanOrEqual(innerHeight);
    await expect(daemon.sent).toEqual([]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const DeleteBoard = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    const asks = canvas.getByRole('button', { name: 'Delete board' });
    await userEvent.click(asks);
    const sure = await canvas.findByRole('alertdialog', {
      name: 'Delete this board?',
    });
    await userEvent.tab();
    await expect(
      within(sure).getByRole('button', { name: 'Delete' })
    ).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(route.value.query.get('board')).toBeNull());
    await expect(daemon.sent.map(item => item.method)).toEqual(['DELETE']);
  },
};

/**
 * Somebody who may not change a shared board reads it without its buttons.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const OnlyReading = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  beforeEach: open('?board=bd_release', {
    boards: [board('bd_release', 'Release 2.0', { editable: false })],
  }),
  play: async ({ canvas }) => {
    await canvas.findByRole('region', { name: 'Doing' });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Board options' })
    );
    for (const name of [
      'Rename',
      'Duplicate',
      'Delete board',
      'Options for Doing',
      'Add column',
      'New board',
      'Add to board',
    ]) {
      await expect(
        canvas.queryByRole('button', { name })
      ).not.toBeInTheDocument();
    }
  },
};

/** A board with two columns work moves nothing into. */
const WITH_SOMEDAY = [
  board('bd_release', 'Release 2.0', {
    columns: COLUMNS.toSpliced(1, 0, {
      id: 'bc_someday',
      name: 'Someday',
      states: [],
    }),
  }),
];

/** Two cards of one project that change places, and one of another. */
const TO_MOVE = [
  TASKS[0],
  task('Keep the sort order after a reload', 'bc_later'),
  ...TASKS.slice(1),
];

const DARK = 'Add a dark mode to the settings page';

/**
 * @param {Record<string, unknown>} [state] - What else the daemon has
 * @returns {ReturnType<typeof open>} Opens the board with cards to move
 */
const moving = (state = {}) =>
  open('?board=bd_release', {
    boards: WITH_SOMEDAY,
    tasks: TO_MOVE,
    ...state,
  });

/**
 * @param {ReturnType<typeof within>} canvas - The page
 * @param {string} [title] - A card
 * @returns {Promise<HTMLElement>} Its handle
 */
const handle = (canvas, title = DARK) =>
  canvas.findByRole('button', { name: `Move ${title}` });

/**
 * Drags a card's handle onto an element and lets go.
 *
 * @param {HTMLElement} grip - The handle
 * @param {HTMLElement} target - Where it is dropped
 * @returns {boolean} Whether the target takes it
 */
const drag = (grip, target) => {
  const dataTransfer = new DataTransfer();
  fireEvent.dragStart(grip, { dataTransfer });
  const taken = !fireEvent.dragOver(target, { dataTransfer });

  if (taken) {
    fireEvent.drop(target, { dataTransfer });
  }

  fireEvent.dragEnd(grip, { dataTransfer });

  return taken;
};

/** @returns {[string, string, any][]} What the daemon was told */
const told = () =>
  daemon.sent.map(({ method, path, body }) => [method, path, body]);

const DARK_PATH = `/planned/${TASKS[0].id}`;

/**
 * Between columns work moves nothing into, a drag places the card and asks
 * nothing. A column that holds another state takes none.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const DragToPlace = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    const blocked = canvas.getByRole('region', { name: 'Blocked' });
    await expect(drag(grip, blocked)).toBe(false);
    const someday = canvas.getByRole('region', { name: 'Someday' });
    await expect(drag(grip, someday)).toBe(true);
    await waitFor(() =>
      expect(within(someday).getByRole('button', { name: DARK })).toBeVisible()
    );
    await expect(canvas.queryByRole('dialog')).not.toBeInTheDocument();
    await expect(told()).toEqual([
      [
        'POST',
        `/boards/bd_release/tasks/${TASKS[0].id}/move`,
        { column: 'bc_someday' },
      ],
    ]);
  },
};

/**
 * Onto a column of work a drag only asks. A second drop meanwhile asks no
 * second time, and one Start is sent.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const DragToStart = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const doing = await canvas.findByRole('region', { name: 'Doing' });
    const grip = await handle(canvas);
    drag(grip, doing);
    let dialog = await canvas.findByRole('dialog', {
      name: 'Start this task?',
    });
    await expect(daemon.sent).toEqual([]);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await waitFor(() => expect(dialog).not.toBeVisible());
    await expect(daemon.sent).toEqual([]);

    const again = await handle(canvas);
    drag(again, doing);
    drag(again, doing);
    dialog = await canvas.findByRole('dialog', {
      name: 'Start this task?',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Start' })
    );
    await waitFor(() =>
      expect(within(doing).getByRole('button', { name: DARK })).toBeVisible()
    );
    await expect(told()).toEqual([
      ['POST', `${DARK_PATH}/start`, { revision: 1 }],
    ]);
    // At work now, so it has no handle.
    await expect(
      canvas.queryByRole('button', { name: `Move ${DARK}` })
    ).not.toBeInTheDocument();
  },
};

/**
 * Onto the finished work, folded away, a drag closes the task immediately.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const DragToDone = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const shipped = await canvas.findByRole('region', { name: 'Shipped' });
    const grip = await handle(canvas);
    drag(grip, shipped);
    await expect(canvas.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(told()).toEqual([
        ['PATCH', DARK_PATH, { revision: 1, stage: 'done' }],
      ])
    );
    const undo = await canvas.findByRole('button', { name: 'Undo' });
    await userEvent.click(undo);
    await waitFor(() =>
      expect(told().at(-1)).toEqual([
        'PATCH',
        DARK_PATH,
        { revision: 2, stage: 'open' },
      ])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const UndoCompletion = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await userEvent.click(grip);
    const move = canvas.getByRole('button', { name: 'Move to Shipped' });
    await expect(move).not.toHaveAttribute('aria-haspopup');
    await userEvent.click(move);
    const undo = await canvas.findByRole('button', { name: 'Undo' });
    await expect(undo).toBeVisible();
    await expect(canvas.queryByRole('dialog')).toBeNull();
    await expect(told()).toEqual([
      ['PATCH', DARK_PATH, { revision: 1, stage: 'done' }],
    ]);
  },
};

/**
 * Dropped on a card of its column and project, a card takes that place. On a
 * card of another project nothing happens.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const DragToReorder = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    const later = canvas.getByRole('region', { name: 'Later' });
    const [, second, other] = within(later).getAllByRole('listitem');
    await expect(drag(grip, /** @type {HTMLElement} */ (other))).toBe(false);
    await expect(drag(grip, /** @type {HTMLElement} */ (second))).toBe(true);
    await waitFor(() =>
      expect(told()).toEqual([
        ['POST', `${DARK_PATH}/move`, { after: TO_MOVE[1].id }],
      ])
    );
  },
};

/**
 * The arrow keys on the handle move the card, keep the handle focused, and ask
 * where a drag would.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const ArrowKeys = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const first = await handle(canvas);
    first.focus();
    await userEvent.keyboard('{ArrowDown}');
    await waitFor(() => expect(daemon.sent).toHaveLength(1));
    const grip = await handle(canvas);
    await waitFor(() => expect(grip).toHaveFocus());

    await userEvent.keyboard('{ArrowRight}');
    const someday = canvas.getByRole('region', { name: 'Someday' });
    await waitFor(() =>
      expect(
        within(someday).getByRole('button', { name: `Move ${DARK}` })
      ).toHaveFocus()
    );

    await userEvent.keyboard('{ArrowRight}');
    const dialog = await canvas.findByRole('dialog', {
      name: 'Start this task?',
    });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(told()).toEqual([
      ['POST', `${DARK_PATH}/move`, { after: TO_MOVE[1].id }],
      [
        'POST',
        `/boards/bd_release/tasks/${TASKS[0].id}/move`,
        { column: 'bc_someday' },
      ],
    ]);
  },
};

/**
 * A move that asks nothing is sent once: a key that repeats sends nothing, and
 * neither does a second drop while the first is on its way.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const OneMoveAtATime = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    fireEvent.keyDown(grip, { key: 'ArrowDown', repeat: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    await expect(daemon.sent).toEqual([]);

    const answered = Promise.withResolvers();
    daemon.held = answered.promise;
    const someday = canvas.getByRole('region', { name: 'Someday' });
    drag(grip, someday);
    drag(grip, someday);
    answered.resolve(undefined);
    await waitFor(() =>
      expect(within(someday).getByRole('button', { name: DARK })).toBeVisible()
    );
    await expect(daemon.sent).toHaveLength(1);
  },
};

/**
 * A column that holds only work further on takes no card: a start queues it,
 * which would not put it there.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoStartFurtherOn = {
  beforeEach: moving({
    boards: [
      board('bd_release', 'Release 2.0', {
        columns: COLUMNS.toSpliced(1, 1, {
          id: 'bc_review',
          name: 'Review',
          states: ['review', 'landing'],
        }),
      }),
    ],
  }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    const review = canvas.getByRole('region', { name: 'Review' });
    await expect(drag(grip, review)).toBe(false);
    await userEvent.click(grip);
    await expect(
      canvas.getByRole('button', { name: 'Move to Shipped' })
    ).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Move to Review' })
    ).not.toBeInTheDocument();
  },
};

/**
 * Pressed or tapped, the handle lists every move, which the keyboard reaches
 * too.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const MoveToMenu = {
  beforeEach: moving(),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await userEvent.click(grip);
    const menu = canvas.getByRole('group', { name: `Move ${DARK}` });
    await expect(
      within(menu)
        .getAllByRole('button')
        .map(entry => entry.textContent.trim())
    ).toEqual([
      'Move to Someday',
      'Move to Doing',
      'Move to Shipped',
      'Move down',
    ]);
    // In the open menu the arrows go along the entries and move nothing.
    await userEvent.keyboard('{ArrowDown}');
    await expect(
      within(menu).getByRole('button', { name: 'Move to Someday' })
    ).toHaveFocus();
    await expect(daemon.sent).toEqual([]);
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(told()).toEqual([
        [
          'POST',
          `/boards/bd_release/tasks/${TASKS[0].id}/move`,
          { column: 'bc_someday' },
        ],
      ])
    );
  },
};

/**
 * A card at work, needing somebody or done has no handle, and a task a person
 * does is not offered a Start.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoHandle = {
  beforeEach: moving({
    tasks: [
      task(DARK, 'bc_later', { personId: 'person_other', startable: false }),
      ...TASKS.slice(2),
    ],
  }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await expect(
      canvas.getAllByRole('button', { name: /^Move / })
    ).toHaveLength(1);
    const doing = canvas.getByRole('region', { name: 'Doing' });
    await expect(drag(grip, doing)).toBe(false);
    await userEvent.click(grip);
    await expect(
      canvas.queryByRole('button', { name: 'Move to Doing' })
    ).not.toBeInTheDocument();
  },
};

/**
 * Who may not change anything gets no handle.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoHandleForAReader = {
  parameters: { rights: { admin: false, actions: ['ask'], projects: null } },
  beforeEach: moving({
    boards: [board('bd_release', 'Release 2.0', { editable: false })],
  }),
  play: async ({ canvas }) => {
    await canvas.findByRole('button', { name: DARK });
    await expect(
      canvas.queryByRole('button', { name: /^Move / })
    ).not.toBeInTheDocument();
  },
};

/**
 * On a phone the columns start on the first screen: Project and Board filters are
 * behind Filters, as above the table.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const FoldedFilters = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    await canvas.findByRole('region', { name: 'Doing' });
    const project = canvas.getByRole('combobox', {
      name: 'Project',
      hidden: true,
    });

    if (!matchMedia('(max-width: 600px)').matches) {
      await expect(project).toBeVisible();

      return;
    }

    await expect(
      canvas.getByRole('searchbox', { name: 'Search tasks' })
    ).toBeVisible();
    await expect(project).not.toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'Filters' }));
    await expect(project).toBeVisible();
  },
};

const MOBILE = {
  id: 'p_mobile',
  name: 'mobile',
  source: 'https://github.com/acme/mobile.git',
  sourceKind: 'git',
};

const FIVE = [
  { id: 'bc_later', name: 'Later', states: [] },
  { id: 'bc_next', name: 'Next', states: [] },
  COLUMNS[1],
  COLUMNS[2],
  COLUMNS[3],
];

const OFFLINE = 'Show a notice when the app is offline';

/**
 * Five columns with the finished one unfolded are as narrow as columns get.
 * Each card still says its project in full, with its actions in one line.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NarrowColumns = {
  beforeEach: open('?board=bd_five', {
    projects: [...PROJECTS, MOBILE],
    boards: [
      board('bd_five', 'Release 2.0', {
        projects: ['p_web', 'p_api', 'p_mobile'],
        columns: FIVE,
      }),
    ],
    tasks: [
      task(OFFLINE, 'bc_later', { projectId: 'p_mobile' }),
      task('Keep the sort order after a reload', 'bc_later'),
      ...TASKS,
    ],
  }),
  play: async ({ canvas }) => {
    const show = await canvas.findByRole('button', {
      name: 'Show 1 in Shipped',
    });
    await userEvent.click(show);
    await canvas.findByRole('button', { name: /^Send one email/ });
    for (const card of canvas.getAllByRole('listitem')) {
      for (const name of card.querySelectorAll('.task-card-foot .truncate')) {
        await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth);
      }
      const tops = within(card)
        .getAllByRole('button')
        .filter(button => button.closest('.row-actions'))
        .map(button => button.getBoundingClientRect().top);
      await expect(new Set(tops).size).toBeLessThanOrEqual(1);
    }
  },
};

/**
 * On a 402px phone the two halves of Add task share one line.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const AddButtonsInOneLine = {
  beforeEach: open(''),
  decorators: [Story => html`<div style="max-width: 23rem"><${Story} /></div>`],
  play: async ({ canvas }) => {
    const tops = [];
    for (const name of ['More ways to add tasks', 'Add task']) {
      const button = await canvas.findByRole('button', { name });
      tops.push(button.getBoundingClientRect().top);
    }
    await expect(new Set(tops).size).toBe(1);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const AllTabs = {
  beforeEach: open('?board=bd_release&view=table', {
    full: true,
    boards: [{ ...BOARDS[0], needsYou: 1 }, BOARDS[1]],
  }),
  play: async ({ canvas }) => {
    await canvas.findByRole('region', { name: 'Doing' });
    await expect(canvas.getAllByRole('tablist')).toHaveLength(1);
    await expect(
      canvas.getAllByRole('tab').map(tab => tab.textContent)
    ).toEqual(['All tasks', 'Release 2.01', 'This week', 'Goals1', 'Issues2']);
    await expect(
      canvas.getByRole('button', { name: 'Board options' })
    ).toBeVisible();
  },
};

/**
 * @param {'Goals' | 'Issues'} tab - The discovery read to fail
 * @returns {StoryObj<typeof TasksPage>} The retry on All tasks
 */
const retryDiscovery = tab => ({
  beforeEach: open('', { discoveryFailure: tab, full: true }),
  play: async ({ canvas }) => {
    const title = await canvas.findByText(`Could not load ${tab}`);
    const notice = /** @type {HTMLElement} */ (title.closest('[role=alert]'));
    await expect(canvas.getByRole('tab', { name: tab })).toBeVisible();
    daemon.discoveryFailure = '';
    await userEvent.click(
      within(notice).getByRole('button', { name: 'Try again' })
    );
    await waitFor(() => {
      expect(
        canvas.queryByText(`Could not load ${tab}`)
      ).not.toBeInTheDocument();
      expect(
        canvas.getByRole('tab', { name: new RegExp(`^${tab}`) }).textContent
      ).toBe(tab === 'Goals' ? 'Goals1' : 'Issues2');
    });
  },
});

export const RetryGoalsDiscovery = retryDiscovery('Goals');
export const RetryIssuesDiscovery = retryDiscovery('Issues');

/**
 * @param {'p_web' | 'p_api'} writable - The project where requests are allowed
 * @returns {StoryObj<typeof TasksPage>} Creation from a manual board of web
 */
const goalFromManualBoard = writable => ({
  parameters: {
    rights: {
      admin: false,
      actions: ['ask', 'request'],
      projects: ['p_web', 'p_api'],
      groups: [
        { permissions: ['ask'], projects: ['p_web', 'p_api'] },
        { permissions: ['request'], projects: [writable] },
      ],
    },
  },
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    await canvas.findByRole('tab', { name: 'This week', selected: true });
    const add = canvas.getByRole('button', { name: 'Add task' });
    const menu = canvas.getByRole('button', { name: 'More ways to add tasks' });
    await userEvent.click(menu);
    if (writable === 'p_api') {
      await expect(add).toBeDisabled();
      await expect(
        canvas.queryByRole('button', { name: 'Add many' })
      ).not.toBeInTheDocument();
      await expect(
        canvas.queryByRole('button', { name: 'From issues' })
      ).not.toBeInTheDocument();
    } else {
      await expect(add).toBeEnabled();
      await expect(
        canvas.getByRole('button', { name: 'Add many' })
      ).toBeVisible();
      await expect(
        canvas.getByRole('button', { name: 'From issues' })
      ).toBeVisible();
    }
    await userEvent.click(canvas.getByRole('button', { name: 'New goal' }));
    const dialog = await canvas.findByRole('dialog', { name: 'New goal' });
    await expect(
      within(dialog).getByRole('combobox', { name: 'Project' })
    ).toHaveValue(writable === 'p_api' ? 'api' : 'web');
  },
});

export const GoalFromReadOnlyBoardProject = goalFromManualBoard('p_api');
export const GoalFromWritableBoardProject = goalFromManualBoard('p_web');

/** @type {StoryObj<typeof TasksPage>} */
export const ChangeLayout = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Layout' }),
      'table'
    );
    await canvas.findByRole('button', { name: /^Actions for Add a dark mode/ });
    await waitFor(() => expect(canvas.getAllByRole('table')).toHaveLength(3));
    await expect(daemon.sent).toEqual([
      {
        method: 'PATCH',
        path: '/boards/bd_release',
        body: { revision: 3, layout: 'table' },
      },
    ]);
    await expect(route.value.query.has('view')).toBe(false);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const LongColumn = {
  beforeEach: open('?board=bd_release', {
    tasks: Array.from({ length: 101 }, (_, index) =>
      task(`Task number ${index + 1}`, 'bc_later')
    ),
  }),
  play: async ({ canvas }) => {
    const column = await canvas.findByRole('region', { name: 'Later' });
    for (const size of [50, 75, 100]) {
      await userEvent.click(
        within(column).getByRole('button', { name: 'Show more' })
      );
      await waitFor(() =>
        expect(within(column).getAllByRole('listitem')).toHaveLength(size)
      );
    }
    await userEvent.click(within(column).getByRole('button', { name: 'Next' }));
    await expect(
      within(column).findByText('Task number 101')
    ).resolves.toBeVisible();
    await userEvent.click(
      within(column).getByRole('button', { name: 'Previous' })
    );
    await expect(
      within(column).findByText('Task number 1')
    ).resolves.toBeVisible();
    await expect(route.value.query.has('view')).toBe(false);
  },
};

const tableBoards = [{ ...WITH_SOMEDAY[0], layout: 'table' }];

/** @type {StoryObj<typeof TasksPage>} */
export const DragRows = {
  beforeEach: moving({ boards: tableBoards }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await expect(
      canvas.getAllByRole('button', { name: /^Move / })
    ).toHaveLength(3);
    await expect(drag(grip, canvas.getByText('Blocked'))).toBe(false);
    await expect(drag(grip, canvas.getByText(TASKS[1].title))).toBe(false);
    await expect(drag(grip, canvas.getByText(TO_MOVE[1].title))).toBe(true);
    await waitFor(() =>
      expect(told()).toEqual([
        ['POST', `${DARK_PATH}/move`, { after: TO_MOVE[1].id }],
      ])
    );
    await waitFor(() => expect(grip).toHaveFocus());
    await userEvent.keyboard('{ArrowUp}');
    await waitFor(() =>
      expect(told().at(-1)).toEqual([
        'POST',
        `${DARK_PATH}/move`,
        { before: TO_MOVE[1].id },
      ])
    );
    await waitFor(() =>
      expect(canvas.getAllByRole('row')[1]).toHaveTextContent(DARK)
    );
    await waitFor(() => expect(grip).toHaveFocus());
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const PlaceRow = {
  beforeEach: moving({ boards: tableBoards }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await expect(drag(grip, canvas.getByText('Someday'))).toBe(true);
    const group = canvas.getByText('Someday').parentElement;
    await waitFor(() => expect(group).toHaveTextContent(DARK));
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const AllTasksStart = {
  beforeEach: open('', { listPlanned: true, tasks: [TASKS[0]] }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    grip.focus();
    await userEvent.keyboard('{ArrowRight}');
    const dialog = await canvas.findByRole('dialog', {
      name: 'Start this task?',
    });
    await expect(told()).toEqual([]);
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(told()).toEqual([]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const RowToDone = {
  tags: ['touch'],
  beforeEach: moving({
    boards: tableBoards,
    tasks: [
      task(DARK, 'bc_later', { personId: 'person_other', startable: false }),
      ...TASKS.slice(2),
    ],
  }),
  play: async ({ canvas }) => {
    const grip = await handle(canvas);
    await expect(drag(grip, canvas.getByText('Doing'))).toBe(false);
    await expect(drag(grip, canvas.getByText('Shipped'))).toBe(true);
    const dialog = await canvas.findByRole('dialog', { name: 'Mark as done?' });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    );
    await expect(told()).toEqual([]);
    await userEvent.click(grip);
    await expect(
      canvas.queryByRole('button', { name: 'Move to Doing' })
    ).toBeNull();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Move to Shipped' })
    );
    const confirm = await canvas.findByRole('dialog', {
      name: 'Mark as done?',
    });
    await userEvent.click(
      within(confirm).getByRole('button', { name: 'Mark as done' })
    );
    await waitFor(() =>
      expect(told()).toEqual([
        ['PATCH', DARK_PATH, { revision: 1, stage: 'done' }],
      ])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const DuplicateBoard = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.click(canvas.getByRole('button', { name: 'Duplicate' }));
    await canvas.findByRole('tab', { name: 'Copy of Release 2.0' });
    await expect(daemon.sent[0]?.body).toEqual({
      name: 'Copy of Release 2.0',
      layout: 'board',
      projects: ['p_web', 'p_api'],
      filter: {},
      columns: COLUMNS.map(({ name, states }) => ({ name, states })),
    });
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const MoveColumn = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Options for Doing',
    });
    await userEvent.click(button);
    await userEvent.click(canvas.getByRole('button', { name: 'Move left' }));
    await waitFor(() =>
      expect(daemon.sent[0]?.body.columns).toEqual([
        COLUMNS[1],
        COLUMNS[0],
        ...COLUMNS.slice(2),
      ])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const ColumnDeletionPrompt = {
  tags: ['touch'],
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    const button = await canvas.findByRole('button', {
      name: 'Options for Doing',
    });
    button.focus();
    await userEvent.keyboard('{Enter}');
    const remove = canvas.getByRole('button', { name: 'Delete column' });
    remove.focus();
    await userEvent.keyboard('{Enter}');
    await expect(canvas.getByRole('alertdialog')).toHaveTextContent('Later');
    await expect(canvas.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(button).toHaveFocus());
    await expect(daemon.sent).toEqual([]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const PersonalView = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const menu = await canvas.findByRole('button', { name: 'Board options' });
    await userEvent.click(menu);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Sort' }),
      'title'
    );
    await userEvent.click(canvas.getByText('Fields'));
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Project' }));
    await waitFor(() =>
      expect(new URLSearchParams(daemon.read.at(-1)).get('sort')).toBe('title')
    );
    await expect(canvas.queryByText('web', { selector: 'a' })).toBeNull();
    await expect(daemon.sent).toEqual([]);
    await userEvent.click(canvas.getByRole('checkbox', { name: 'Project' }));
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Sort' }),
      'order'
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const LastColumn = {
  beforeEach: open('?board=bd_release', {
    boards: [
      board('bd_release', 'Release 2.0', {
        columns: [
          ...COLUMNS,
          ...Array.from({ length: 7 }, (_, i) => ({
            id: `extra_${i}`,
            name: `Extra ${i}`,
            states: [],
          })),
        ],
      }),
    ],
  }),
  play: async ({ canvas }) => {
    const add = await canvas.findByRole('button', { name: 'Add column' });
    await userEvent.click(add);
    const input = canvas.getByRole('textbox', { name: /^Name/ });
    await userEvent.type(input, 'Future{Enter}');
    await canvas.findByRole('region', { name: 'Future' });
    await expect(
      canvas.queryByRole('button', { name: 'Add column' })
    ).toBeNull();
    await expect(daemon.sent[0]?.body.columns).toHaveLength(12);
  },
};

const placeholder = 'Title, or # for an issue';

/** @type {StoryObj<typeof TasksPage>} */
export const QuickEntry = {
  beforeEach: open('?board=bd_release&project=api'),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to Later',
    });
    await expect(
      canvas.getAllByRole('button', { name: /^Add task to / })
    ).toHaveLength(1);
    await userEvent.click(trigger);
    const input = canvas.getByPlaceholderText(placeholder);
    await expect(input).toHaveFocus();
    await userEvent.keyboard('Check the response{Enter}');
    await canvas.findByText('Check the response');
    await expect(daemon.sent[0].body).toEqual({
      project: 'api',
      title: 'Check the response',
      body: '',
    });
    await expect(input).toHaveFocus();
    await expect(input).toHaveValue('');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add task to Later' })
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickIssues = {
  beforeEach: open('?board=bd_release'),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to Later',
    });
    await userEvent.click(trigger);
    await userEvent.keyboard('#');
    await canvas.findByRole('option', { name: /#14/ });
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await waitFor(() =>
      expect(daemon.sent[0]).toEqual({
        method: 'POST',
        path: '/planned/issues',
        body: {
          project: 'web',
          issue: 'https://github.com/acme/web/issues/14',
        },
      })
    );
    await waitFor(() =>
      expect(canvas.getByPlaceholderText(placeholder)).toHaveFocus()
    );
    await userEvent.keyboard('#');
    await canvas.findByRole('option', { name: /#13/ });
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickPaste = {
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to Later',
    });
    await userEvent.click(trigger);
    await userEvent.paste('Create a sitemap\nPublish the site');
    const dialog = await canvas.findByRole('dialog', { name: 'Add many' });
    await expect(
      within(dialog).getByRole('textbox', { name: 'Task titles' })
    ).toHaveValue('Create a sitemap\nPublish the site');
    await expect(daemon.sent).toHaveLength(0);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickMenu = {
  beforeEach: open('?board=bd_week'),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to Later',
    });
    await userEvent.click(trigger);
    await userEvent.click(
      canvas.getByRole('button', { name: 'More ways to add here' })
    );
    await expect(
      canvas.getByRole('button', { name: 'Add existing tasks' })
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickDefaults = {
  beforeEach: open('?board=bd_release', {
    full: true,
    boards: [
      board('bd_release', 'Launch', {
        filter: { person: 'me', goal: 'go_site' },
        columns: [...COLUMNS, { id: 'bc_next', name: 'Next', states: [] }],
      }),
    ],
  }),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to Next',
    });
    await userEvent.click(trigger);
    await userEvent.keyboard('Check links{Enter}');
    await waitFor(() =>
      expect(daemon.sent).toEqual([
        {
          method: 'POST',
          path: '/planned',
          body: {
            project: 'web',
            person: 'person_story',
            goal: 'go_site',
            title: 'Check links',
            body: '',
          },
        },
        {
          method: 'POST',
          path: '/boards/bd_release/tasks/tk_check_links/move',
          body: { column: 'bc_next' },
        },
      ])
    );
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickTable = {
  beforeEach: open('', { tasks: [], listPlanned: true }),
  play: async ({ canvas }) => {
    const trigger = await canvas.findByRole('button', {
      name: 'Add task to To do',
    });
    await userEvent.click(trigger);
    const input = canvas.getByPlaceholderText(placeholder);
    await userEvent.selectOptions(canvas.getByLabelText('Task project'), 'api');
    await userEvent.type(input, 'Check the link{Enter}');
    await canvas.findByText('Check the link');
    await expect(input).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add task to To do' })
    );
    await expect(canvas.getByLabelText('Task project')).toHaveValue('api');
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const QuickReadOnly = {
  beforeEach: open('?board=bd_week', {
    boards: [
      board('bd_week', 'This week', { membership: 'added', editable: false }),
    ],
  }),
  play: async ({ canvas }) => {
    const boardRegion = await canvas.findByRole('region', {
      name: 'This week',
    });
    boardRegion.focus();
    await expect(boardRegion).toHaveFocus();
    await canvas.findByRole('region', { name: 'Later' });
    await expect(
      canvas.queryByRole('button', { name: /^Add task to / })
    ).toBeNull();
  },
};
