import { join } from 'node:path';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { cliMissing, missingCliMessage } from '#core/cli-missing.mjs';
import { every } from '#core/schedule.mjs';
import { scrubText } from '#core/scrub.mjs';
import { FALLBACK_MAX } from '#providers/acp/constants.mjs';
import { codexUsageReader } from '#providers/codex/live-usage.mjs';
import { newestWindows } from '#providers/usage-windows.mjs';
import { mainModel, usageSince } from '#providers/usage.mjs';
import { usageEntry } from '#providers/utils.mjs';

import {
  LIVE_USAGE_FILE,
  LIVE_USAGE_MS,
  STATUS_ERROR_MAX,
} from './constants.mjs';
import { createOutputCollector } from './output-collector.mjs';

/** @import { ChildrenEnd, CollectedOutput, JobStatus, OutputCollector, WrapperRun } from './types.d.ts' */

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
      output.windows = newestWindows(output.windows, logged.windows);
    }
    if (logged?.usage) {
      if (output.usage.length === 0) {
        output.usage = [logged.usage];
        output.sessionTotal = true;
        for (const entry of run.beforeFallback ?? []) {
          entry.model ??= logged.usage.model;
        }
      } else {
        for (const entry of output.usage) {
          entry.model ??= logged.usage.model;
        }
      }
    }
    return output;
  };

  /** Save a changed report for the daemon to pick up on its next tick. */
  const publish = async () => {
    const output = await snapshot();
    const { windows } = output;
    const usage = gateUsage(run, output);
    const current = JSON.stringify({ usage, windows });
    if ((usage.length || windows.length) && current !== previous) {
      await writeJsonAtomic(
        join(files.dir, LIVE_USAGE_FILE),
        run.mask.maskRecord({ attempt: run.spec.attempt, usage, windows }),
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
  return { ended, output: run.mask.maskRecord(output) };
};

/** Claude selections that name a release or family other than Haiku. */
const NOT_HAIKU = /^(?:claude-)?(?:sonnet|opus|fable)(?![a-z])/;

/** Claude also reports the small model that serves its own helpers. It can
 * only be set aside where the job names another model, which wrote the answer.
 * @param {WrapperRun['spec']} spec - Launch
 * @param {CollectedOutput['usage']} usage - Usage by model
 * @returns {string|null} The only model that can have written the answer */
const authorModel = ({ parser, model }, usage) => {
  const authors =
    parser === 'claude' && NOT_HAIKU.test(model ?? '')
      ? usage.filter(entry => !entry.model?.includes('haiku'))
      : usage;
  return authors.length === 1 ? mainModel(authors) : null;
};

/** @param {CollectedOutput['usage']} usage - Usage by model
 * @returns {string[]|undefined} Every model of the run, if all are named */
const usedModels = usage => {
  const names = usage.flatMap(entry => entry.model ?? []);
  return names.length === usage.length ? names : undefined;
};

/** Another model may have edited the work, in this wrapper or an earlier one.
 * Then usage of this run cannot name every writer.
 * @param {WrapperRun} run - Launch
 * @param {CollectedOutput['usage']} usage - Usage by model
 * @returns {Pick<JobStatus, 'reportedModel'|'reportedModels'>} Known writers */
const reportedWriters = ({ spec, fixUsage }, usage) =>
  fixUsage || spec.gate?.firstFix?.spent
    ? { reportedModel: null }
    : {
        reportedModel: authorModel(spec, usage),
        reportedModels: usedModels(usage),
      };

/**
 * The status the daemon reads: how the agent ended, why, and what it produced.
 *
 * @param {WrapperRun} run - The launch
 * @param {ChildrenEnd} ended - How the children ended
 * @param {CollectedOutput} output - What the agent's output held
 * @returns {Omit<JobStatus, 'resultText' | 'startedAt' | 'finishedAt'>} The
 * status, without result text and times
 */
export const describeExit = (
  run,
  { exit, setupError, gateFailureSummary, reason },
  output
) => {
  const setupFailed =
    setupError !== null &&
    (reason === 'exit' || setupError.startsWith('blocked: gate failing'));
  /** @type {JobStatus['reason']} */
  let finalReason = reason;
  let error = output.lastError;
  if (setupFailed) {
    finalReason = 'setup-error';
    error = setupError;
  } else if (exit.configurationError) {
    finalReason = 'provider-config';
    error = exit.configurationError;
  } else if (cliMissing(exit, run.spec.command, run.env, run.spec.cwd)) {
    finalReason = 'spawn-error';
    error = missingCliMessage(run.adapter?.label ?? run.spec.command);
  } else if (exit.spawnError) {
    finalReason = 'spawn-error';
    error = `could not start ${run.spec.command}: ${exit.spawnError}`;
  }

  return {
    attempt: run.spec.attempt,
    exitCode: exit.code,
    gateFailureSummary,
    signal: exit.signal,
    reason: finalReason,
    // The daemon keeps no more of it, and reads no status of any length.
    error: error
      ? scrubText(
          run.mask.mask(error),
          STATUS_ERROR_MAX,
          run.env.VESPIARY_TOKEN
        )
      : null,
    isError: output.isError || Boolean(exit.configurationError),
    sessionId: output.sessionId,
    ...(output.adapterFallback && {
      adapterFallback: scrubText(
        output.adapterFallback,
        FALLBACK_MAX,
        run.env.VESPIARY_TOKEN
      ),
    }),
    ...reportedWriters(run, output.usage),
    usage: gateUsage(run, output).map(entry => ({
      ...entry,
      model: entry.model ?? run.spec.model,
    })),
  };
};

/** Keep the previous report only if the new gate ran without a repair turn.
 * @param {WrapperRun} run - Current wrapper
 * @param {ChildrenEnd} ended - Child exits
 * @param {CollectedOutput} output - Agent report
 * @param {ReturnType<typeof describeExit>} outcome - Status to sign
 */
export function recordGate(run, ended, output, outcome) {
  if (run.spec.gate?.recheck) {
    outcome.rechecked = true;
    outcome.sessionId = run.spec.gate.recheck;
  }
  // A gate of push hooks alone has no checks to report.
  if (run.spec.gate?.commands.length) {
    outcome.gatePassed =
      ended.exit.code === 0 &&
      ended.reason === 'exit' &&
      !ended.setupError &&
      !ended.exit.configurationError &&
      !output.isError;
  }
}

/** Keep the original turn separate from the cost of the fallback, even
 * when the CLI reports a running session total.
 * @param {WrapperRun} run - Current wrapper
 * @param {CollectedOutput} output - Last author snapshot
 * @returns {JobStatus['usage']} Rows for this attempt */
function gateUsage(run, { usage, sessionTotal }) {
  const {
    beforeFallback,
    fixUsage = run.liveFix?.() ?? [],
    fallbackMs = 0,
  } = run;
  const target = run.spec.gate?.firstFix?.target;
  if (!beforeFallback || !target) {
    return [...usage, ...fixUsage];
  }
  const extra =
    sessionTotal || run.adapter?.sessionUsage
      ? usageSince(beforeFallback, usage)
      : usage;
  if (!extra.length) {
    extra.push(usageEntry({ model: run.spec.model }));
  }
  return [
    ...beforeFallback,
    ...fixUsage,
    ...extra.map((entry, i) => ({
      ...entry,
      fix: { target, ms: i ? 0 : fallbackMs },
    })),
  ];
}
