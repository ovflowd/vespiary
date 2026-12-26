import { ROLLOUT_FEATURE } from '#cluster/constants.mjs';
import { getRemoteQueue } from '#cluster/queue.mjs';
import { VERSION } from '#core/version.mjs';

import { alertAdvisories } from './advisories/alerts.mjs';
import { scanAdvisories } from './advisories/scan.mjs';
import { runPendingRequest } from './apply.mjs';
import { inspectNode } from './inspect.mjs';
import { releaseFeed } from './releases.mjs';
import { channel, runRelease } from './rollout/node.mjs';
import {
  dropRequest,
  getLatestCache,
  getReport,
  getRequest,
  saveLatestCache,
  saveReport,
  saveRequest,
  takeCheck,
  withNodeLock,
} from './state.mjs';
import { inspectSystemUpdates } from './system-updates.mjs';

/** @import { RemoteQueueClient } from '#cluster/types.d.ts' */
/** @import { ReleaseReport } from './rollout/node.mjs' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeReport, UpdatesDeps } from './types.d.ts' */

/**
 * This node's side of updates: scans, the work loop that runs checks and
 * pending requests, and a satellite's sync with its primary. Scans join one
 * another, and one round of work runs at a time.
 */
export class UpdatesRunner {
  #deps;
  /** @type {ReleaseReport|undefined} */
  #progress;

  /** @type {Promise<NodeReport> | null} */
  #scanning = null;

  /** @type {Promise<void> | null} */
  #working = null;

  #applying = false;

  /**
   * Keeps the system to inspect and change.
   *
   * @param {UpdatesDeps} deps - The system
   */
  constructor(deps) {
    this.#deps = deps;
    this.releases = releaseFeed(deps);
  }

  /**
   * Scans this node, joining a scan already running (a forced scan starts a
   * fresh one after it).
   *
   * @param {ModuleContext} ctx - The module context
   * @param {boolean} force - Look the latest versions up again
   * @returns {Promise<NodeReport>} The report
   */
  async scan(ctx, force) {
    if (this.#scanning) {
      const report = await this.#scanning;

      if (!force) {
        return report;
      }
    }

    this.#scanning = this.#scanOnce(ctx, force);

    try {
      const report = await this.#scanning;

      return report;
    } finally {
      this.#scanning = null;
    }
  }

  /**
   * Looks for work now unless a round is running; failures are logged.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  async tick(ctx) {
    if (this.#working) {
      return;
    }

    this.#working = this.#work(ctx);

    try {
      await this.#working;
    } catch (error) {
      ctx.log.error({ err: error }, 'updates round failed');
    } finally {
      this.#working = null;
    }
  }

  /**
   * @param {RemoteQueueClient} client - Primary
   * @returns {ReleaseReport | undefined}
   * The current progress or advertised version for a capable peer.
   */
  #releaseReport(client) {
    return client.supports(ROLLOUT_FEATURE)
      ? (this.#progress ?? { channel: channel(), version: VERSION })
      : undefined;
  }
  /**
   * Sends this satellite's report to the primary, and takes the request and
   * the check it hands back. A request this node already finished is not
   * taken again, and one it is installing is kept. A cancelled one is let go
   * unless it is installing; the primary closes it once the next sync shows
   * it gone.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  async sync(ctx) {
    const client = getRemoteQueue(ctx);

    if (!client) {
      return;
    }

    // The request before the report: an install that finished between the
    // two reads then shows in the report's outcome, never as neither.
    const local = await getRequest(ctx.services, ctx.nodeId);
    const report = await getReport(ctx.services, ctx.nodeId);
    const rollout = this.#releaseReport(client);
    const reply = await client.syncUpdates({
      rollout,
      report,
      request: local
        ? { id: local.id, state: local.state, detail: local.detail ?? null }
        : null,
    });
    if (reply.rollout) {
      this.#progress = await runRelease(ctx, reply.rollout);
    } else {
      this.#progress = undefined;
    }
    const handed = reply.request;

    if (handed && handed.id !== report?.last?.requestId) {
      if (handed.cancelling) {
        await this.#letGo(ctx, handed.id);
      } else if (local?.id !== handed.id) {
        await saveRequest(ctx.services, { ...handed, nodeId: ctx.nodeId });
      }
    } else if (local && !this.#applying) {
      await dropRequest(ctx.services, ctx.nodeId);
    }

    if (reply.check) {
      await this.scan(ctx, true);
    }
  }

  /**
   * Drops a request the owner cancelled unless it already moved to running,
   * under the lock the work loop takes to move it there.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {string} id - The request
   * @returns {Promise<void>}
   */
  async #letGo(ctx, id) {
    await withNodeLock(ctx.nodeId, async () => {
      const current = await getRequest(ctx.services, ctx.nodeId);

      if (current?.id === id && current.state !== 'running') {
        await dropRequest(ctx.services, ctx.nodeId);
      }
    });
  }

  /**
   * Scans this node and saves the report, keeping the last apply outcome.
   *
   * @param {ModuleContext} ctx - The module context
   * @param {boolean} force - Look the latest versions up again
   * @returns {Promise<NodeReport>} The report
   */
  async #scanOnce(ctx, force) {
    const now = ctx.clock.now();
    const latest = await getLatestCache(ctx.services, ctx.nodeId);
    const providers = await ctx.services.settings.get('providers');
    const previous = await getReport(ctx.services, ctx.nodeId);
    const scan = {
      deps: this.#deps,
      providers: /** @type {Record<string, any>} */ (providers),
      home: ctx.paths.home,
      latest,
      now,
      force,
    };
    const inspected = await inspectNode(scan);
    const system = await inspectSystemUpdates(scan);
    const advisories = await scanAdvisories(ctx, {
      deps: this.#deps,
      items: inspected,
      now,
      force,
    });
    const lookups = Object.values(latest).map(entry => entry.at);
    /** @type {NodeReport} */
    const report = {
      nodeId: ctx.nodeId,
      checkedAt: now,
      latestCheckedAt: lookups.length ? Math.min(...lookups) : null,
      items: advisories.items,
      last: previous?.last ?? null,
      system,
      advisories: advisories.status,
    };

    await saveLatestCache(ctx.services, ctx.nodeId, latest);
    await saveReport(ctx.services, report);

    // A satellite's alerts are the primary's to raise, from its sync.
    if (!getRemoteQueue(ctx)) {
      await alertAdvisories(ctx, report);
    }

    return report;
  }

  /**
   * Runs a check another node asked for (the primary hands a satellite its
   * checks in the sync instead), then this node's pending update.
   *
   * @param {ModuleContext} ctx - The module context
   * @returns {Promise<void>}
   */
  async #work(ctx) {
    if (!getRemoteQueue(ctx)) {
      const asked = await takeCheck(ctx.services, ctx.nodeId);

      if (asked) {
        await this.scan(ctx, true);
      }
    }

    /**
     * Rescans this node after an install.
     *
     * @returns {Promise<NodeReport>} The report
     */
    const rescan = () => this.scan(ctx, false);

    this.#applying = true;

    try {
      await runPendingRequest(ctx, { deps: this.#deps, rescan });
    } finally {
      this.#applying = false;
    }
  }
}
