import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '#core/fs.mjs';
import { scrubText } from '#core/scrub.mjs';

import { resumeArgs } from './completion-gate.mjs';
import { gitConfigEnv, workspaceConfig } from './git.mjs';

/** @import {WrapperRun,Supervisor,AgentIo,ChildExit} from './types.d.ts' */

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
              tail = (tail + chunk.toString()).slice(-16000);
              io.output.write(chunk);
            });
          }
        }
      );
      if (result.code !== 0 || supervisor.reason !== 'exit') {
        return scrubText(
          run.mask.mask(
            `${label} (${result.spawnError ?? result.code ?? result.signal ?? supervisor.reason})\n${tail}`
          ),
          1800,
          run.env.VESPIARY_TOKEN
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
    const setupError = `blocked: gate failing\n${failure}`;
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
      `${setupError}\nFix the underlying problem and finish the original task. Preserve its required final report.\n`,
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
