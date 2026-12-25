import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { writeFileAtomic } from '#core/fs.mjs';
import { scrubText } from '#core/scrub.mjs';
import { cutStart, cutText } from '#core/text.mjs';

import { resumeArgs } from './completion-gate.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit} from './types.d.ts' */

const TAIL_LIMIT = 48 * 1024;
/** The kept output can start inside a secret, and half of one is not recognized. */
const CUT_MARGIN = 16 * 1024;
const ERROR_MAX = 1800;
const FEEDBACK_MAX = 6000;
const COMMAND_MAX = 250;
const NAME_MAX = 500;

/** How Node.js, Playwright, Jest, Vitest, TAP, pytest and Go name a failed
 * test. Not the output that Jest shows, the sum of ESLint, and tests that TAP
 * expects to fail. */
const FAILED_TEST =
  /^[ \t]*(?!● Console$|✖ \d+ problems? \(|not ok .*# (?:TODO|SKIP)\b)(?:test at|[✖✗✘×●]|not ok|(?:--- )?FAIL(?:ED)?:?) +\S.*/gmu;

/** Says which tests failed and how the output ended. Everything is masked
 * before it is cut. The names are masked one by one, because a word like
 * `token:` hides all that follows it. They leave out what pytest adds to a
 * name: the values that it compared.
 * @param {WrapperRun} run - Launch
 * @param {string} command - The command and how it ended
 * @param {string} tail - Bounded end of its output
 * @returns {{error:string,feedback:string}} For the job, and at length for its agent */
function describeCheck(run, command, tail) {
  /** @param {string} text - From the check */
  const clean = text =>
    scrubText(run.mask.mask(text), Infinity, run.env.VESPIARY_TOKEN);
  const plain = stripVTControlCharacters(run.mask.mask(tail)).trimEnd();
  // Node.js repeats all failed tests at the end.
  const listed =
    plain
      .split(/^✖ failing tests:$/m)
      .slice(1)
      .join('\n') || plain;
  const names = (listed.match(FAILED_TEST) ?? [])
    .map(name => name.trim().replace(/^(FAILED .*?) - .*/, '$1'))
    .filter(name => name.length <= NAME_MAX);
  const failed = [...new Set(names.map(clean))].join('\n');
  const head = cutText(clean(command), COMMAND_MAX);
  const output = clean(plain).slice(
    tail.length === TAIL_LIMIT ? CUT_MARGIN : 0
  );

  /** @param {number} max - Longest report */
  const report = max => {
    const parts = [head];
    if (failed) {
      parts.push('Failed tests:', cutText(failed, max / 2));
    }
    if (output) {
      parts.push('End of the output:');
      parts.push(cutStart(output, max - parts.join('\n').length - 1));
    }
    return parts.join('\n');
  };
  return { error: report(ERROR_MAX), feedback: report(FEEDBACK_MAX) };
}

/** Run commands with the same environment boundary as setup.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector */
async function checkGate(run, supervisor, io) {
  const gate = run.spec.gate;
  if (!gate) {
    return null;
  }
  const env = {
    ...Object.fromEntries(
      Object.entries(run.env).filter(([key]) => gate.env.includes(key))
    ),
    ...gitConfigEnv(workspaceConfig(gate.root)),
  };
  const timer = setTimeout(
    () => supervisor.stop('timeout'),
    run.spec.timeoutMs
  );
  try {
    for (const [command, ...args] of gate.commands) {
      let tail = '';
      const label = JSON.stringify([command, ...args]);
      io.output.write(`[vespiary] gate ${label}\n`);
      const result = await supervisor.run(
        command,
        args,
        {
          cwd: run.spec.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        child => {
          for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', (/** @type {Buffer} */ chunk) => {
              tail = (tail + chunk.toString()).slice(-TAIL_LIMIT);
              io.output.write(chunk);
            });
          }
        }
      );
      if (result.code !== 0 || supervisor.reason !== 'exit') {
        return describeCheck(
          run,
          `${label} (${result.spawnError ?? result.code ?? result.signal ?? supervisor.reason})`,
          tail
        );
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Retry failed checks through the original provider session.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector
 * @param {(launch: WrapperRun, controls: Supervisor, streams: AgentIo) => Promise<ChildExit>} runAgent - Provider runner */
export async function finishGate(run, supervisor, io, runAgent) {
  let exit = await runAgent(run, supervisor, io);
  for (
    let attempt = 0;
    exit.code === 0 &&
    !exit.configurationError &&
    !io.collector.result().isError &&
    supervisor.reason === 'exit';
    attempt++
  ) {
    const failure = await checkGate(run, supervisor, io);
    if (!failure) {
      return { exit, setupError: null };
    }
    const setupError = `blocked: gate failing\n${failure.error}`;
    const args = resumeArgs(
      run.spec.gate?.resumeArgs ?? [],
      io.collector.result().sessionId
    );
    if (attempt === 2 || !args || supervisor.reason !== 'exit') {
      return { exit: { ...exit, code: 1 }, setupError };
    }
    const prompt = join(run.files.scratch, 'gate-feedback');
    await writeFileAtomic(
      prompt,
      `blocked: gate failing\n${failure.feedback}\nFix the underlying problem and finish the original task. Preserve its required final report.\n`,
      { mode: run.mode }
    );
    await using stdin = await open(prompt, 'r');
    await rm(run.files.result, { force: true });
    io.collector.resetTurn();
    exit = await runAgent({ ...run, spec: { ...run.spec, args } }, supervisor, {
      ...io,
      stdin,
    });
  }
  return { exit, setupError: null };
}
