import assert from 'node:assert/strict';
import { glob, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { launchWrapper } from '#executor/launcher.mjs';
import { readCliToken } from '#git/cli-login.mjs';
import { createTranscriber } from '#messaging/voice.mjs';
import { collectHostStats } from '#metrics/host.mjs';
import { createTmuxRunner } from '#orchestrator/tmux/client.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { planAgentInstall } from '#providers/install-plan.mjs';
import { runAgentInstall } from '#providers/installers.mjs';
import { canSupervise, runInstaller } from '#providers/login-install.mjs';
import { startPipeTerminal } from '#providers/login-terminal.mjs';
import { runToFile } from '#sources/stream.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { expectJson, startTestDaemon } from '#test/daemon.mjs';
import { waitUntil } from '#test/wait.mjs';

/** @import { LaunchRequest } from '#executor/types.d.ts' */
/** @import { VoiceSettings } from '#messaging/voice.mjs' */

const skip = process.platform === 'win32' && 'Windows has no umask';

const SRC = join(import.meta.dirname, '..');

/** The module and the libraries that start programs. */
const STARTER =
  / from '(?:node:child_process|systeminformation|@modelcontextprotocol\/sdk\/client\/stdio\.js)';\r?$/m;

/**
 * Files that start programs without `runCommand`, and what for. A start of the
 * daemon goes through `ownCommand`, the others are not its own.
 */
const STARTS = Object.freeze({
  'cli/commands/orchestrator-session.mjs': "a person's terminal",
  'cli/node-probe.mjs': 'on the machine that `nodes add --ssh` asks, not here',
  'cli/settings-edit.mjs': "a person's editor",
  'cluster/forward-ssh.mjs': 'own',
  'core/process-group.mjs': 'own',
  'core/process.mjs': 'own',
  'executor/git-jail/remote.mjs': 'own',
  'executor/group-leader.mjs': 'in a job',
  'executor/hook-relay.mjs': 'in a job',
  'executor/launcher.mjs': 'the wrapper of a job',
  'executor/pool/index.mjs': 'reads the memory, starts nothing',
  'executor/supervisor.mjs': 'in a job',
  'git/sign-client.mjs': 'in a job',
  'mcp/job-bridge.mjs': 'in a job',
  'metrics/graphics-probe.mjs': 'started with runCommand',
  'metrics/host.mjs': 'the GPU probe with runCommand, the others only read',
  'orchestrator/headless.mjs': 'own',
  'orchestrator/launch.mjs': 'has a umask of its own',
  'providers/acp/bridge.mjs': 'in a job, or in the turn of a live check',
  'providers/login-install.mjs': 'own',
  'providers/login-terminal.mjs': 'own',
  'security/signer.mjs': 'in a job, or the signer',
  'sources/stream.mjs': 'own',
  'updates/container.mjs': 'the daemon itself',
  'updates/package-release.mjs': 'the update helper',
  'updates/system-helper-release.mjs': 'the update helper',
});

/** Stand-ins that say which umask they got, each where its caller looks. */
const PROGRAMS = Object.freeze({
  opencode: 'mkdir -p "$HOME/.config/opencode" && echo 1.2.3',
  gh: 'echo "umask-$(umask)"',
  npm: 'while [ "$1" != --prefix ]; do shift; done; mkdir -p "$2/bin"; cd "$2/bin"; printf "#!/bin/sh\\necho 9.9.9\\n" >codex; chmod +x codex',
  tmux: 'umask',
  whisper: 'while [ "$1" != -of ]; do shift; done; umask >"$2.txt"',
  clinfo: 'mkdir -p "$HOME/.cache/opencl"',
});

describe('a daemon with an agent user', { skip }, () => {
  /** @type {Awaited<ReturnType<typeof startTestDaemon>>} */
  let daemon;
  let umask = 0;
  /** @type {Record<string, string>} */
  const env = { VESPIARY_AGENT_USER: 'agent' };

  before(async () => {
    umask = process.umask(0o007);
    daemon = await startTestDaemon({
      env,
      modules: [createProvidersModule({ env })],
    });
    const bin = join(daemon.home, 'tools');
    await mkdir(bin);
    for (const [name, script] of Object.entries(PROGRAMS)) {
      await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, {
        mode: 0o755,
      });
    }
    env.HOME = daemon.home;
    env.PATH = `${bin}:${SYSTEM_PATH}`;
  });

  after(async () => {
    process.umask(umask);
    await daemon?.stop();
  });

  it('looks for a CLI without leaving the group write access to what that makes', async () => {
    const response = await daemon.adminFetch(
      '/api/v1/providers/opencode?refresh=true'
    );
    const found = await expectJson(response, 200);
    assert.equal(found.detected.version, '1.2.3');
    for (const name of ['.config', '.config/opencode']) {
      const { mode } = await stat(join(daemon.home, name));
      assert.equal((mode & 0o777).toString(8), '750', name);
    }
  });

  it('installs CLIs that jobs can run and not change', async () => {
    const prefix = join(daemon.home, '.local');
    const steps = planAgentInstall([{ name: 'codex', version: 'latest' }], {
      method: 'npm',
      prefix,
      env,
    });
    const [installed] = await runAgentInstall(steps, { env });
    assert.equal(installed?.version, '9.9.9', installed?.error);
    for (const name of ['bin', 'bin/codex']) {
      const { mode } = await stat(join(prefix, name));
      assert.equal((mode & 0o777).toString(8), '750', name);
    }
  });

  it('gives every other kind of start the same umask', async t => {
    /** @type {Record<string, string>} */
    const seen = {};
    seen.gh = await readCliToken({
      cli: 'gh',
      host: 'github.com',
      dir: daemon.home,
      env,
    });
    seen.tmux = await createTmuxRunner({ env })(['new-session']);

    const terminal = await startPipeTerminal({
      name: 'sign-in',
      command: 'tmux',
      args: [],
      env,
      cwd: daemon.home,
      tty: false,
    });
    await waitUntil(async () => {
      const exit = await terminal.exit();
      return exit !== null;
    });
    seen.terminal = await terminal.read();

    const audio = join(daemon.home, 'note.wav');
    await writeFile(audio, '');
    const whisperCpp = {
      binary: join(daemon.home, 'tools/whisper'),
      model: 'any',
    };
    const voice = createTranscriber({
      settings: async () =>
        /** @type {VoiceSettings} */ ({
          transcriber: 'whisperCpp',
          whisperCpp,
        }),
      resolveSecret: async () => null,
    });
    const heard = await voice.transcribe(audio, 'audio/wav');
    seen.voice = String(heard);

    const outFile = join(daemon.home, 'streamed');
    await runToFile('tmux', [], { env, timeoutMs: 10_000, outFile });
    seen.stream = await readFile(outFile, 'utf8');

    const supported = await canSupervise();
    if (supported) {
      const plan = { command: '/bin/sh', args: ['-c', 'umask >"$HOME/by"'] };
      const { signal } = new AbortController();
      const outcome = await runInstaller(plan, env, signal);
      assert.equal(outcome, 'success');
      seen.installer = await readFile(join(daemon.home, 'by'), 'utf8');
    } else {
      t.diagnostic('no installs from the dashboard on this system');
    }

    assert.deepEqual(
      Object.fromEntries(
        Object.entries(seen).map(([name, text]) => [name, text.trim()])
      ),
      {
        gh: 'umask-0027',
        tmux: '0027',
        terminal: '0027',
        voice: '0027',
        stream: '0027',
        ...(supported && { installer: '0027' }),
      }
    );
  });

  it('gives it to programs of the metrics library that write in the home', async t => {
    if (process.platform !== 'linux') {
      t.skip('clinfo runs on Linux only');
      return;
    }
    const { HOME, PATH } = process.env;
    t.after(() => Object.assign(process.env, { HOME, PATH }));
    Object.assign(process.env, { HOME: env.HOME, PATH: env.PATH });
    const { gpus } = await collectHostStats();
    assert.ok(Array.isArray(gpus));
    for (const name of ['.cache', '.cache/opencl']) {
      const { mode } = await stat(join(daemon.home, name));
      assert.equal((mode & 0o777).toString(8), '750', name);
    }
  });

  it('goes on sharing what jobs have to change', async () => {
    const job = join(daemon.home, 'jobs/one');
    await mkdir(job, { recursive: true });
    const { mode } = await stat(job);
    assert.equal((mode & 0o777).toString(8), '770');

    const logFile = join(daemon.home, 'wrapper.log');
    await launchWrapper(
      /** @type {LaunchRequest} */ ({
        launcher: 'detached',
        jobId: 'j_one',
        argv: ['/bin/sh', '-c', 'umask'],
        cwd: job,
        env,
        logFile,
      })
    );
    await waitUntil(async () => {
      const text = await readFile(logFile, 'utf8');
      return text === '0007\n';
    });
  });
});

it('starts programs in known places only', async () => {
  /** @type {Record<string, string>} */
  const found = {};
  for await (const path of glob('**/*.mjs', {
    cwd: SRC,
    exclude: name => name === '__tests__',
  })) {
    const text = await readFile(join(SRC, path), 'utf8');
    if (STARTER.test(text)) {
      const own = /\b(?:ownCommand|withoutGroupWrite)\(/.test(text);
      const file = path.replaceAll('\\', '/');
      found[file] = own ? 'own' : (STARTS[/** @type {never} */ (file)] ?? '');
    }
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(found).toSorted()),
    STARTS,
    'start programs of the daemon with runCommand or ownCommand (src/core), or name here whose they are'
  );
});
