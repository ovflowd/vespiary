import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { chromium } from 'playwright';

import { requireAdmin } from '#api/auth/guard.mjs';
import { createAuthModule } from '#api/auth/index.mjs';
import { SESSION_COOKIE_INSECURE } from '#api/constants.mjs';
import { unavailable } from '#core/errors.mjs';
import { createLogger } from '#core/logger.mjs';
import { streamPane } from '#orchestrator/pane-stream.mjs';
import { startDaemon } from '#src/daemon.mjs';
import { tempDaemonHome } from '#test/daemon-home.mjs';
import { jobWithOutput, signIn } from '#test/daemon.mjs';
import {
  LIVE_REOPEN_SPREAD_MS,
  LIVE_RETRY_MS,
  STATUS_POLL_MS,
} from '#web/lib/constants.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { Browser, Page } from 'playwright' */
/** @import { Daemon, Module } from '#src/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { TestContext } from 'node:test' */

/*
 * The dashboard in a real browser against a real daemon: its live streams
 * share one WebSocket per tab, survive a restart of the daemon, and still work
 * where a proxy blocks that socket.
 */

/** A page's own wait before it gives up on the socket or opens it again. */
const PATIENCE_MS = 30_000;

/** Longer than a page waits before it opens a lost connection again. */
const PAUSE_MS = LIVE_RETRY_MS + LIVE_REOPEN_SPREAD_MS + 1000;

/**
 * Opens the browser of the story tests, else the system's Chrome.
 *
 * @returns {Promise<Browser | null>} The browser, null without one
 */
const openBrowser = async () => {
  for (const executablePath of [
    process.env.VESPIARY_CHROMIUM,
    '/opt/google/chrome/chrome',
  ]) {
    try {
      return await chromium.launch({ executablePath });
    } catch {
      // The next one may be there.
    }
  }

  return null;
};

const browser = await openBrowser();

/** What the fake orchestrator's terminal shows. */
let screen = 'console before';

/** How often its console is still refused, as while the daemon starts it. */
let refusals = 0;

/**
 * An orchestrator without a CLI: a fake terminal behind the real stream.
 *
 * @type {Module}
 */
const orchestrator = {
  name: 'console',
  async routes(app, ctx) {
    app.get('/orchestrators', async () => ({
      orchestrators: [{ id: 'main', state: 'idle', provider: 'claude' }],
      routing: { projects: {} },
    }));
    app.get(
      '/orchestrators/:id/pane/stream',
      { config: { sessionProof: 'view' }, preHandler: requireAdmin() },
      async (request, reply) => {
        if (refusals > 0) {
          refusals -= 1;
          throw unavailable('it does not run yet');
        }

        await streamPane(request, reply, /** @type {any} */ (ctx), {
          id: 'main',
          capture: async () => ({ text: screen, mode: 'tmux' }),
        });
      }
    );
  },
};

/** @type {Awaited<ReturnType<typeof tempDaemonHome>>} */
let home;
/** @type {Daemon} */
let daemon;
/** @type {string} */
let sessionId;

/**
 * Starts the daemon on this file's home.
 *
 * @param {string} port - The port, `0` for any
 * @returns {Promise<void>}
 */
const start = async port => {
  daemon = await startDaemon({
    env: {
      VESPIARY_HOME: home.path,
      VESPIARY_SOCKET: home.socket,
      VESPIARY_LISTEN_HOST: '127.0.0.1',
      VESPIARY_LISTEN_PORT: port,
    },
    log: createLogger({ level: 'silent' }),
    modules: [createAuthModule(), orchestrator],
    handleSignals: false,
    queue: { leaseTtlMs: 600_000 },
  });
};

/**
 * The daemon as the shared fixtures take it.
 *
 * @returns {TestDaemon} Its services and address
 */
const fixture = () =>
  /** @type {any} */ ({ services: daemon.ctx.services, url: daemon.url });

/**
 * Queues a job, which every tab hears of.
 *
 * @param {string} title - Its title
 * @returns {Promise<unknown>} The job
 */
const announce = title =>
  daemon.ctx.services.queue.enqueue(
    { project: 'mine', title, prompt: 'p' },
    { by: 'test' }
  );

/**
 * A job under way whose output is a file of the test.
 *
 * @param {string} output - What it printed so far
 * @returns {ReturnType<typeof jobWithOutput>} The job and its output
 */
const runningJob = async output => {
  const job = await jobWithOutput(fixture(), 'mine', output);
  const { queue } = daemon.ctx.services;

  // Those queued before it go first.
  for (;;) {
    const leased = await queue.lease({ nodeId: daemon.ctx.nodeId });
    assert.ok(leased, 'the job is to be had');

    if (leased.id === job.id) {
      return job;
    }
  }
};

/** @typedef {{ page: Page, sockets: () => number, sources: () => Promise<number> }} Tab */

/**
 * Opens signed-in tabs of one browser, which share its connections.
 *
 * @param {TestContext} t - The test, which closes them
 * @param {{ url?: string, session?: string, prepare?: (page: Page) => Promise<void> }} [options] - The dashboard's
 * address, by default the daemon's own, and whose session, by default the
 * owner's, and optional page setup before navigation
 * @returns {Promise<(path: string) => Promise<Tab>>} Opens a tab on a page
 */
const openTabs = async (
  t,
  { url = daemon.url, session = sessionId, prepare } = {}
) => {
  const context = await /** @type {Browser} */ (browser).newContext();
  t.after(() => context.close());
  await context.addCookies([
    { name: SESSION_COOKIE_INSECURE, value: session, url },
  ]);
  // What the dashboard keeps beside the cookie, as its sign-in would.
  await context.addInitScript(({ key, view }) => {
    localStorage.setItem('vespiary.key', key);
    localStorage.setItem('vespiary.view', view);
  }, daemon.ctx.services.webSessions.browserKeys(session));
  await context.addInitScript(() => {
    const Real = globalThis.EventSource;
    Object.assign(globalThis, {
      sources: 0,
      EventSource: class extends Real {
        /** @param {string} path - The stream */
        constructor(path) {
          super(path);
          /** @type {any} */ (globalThis).sources += 1;
        }
      },
    });
  });

  return async path => {
    const page = await context.newPage();
    await prepare?.(page);
    let sockets = 0;
    page.on('websocket', () => {
      sockets += 1;
    });
    await page.goto(`${url}/#${path}`, { waitUntil: 'commit' });

    return {
      page,
      sockets: () => sockets,
      sources: () => page.evaluate('globalThis.sources'),
    };
  };
};

/**
 * Waits until the sidebar of a tab says how its connection is.
 *
 * @param {Tab} tab - The tab
 * @param {string} text - What it is to say
 * @returns {Promise<void>}
 */
const says = ({ page }, text) =>
  page
    .locator('.footer-node [role=status]', { hasText: text })
    .waitFor({ state: 'attached', timeout: PATIENCE_MS });

/**
 * Waits until a tab says that it is live.
 *
 * @param {Tab} tab - The tab
 * @returns {Promise<void>}
 */
const live = tab => says(tab, 'Live');

/**
 * Where a page has a module of its own library.
 *
 * @param {Tab} tab - The tab
 * @param {string} name - The module
 * @returns {Promise<string>} Its address
 */
const moduleOf = async ({ page }, name) => {
  const main = await page
    .locator('script[src$="/main.mjs"]')
    .getAttribute('src');

  return new URL(`lib/${name}`, new URL(main ?? '', page.url())).href;
};

/**
 * Keeps each state of a tab's connection, which its pages show.
 *
 * @param {Tab} tab - The tab
 * @returns {Promise<() => Promise<string[]>>} Reads them, with the first
 */
const recordStates = async tab => {
  const { page } = tab;
  const module = await moduleOf(tab, 'live.mjs');
  await page.evaluate(async path => {
    const { connection } = await import(path);
    const scope = /** @type {any} */ (globalThis);
    scope.states = [];
    connection.subscribe((/** @type {string} */ state) =>
      scope.states.push(state)
    );
  }, module);

  return () => page.evaluate('globalThis.states');
};

/**
 * Waits for a text on a page.
 *
 * @param {Tab} tab - The tab
 * @param {string} text - The text
 * @returns {Promise<void>}
 */
const shows = ({ page }, text) =>
  page.getByText(text).first().waitFor({ timeout: PATIENCE_MS });

/**
 * Follows a job's output through the page's own API client, beside what the
 * page shows.
 *
 * @param {Tab} tab - The tab
 * @param {string} id - The job
 * @returns {Promise<(end: string) => Promise<void>>} Waits until the text the
 * page has ends with something
 */
const followLog = async (tab, id) => {
  const { page } = tab;
  const client = await moduleOf(tab, 'api.mjs');
  await page.evaluate(
    async ([module, path]) => {
      const { api } = await import(module);
      api
        .stream(path)
        .addEventListener('chunk', (/** @type {MessageEvent} */ event) => {
          const chunk = JSON.parse(event.data);
          const scope = /** @type {any} */ (globalThis);
          scope.log =
            chunk.next === undefined ? scope.log + chunk.text : chunk.text;
        });
    },
    /** @type {const} */ ([
      client,
      `/jobs/${id}/output?tail=500&follow=1&paged=1`,
    ])
  );

  return async end => {
    await page.waitForFunction(
      wanted => /** @type {any} */ (globalThis).log?.endsWith(wanted),
      end,
      { timeout: PATIENCE_MS }
    );
  };
};

/**
 * A reverse proxy in front of the daemon that spoils the socket.
 *
 * @param {TestContext} t - The test, which closes it
 * @param {boolean} silent - Whether it never answers an upgrade, instead of
 * passing it on as a plain request, as nginx does by default
 * @returns {Promise<string>} Its address
 */
const proxy = async (t, silent) => {
  const { hostname, port } = new URL(daemon.url);
  const server = createServer((request, response) => {
    const {
      connection: _connection,
      upgrade: _upgrade,
      ...headers
    } = request.headers;
    const upstream = httpRequest(
      { hostname, port, method: request.method, path: request.url, headers },
      answer => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        response.flushHeaders();
        answer.pipe(response);
      }
    );
    upstream.on('error', () => response.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });

  if (silent) {
    server.on('upgrade', (_request, socket) => {
      socket.on('error', () => socket.destroy());
      t.after(() => socket.destroy());
    });
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = /** @type {AddressInfo} */ (server.address());

  return `http://127.0.0.1:${address.port}`;
};

describe(
  'live streams in a browser',
  { skip: browser ? false : 'no Chromium or Chrome is installed' },
  () => {
    before(async () => {
      home = await tempDaemonHome();
      await start('0');
      const { people, projects } = daemon.ctx.services;
      await projects.create({
        name: 'mine',
        sourceKind: 'path',
        source: '/srv/mine',
      });
      const { id } = await people.create({ name: 'Ada', roles: ['owner'] });
      ({ sessionId } = await signIn(fixture(), id));
    });

    after(async () => {
      await browser?.close();
      await daemon.stop();
      await home[Symbol.asyncDispose]();
    });

    it('updates the one-hour standing approval estimate after 30 minutes', async t => {
      const openedAt = Date.UTC(2026, 11, 31, 12);
      const hour = 3600000;
      const entry = {
        id: 'j_waiting',
        title: 'Update the guide',
        head: 'a'.repeat(40),
        state: 'waiting',
        category: 'Waiting',
        reviewedAt: openedAt - hour,
        grantReview: 'waiting',
      };
      const lane = {
        key: 'main',
        project: 'p_mine',
        name: 'Mine',
        base: 'main',
        approvalMode: 'standing',
        approvalHours: 1,
        grant: { actor: 'passkey:Ada', until: openedAt + hour },
        entries: [entry],
        checks: [['npm', 'test']],
        requiredChecks: ['build'],
        grantPreview: {
          github: 'passing',
          reviews: [{ id: entry.id, key: 'b'.repeat(64) }],
        },
      };

      for (const [flow, action] of /** @type {const} */ ([
        ['Renew until', /^Renew until /],
        ['Include waiting work (1)', /^Include waiting work \(1\)$/],
      ])) {
        await t.test(flow, async test => {
          const open = await openTabs(test, {
            prepare: async page => {
              await page.clock.install({ time: openedAt });
              await page.route(/\/api\/v1\/merge-queue(?:\?|$)/, route =>
                route.fulfill({ json: [lane] })
              );
            },
          });
          const { page } = await open('/queue?view=merge');
          await page.getByRole('button', { name: action }).click();
          const dialog = page.getByRole('dialog', {
            name: 'Renew standing approval for 1 hour',
          });
          const times = await page.evaluate(
            values =>
              values.map(value =>
                new Intl.DateTimeFormat(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }).format(value)
              ),
            [openedAt + hour, openedAt + 1.5 * hour]
          );
          await dialog
            .getByText(`it ends around ${times[0]}.`, {
              exact: false,
            })
            .waitFor({ timeout: 5000 });
          // The dialog's ticking clock starts after paint, on the faked timers:
          // a jump before that is never seen by it.
          await page.clock.runFor(200);
          await page.clock.fastForward(hour / 2);
          await dialog
            .getByText(`it ends around ${times[1]}.`, {
              exact: false,
            })
            .waitFor({ timeout: 5000 });
        });
      }
    });

    it('keeps seven tabs of one browser working', async t => {
      const open = await openTabs(t);

      for (let count = 1; count <= 7; count += 1) {
        const tab = await open('/queue');
        await live(tab);
        const title = `for tab ${count}`;
        await announce(title);
        await shows(tab, title);
        assert.equal(tab.sockets(), 1);
        const sources = await tab.sources();
        assert.equal(sources, 0);
      }
    });

    it('carries events, a large log and the console over one socket, through a restart', async t => {
      const line = `${JSON.stringify({ text: 'x'.repeat(4000) })}\n`;
      const job = await runningJob(`${line.repeat(600)}log before\n`);
      const open = await openTabs(t);
      const tab = await open('/orchestrator');
      await live(tab);
      await tab.page.getByLabel('Expand console').click();
      await shows(tab, 'console before');
      const logged = await followLog(tab, job.id);
      await logged('log before\n');
      const events = await open('/logs');
      // It hears of nothing before the restart.
      await live(events);
      const sockets = tab.sockets();
      assert.equal(sockets, 1);

      const states = await recordStates(tab);
      const { port } = new URL(daemon.url);
      await daemon.stop();
      await tab.page
        .getByText('Reconnecting…')
        .first()
        .waitFor({ timeout: PATIENCE_MS });
      screen = 'console after';
      refusals = 1;
      await start(port);
      // No page is back yet: they wait at least 5 s.
      await announce('while they were away');
      await appendFile(job.file, 'log after\n');

      await shows(events, 'while they were away');
      await shows(tab, 'console after');
      await logged('log before\nlog after\n');
      await live(tab);
      const said = await states();
      assert.deepEqual(said, ['open', 'connecting', 'open'], 'never offline');

      for (const { page, sources } of [tab, events]) {
        const opened = await sources();
        assert.equal(opened, 0);
        const manual = await page.getByText('Retry live').count();
        assert.equal(manual, 0);
      }
    });

    for (const [name, silent] of /** @type {[string, boolean][]} */ ([
      ['drops the upgrade headers', false],
      ['never answers an upgrade', true],
    ])) {
      it(`works as before behind a proxy that ${name}`, async t => {
        screen = 'console behind a proxy';
        const job = await runningJob('log before\n');
        const url = await proxy(t, silent);
        const open = await openTabs(t, { url });
        const tab = await open('/orchestrator');
        await live(tab);
        await tab.page.getByLabel('Expand console').click();
        await shows(tab, screen);
        const logged = await followLog(tab, job.id);
        await logged('log before\n');
        await appendFile(job.file, 'log after\n');
        await logged('log before\nlog after\n');
        await announce(`first where it ${name}`);
        const queue = await open('/queue');
        await shows(queue, `first where it ${name}`);

        if (silent) {
          // The page still waits for the socket, and has its list.
          await announce('before the feed');
          await shows(queue, 'before the feed');
        }

        await live(queue);
        await announce(`event where it ${name}`);
        await shows(queue, `event where it ${name}`);

        assert.equal(tab.sockets(), 1, 'it is not asked for again');
        const sources = await tab.sources();
        assert.equal(sources, 3, 'the events, the console and the log');
      });
    }

    it('leaves somebody in no group alone until they are in one', async t => {
      const { people } = daemon.ctx.services;
      const read = [{ group: 'read', projects: null }];
      const { id } = await people.create({ name: 'Nora', groups: read });
      const { sessionId: session } = await signIn(fixture(), id);
      const job = await runningJob('log before\n');
      const open = await openTabs(t, { session });
      const removed = await open(`/jobs/${job.id}`);
      await live(removed);
      await shows(removed, 'log before');
      await people.update(id, { groups: [] });
      await says(removed, 'Offline');
      await removed.page.context().clock.install();
      const late = await open('/queue');
      await says(late, 'Offline');
      await shows(late, 'Nora is in no group, and may not even read');
      const asked = [removed.sockets(), late.sockets()];
      await sleep(PAUSE_MS);
      assert.deepEqual([removed.sockets(), late.sockets()], asked);

      for (const tab of [removed, late]) {
        const sources = await tab.sources();
        assert.equal(sources, 0);
        await says(tab, 'Offline');
      }

      await people.update(id, { groups: read });
      await late.page.clock.fastForward(STATUS_POLL_MS);
      await live(late);
      const refused = await late.page.getByText('Nora is in no group').count();
      assert.equal(refused, 0);
    });

    it('leaves the dashboard once the session is revoked', async t => {
      const open = await openTabs(t);
      const tab = await open('/queue');
      await live(tab);
      await daemon.ctx.services.webSessions.revoke(sessionId);
      await tab.page
        .locator('.footer-node')
        .waitFor({ state: 'detached', timeout: PATIENCE_MS });
    });
  }
);
