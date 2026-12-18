import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { readText } from '#test/repo.mjs';

import { renderRunnerCredential, renderRunnerRun } from '../claude/scripts.mjs';
import { createSystemdDriver, parseShow } from '../driver.mjs';
import {
  installManifest,
  installOptions,
  planRunnerInstall,
} from '../install.mjs';
import { manifestSchema, readManifest, runnerLayout } from '../manifest.mjs';
import {
  renderOrchestratorUnit,
  renderPolkitRule,
  renderResetScript,
  renderSlotEnv,
  renderSlotUnit,
  renderSpawnHook,
} from '../units.mjs';

const run = promisify(execFile);

describe('runner install plan', () => {
  it('writes a manifest the daemon accepts, with one user and port per slot', () => {
    const { manifest, steps } = planRunnerInstall({ instances: 3 });
    assert.ok(manifestSchema.safeParse(manifest).success);
    assert.deepEqual(
      manifest.slots.map(slot => [slot.user, slot.healthPort]),
      [
        ['vespiary-runner-1', 18_081],
        ['vespiary-runner-2', 18_082],
        ['vespiary-runner-3', 18_083],
      ]
    );
    const users = steps.filter(
      step => step.kind === 'run' && step.argv[0] === 'useradd'
    );
    assert.equal(users.length, 4);
    const subids = steps.filter(
      step => step.kind === 'run' && step.argv[0] === 'usermod'
    );
    const ranges = subids.map(step =>
      step.kind === 'run' ? step.argv[2] : ''
    );
    assert.equal(new Set(ranges).size, 3, 'subordinate ranges never overlap');
  });

  it('keeps the work orders to the orchestrator user and each slot config to its slot', () => {
    const { steps } = planRunnerInstall({ instances: 2 });
    const dirs = new Map(
      steps.flatMap(step => (step.kind === 'dir' ? [[step.path, step]] : []))
    );
    const orders = dirs.get('/var/lib/vespiary-runners/orders');
    assert.equal(orders?.owner, 'vespiary-runner-orch');
    assert.equal(orders?.mode, 0o700);
    const slot = dirs.get('/var/lib/vespiary-runners/config/slot-2');
    assert.equal(slot?.owner, 'vespiary');
    assert.equal(slot?.group, 'vespiary-runner-2');
    assert.equal(slot?.mode, 0o2750);
    const secrets = dirs.get('/var/lib/vespiary/runners');
    assert.equal(secrets?.mode, 0o700);
    const denied = steps.filter(step => step.kind === 'line');
    assert.equal(denied.length, 4, 'cron and at deny every slot user');
  });

  it('refuses unsafe options', () => {
    assert.throws(() => installOptions({ instances: 0 }), /instances/);
    assert.throws(() => installOptions({ root: 'relative' }), /absolute/);
    assert.throws(() => installOptions({ memoryMax: '4 GB' }), /--memory/);
    assert.throws(
      () => installOptions({ vespiaryUser: 'vespiary"; rm -rf /' }),
      /not a user name/
    );
  });

  it('ships deploy/systemd copies equal to what it renders', async () => {
    const options = installOptions({ instances: 1 });
    const manifest = installManifest(options);
    const orchestrator = await readText(
      'deploy/systemd/vespiary-runner-orchestrator@.service'
    );
    const slot = await readText('deploy/systemd/vespiary-runner@.service');
    assert.equal(orchestrator, renderOrchestratorUnit(manifest));
    assert.equal(slot, renderSlotUnit(manifest, options));
  });

  it("keeps sessions off the daemon's configured port", () => {
    const { manifest, steps } = planRunnerInstall({
      instances: 1,
      daemonPort: 7790,
    });
    assert.equal(manifest.daemonPort, 7790);
    const dropIns = steps.flatMap(step =>
      step.kind === 'write' && step.path.endsWith('.conf') ? [step] : []
    );
    assert.ok(dropIns.length > 0);
    for (const step of dropIns) {
      assert.match(step.content, /^SocketBindDeny=tcp:7790$/m, step.path);
      assert.doesNotMatch(step.content, /tcp:7700$/m, step.path);
    }
    const old = manifestSchema.parse({ ...manifest, daemonPort: undefined });
    assert.equal(old.daemonPort, 7700);
  });

  it('gives sessions a work order through root, never the environment secret or a file root would load', () => {
    const manifest = installManifest(installOptions({ instances: 1 }));
    const slot = renderSlotUnit(manifest, installOptions({}));
    const pre = [...slot.matchAll(/^ExecStartPre=(.*)$/gm)].map(
      match => match[1]
    );
    // systemd reads a LoadCredential source as root, following links, and
    // hands an EnvironmentFile to the root commands too.
    assert.doesNotMatch(slot, /^(LoadCredential|EnvironmentFile)=/m);
    assert.doesNotMatch(slot, /environment-secret|runners\/claude/);
    assert.deepEqual(pre, [
      '+/var/lib/vespiary-runners/bin/session-reset %i pre',
      '+/var/lib/vespiary-runners/bin/runner-credential slot %i',
    ]);
    assert.match(
      slot,
      /^ExecStart=\/var\/lib\/vespiary-runners\/bin\/runner-run slot %i$/m
    );
    assert.match(slot, /^Restart=no$/m);
    assert.match(slot, /^Type=exec$/m);
    assert.match(slot, /^ExecStopPost=\+\S+session-reset %i post$/m);
    const orchestrator = renderOrchestratorUnit(manifest);
    assert.doesNotMatch(orchestrator, /^(LoadCredential|EnvironmentFile)=/m);
    assert.match(
      orchestrator,
      /^ExecStartPre=\+\S+runner-credential orchestrator %i$/m
    );
    assert.match(orchestrator, /^ExecStart=\S+runner-run orchestrator %i$/m);
    assert.match(
      orchestrator,
      /^ExecStopPost=\+\/bin\/rm -f -- \/run\/vespiary-runners\/%i\.secret$/m
    );
    assert.match(orchestrator, /^KillMode=mixed$/m);
    assert.doesNotMatch(
      orchestrator,
      /^(Requires|BindsTo|PartOf|After)=.*vespiary\.service/m
    );
  });

  it('leaves /home visible to the orchestrator when runners live there', () => {
    const home = installManifest(
      installOptions({ instances: 1, root: '/home/vespiary-runners' })
    );
    const usual = installManifest(installOptions({ instances: 1 }));
    assert.doesNotMatch(renderOrchestratorUnit(home), /^ProtectHome=/m);
    assert.match(renderOrchestratorUnit(usual), /^ProtectHome=yes$/m);
  });

  it('writes a polkit rule for the installed units only', () => {
    const manifest = installManifest(installOptions({ instances: 2 }));
    const rule = renderPolkitRule(manifest, 'vespiary');
    assert.match(rule, /vespiary-runner@\(1\|2\)/);
    assert.match(rule, /vespiary-runner-orchestrator@\(claude\)/);
    assert.doesNotThrow(() => new Function('polkit', rule));
  });

  it('only passes plain words as flags', () => {
    assert.throws(() => renderSlotEnv(['--client-label', 'a b'], 1), /plain/);
    assert.match(renderSlotEnv(['--capacity', '1'], 1001), /run\/user\/1001/);
  });

  it("gives each slot its own user's rootless Docker from root's drop-in", () => {
    const { steps } = planRunnerInstall({ instances: 2 });
    const dropIn = steps.find(
      step =>
        step.kind === 'write' &&
        step.path.endsWith('vespiary-runner@2.service.d/slot.conf')
    );
    assert.ok(dropIn?.kind === 'write');
    assert.match(
      dropIn.content,
      /^Environment=DOCKER_HOST=unix:\/\/\/run\/user\/61002\/docker\.sock$/m
    );
    const scripts = steps.flatMap(step =>
      step.kind === 'write' && /runner-(credential|run)$/.test(step.path)
        ? [[step.path, step.mode]]
        : []
    );
    assert.deepEqual(scripts, [
      ['/var/lib/vespiary-runners/bin/runner-credential', 0o755],
      ['/var/lib/vespiary-runners/bin/runner-run', 0o755],
    ]);
  });
});

describe('runner scripts', () => {
  /** @type {string} */
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-hook-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('parse as bash', async () => {
    const manifest = installManifest(installOptions({ instances: 1 }));
    for (const [name, text] of [
      ['hook', renderSpawnHook(manifest)],
      ['reset', renderResetScript(manifest, 'vespiary')],
      ['credential', renderRunnerCredential(manifest, 'vespiary')],
      ['run', renderRunnerRun(manifest)],
    ]) {
      const path = join(dir, name);
      await writeFile(path, text);
      await run('bash', ['-n', path]);
    }
  });

  /**
   * Runs the spawn hook against a fake `systemctl` that reads unit states
   * from files and logs its calls.
   *
   * @param {Record<string, string>} env - The hook's variables
   * @returns {Promise<{ code: number, stderr: string, calls: string[] }>}
   * How it went
   */
  const runHook = async env => {
    const manifest = installManifest(
      installOptions({ instances: 2, root: join(dir, 'root') })
    );
    const layout = runnerLayout(manifest);
    const bin = join(dir, 'bin');
    await mkdir(bin, { recursive: true });
    await mkdir(layout.ordersDir, { recursive: true });
    await mkdir(layout.orchestratorDir, { recursive: true });
    await writeFile(layout.slotsFile, '1\n2\n');
    await writeFile(
      join(bin, 'systemctl'),
      `#!/bin/bash
echo "$*" >> ${dir}/calls
if [ "$1" = show ]; then
  unit=\${@: -1}
  if [ "$2" = --property=Job ]; then
    cat "${dir}/job-$unit" 2>/dev/null
  else
    cat "${dir}/state-$unit" 2>/dev/null || echo inactive
  fi
fi
`
    );
    await chmod(join(bin, 'systemctl'), 0o755);
    const hook = join(dir, 'spawn-runner');
    await writeFile(hook, renderSpawnHook(manifest));
    const order = join(dir, 'order.jwt');
    await writeFile(order, 'work-order-jwt');
    try {
      const result = await run('bash', [hook], {
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          CLAUDE_RUNNER_WORK_ORDER_FILE: order,
          ...env,
        },
      });
      const made = await calls();
      return { code: 0, stderr: result.stderr, calls: made };
    } catch (error) {
      const failed = /** @type {any} */ (error);
      const made = await calls();
      return { code: failed.code, stderr: failed.stderr, calls: made };
    }
  };

  /**
   * The fake systemctl's calls so far.
   *
   * @returns {Promise<string[]>} The calls
   */
  const calls = async () => {
    const text = await readFile(join(dir, 'calls'), 'utf8').catch(() => '');
    return text.split('\n').filter(Boolean);
  };

  it('starts the first free slot with a copy of the work order', async () => {
    await writeFile(join(dir, 'state-vespiary-runner@1.service'), 'active\n');
    const result = await runHook({ CLAUDE_RUNNER_ORDER_ID: 'order-1' });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      result.calls.includes('start --no-block -- vespiary-runner@2.service')
    );
    const copied = await readFile(join(dir, 'root', 'orders', '2.jwt'), 'utf8');
    assert.equal(copied, 'work-order-jwt');
  });

  it('skips a slot that was handed an order PID 1 has not loaded yet', async () => {
    const orders = join(dir, 'root', 'orders');
    await mkdir(orders, { recursive: true });
    await writeFile(join(orders, '1.jwt'), 'earlier-order');
    await writeFile(join(dir, 'job-vespiary-runner@2.service'), '42\n');
    const result = await runHook({ CLAUDE_RUNNER_ORDER_ID: 'order-3' });
    assert.equal(result.code, 1);
    const kept = await readFile(join(orders, '1.jwt'), 'utf8');
    assert.equal(kept, 'earlier-order');
    assert.ok(!result.calls.some(call => call.startsWith('start')));
  });

  /**
   * Runs the reset script as the current user, with stubs for what needs
   * root, against a slot whose home and config live in the test directory.
   *
   * @param {string} phase - pre or post
   * @returns {Promise<void>}
   */
  const runReset = async phase => {
    const manifest = installManifest(
      installOptions({ instances: 1, root: join(dir, 'root') })
    );
    const bin = join(dir, 'reset-bin');
    await mkdir(bin, { recursive: true });
    const stubs = {
      id: '#!/bin/bash\nexec /usr/bin/id -u\n',
      systemctl: '#!/bin/bash\nexit 0\n',
      pkill: '#!/bin/bash\nexit 0\n',
      crontab: '#!/bin/bash\nexit 0\n',
      runuser: '#!/bin/bash\nexit 0\n',
      chown: '#!/bin/bash\nexit 0\n',
      // Runs its command as this user, as root would as the daemon.
      setpriv:
        '#!/bin/bash\nwhile [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      install:
        '#!/bin/bash\nwhile [ $# -gt 0 ]; do case $1 in -o|-g|-m) shift 2;; -d) shift;; *) mkdir -p -- "$1"; shift;; esac; done\n',
      // The system-wide sweep of the slot uid's files must not touch the
      // test runner's own files.
      find: '#!/bin/bash\n[ "$1" = /var/tmp ] && exit 0\nexec /usr/bin/find "$@"\n',
    };
    for (const [name, text] of Object.entries(stubs)) {
      await writeFile(join(bin, name), text);
      await chmod(join(bin, name), 0o755);
    }
    const script = join(dir, 'session-reset');
    await writeFile(script, renderResetScript(manifest, 'vespiary'));
    await run('bash', [script, '1', phase], {
      env: { PATH: `${bin}:${process.env.PATH}` },
      timeout: 20_000,
    });
  };

  it('keeps the MCP token minted for the next session until that session ends', async () => {
    const root = join(dir, 'root');
    await mkdir(join(root, 'config', 'slot-1'), { recursive: true });
    await mkdir(join(root, 'orders'), { recursive: true });
    await mkdir(join(root, 'skel'), { recursive: true });
    const token = join(root, 'config', 'slot-1', '.claude.json');
    await writeFile(token, '{}');
    await writeFile(join(root, 'orders', '1.jwt'), 'order');
    // What runner-credential holds while it checks an order.
    await mkdir(join(root, 'spool', 'slot-1'), { recursive: true });
    await writeFile(join(root, 'spool', 'slot-1', 'taken'), 'order');

    await runReset('pre');
    assert.equal(existsSync(token), true, 'ExecStartPre keeps the token');
    assert.equal(existsSync(join(root, 'orders', '1.jwt')), true);

    await runReset('post');
    assert.equal(existsSync(token), false);
    assert.equal(existsSync(join(root, 'orders', '1.jwt')), false);
    assert.equal(existsSync(join(root, 'spool', 'slot-1')), false);
  });

  it('keeps images only through real directories, never a symlink the session left', async () => {
    const root = join(dir, 'root');
    const home = join(root, 'home', '1');
    await mkdir(join(root, 'config', 'slot-1'), { recursive: true });
    await writeFile(
      join(root, 'config', 'slot-1', 'reset.env'),
      'KEEP_IMAGES=1\n'
    );
    await mkdir(join(root, 'skel'), { recursive: true });
    await mkdir(join(home, '.local', 'share', 'docker'), { recursive: true });
    await writeFile(join(home, '.local', 'share', 'docker', 'layer'), 'x');
    await writeFile(join(home, '.local', 'share', 'notes'), 'x');
    await writeFile(join(home, 'junk'), 'x');

    await runReset('post');
    assert.equal(
      existsSync(join(home, '.local', 'share', 'docker', 'layer')),
      true
    );
    assert.equal(existsSync(join(home, '.local', 'share', 'notes')), false);
    assert.equal(existsSync(join(home, 'junk')), false);

    const elsewhere = join(dir, 'elsewhere');
    await mkdir(join(elsewhere, 'share', 'docker'), { recursive: true });
    await writeFile(join(elsewhere, 'share', 'precious'), 'x');
    await rm(join(home, '.local'), { recursive: true });
    await symlink(elsewhere, join(home, '.local'));

    await runReset('post');
    assert.equal(existsSync(join(elsewhere, 'share', 'precious')), true);
    assert.equal(existsSync(join(home, '.local', 'share', 'docker')), false);
  });

  it("reads the daemon's reset.env without following a link or waiting on a FIFO", async () => {
    const root = join(dir, 'root');
    const home = join(root, 'home', '1');
    const settings = join(root, 'config', 'slot-1', 'reset.env');
    const layer = join(home, '.local', 'share', 'docker', 'layer');
    const elsewhere = join(dir, 'keep.env');
    await mkdir(join(root, 'config', 'slot-1'), { recursive: true });
    await mkdir(join(root, 'skel'), { recursive: true });
    await writeFile(elsewhere, 'KEEP_IMAGES=1\n');

    for (const make of [
      () => symlink(elsewhere, settings),
      () => run('mkfifo', [settings]),
    ]) {
      await rm(settings, { force: true });
      await make();
      await mkdir(join(home, '.local', 'share', 'docker'), { recursive: true });
      await writeFile(layer, 'x');

      await runReset('post');
      assert.equal(existsSync(layer), false, 'images kept only when asked');
    }
  });

  it('asks to retry when every slot is busy, and refuses a strange order id', async () => {
    await writeFile(join(dir, 'state-vespiary-runner@1.service'), 'active\n');
    await writeFile(join(dir, 'state-vespiary-runner@2.service'), 'active\n');
    const busy = await runHook({ CLAUDE_RUNNER_ORDER_ID: 'order-2' });
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, /^user-message: every runner slot/m);

    const strange = await runHook({ CLAUDE_RUNNER_ORDER_ID: 'a;rm -rf /' });
    assert.equal(strange.code, 2);
  });
});

describe('runner systemd driver', () => {
  it('parses systemctl show', () => {
    const states = parseShow(
      'Id=a.service\nActiveState=active\nSubState=running\nMainPID=42\nResult=success\n\nId=b.service\nActiveState=failed\n'
    );
    assert.equal(states.get('a.service')?.mainPid, 42);
    assert.equal(states.get('b.service')?.activeState, 'failed');
  });

  it('runs systemctl with an argument array and reports failures', async () => {
    /** @type {string[][]} */
    const seen = [];
    const driver = createSystemdDriver({
      env: {},
      run: async (_command, args) => {
        seen.push(args);
        return args[0] === 'start'
          ? { code: 1, stdout: '', stderr: 'Access denied' }
          : {
              code: 0,
              stdout: 'Id=x.service\nActiveState=active\n',
              stderr: '',
            };
      },
    });
    const states = await driver.show(['x.service']);
    assert.equal(states.get('x.service')?.activeState, 'active');
    await assert.rejects(driver.start('x.service'), /Access denied/);
    await driver.stop('x.service');
    assert.deepEqual(seen.at(-1), ['stop', '--no-block', '--', 'x.service']);
  });
});

describe('runner manifest', () => {
  it('is null when missing and refused when invalid', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vespiary-manifest-'));
    try {
      const missing = await readManifest(join(dir, 'missing.json'));
      assert.equal(missing, null);
      await writeFile(join(dir, 'bad.json'), '{"version": 2}');
      await assert.rejects(readManifest(join(dir, 'bad.json')), /not valid/);
      await writeFile(join(dir, 'broken.json'), '{');
      await assert.rejects(readManifest(join(dir, 'broken.json')), /JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
