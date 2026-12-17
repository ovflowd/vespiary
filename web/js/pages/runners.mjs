import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { confirmAction } from '../components/dialog.mjs';
import {
  ACTIONS_COLUMN,
  Card,
  CliHint,
  DataTable,
  Empty,
  Entry,
  ErrorNotice,
  Loaded,
  PageHeader,
  StateBadge,
  Time,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { toast } from '../lib/toast.mjs';
import {
  CodexDialog,
  CodexInstanceTable,
  CodexNote,
  RemoteCodexNote,
} from './runners/codex.mjs';
import {
  GithubFacts,
  GithubRunnerTable,
  JobHistory,
} from './runners/github.mjs';

/** @import { Markup } from '../types.d.ts' */

/**
 * The restart button of the kinds that do not restart an orchestrator.
 *
 * @type {Record<string, string>}
 */
const RESTART_LABEL = { codex: 'Restart', github: 'Clear faults' };

/** How often pools reload besides live events. */
const RUNNERS_REFRESH_MS = 15_000;

/** Slot states that mean a session is (or is about to be) running. */
const LIVE = new Set(['busy', 'starting', 'stopping']);

/** A running Codex instance may be in the middle of turns at any time. */
const CODEX_LIVE = new Set([...LIVE, 'running', 'degraded']);

/**
 * How many live sessions a pool, or one of its slots, holds.
 *
 * @param {any} pool - The pool with its slots
 * @param {number} [slot] - One slot
 * @returns {number} The live sessions
 */
const liveSessions = (pool, slot) => {
  const live = pool.kind === 'codex' ? CODEX_LIVE : LIVE;

  return (pool.slots ?? []).filter(
    (/** @type {any} */ item) =>
      (slot === undefined || item.n === slot) && live.has(item.status?.state)
  ).length;
};

/**
 * Whether an action ends live work, as the API decides: a stop always; for
 * Codex also a drain, a restart, and a start of a failed pool, since turns
 * run inside the instance's server.
 *
 * @param {any} pool - The pool
 * @param {string} action - The action
 * @returns {boolean} Whether to ask first
 */
const endsLiveWork = (pool, action) =>
  action === 'stop' ||
  (pool.kind === 'codex' &&
    (action === 'drain' ||
      action === 'restart' ||
      (action === 'start' && pool.status?.state === 'failed')));

/** How the Codex confirmation names an action. */
const ACTION_GERUND = /** @type {Record<string, string>} */ ({
  drain: 'Draining',
  stop: 'Stopping',
  restart: 'Restarting',
});

/**
 * Asks before an action that ends live work, naming what ends.
 *
 * @param {any} pool - The pool
 * @param {{ action: string, target: string, live: number }} what - The
 * action, what it acts on, and how much live work it ends
 * @returns {Promise<boolean>} Whether the user agreed
 */
const confirmEnding = (pool, { action, target, live }) =>
  pool.kind === 'codex'
    ? confirmAction({
        title: `End the Codex turns of ${live} running instance(s) on ${target}?`,
        body: `${ACTION_GERUND[action] ?? 'Restarting'} stops the server: the app-server lets running turns finish for up to 5 minutes, the foreground mode ends them at once. Paired devices lose the instance until it runs again.`,
        confirmLabel: 'End turns',
        danger: true,
        typed: target,
      })
    : confirmAction({
        title:
          pool.kind === 'github'
            ? `Cancel ${live} running job(s) on ${target}?`
            : `End ${live} live session(s) on ${target}?`,
        body:
          pool.kind === 'github'
            ? 'Stopping cancels the workflow jobs now; GitHub marks them cancelled. Drain instead to let them finish.'
            : 'Stopping ends them now. Committed work on session branches is pushed when possible; uncommitted work is lost. Drain instead to let them finish.',
        confirmLabel:
          pool.kind === 'github'
            ? 'Stop and cancel jobs'
            : 'Stop and end sessions',
        danger: true,
        typed: target,
      });

/**
 * Runs a lifecycle action. One that ends live work names it and asks
 * first; a Claude drain or restart never ends a session.
 *
 * @param {any} pool - The pool
 * @param {'start' | 'stop' | 'restart' | 'drain'} action - What to do
 * @param {number} [slot] - One slot instead of the pool
 * @returns {Promise<boolean>} False when the user backed out
 */
const runAction = async (pool, action, slot) => {
  const target = slot === undefined ? pool.name : `${pool.name}/${slot}`;
  const restart =
    action === 'restart' ||
    (action === 'start' && pool.status?.state === 'failed');
  const live = liveSessions(pool, restart ? undefined : slot);
  let force = false;

  if (endsLiveWork(pool, action) && live > 0) {
    const ok = await confirmEnding(pool, { action, target, live });
    if (!ok) {
      return false;
    }

    force = true;
  }

  await api.post(
    `/runners/${encodeURIComponent(pool.name)}/${action}`,
    slot === undefined ? { force } : { slot, force }
  );
  toast(`${target}: ${action} requested.`, 'ok');

  return true;
};

/**
 * Removes a stopped pool after a typed confirmation.
 *
 * @param {any} pool - The pool
 * @returns {Promise<boolean>} False when the user backed out
 */
const removePool = async pool => {
  const ok = await confirmAction({
    title: `Remove runner pool ${pool.name}?`,
    body:
      pool.kind === 'codex'
        ? "Its node resets every instance: their ChatGPT logins, Codex threads and files are deleted, and their MCP tokens are revoked. Paired devices lose access; revoke them in the Codex app's device list too."
        : 'Its slots stop taking sessions on this Vespiary and their MCP tokens are revoked. The stored environment secret stays unless you delete it from the CLI.',
    confirmLabel: 'Remove pool',
    danger: true,
    typed: pool.name,
  });
  if (ok) {
    await api.del(`/runners/${encodeURIComponent(pool.name)}`);
    toast(`${pool.name} removed.`, 'ok');
  }

  return ok;
};

/**
 * The slots of a pool, with a stop or drain button each.
 *
 * @param {{ pool: any, run: (action: any, slot?: number) => Promise<void> }}
 * props - The pool, and how to run an action
 * @returns {Markup} The table
 */
const SlotTable = ({ pool, run }) =>
  html`<${DataTable}
    caption=${`Slots of ${pool.name}`}
    columns=${['Slot', 'State', 'Desired', 'Runner', 'Seen', ACTIONS_COLUMN]}
  >
    ${(pool.slots ?? []).map(
      (/** @type {any} */ slot) =>
        html`<tr>
          <td>${slot.n}</td>
          <td><${StateBadge} state=${slot.status?.state} /></td>
          <td>${slot.desired}</td>
          <td><code>${slot.status?.runnerId ?? ''}</code></td>
          <td><${Time} at=${slot.observedAt} /></td>
          <td class="actions-cell">
            <div class="row-actions">
              ${
                slot.desired === 'running'
                  ? html`<${ActionButton}
                      class="small"
                      onClick=${() => run('drain', slot.n)}
                      >Drain<//
                    >`
                  : html`<${ActionButton}
                      class="small"
                      onClick=${() => run('start', slot.n)}
                      >Enable<//
                    >`
              }
              ${
                LIVE.has(slot.status?.state)
                  ? html`<${ActionButton}
                      class="small danger"
                      onClick=${() => run('stop', slot.n)}
                      >End session<//
                    >`
                  : null
              }
            </div>
          </td>
        </tr>`
    )}
  <//>`;

/**
 * What a pool is and what its orchestrator last reported.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The key-value list
 */
const PoolFacts = ({ pool }) => {
  const status = pool.status ?? {};

  return html`<dl class="kv small">
    <${Entry} term="Node">${pool.nodeId}<//>
    <${Entry} term="Desired">${pool.desired}<//>
    ${
      pool.kind === 'codex'
        ? html`<${Entry} term="Instances"
              >${pool.instances}, one ChatGPT login each<//
            >
            <${Entry} term="Launch">${pool.options?.launch ?? 'app-server'}<//>`
        : html`<${Entry} term="Sessions"
              >${status.busy ?? 0} of ${pool.instances} slots<//
            >
            <${Entry} term="Secret"
              >${pool.hasSecret ? `set (version ${pool.secretVersion})` : 'none'}<//
            >`
    }
    <${Entry} term="MCP">${pool.mcpEnabled ? 'runner role' : 'off'}<//>
    <${Entry} term="Seen"><${Time} at=${pool.observedAt} /><//>
    ${
      status.lastError
        ? html`<${Entry} term="Last error (from the runner)"
            ><code>${status.lastError}</code><//
          >`
        : null
    }
  </dl>`;
};

/**
 * A pool's actions: drain and restart while it runs, start otherwise; stop,
 * or remove once stopped.
 *
 * @param
 * {{ pool: any, run: (action: any) => Promise<void>, remove: () => Promise<void> }}
 * props - The pool and its actions
 * @returns {Markup} The button row
 */
const PoolActions = ({ pool, run, remove }) =>
  html`<div class="row end">
    ${
      pool.desired === 'running'
        ? html`<${ActionButton} class="small" onClick=${() => run('drain')}
              >Drain<//
            ><${ActionButton} class="small" onClick=${() => run('restart')}
              >${RESTART_LABEL[pool.kind] ?? 'Restart orchestrator'}<//
            >`
        : html`<${ActionButton}
            class="small primary"
            onClick=${() => run('start')}
            >Start<//
          >`
    }
    ${
      pool.desired === 'stopped'
        ? html`<${ActionButton} class="small danger" onClick=${remove}
            >Remove<//
          >`
        : html`<${ActionButton}
            class="small danger"
            onClick=${() => run('stop')}
            >Stop<//
          >`
    }
  </div>`;

/**
 * One pool: its state, the orchestrator's last report, actions and slots.
 *
 * @param {{ pool: any, reload: () => Promise<void> }} props - The pool and a
 * reload
 * @returns {Markup} The card
 */
const PoolCard = ({ pool, reload }) => {
  const [dialog, setDialog] = useState(
    /** @type {{ pool: any, slot: number, what: 'pair' | 'login' } | null} */ (
      null
    )
  );
  /**
   * Runs an action, then reloads.
   *
   * @param {'start' | 'stop' | 'restart' | 'drain'} action - The action
   * @param {number} [slot] - One slot
   * @returns {Promise<void>}
   */
  const run = async (action, slot) => {
    const done = await runAction(pool, action, slot);
    if (done) {
      await reload();
    }
  };

  /** Removes the pool, then reloads. */
  const remove = async () => {
    const done = await removePool(pool);
    if (done) {
      await reload();
    }
  };

  if (pool.kind === 'github') {
    return html`<${Card}
      title=${`${pool.name} (GitHub Actions)`}
      actions=${html`<${StateBadge} state=${pool.status?.state} />`}
    >
      <${GithubFacts} pool=${pool} />
      <${PoolActions} pool=${pool} run=${run} remove=${remove} />
      <${GithubRunnerTable} pool=${pool} run=${run} />
      <${GithubJobs} pool=${pool} />
    <//>`;
  }

  return html`<${Card}
    title=${`${pool.name} (${pool.kind})`}
    actions=${html`<${StateBadge} state=${pool.status?.state} />`}
  >
    ${
      pool.kind === 'codex'
        ? html`<${CodexNote} /><${RemoteCodexNote} pool=${pool} />`
        : null
    }
    <${PoolFacts} pool=${pool} />
    <${PoolActions} pool=${pool} run=${run} remove=${remove} />
    ${
      pool.kind === 'codex'
        ? html`<${CodexInstanceTable}
              pool=${pool}
              run=${run}
              open=${(/** @type {number} */ slot, /** @type {any} */ what) =>
                setDialog({ pool, slot, what })}
            />
            <${CodexDialog}
              open=${dialog}
              onClose=${() => setDialog(null)}
              onSignedIn=${() => void reload()}
            />`
        : html`<${SlotTable} pool=${pool} run=${run} />`
    }
  <//>`;
};

/**
 * A GitHub pool's recent jobs, from the pool's own route.
 *
 * @param {{ pool: any }} props - The pool
 * @returns {Markup} The history
 */
const GithubJobs = ({ pool }) => {
  const detail = useResource(
    signal => api.get(`/runners/${encodeURIComponent(pool.name)}`, { signal }),
    [pool.name, pool.observedAt]
  );

  return html`<${JobHistory} jobs=${detail.data?.jobs ?? []} />`;
};

/**
 * The results of `runners doctor` on the node serving the dashboard.
 *
 * @returns {Markup} The card
 */
const DoctorCard = () => {
  const doctor = useResource(
    signal => api.get('/runners/doctor', { signal }),
    []
  );
  /** @type {any[]} */
  const checks = doctor.data?.checks ?? [];

  return html`<${Card} title="Checks on this node">
    <${ErrorNotice} error=${doctor.error} retry=${doctor.reload} />
    <ul class="bar-list">
      ${checks.map(
        check =>
          html`<li>
            <${StateBadge} state=${check.ok ? 'connected' : 'error'} />
            <strong>${check.name}</strong>: ${check.detail}
          </li>`
      )}
    </ul>
    <${CliHint} cli="vespiary runners doctor" />
  <//>`;
};

/**
 * Remote runners: claude.ai sessions on your nodes, each in a slot of its
 * own user. Sessions and what they ask for are untrusted: jobs that follow
 * their requests wait for an approval.
 *
 * @returns {Markup} The page
 */
export const RunnersPage = () => {
  const runners = useResource(signal => api.get('/runners', { signal }), [], {
    events: ['runner.updated'],
    intervalMs: RUNNERS_REFRESH_MS,
  });
  /** @type {any[]} */
  const pools = runners.data?.pools ?? [];

  return html`<${PageHeader}
      title="Runners"
      description="claude.ai sessions and GitHub Actions jobs served by your nodes, one slot and one user each, and (experimental) Codex remote control, one ChatGPT login per instance. Jobs that follow a session's requests wait for your approval."
    />
    <${ErrorNotice} error=${runners.error} retry=${runners.reload} />
    <${Loaded}
      loading=${runners.loading}
      empty=${pools.length === 0}
      fallback=${html`<${Card}>
        <${Empty} title="No runner pools">
          <p>
            Install the slots on a node as root, then add a pool with the
            environment secret from claude.ai, or a GitHub App or token for
            GitHub Actions.
          </p>
          <${CliHint}
            cli="sudo vespiary install runners --instances 4 && vespiary runners add claude --node <id> --instances 4 --secret @file"
          />
          <${CliHint}
            cli="sudo vespiary install runners --kind github --max-slots 2 && vespiary runners add github --node <id> --scope org:<org> --count 2 --app-id <id> --app-key @key.pem"
          />
        <//>
      <//>`}
    >
      <div class="stack">
        ${pools.map(
          pool => html`<${PoolCard} pool=${pool} reload=${runners.reload} />`
        )}
      </div>
    <//>
    <${DoctorCard} />`;
};
