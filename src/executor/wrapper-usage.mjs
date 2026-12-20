import { join } from 'node:path';

import { writeJsonAtomic } from '#core/fs.mjs';
import { every } from '#core/schedule.mjs';
import { codexUsageReader } from '#providers/codex/live-usage.mjs';

import { LIVE_USAGE_FILE, LIVE_USAGE_MS } from './constants.mjs';
import { createOutputCollector } from './output-collector.mjs';

/** @import { ChildrenEnd, CollectedOutput, OutputCollector, WrapperRun } from './types.d.ts' */

/**
 * Publish usage from the wrapper, which can read the agent's login home even
 * when the daemon cannot. Failure to publish must never stop the agent.
 *
 * @param {WrapperRun} run - The launch
 * @param {(run: WrapperRun, collector: OutputCollector) => Promise<ChildrenEnd>} runChildren - Run the setup and agent
 * @returns {Promise<{ended: ChildrenEnd, output: CollectedOutput}>} Final status and usage
 */
export const collectJobOutput = async (run, runChildren) => {
  const { files, mode } = run;
  const collector = createOutputCollector(run.parseOutputLine);
  const readUsage =
    run.spec.parser === 'codex' ? codexUsageReader(run.env) : null;
  let previous = '';

  /**
   * Prefer the stream's completed turn over its cumulative log counterpart.
   *
   * @param {boolean} [final] - Drain any unread rollout events at exit
   * @returns {Promise<CollectedOutput>} The current output
   */
  const snapshot = async (final = false) => {
    const output = collector.result();
    const logged = await readUsage?.(output.sessionId, final).catch(() => null);
    if (logged) {
      if (output.usage.length === 0) {
        output.usage = [logged];
      } else {
        for (const entry of output.usage) {
          entry.model ??= logged.model;
        }
      }
    }
    return output;
  };

  /** Save a changed report for the daemon to pick up on its next tick. */
  const publish = async () => {
    const { usage } = await snapshot();
    const current = JSON.stringify(usage);
    if (usage.length && current !== previous) {
      await writeJsonAtomic(
        join(files.dir, LIVE_USAGE_FILE),
        { attempt: run.spec.attempt, usage },
        { mode }
      );
      previous = current;
    }
  };

  let pending = Promise.resolve();
  const timer = every(
    LIVE_USAGE_MS,
    () => {
      pending = publish();
      return pending;
    },
    () => {}
  );
  let ended;
  try {
    ended = await runChildren(run, collector);
  } finally {
    clearInterval(timer);
    await pending.catch(() => {});
  }
  const output = await snapshot(true);
  return { ended, output };
};
