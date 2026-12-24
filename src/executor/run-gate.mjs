import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { readTail, writeFileAtomic } from '#core/fs.mjs';
import { maskPrivateKeys, scrubText } from '#core/scrub.mjs';

import { checkEnvironment } from './check-environment.mjs';
import { resumeArgs } from './completion-gate.mjs';
import { runGitHooks } from './git-hooks.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit} from './types.d.ts' */

/** How much of a failing command's output is read, to find the first line of a
 * private key. */
const READ_LIMIT = 16000;

/** How much of it is masked and used. Masking hides everything after a word
 * like "basic", so using more would hide more failures. */
const TAIL_LIMIT = 2000;

/** The end of an output says what failed, so a long one loses its start.
 * @param {WrapperRun} run - Launch
 * @param {string} what - Failed command and how it ended
 * @param {string} output - What it printed */
const describe = ({ env, mask }, what, output) => {
  const text = maskPrivateKeys(mask.mask(output));
  let said = scrubText(text.slice(-TAIL_LIMIT), Infinity, env.VESPIARY_TOKEN);
  if (text.length > TAIL_LIMIT) {
    // The first line lost its start, which may have been the only sign that
    // the rest of it is a secret.
    said = said.replace(/^.*\s*/, '');
  }
  return `${scrubText(mask.mask(what), 500, env.VESPIARY_TOKEN)}\n${said.slice(-1300)}`;
};

/** Run commands with the same environment boundary as setup.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector */
async function checkGate(run, supervisor, io) {
  const gate = run.spec.gate;
  if (!gate) {
    return null;
  }
  const env = checkEnvironment(run, gate.env, gate.root);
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
          privateFiles: !run.spec.shared,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
        child => {
          for (const stream of [child.stdout, child.stderr]) {
            stream?.on('data', (/** @type {Buffer} */ chunk) => {
              tail = (tail + chunk.toString()).slice(-READ_LIMIT);
              io.output.write(chunk);
            });
          }
        }
      );
      if (result.code !== 0 || supervisor.reason !== 'exit') {
        const how =
          result.spawnError ??
          result.code ??
          result.signal ??
          supervisor.reason;
        return describe(run, `${label} (${how})`, tail);
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Run the push hooks, which print to the job's stderr.
 * @param {WrapperRun} run - Launch
 * @param {Supervisor} supervisor - Child controls
 * @param {AgentIo} io - Streams and collector */
async function checkHooks(run, supervisor, io) {
  const failure = await runGitHooks(run.spec, supervisor, io.stderr, run.env);
  if (!failure) {
    return null;
  }
  const { text } = await readTail(run.files.stderr, 0, {
    maxBytes: READ_LIMIT,
  });
  // A hook that redirects to /dev/stderr empties the file, so its earlier size
  // does not tell where the output starts. The line with the command does, and
  // if it is gone, all that is left is output.
  const output = text.split(/\[pre-push\] \[".*\n/).at(-1) ?? '';
  return describe(run, failure, output);
}

/** Retry failed checks and push hooks through the original provider session.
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
    let failure = await checkGate(run, supervisor, io);
    if (!failure) {
      failure = await checkHooks(run, supervisor, io);
    }
    if (!failure) {
      return { exit, setupError: null };
    }
    // The stop ended the command, so its result says nothing about the work.
    const reason = /** @type {Supervisor['reason']} */ (supervisor.reason);
    if (reason === 'cancelled') {
      return { exit: { ...exit, code: 1 }, setupError: null };
    }
    const setupError = `blocked: gate failing\n${failure}`;
    const args = resumeArgs(
      run.spec.gate?.resumeArgs ?? [],
      io.collector.result().sessionId
    );
    if (attempt === 2 || !args || supervisor.reason !== 'exit') {
      return {
        exit: { ...exit, code: 1 },
        setupError,
        gateFailureSummary: failure.summary,
      };
    }
    const prompt = join(run.files.scratch, 'gate-feedback');
    await writeFileAtomic(
      prompt,
      `${setupError}\nThis output is shortened and masked. If it does not show the problem, run the command yourself. Fix the underlying problem and finish the original task. Preserve its required final report.\n`,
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
