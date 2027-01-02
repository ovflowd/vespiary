import { expect, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html, render } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { TasksPage } from '../../pages/tasks.mjs';
import { expectAttached } from './attached-pager.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const MINUTE = 60_000;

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
    source: 'https://gitlab.com/acme/api.git',
    sourceKind: 'git',
  },
];

/**
 * @param {string} title - Its title
 * @param {string} state - Its state
 * @param {string | null} [reviewStatus] - Where its review stands
 * @param {string | null} [landing] - Where the merge queue has it
 * @returns {{ id: string; title: string; state: string; reviewStatus: string | null; landing: string | null; }} The job's row.
 */
const job = (title, state, reviewStatus = null, landing = null) => ({
  id: `j_${title.toLowerCase().replaceAll(/\W+/g, '_')}`,
  title,
  state,
  reviewStatus,
  landing,
});

/**
 * One task as GET /tasks answers it.
 *
 * @param {string} key - The issue's number
 * @param {any} fields - What differs
 * @returns {any} The task
 */
const task = (key, fields) => ({
  projectId: 'p_web',
  key,
  issueLink:
    fields.projectId === 'p_api'
      ? {
          key,
          url: fields.url,
          project: 'api',
          label: 'GitLab',
          mark: 'gitlab',
        }
      : {
          key,
          url: `https://github.com/acme/web/issues/${key}`,
          project: 'web',
          label: 'GitHub',
          mark: 'github',
        },
  url: `https://github.com/acme/web/issues/${key}`,
  title: `Issue ${key}`,
  issueState: 'open',
  landed: null,
  jobCount: fields.jobs.length,
  lastActivityAt: Date.now() - Number(key) * MINUTE,
  ...fields,
});

const TASKS = [
  task('3', {
    title: 'Checkout shows the wrong total after a coupon is removed',
    state: 'in-progress',
    jobs: [
      job('Recalculate the total when a coupon goes', 'running'),
      job('Find out why the total is wrong', 'succeeded', 'approved'),
      job('Reproduce the wrong total', 'failed'),
    ],
    jobCount: 7,
  }),
  task('8', {
    projectId: 'p_api',
    url: 'https://gitlab.com/acme/api/-/issues/8',
    title: null,
    issueState: null,
    state: 'in-progress',
    jobs: [job('Return 429 with a Retry-After header', 'queued')],
  }),
  task('12', {
    title: 'Date picker skips a day when the clocks change',
    state: 'needs-attention',
    jobs: [job('Use calendar days in the picker', 'succeeded', 'needs owner')],
  }),
  task('17', {
    title: 'Dark mode flashes white on load',
    state: 'needs-attention',
    jobs: [job('Set the theme before the first paint', 'failed')],
  }),
  task('25', {
    title: 'Add a keyboard shortcut for search',
    issueState: 'closed',
    state: 'finished',
    landed: true,
    jobs: [
      job('Open the search with Ctrl+K', 'succeeded', 'superseded', 'landed'),
      job('Open the search with a slash', 'succeeded', 'blocked'),
    ],
  }),
  task('31', {
    title: 'Upload fails for files over 2 GB',
    state: 'finished',
    landed: false,
    jobs: [job('Upload large files in parts', 'succeeded', 'approved')],
  }),
  task('44', {
    projectId: 'p_api',
    url: 'https://gitlab.com/acme/api/-/issues/44',
    title: 'Which endpoints still accept API v1?',
    state: 'finished',
    jobs: [job('List the endpoints of API v1', 'succeeded')],
  }),
];

/**
 * @param {string} key - The issue of a job that was just queued
 * @returns {any} Whether a listener took the event.
 */
const started = key =>
  task(key, {
    state: 'in-progress',
    jobs: [job(`Work on issue ${key}`, 'queued')],
  });

/** Approved work that a merge queue holds. */
const HELD = [
  ['failed', 'Rate limit errors have no retry time'],
  ['undecided', 'Export forgets the selected columns'],
  ['paused', 'Emails go out twice after a restart'],
  ['unverified', 'Avatar upload rejects WebP'],
].map(([landing, title], index) =>
  task(String(index + 50), {
    title,
    state: 'needs-attention',
    jobs: [job(`Fix: ${title}`, 'succeeded', 'approved', landing)],
  })
);

const DAEMON = {
  projects: PROJECTS,
  tasks: TASKS,
  /** The issues the Git host does not show. */
  refused: /** @type {string[]} */ ([]),
  /** How many issues the Git host tells about before the time is up. */
  answers: Infinity,
  /** What happens right after the states were read. */
  meanwhile: () => {},
  truncated: false,
  down: false,
  /** The Git host answers once and then no more. */
  stuck: false,
};

/** What the daemon has, and what was asked. */
const daemon = { ...DAEMON, asked: /** @type {URLSearchParams[]} */ ([]) };

/**
 * @param {URLSearchParams} query - A request for GET /tasks
 * @returns {{ tasks: any[]; total: number; offset: number; counts: { [k: string]: number; }; truncated: boolean; }} A page of the tasks that match.
 */
const answer = query => {
  const project = PROJECTS.find(item => item.name === query.get('project'));
  const found = daemon.tasks
    .filter(item => !project || item.projectId === project.id)
    .filter(item => item.jobs[0].title.includes(query.get('q') ?? ''));
  const selected = found.filter(
    item => !query.get('state') || item.state === query.get('state')
  );
  const offset = Number(query.get('offset'));
  const answers = query.get('titles') === '0' ? 0 : daemon.answers;

  return {
    tasks: selected
      .slice(offset, offset + Number(query.get('limit')))
      .map((item, index) =>
        index < answers ? item : { ...item, title: null, issueState: null }
      )
      .filter(
        ({ key }, index) => index >= answers || !daemon.refused.includes(key)
      ),
    total: selected.length,
    offset,
    counts: Object.fromEntries(
      ['in-progress', 'needs-attention', 'finished'].map(state => [
        state,
        found.filter(item => item.state === state).length,
      ])
    ),
    truncated: daemon.truncated,
  };
};

/**
 * Opens the page on a daemon with some tasks.
 *
 * @param {string} [query] - The page's query string
 * @param {Partial<typeof DAEMON>} [state] - What the daemon has
 * @returns {({ canvasElement }: { canvasElement: HTMLElement; }) => () => void} A play function that renders the page.
 */
const open =
  (query = '', state = {}) =>
  (/** @type {{ canvasElement: HTMLElement }} */ { canvasElement }) => {
    const before = route.peek();
    const real = globalThis.fetch;
    const events = new EventTarget();
    const stream = spyOn(api, 'stream').mockReturnValue(
      /** @type {EventSource} */ (
        Object.assign(events, {
          /** Closes the simulated stream. */
          close() {},
        })
      )
    );
    Object.assign(daemon, DAEMON, { asked: [] }, state);
    navigate(`/tasks${query}`, { replace: true });
    connectLive();
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);

      if (url.pathname.endsWith('/projects')) {
        return Response.json({ projects: daemon.projects });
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

      if (url.pathname.endsWith('/tasks/planned/issues')) {
        const { issue } = JSON.parse(String(init?.body));
        const linked = daemon.tasks.find(item => item.url === issue);
        linked.taskId = 'tk_added';
        return Response.json({ task: { id: linked.taskId } });
      }
      if (url.pathname.endsWith('/tasks/planned/tk_added')) {
        return Response.json({
          task: {
            id: 'tk_added',
            title: 'Imported task',
            projectId: 'p_web',
            body: '',
            revision: 1,
            stage: 'open',
          },
        });
      }
      if (url.pathname.endsWith('/tasks/planned')) {
        return Response.json({ tasks: [], total: 0, offset: 0, open: 0 });
      }

      if (!url.pathname.endsWith('/tasks')) {
        return real(input, init);
      }

      daemon.asked.push(url.searchParams);

      if (daemon.down) {
        return Response.json(
          { error: { code: 'E_INTERNAL', message: 'The database is locked' } },
          { status: 500 }
        );
      }

      const page = answer(url.searchParams);

      if (url.searchParams.get('titles') === '0') {
        daemon.meanwhile();
      } else if (daemon.stuck && page.offset > 0) {
        return new Promise(() => {});
      }

      return Response.json(page);
    };

    return () => {
      // Storybook only empties the canvas, and the page would go on loading
      // in the next story.
      render(null, canvasElement);
      globalThis.fetch = real;
      localStorage.removeItem('vespiary.rows./tasks..');
      disconnectLive();
      stream.mockRestore();
      navigate(`${before.path}?${before.query}`, { replace: true });
    };
  };

/**
 * @param {string} type - The event the page hears of
 * @returns {any} Whether a listener took the event.
 */
const happens = type =>
  /** @type {any} */ (api.stream('/events')).dispatchEvent(
    new MessageEvent(type, { data: JSON.stringify({ type }) })
  );

/**
 * The parts of each request that say what the Git host was asked.
 *
 * @returns {string[]} The requests sent to the host.
 */
const requests = () =>
  daemon.asked.map(query =>
    query.get('titles') === '0'
      ? 'states'
      : `titles of ${query.get('limit')} from ${query.get('offset')}`
  );

/** @type {Meta<typeof TasksPage>} */
export default {
  title: 'Pages/Tasks',
  component: TasksPage,
  render: () => html`<${TasksPage} />`,
};

/**
 * The issues in progress, with the other states beside them.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const InProgress = {
  beforeEach: open('?state=in-progress'),
  play: async ({ canvas }) => {
    const issue = await canvas.findByRole('link', {
      name: 'Open issue #3 of web on GitHub (new tab)',
    });
    await expect(issue).toHaveAttribute('href', TASKS[0].url);
    await expect(issue).toHaveAttribute('target', '_blank');
    await expect(issue).toHaveAttribute('rel', 'noopener noreferrer');
    const gitlab = canvas.getByRole('link', {
      name: 'Open issue #8 of api on GitLab (new tab)',
    });
    await expect(gitlab).toHaveAttribute('href', TASKS[1].url);
    await expect(gitlab.querySelector('svg.brand-icon')).toBeVisible();
    await expect(
      canvas.getAllByRole('tab').map(tab => tab.textContent)
    ).toEqual(['All tasks', 'Issues2']);
    await expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
      'Issues'
    );
    await expect(
      canvas.findByText(/Details unavailable/)
    ).resolves.toBeVisible();
    await expect(
      canvas.getByRole('link', { name: 'Return 429 with a Retry-After header' })
    ).toHaveAttribute('href', `#/jobs/${TASKS[1].jobs[0].id}`);
    await expect(canvas.findByText(/Dark mode/)).resolves.toBeVisible();
    await expect(daemon.asked.at(-1)?.has('state')).toBe(false);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const NeedsAttention = {
  beforeEach: open('?state=needs-attention'),
  play: async ({ canvas }) => {
    await canvas.findByText(/Dark mode/);
    await expect(canvas.getByText('Needs owner')).toBeVisible();
    await expect(
      within(
        canvas.getByRole('table', { name: 'Issues · Needs you' })
      ).getByText('Failed')
    ).toBeVisible();
  },
};

/**
 * Approved work that the merge queue holds says so, not that it is ready.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const LandingStopped = {
  beforeEach: open('?state=needs-attention', { tasks: HELD }),
  play: async ({ canvas }) => {
    for (const text of [
      'Landing failed',
      'Landing needs a decision',
      'Merge queue is paused',
      'Landing not confirmed',
    ]) {
      await expect(canvas.findByText(text)).resolves.toBeVisible();
    }
    await expect(canvas.queryByText('Ready to land')).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const All = {
  beforeEach: open('?state=all', { truncated: true }),
  play: async ({ canvas }) => {
    const done = await canvas.findByText('Done');
    await expect(done.closest('details')).not.toHaveAttribute('open');
    await userEvent.click(done);
    const table = canvas.getByRole('table', { name: 'Issues · Done' });
    await expect(canvas.getAllByRole('row')).toHaveLength(10);
    await expect(daemon.asked.at(-1)?.has('state')).toBe(false);
    for (const text of ['Landed', 'Not landed', '#25', 'Closed']) {
      await expect(within(table).getByText(text)).toBeVisible();
    }
    // Landing deletes the branch, which ends the review as superseded.
    await expect(canvas.queryByText('Superseded')).not.toBeInTheDocument();
    await expect(canvas.getByText(/Older jobs are not included/)).toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const OtherJobs = {
  beforeEach: open('?state=in-progress'),
  play: async ({ canvas }) => {
    const more = await canvas.findByRole('button', {
      name: 'Show 6 more jobs',
    });
    await expect(more).toHaveTextContent('+6');
    await userEvent.click(more);
    const panel = canvas.getByRole('group', { name: 'Show 6 more jobs' });
    await expect(within(panel).getAllByRole('link')).toHaveLength(2);
    await expect(within(panel).getByText('Ready to land')).toBeVisible();
    await expect(within(panel).getByText('4 jobs')).toBeVisible();
  },
};

/**
 * That one job landed says nothing about the others.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const OtherJobsOfLandedWork = {
  beforeEach: open('?state=finished'),
  play: async ({ canvas }) => {
    const done = await canvas.findByText('Done');
    await userEvent.click(done);

    const more = await canvas.findByRole('button', { name: 'Show 1 more job' });
    await userEvent.click(more);
    const panel = canvas.getByRole('group', { name: 'Show 1 more job' });
    await expect(within(panel).getByText('Blocked')).toBeVisible();
  },
};

/**
 * The filters are in the address, and keep each other.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Filters = {
  beforeEach: open('?state=all&project=web&page=1'),
  play: async ({ canvas }) => {
    await waitFor(() =>
      expect(canvas.getByLabelText('Project')).toHaveValue('web')
    );
    await userEvent.type(canvas.getByRole('searchbox'), 'theme');
    await waitFor(() =>
      expect(
        within(canvas.getByRole('table')).getAllByRole('row')
      ).toHaveLength(2)
    );
    await expect(Object.fromEntries(route.value.query)).toEqual({
      state: 'all',
      project: 'web',
      q: 'theme',
    });
    const last = daemon.asked.at(-1);
    await expect([last?.get('project'), last?.get('q')]).toEqual([
      'web',
      'theme',
    ]);
    await userEvent.type(canvas.getByRole('searchbox'), 'missing');
    await expect(canvas.findByText('No matching tasks')).resolves.toBeVisible();
    await expect(
      canvas.getByText(/not in the issue's own title/)
    ).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset filters' })
    );
    await expect(
      canvas.findByText(/shows the wrong total/)
    ).resolves.toBeVisible();
    await expect(Object.fromEntries(route.value.query)).toEqual({
      state: 'all',
    });
  },
};

/**
 * Events read the states again. The Git host is asked only about an issue the
 * page has not asked about.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const LiveUpdate = {
  beforeEach: open('?state=all', { refused: ['17'] }),
  play: async ({ canvas }) => {
    await canvas.findByText(/shows the wrong total/);
    await expect(canvas.queryByText(/Dark mode/)).not.toBeInTheDocument();
    await expect(requests()).toEqual(['states', 'titles of 7 from 0']);
    daemon.asked = [];

    const [first, ...others] = TASKS;
    for (const [index, type] of ['job.updated', 'merge.updated'].entries()) {
      daemon.tasks = [
        {
          ...first,
          state: ['needs-attention', 'finished'][index],
          jobs: [{ ...first.jobs[0], state: ['failed', 'succeeded'][index] }],
        },
        ...others,
      ];
      const tab = canvas.getByRole('tab', {
        name: /Issues/,
      });
      const count = String([3, 2][index]);
      happens(type);
      await waitFor(() => expect(tab).toHaveTextContent(count));
    }
    await expect(requests()).toEqual(['states', 'states']);
    await userEvent.click(canvas.getByText('Done'));
    await expect(canvas.getByText(/shows the wrong total/)).toBeVisible();
    await expect(canvas.queryByText('#17')).not.toBeInTheDocument();

    daemon.tasks = [
      task('1', {
        title: 'Search finds nothing in Japanese',
        state: 'in-progress',
        jobs: [job('Split words without spaces', 'queued')],
      }),
      ...TASKS,
    ];
    happens('job.updated');
    await expect(canvas.findByText(/in Japanese/)).resolves.toBeVisible();
    await expect(requests().slice(2)).toEqual(['states', 'titles of 1 from 0']);
  },
};

/**
 * Titles stay while the Git host is down, also when new issues come up.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const HostGoesDown = {
  beforeEach: open('?state=all'),
  play: async ({ canvas }) => {
    await canvas.findByText(/shows the wrong total/);
    daemon.answers = 0;
    // The host is asked about all from the first new issue to the last.
    daemon.tasks = [started('1'), ...TASKS, started('99')];
    happens('job.updated');
    await expect(
      canvas.findByRole('link', { name: 'Work on issue 99' })
    ).resolves.toBeVisible();
    await expect(canvas.getByText(/shows the wrong total/)).toBeVisible();
    await expect(canvas.getByText(/Dark mode/)).toBeVisible();
    await expect(canvas.getAllByText(/Details unavailable/)).toHaveLength(3);
    await expect(requests().slice(2)).toEqual(['states', 'titles of 9 from 0']);
  },
};

/**
 * A slow Git host told about three issues so far. The others show their jobs,
 * and a placeholder for what the host has to say.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const WaitingForTitles = {
  beforeEach: open('?state=all', { answers: 3, stuck: true }),
  play: async ({ canvas, canvasElement }) => {
    const done = await canvas.findByText('Done');
    await userEvent.click(done);

    await expect(
      canvas.findByRole('link', {
        name: 'Open issue #44 of api on GitLab (new tab)',
      })
    ).resolves.toBeVisible();
    await expect(canvas.queryByText(/Loading/)).toBeNull();
    const placeholders = canvasElement.querySelectorAll(
      '.queue-job-meta > .sk-text'
    );
    await expect(placeholders).toHaveLength(TASKS.length - 3);
  },
};

/**
 * A slow Git host tells about a few issues at a time, so the page goes on
 * where it stopped, until all are read or no more answers come.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const SlowHost = {
  beforeEach: open('?state=all', { answers: 3, refused: ['12'] }),
  play: async ({ canvas }) => {
    const done = await canvas.findByText('Done');
    await userEvent.click(done);

    await canvas.findByText(/shows the wrong total/);
    await expect(
      canvas.findByText(/still accept API v1/)
    ).resolves.toBeVisible();
    await expect(canvas.queryByText('#12')).not.toBeInTheDocument();
    await expect(canvas.getByText(/Dark mode/)).toBeVisible();
    const titles = requests().filter(text => text !== 'states');
    await expect(titles).toEqual([
      'titles of 7 from 0',
      'titles of 4 from 3',
      'titles of 1 from 6',
    ]);
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const HostDown = {
  beforeEach: open('?state=finished', { answers: 0 }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findAllByText(/Details unavailable/)
    ).resolves.toHaveLength(7);
    await expect(requests()).toEqual(['states', 'titles of 7 from 0']);
  },
};

/**
 * A task that left the tab between two reads was not refused by the Git host,
 * so it comes back with its state.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const LeavesAndReturns = {
  beforeEach: open('?state=in-progress'),
  play: async ({ canvas }) => {
    await canvas.findByText(/shows the wrong total/);
    const tasks = [started('1'), started('2'), ...TASKS];
    daemon.tasks = tasks;
    daemon.meanwhile = () => {
      daemon.tasks = tasks.with(1, { ...tasks[1], state: 'needs-attention' });
      daemon.meanwhile = DAEMON.meanwhile;
    };
    happens('job.updated');
    await canvas.findByText('Issue 1');
    daemon.tasks = tasks;
    happens('job.updated');
    await expect(canvas.findByText('Issue 2')).resolves.toBeVisible();
    await expect(canvas.getByRole('tab', { selected: true })).toHaveTextContent(
      'Issues2'
    );
  },
};

/**
 * A failed read says why and can be tried again.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const Failed = {
  beforeEach: open('?state=in-progress', { down: true }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByText(/The database is locked/)
    ).resolves.toBeVisible();
    await expect(daemon.asked[0].has('state')).toBe(false);
    daemon.down = false;
    await userEvent.click(canvas.getByRole('button', { name: 'Try again' }));
    await expect(
      canvas.findByText(/shows the wrong total/)
    ).resolves.toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const Paged = {
  beforeEach: open('?state=finished', {
    tasks: Array.from({ length: 60 }, (_, index) =>
      task(String(index + 100), {
        state: 'finished',
        landed: true,
        jobs: [job(`Close issue ${index + 100}`, 'succeeded', null, 'landed')],
      })
    ),
  }),
  play: async ({ canvas, canvasElement }) => {
    const done = await canvas.findByText('Done');
    await userEvent.click(done);

    await canvas.findByText('1–50 of 60');
    await expectAttached(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Next' }));
    await expect(canvas.findByText('Issue 159')).resolves.toBeVisible();
    await expect(canvas.queryByText('Issue 149')).not.toBeInTheDocument();
    const [states] = daemon.asked.slice(-2);
    await expect([states.get('offset'), states.get('limit')]).toEqual([
      '50',
      '50',
    ]);
    await userEvent.selectOptions(
      canvas.getByRole('combobox', { name: 'Rows per page' }),
      '10'
    );
    await expect(canvas.findByText('Issue 109')).resolves.toBeVisible();
    await expect(canvas.getByText('1–10 of 60')).toBeVisible();
    await expect(canvas.queryByText('Issue 110')).not.toBeInTheDocument();
  },
};

/**
 * Without any task the page says how an issue becomes one.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoTasks = {
  beforeEach: open('?state=in-progress', { tasks: [] }),
  play: async ({ canvas }) => {
    await expect(canvas.findByText('No tasks yet')).resolves.toBeVisible();
    await expect(canvas.getByText(/Linked issues/)).toBeVisible();
    await expect(canvas.getByText(/queue add .*--issue '#12'/)).toBeVisible();
    const button = canvas.getByRole('button', { name: 'Queue job' });
    await waitFor(() => expect(button).toBeEnabled());
    await userEvent.click(button);
    await waitFor(() => expect(route.value.path).toBe('/queue'));
    await expect(route.value.query.get('enqueue')).toBe('1');
  },
};

/**
 * Before the first project there is nothing to queue a job in.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const NoProjects = {
  beforeEach: open('?state=in-progress', { projects: [], tasks: [] }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByRole('link', { name: 'Projects' })
    ).resolves.toHaveAttribute('href', '#/projects');
    await expect(
      canvas.getByRole('button', { name: 'Queue job' })
    ).toBeDisabled();
    await expect(canvas.queryByText(/Linked issues/)).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const ReadOnly = {
  parameters: { rights: { admin: false, actions: [], projects: null } },
  beforeEach: open('?state=in-progress'),
  play: async ({ canvas }) => {
    await canvas.findByText(/shows the wrong total/);
    const button = canvas.getByRole('button', { name: 'Queue job' });
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button);
    await expect(route.value.path).toBe('/tasks');
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const NothingInProgress = {
  beforeEach: open('?state=in-progress', { tasks: TASKS.slice(2) }),
  play: async ({ canvas }) => {
    await expect(canvas.findByText(/Dark mode/)).resolves.toBeVisible();
    await expect(canvas.queryByText('No tasks yet')).not.toBeInTheDocument();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const LeftOut = {
  beforeEach: open('?state=in-progress', {
    tasks: TASKS.slice(0, 2),
    refused: ['3', '8'],
  }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByText('The Git host shows none of these issues')
    ).resolves.toBeVisible();
  },
};

/**
 * The tab counts issues the Git host refuses, so the page says why it shows
 * fewer rows.
 *
 * @type {StoryObj<typeof TasksPage>}
 */
export const SomeLeftOut = {
  beforeEach: open('?state=all', { refused: ['17'], truncated: true }),
  play: async ({ canvas }) => {
    await expect(
      canvas.findByText(/1 issue is left out/)
    ).resolves.toBeVisible();
  },
};

/** @type {StoryObj<typeof TasksPage>} */
export const AddAsTask = {
  beforeEach: open('?state=issues', { tasks: [started('71')] }),
  play: async ({ canvas }) => {
    const add = await canvas.findByRole('button', { name: 'Add as task' });
    await userEvent.click(add);
    const openTask = await canvas.findByRole('button', { name: 'Open task' });
    await userEvent.click(openTask);
    await expect(
      canvas.findByRole('dialog', { name: 'Edit task' })
    ).resolves.toBeVisible();
  },
};
