import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { METADATA_DENY } from '#core/constants.mjs';
import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { planRunnerInstall } from '#runners/claude/install.mjs';
import { installManifest, installOptions } from '#runners/install-options.mjs';
import { manifestSchema } from '#runners/manifest.mjs';
import { startFakeGithub } from '#test/fake-github.mjs';
import { runRootScript, statAnswers } from '#test/root-script.mjs';
import { swapFolders } from '#test/swapped-folders.mjs';

import { createGithubClient } from '../client.mjs';
import { renderCiEnv } from '../environment.mjs';
import { createGithubHost, RUNNERS_CGROUP, sliceCgroupPath } from '../host.mjs';
import {
  githubInstallOptions,
  githubManifest,
  planGithubInstall,
} from '../install.mjs';
import { renderJobHook } from '../job-hook.mjs';
import { eventsDir, jobFromEvent, parseEvent, takeEvents } from '../jobs.mjs';
import { parseScope } from '../options.mjs';
import { cachedVersion, ensureRunner } from '../release.mjs';
import {
  renderSlotCleanup,
  renderSlotCredential,
  renderSlotPrepare,
  renderSlotRun,
} from '../slot-scripts.mjs';
import {
  renderCiPolkitRule,
  renderCiSlotDropIn,
  renderCiUnit,
} from '../units.mjs';

/** @import { RootScriptOptions } from '#test/types.d.ts' */

/**
 * A GitHub install for tests.
 *
 * @param {Record<string, unknown>} [given] - Options
 * @returns {any} The manifest
 */
const manifestOf = (given = {}) =>
  githubManifest(
    githubInstallOptions({ maxSlots: 2, arch: 'x64', ...given }, null),
    null
  );

describe('GitHub runner units', () => {
  it('ships a deploy/systemd copy equal to what it renders', async () => {
    const shipped = await readFile(
      new URL(
        '../../../../deploy/systemd/vespiary-ci@.service',
        import.meta.url
      ),
      'utf8'
    );
    assert.equal(shipped, renderCiUnit(manifestOf({ maxSlots: 1 })));
  });

  it('hands the runner its JIT config through root, never argv, an environment file or a daemon-written credential source, and blocks metadata', () => {
    const unit = renderCiUnit(manifestOf());
    const start = /^ExecStart=(.*)$/m.exec(unit)?.[1] ?? '';
    const pre = [...unit.matchAll(/^ExecStartPre=(.*)$/gm)].map(
      match => match[1]
    );

    // systemd reads a LoadCredential source as root, following links: a
    // daemon could point it anywhere.
    assert.doesNotMatch(unit, /^LoadCredential=/m);
    // systemd reads an EnvironmentFile again for every command: once the
    // file is gone, ExecStopPost (the cleanup) would not spawn.
    assert.doesNotMatch(unit, /^EnvironmentFile=/m);
    assert.deepEqual(pre, [
      '+/var/lib/vespiary-runners/ci/bin/slot-credential %i',
      '/var/lib/vespiary-runners/ci/bin/slot-prepare %i',
      // A persistent registration token is gone before any job runs.
      '+/bin/rm -f -- /run/vespiary-ci/%i.register',
    ]);
    assert.match(
      unit,
      /^Environment=VESPIARY_CI_REGISTER=\/run\/vespiary-ci\/%i\.register$/m
    );
    assert.match(
      unit,
      /^Environment=VESPIARY_CI_START=\/run\/vespiary-ci\/%i\.start$/m
    );
    // Above the cleanup's own five-minute Docker prune.
    assert.match(unit, /^TimeoutStopSec=10min$/m);
    assert.doesNotMatch(start, /jitconfig|JITCONFIG/i);
    assert.equal(start, '/var/lib/vespiary-runners/ci/bin/slot-run %i');
    assert.ok(unit.includes(`\n${METADATA_DENY}\n`));
    assert.match(unit, /^Restart=no$/m);
    assert.match(unit, /^User=vespiary-ci-%i$/m);
    assert.match(unit, /^ExecStopPost=\+.*slot-cleanup %i$/m);
    assert.match(unit, /^InaccessiblePaths=.*\/var\/lib\/vespiary /m);
  });

  it('gives rootless Docker per slot uid, and none without it', () => {
    const rootless = manifestOf({ docker: 'rootless' });
    const slot = rootless.github.slots[1];
    assert.match(
      renderCiSlotDropIn(rootless, slot),
      /DOCKER_HOST=unix:\/\/\/run\/user\/62002\/docker\.sock/
    );
    assert.doesNotMatch(renderCiSlotDropIn(manifestOf(), slot), /DOCKER_HOST/);
  });

  it('lets the daemon drive only its own CI units', () => {
    const rule = renderCiPolkitRule(manifestOf(), 'vespiary');
    assert.match(rule, /vespiary-ci@\(1\|2\)\\\.service/);
    assert.match(rule, /subject\.user !== "vespiary"/);
    assert.doesNotMatch(rule, /"restart"/);
    assert.match(
      rule,
      /\/\^user-\(62001\|62002\)\\\.slice\$\/\.test\(unit\) && verb === "set-property"/
    );
  });

  it('writes scripts that parse as bash', () => {
    const manifest = manifestOf();
    for (const script of [
      renderSlotCredential(manifest, 'vespiary'),
      renderSlotPrepare(manifest),
      renderSlotRun(manifest),
      renderSlotCleanup(manifest),
      renderSlotCleanup(manifestOf({ docker: 'rootless' })),
      renderJobHook(manifest, 'started'),
      renderJobHook(manifest, 'completed'),
    ]) {
      const result = spawnSync('bash', ['-n'], { input: script });
      assert.equal(result.status, 0, String(result.stderr));
    }
  });

  // What it does in the slot's own directories: runners/__tests__/slot-dirs.
  it('cleans everything of the slot user and records failures', () => {
    const cleanup = renderSlotCleanup(manifestOf());
    assert.match(cleanup, /docker system prune --all --force --volumes/);
    assert.match(cleanup, /mark failed/);
    assert.match(cleanup, /crontab -r -u/);
    assert.match(cleanup, /find "\$ci\/events\/\$n" -xdev -mindepth 1 -delete/);
    assert.doesNotMatch(cleanup, /systemctl start/);
  });

  it("starts the user manager again after a rootless slot's cleanup, so the next job has a dockerd", () => {
    const cleanup = renderSlotCleanup(manifestOf({ docker: 'rootless' }));
    const stop = cleanup.indexOf('systemctl stop "user@$uid.service"');
    const home = cleanup.indexOf('fill_home "$ci/skel" "$home"');
    const start = cleanup.indexOf(
      'systemctl start "user@$uid.service" >/dev/null 2>&1 || failed+=(user-manager)'
    );
    assert.ok(stop > 0 && home > stop && start > home);
  });

  it("takes the daemon's start file as root only when it is a plain 0600 file of the daemon's, never through a link", async () => {
    const root = await mkdtemp(join(tmpdir(), 'vespiary-slot-cred-'));
    try {
      const home = join(root, 'home');
      const inbox = join(home, 'runners', 'github');
      const out = join(root, 'run');
      const secret = join(root, 'shadow');
      await mkdir(inbox, { recursive: true });
      await writeFile(secret, 'root:secret\n', { mode: 0o600 });
      const script = renderSlotCredential(
        manifestOf({ root: join(root, 'r'), vespiaryHome: home }),
        'vespiary'
      ).replaceAll('/run/vespiary-ci', out);
      // As this user, which is also the daemon's unless `writer` says not.
      const run = (
        /** @type {Omit<RootScriptOptions, 'dir'>} */ options = {}
      ) => runRootScript(script, ['1'], { ...options, dir: root });
      const given = join(inbox, 'slot-1.env');

      await writeFile(given, 'ACTIONS_RUNNER_INPUT_JITCONFIG=eyJhIjoxMH0=\n', {
        mode: 0o600,
      });
      const accepted = run();
      assert.equal(accepted.status, 0, accepted.stderr);
      await assertAccessible(given, false);
      const copied = await readFile(join(out, '1.start'), 'utf8');
      assert.equal(copied, 'ACTIONS_RUNNER_INPUT_JITCONFIG=eyJhIjoxMH0=\n');
      await assertAccessible(join(out, '1.register'), false);

      // A registration goes to its own file, which the unit deletes before
      // the listener, and the JIT file from an earlier start is gone.
      await writeFile(
        given,
        'VESPIARY_CI_PERSISTENT=1\nACTIONS_RUNNER_INPUT_TOKEN=AREG\n',
        { mode: 0o600 }
      );
      const registered = run();
      assert.equal(registered.status, 0, registered.stderr);
      await assertAccessible(join(out, '1.start'), false);
      const registration = await readFile(join(out, '1.register'), 'utf8');
      assert.match(registration, /^ACTIONS_RUNNER_INPUT_TOKEN=AREG$/m);
      await rm(join(out, '1.register'));

      await symlink(secret, given);
      const linked = run();
      assert.equal(linked.status, 1);
      assert.match(linked.stderr, /not a regular file/);
      await assertAccessible(join(out, '1.start'), false);
      const untouched = await readFile(secret, 'utf8');
      assert.equal(untouched, 'root:secret\n');

      await writeFile(given, 'x=1\n');
      await chmod(given, 0o644);
      const open = run();
      assert.equal(open.status, 1);
      assert.match(open.stderr, /mode 644/);
      await assertAccessible(join(out, '1.start'), false);

      // A daemon that kept the file open and grows it after root's check.
      await writeFile(given, 'x=1\n', { mode: 0o600 });
      const grown = run({ growFile: { name: '/taken', bytes: 70_000 } });
      assert.equal(grown.status, 1);
      assert.match(grown.stderr, /too large/);
      await assertAccessible(join(out, '1.start'), false);
      assert.deepEqual(statAnswers(root, '/copy'), ['65537'], 'copied no more');

      // The daemon swapped its directory for a link to someone else's.
      const elsewhere = join(root, 'elsewhere');
      await mkdir(elsewhere);
      await writeFile(join(elsewhere, 'slot-1.env'), 'theirs\n', {
        mode: 0o600,
      });
      await rm(inbox, { recursive: true });
      await symlink(elsewhere, inbox);
      const swapped = run();
      assert.equal(swapped.status, 1);
      assert.match(swapped.stderr, /no directory/);
      await assertAccessible(join(elsewhere, 'slot-1.env'), true);

      // A directory of someone other than the daemon named at install, as
      // the directory's own owner no longer vouches for it.
      await rm(inbox);
      await mkdir(inbox);
      await writeFile(given, 'mine\n', { mode: 0o600 });
      const foreign = run({ writer: '999999' });
      assert.equal(foreign.status, 1);
      assert.match(foreign.stderr, /is not its writer's/);
      await assertAccessible(given, true);

      // The daemon swaps its directory for a link right after root checked
      // it: root stays in the directory it entered.
      const raced = run({ swapDir: { dir: inbox, to: elsewhere } });
      assert.equal(raced.status, 0, raced.stderr);
      const kept = await readFile(join(out, '1.start'), 'utf8');
      assert.equal(kept, 'mine\n', "the checked directory's file");
      await assertAccessible(join(elsewhere, 'slot-1.env'), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs the listener with only the JIT config from the credential, and config.sh with a persistent registration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vespiary-slot-run-'));
    try {
      const manifest = manifestOf({ root: join(root, 'r') });
      const ci = join(root, 'r', 'ci');
      const runner = join(ci, 'cache', '2.339.1');
      const credentials = join(root, 'creds');
      const startFile = join(credentials, 'ci-start');
      const registerFile = join(credentials, 'ci-register');
      await mkdir(join(runner, 'bin'), { recursive: true });
      await mkdir(join(ci, 'slots', '1'), { recursive: true });
      await mkdir(join(ci, 'events', '1'), { recursive: true });
      await mkdir(credentials);
      await writeFile(join(ci, 'cache', 'current'), '2.339.1\n');
      const record = `#!/bin/bash\nenv | grep -E '^(ACTIONS_RUNNER_INPUT|CREDENTIALS)' | sort >"${root}/$(basename "$0").env"\necho "$@" >"${root}/$(basename "$0").args"\n`;
      await writeFile(join(runner, 'bin', 'Runner.Listener'), record, {
        mode: 0o755,
      });
      await writeFile(join(runner, 'config.sh'), record, { mode: 0o755 });
      const run = (/** @type {string} */ script) =>
        spawnSync('bash', ['-c', script, 'x', '1'], {
          env: {
            PATH: process.env.PATH,
            VESPIARY_CI_START: startFile,
            VESPIARY_CI_REGISTER: registerFile,
          },
          encoding: 'utf8',
        });

      // One '=' of padding: `read` with IFS='=' would drop it.
      await writeFile(startFile, renderCiEnv({ jitConfig: 'eyJhIjoxMH0=' }));
      for (const script of [
        renderSlotPrepare(manifest),
        renderSlotRun(manifest),
      ]) {
        const result = run(script);
        assert.equal(result.status, 0, result.stderr);
      }
      const listenerEnv = await readFile(
        join(root, 'Runner.Listener.env'),
        'utf8'
      );
      assert.equal(
        listenerEnv,
        'ACTIONS_RUNNER_INPUT_JITCONFIG=eyJhIjoxMH0=\n'
      );
      const listenerArgs = await readFile(
        join(root, 'Runner.Listener.args'),
        'utf8'
      );
      assert.equal(listenerArgs, 'run\n');
      await assertAccessible(join(root, 'config.sh.env'), false);

      // Root's slot-credential hands a registration as N.register only.
      await rm(startFile);
      await writeFile(
        registerFile,
        renderCiEnv({
          persistent: {
            url: 'https://github.com/acme',
            token: 'AREGTOKEN',
            name: 'vsp-x-1',
            labels: ['a', 'b'],
            group: 'Big group',
            workFolder: '_work',
          },
        })
      );
      for (const script of [
        renderSlotPrepare(manifest),
        renderSlotRun(manifest),
      ]) {
        const result = run(script);
        assert.equal(result.status, 0, result.stderr);
      }
      const configured = await readFile(join(root, 'config.sh.env'), 'utf8');
      assert.match(configured, /^ACTIONS_RUNNER_INPUT_TOKEN=AREGTOKEN$/m);
      assert.match(
        configured,
        /^ACTIONS_RUNNER_INPUT_URL=https:\/\/github\.com\/acme$/m
      );
      // Exported by the shell, never handed to env(1), whose argv any local
      // user can read.
      assert.doesNotMatch(renderSlotPrepare(manifest), /\benv "/);
      assert.match(configured, /^ACTIONS_RUNNER_INPUT_RUNNERGROUP=Big group$/m);
      const configArgs = await readFile(join(root, 'config.sh.args'), 'utf8');
      assert.equal(configArgs, '--unattended --replace --disableupdate\n');
      const persistentEnv = await readFile(
        join(root, 'Runner.Listener.env'),
        'utf8'
      );
      assert.equal(persistentEnv, '');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps hook text to safe characters and never fails the job', () => {
    const hook = renderJobHook(manifestOf(), 'started');
    assert.match(hook, /tr -cd 'A-Za-z0-9\._\/ :\(\)-'/);
    assert.match(hook, /exit 0\n$/);
  });

  it('refuses environment values that would break the file', () => {
    assert.equal(
      renderCiEnv({ jitConfig: 'abc+/=' }),
      'ACTIONS_RUNNER_INPUT_JITCONFIG=abc+/=\n'
    );
    assert.throws(
      () => renderCiEnv({ jitConfig: 'abc\nEVIL=1' }),
      /plain word/
    );
    assert.throws(() => renderCiEnv({}), /JIT config or a registration/);
    assert.match(
      renderCiEnv({
        persistent: {
          url: 'https://github.com/acme',
          token: 'T0K',
          name: 'n',
          labels: ['a', 'b'],
          group: 'Big group',
          workFolder: '_work',
        },
      }),
      /^ACTIONS_RUNNER_INPUT_RUNNERGROUP=Big group$/m
    );
  });
});

describe('GitHub runner host', () => {
  it("finds the slots' cgroups where systemd puts a dashed slice", () => {
    assert.equal(
      sliceCgroupPath('vespiary-runners.slice'),
      'vespiary.slice/vespiary-runners.slice'
    );
    assert.equal(
      sliceCgroupPath('user-1000.slice'),
      'user.slice/user-1000.slice'
    );
    assert.equal(
      sliceCgroupPath('a-b-c.slice'),
      'a.slice/a-b.slice/a-b-c.slice'
    );
    assert.equal(
      RUNNERS_CGROUP,
      '/sys/fs/cgroup/vespiary.slice/vespiary-runners.slice'
    );
  });
});

describe('GitHub runner install', () => {
  it('creates slot users outside every privileged group, with their own subordinate ids', () => {
    const { steps } = planGithubInstall({ maxSlots: 2, arch: 'x64' }, null);
    const users = steps.filter(
      step => step.kind === 'run' && step.argv[0] === 'useradd'
    );

    assert.equal(users.length, 2);
    for (const step of users) {
      const argv = step.kind === 'run' ? step.argv : [];
      const groups = argv[argv.indexOf('--groups') + 1] ?? '';
      assert.equal(groups, 'vespiary-ci');
      assert.doesNotMatch(groups, /docker|vespiary-runners|^vespiary$/);
    }
    const rootless = planGithubInstall(
      { maxSlots: 1, arch: 'x64', docker: 'rootless' },
      null
    ).steps;
    const user = rootless.find(
      step => step.kind === 'run' && step.argv[0] === 'useradd'
    );
    const argv = user?.kind === 'run' ? user.argv : [];
    assert.equal(
      argv[argv.indexOf('--groups') + 1],
      'vespiary-ci,vespiary-ci-docker'
    );
    const dockerd = rootless.find(
      step =>
        step.kind === 'write' &&
        step.path.endsWith('vespiary-ci-dockerd.service')
    );
    assert.match(
      dockerd?.kind === 'write' ? dockerd.content : '',
      /^ConditionGroup=vespiary-ci-docker$/m
    );
    const subids = steps.filter(
      step => step.kind === 'run' && step.argv[0] === 'usermod'
    );
    assert.match(
      subids[0]?.kind === 'run' ? subids[0].argv.join(' ') : '',
      /400000000-400065535/
    );
    const denies = steps.filter(step => step.kind === 'line');
    assert.equal(denies.length, 4);
  });

  it('adds GitHub slots to a Claude install and keeps them when Claude slots are installed again', () => {
    const claude = installManifest(installOptions({ instances: 1 }));
    const { manifest } = planGithubInstall(
      { maxSlots: 1, arch: 'arm64' },
      claude
    );

    assert.deepEqual(manifest.kinds, ['claude', 'github']);
    assert.equal(manifest.orchestrator?.user, 'vespiary-runner-orch');
    assert.equal(manifest.github?.arch, 'arm64');
    manifestSchema.parse(manifest);

    const again = planRunnerInstall({ instances: 2 }, manifest);
    assert.deepEqual(again.manifest.kinds, ['claude', 'github']);
    assert.equal(again.manifest.github?.slots.length, 1);

    assert.throws(
      () =>
        planGithubInstall(
          { maxSlots: 1, arch: 'x64', root: '/srv/other' },
          claude
        ),
      /installed under/
    );
    assert.throws(
      () => planGithubInstall({ maxSlots: 99, arch: 'x64' }, null),
      /maxSlots/
    );
  });

  it('points the job hooks at scripts the runner accepts, and installs them there', () => {
    const { manifest, steps } = planGithubInstall(
      { maxSlots: 1, arch: 'x64' },
      null
    );
    const unit = renderCiUnit(manifest);
    const hooks = [
      ...unit.matchAll(/^Environment=ACTIONS_RUNNER_HOOK_JOB_\w+=(.*)$/gm),
    ].map(match => match[1]);
    const paths = new Set(steps.map(step => /** @type {any} */ (step).path));

    assert.equal(hooks.length, 2);

    for (const hook of hooks) {
      // The runner refuses a hook path without a script extension, and with
      // it every job.
      assert.match(hook, /\.sh$/);
      assert.ok(paths.has(hook), hook);
    }
  });

  it('makes readable what an older version left owner-only', () => {
    const root = '/srv/runners';
    const { steps } = planGithubInstall(
      { maxSlots: 1, arch: 'x64', root },
      null
    );
    const commands = new Set(
      steps.map(step => (step.kind === 'run' ? step.argv.join(' ') : ''))
    );

    for (const command of [
      `find ${join(root, 'ci', 'state')} -maxdepth 1 -type f -exec chgrp vespiary {} + -exec chmod 0640 {} +`,
      // As the daemon, which owns the cache.
      `runuser -u vespiary -- env --chdir=/ find ${join(root, 'ci', 'cache')} -maxdepth 1 -type f -name current -exec chmod 0640 {} +`,
    ]) {
      assert.ok(commands.has(command), command);
    }
  });

  it('installs only on a node that runs CI', () => {
    const { manifest } = planGithubInstall({ maxSlots: 1, arch: 'x64' }, null);
    assert.equal(manifest.orchestrator, undefined);
    assert.deepEqual(manifest.slots, []);
    manifestSchema.parse(manifest);
  });
});

describe('GitHub job hooks', () => {
  /** @type {string} */
  let root;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'vespiary-hooks-'));
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('keeps only bounded, valid fields and builds links itself', () => {
    const event = parseEvent(
      JSON.stringify({
        phase: 'started',
        at: 1,
        repo: 'javascript:alert(1)//x',
        workflow: 'CI <script>',
        runId: '12',
        jobId: 'build',
        attempt: 'x',
      })
    );
    assert.equal(event?.repo, null);
    assert.equal(event?.workflow, 'CI script');
    assert.equal(event?.attempt, null);
    assert.equal(parseEvent('{"phase":"other","at":1}'), null);
    assert.equal(parseEvent('not json'), null);

    const scope = parseScope('org:acme');
    const inside = parseEvent(
      JSON.stringify({
        phase: 'started',
        at: 1,
        repo: 'acme/api',
        runId: '4',
        attempt: '2',
      })
    );
    const outside = parseEvent(
      JSON.stringify({ phase: 'started', at: 1, repo: 'evil/api', runId: '4' })
    );
    assert.equal(
      jobFromEvent(/** @type {any} */ (inside), scope, 5000).url,
      'https://github.com/acme/api/actions/runs/4/attempts/2'
    );
    const foreign = jobFromEvent(/** @type {any} */ (outside), scope, 5000);
    assert.equal(foreign.repo, null);
    assert.equal(foreign.url, null);
  });

  it('reads and deletes hook files, skipping oversized ones and links', async () => {
    const dir = eventsDir(root, 1);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, '1-started.json'),
      JSON.stringify({ phase: 'started', at: 1, repo: 'acme/api' })
    );
    await writeFile(
      join(dir, '2-started.json'),
      `{"phase":"started","at":1,"workflow":"${'x'.repeat(5000)}"}`
    );
    await writeFile(
      join(root, 'secret'),
      JSON.stringify({ phase: 'completed', at: 2 })
    );
    await symlink(join(root, 'secret'), join(dir, '3-completed.json'));

    const events = await takeEvents(root, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.repo, 'acme/api');
    await assertAccessible(join(dir, '1-started.json'), false);
    await assertAccessible(join(root, 'secret'), true);
    const got1 = await takeEvents(root, 9);
    assert.deepEqual(got1, []);
  });

  it('leaves folders among the hook files alone and still takes every event', async () => {
    const dir = eventsDir(root, 2);
    // More of them, and first by name, than one tick takes.
    for (let n = 10; n < 40; n++) {
      await mkdir(join(dir, `0${n}`), { recursive: true });
      await writeFile(join(dir, `0${n}`, 'file'), '');
    }
    await writeFile(
      join(dir, '1-started.json'),
      JSON.stringify({ phase: 'started', at: 1, repo: 'acme/api' })
    );

    const events = await takeEvents(root, 2);
    assert.deepEqual(
      events.map(event => event.phase),
      ['started']
    );
    const again = await takeEvents(root, 2);
    assert.deepEqual(again, []);
    const left = await readdir(dir, { recursive: true });
    assert.equal(left.length, 60);
    assert.equal(left.includes('1-started.json'), false);
  });

  it(
    'deletes nothing behind a link that takes the place of a folder',
    { skip: process.platform !== 'linux' },
    async () => {
      const dir = eventsDir(root, 3);
      const kept = join(root, 'kept');
      await mkdir(join(kept, 'nested'), { recursive: true });
      await writeFile(join(kept, 'nested', 'file'), 'daemon only');
      await writeFile(join(kept, 'file'), 'daemon only');
      await using _swaps = await swapFolders(dir, kept);

      for (let tick = 0; tick < 10; tick++) {
        const events = await takeEvents(root, 3);
        assert.deepEqual(events, []);
      }

      const names = await readdir(kept, { recursive: true });
      assert.equal(names.length, 3);
    }
  );
});

describe('GitHub runner release', () => {
  /** @type {Awaited<ReturnType<typeof startFakeGithub>>} */
  let fake;
  /** @type {string} */
  let root;
  /** @type {Buffer} */
  let archive;

  before(async () => {
    fake = await startFakeGithub();
    root = await mkdtemp(join(tmpdir(), 'vespiary-release-'));
    const source = join(root, 'source');
    await mkdir(join(source, 'bin'), { recursive: true });
    await writeFile(join(source, 'bin', 'Runner.Listener'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    execFileSync('tar', [
      '-czf',
      join(root, 'runner.tar.gz'),
      '-C',
      source,
      '.',
    ]);
    archive = await readFile(join(root, 'runner.tar.gz'));
    fake.archive = archive;
  });

  after(async () => {
    await fake.close();
    await rm(root, { recursive: true, force: true });
  });

  /**
   * The downloads endpoint offering the archive with a checksum.
   *
   * @param {string} sha256 - The checksum it lists
   * @param {string} [url] - Where it says the archive is
   * @returns {void}
   */
  const offer = (sha256, url = `${fake.url}/download/runner.tar.gz`) => {
    fake.downloads = [
      {
        os: 'linux',
        architecture: 'x64',
        download_url: url,
        filename: 'actions-runner-linux-x64-2.339.1.tar.gz',
        sha256_checksum: sha256,
      },
    ];
  };

  /**
   * Runs ensureRunner against the fake.
   *
   * @param {string} cache - The runners root
   * @returns {Promise<string>} The version
   */
  const ensure = cache => {
    const scope = parseScope('org:acme');
    const client = createGithubClient(
      { fetch, apiUrl: fake.url, now: () => Date.now() },
      { type: 'token', token: 'github_pat_11TOKENTOKENTOKEN000000000000000' },
      scope
    );

    return ensureRunner(
      { root: cache, client, scope, arch: 'x64' },
      { fetch, downloadHosts: ['127.0.0.1'] }
    );
  };

  it('downloads, checks the SHA-256 and extracts the runner once', async () => {
    const cache = join(root, 'ok');
    offer(createHash('sha256').update(archive).digest('hex'));

    const got2 = await ensure(cache);
    assert.equal(got2, '2.339.1');
    const got3 = await cachedVersion(cache);
    assert.equal(got3, '2.339.1');
    await assertAccessible(
      join(cache, 'ci', 'cache', '2.339.1', 'bin', 'Runner.Listener'),
      true
    );
    const got4 = await ensure(cache);
    assert.equal(got4, '2.339.1');
  });

  it('refuses an archive whose SHA-256 does not match, or from another host', async () => {
    const cache = join(root, 'bad');
    offer('0'.repeat(64));
    await assert.rejects(ensure(cache), /does not match GitHub's SHA-256/);
    const got5 = await cachedVersion(cache);
    assert.equal(got5, null);
    await assertAccessible(join(cache, 'ci', 'cache', '2.339.1'), false);

    offer(
      createHash('sha256').update(archive).digest('hex'),
      'https://evil.example/runner.tar.gz'
    );
    await assert.rejects(
      ensure(cache),
      /refusing to download the runner from evil\.example/
    );
  });
});

describe('GitHub runner host', () => {
  it('reads free disk, a slot cgroup memory and whether it runs a job', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vespiary-cgroup-'));
    const host = createGithubHost({ cgroupRoot: root });

    try {
      await mkdir(join(root, 'vespiary-ci@1.service'), { recursive: true });
      await writeFile(
        join(root, 'vespiary-ci@1.service', 'memory.current'),
        '4096\n'
      );
      await writeFile(
        join(root, 'vespiary-ci@1.service', 'cgroup.procs'),
        `${process.pid}\n`
      );

      const memory = await host.memoryOf(1);
      const missing = await host.memoryOf(2);
      const worker = await host.workerAlive(1);
      const none = await host.workerAlive(2);
      const free = await host.diskFree(root);
      const gone = await host.diskFree(join(root, 'nope'));

      assert.equal(memory, 4096);
      assert.equal(missing, null);
      assert.equal(worker, false);
      assert.equal(none, false);
      assert.ok(typeof free === 'number' && free > 0);
      assert.equal(gone, null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
