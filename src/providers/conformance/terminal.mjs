import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { runCommand } from '#core/process.mjs';
import { LAUNCHER_PATH } from '#orchestrator/launch.mjs';
import { createTmux } from '#orchestrator/tmux.mjs';

import { check, prepare, remaining } from './launch.mjs';

/** @import {Trial} from './types.d.ts' */
/** @import {Invocation} from '../types.d.ts' */

/**
 * Use an absolute private socket, even when the daemon itself runs in tmux.
 * @param {Trial} trial - Private trial
 * @param {Invocation} run - Agent invocation
 * @param {()=>boolean} done - Live tools received
 */
async function pane(trial, run, done) {
  const { opts, live } = trial;
  const socket = join(opts.filesDir, run.env.CONTINUE ? 'resume' : 'tmux');
  const envFile = join(opts.filesDir, 'env.json');
  await writeFile(envFile, JSON.stringify(run.env), {
    mode: 0o600,
    flag: 'wx',
  });
  const tmux = privateTmux(trial, socket);
  try {
    await tmux.newSession({
      cwd: opts.cwd,
      argv: [
        process.execPath,
        LAUNCHER_PATH,
        envFile,
        run.command,
        ...run.args,
      ],
    });
    if (!live) {
      await tmux.sendLine('nudge');
    }
    while (!done()) {
      remaining(trial);
      const state = await tmux.paneState();
      if (!live) {
        const screen = await tmux.capture();
        if (screen.includes('received')) {
          return;
        }
      }
      check(
        state && !state.dead,
        'Check interactive launch and session continue arguments'
      );
      await delay(live ? 250 : 30);
    }
  } finally {
    await tmux.killSession();
  }
}

/**
 * @param {Trial} trial - Isolated session
 * @param {string} prompt - Initial wake
 * @param {()=>boolean} done - Successful live calls
 */
export async function interactive(trial, prompt, done) {
  const { opts, adapter, live } = trial;
  const tmux = await runCommand('tmux', ['-V'], { timeoutMs: 3000 });
  check(!live || tmux.code === 0, 'Install tmux or select headless mode');
  for (const resume of live ? [false] : [false, true]) {
    const invocation = adapter.buildInteractive({
      ...opts,
      initialPrompt: prompt,
      resume,
    });
    const run = await prepare(trial, invocation);
    if (resume) {
      run.env.CONTINUE = 'yes';
    }
    if (tmux.code === 0) {
      await pane(trial, run, done);
      continue;
    }
    const result = await runCommand(run.command, run.args, {
      cwd: opts.cwd,
      env: run.env,
      input: 'nudge',
      timeoutMs: remaining(trial),
    });
    check(
      result.stdout === 'received' && result.code === 0,
      'Check interactive wake, nudge and continue flags'
    );
  }
}

/** @param {Trial} trial - Private trial
 * @param {string} socket - Scratch socket */
function privateTmux(trial, socket) {
  const { opts } = trial;
  return createTmux({
    session: `conform-${trial.adapter.id}`,
    /** @param args - tmux arguments
     * @param input - Paste buffer */
    async run(args, input) {
      const result = await runCommand(
        'tmux',
        ['-f', '/dev/null', '-S', socket, ...args],
        {
          env: {
            PATH: process.env.PATH ?? '',
            HOME: opts.filesDir,
            TERM: 'xterm-256color',
            LANG: 'C.UTF-8',
          },
          input,
          timeoutMs: 5000,
        }
      );
      check(
        result.code === 0,
        'Check tmux installation and private socket access'
      );
      return result.stdout;
    },
  });
}
