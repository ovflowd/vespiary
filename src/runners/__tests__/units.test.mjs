import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { readText } from '#test/repo.mjs';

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

  it('gives sessions a work order, never the environment secret', () => {
    const manifest = installManifest(installOptions({ instances: 1 }));
    const slot = renderSlotUnit(manifest, installOptions({}));
    assert.match(slot, /^LoadCredential=work-order:/m);
    assert.doesNotMatch(slot, /environment-secret:|runners\/claude/);
    assert.match(slot, /^Restart=no$/m);
    // The order is deleted by ExecStartPost, only after the runner started.
    assert.match(slot, /^Type=exec$/m);
    assert.match(slot, /^ExecStopPost=\+\S+session-reset %i$/m);
    const orchestrator = renderOrchestratorUnit(manifest);
    assert.match(orchestrator, /^LoadCredential=environment-secret:/m);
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
      ['reset', renderResetScript(manifest)],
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
  cat "${dir}/state-$unit" 2>/dev/null || echo inactive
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
