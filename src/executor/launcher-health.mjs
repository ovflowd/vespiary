/**
 * Whether the agent launcher still answers. A node asks it before it gets
 * ready, and not again while it is: the launcher can go away in between, or
 * after it answered and before the node was ready. A launch finds that out.
 */
import { requestAgent } from './isolation.mjs';

/** @import { AgentReply, AgentRequest, ExecutorRuntime } from './types.d.ts' */

/** A launch that got no answer from a launcher that gives none at all. */
export class LauncherAway extends Error {}

/**
 * Asks the launcher who it runs as, and stops leasing where it gives no
 * answer. The executor gets ready again by itself once the launcher is back.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {string} socket - The agent launcher's socket
 * @returns {Promise<boolean>} True when no job can start here
 */
const launcherAway = async ({ flags, log }, socket) => {
  try {
    await requestAgent(socket, { op: 'probe' });
    return false;
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    Object.assign(flags, { ready: false, notReady: message });
    log.warn(
      { err: error },
      'the agent launcher is away: no jobs are leased until it is back'
    );
    return true;
  }
};

/**
 * Asks the agent launcher to start a job's wrapper. A launch that got no
 * answer asks the launcher again: where it still gives none, the node cannot
 * start any job, which says nothing about this one. Where it answers, the
 * launch failed for a reason of its own.
 *
 * @param {ExecutorRuntime} runtime - The executor runtime
 * @param {AgentRequest} request - The launch
 * @param {(reply: AgentReply) => Promise<string | void>} beforeStart - What
 * comes before the start, as {@link requestAgent} takes it
 * @returns {Promise<AgentReply>} Who the launcher runs as, and the wrapper's
 * pid
 * @throws {LauncherAway} When the launcher is away
 */
export const askToLaunch = async (runtime, request, beforeStart) => {
  const socket = /** @type {string} */ (runtime.isolation?.socket);
  let answered = false;
  try {
    const reply = await requestAgent(socket, request, {
      /**
       * @param {AgentReply} agent - The waiting wrapper
       * @returns {Promise<string | void>}
       * The callback result before the child process starts.
       */
      beforeStart: agent => {
        answered = true;
        return beforeStart(agent);
      },
    });
    return reply;
  } catch (error) {
    if (answered) {
      throw error;
    }
    const away = await launcherAway(runtime, socket);
    if (!away) {
      throw error;
    }
    const { message } = /** @type {Error} */ (error);
    throw new LauncherAway(message, { cause: error });
  }
};
