import assert from 'node:assert/strict';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { isAccessible } from '#core/fs.mjs';
import { assertAccessible } from '#runners/__tests__/paths.mjs';
import { runnerLayout } from '#runners/manifest.mjs';
import { runRootScript, statAnswers } from '#test/root-script.mjs';

import { installManifest, installOptions } from '../../install-options.mjs';
import {
  RUNNER_CREDENTIALS_DIR,
  renderRunnerCredential,
  renderRunnerRun,
} from '../scripts.mjs';
import { renderSpawnHook } from '../units.mjs';

/** @import { RootScriptOptions } from '#test/types.d.ts' */

/** @type {string} */
let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vespiary-runner-cred-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * An install under the test directory.
 *
 * @returns {any} The manifest
 */
const manifestHere = () =>
  installManifest(
    installOptions({
      instances: 2,
      root: join(dir, 'root'),
      vespiaryHome: join(dir, 'home'),
    })
  );

/**
 * Runs a script as this user (`runRootScript`), with root's output
 * directory under the test directory.
 *
 * @param {string} script - The script
 * @param {string[]} args - Its arguments
 * @param {Omit<RootScriptOptions, 'dir'>}
 * [options] - How the shims behave
 * @returns {ReturnType<typeof runRootScript>} How it ended
 */
const runScript = (script, args, options = {}) =>
  runRootScript(
    script.replaceAll(RUNNER_CREDENTIALS_DIR, join(dir, 'run')),
    args,
    { ...options, dir }
  );

describe('runner credentials', () => {
  it("moves a slot's work order out of the orchestrator's reach and hands the slot a copy", async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerCredential(manifest, 'vespiary');
    const order = join(layout.ordersDir, '1.jwt');
    const secret = join(dir, 'shadow');

    await mkdir(layout.ordersDir, { recursive: true });
    await writeFile(secret, 'root:secret\n', { mode: 0o600 });
    await writeFile(order, 'work-order', { mode: 0o600 });

    const accepted = runScript(script, ['slot', '1']);
    assert.equal(accepted.status, 0, accepted.stderr);
    await assertAccessible(order, false, 'single-use: it is taken');
    const handed = join(dir, 'run', 'slot-1.order');
    const copied = await readFile(handed, 'utf8');
    assert.equal(copied, 'work-order');
    const { mode } = await stat(handed);
    // The directory lets every slot user through: only the owner may read.
    assert.equal(mode & 0o777, 0o400);
    await assertAccessible(join(layout.root, 'spool', 'slot-1'), false);

    await writeFile(order, 'work-order', { mode: 0o600 });
    await link(order, join(layout.ordersDir, 'kept'));
    const linked = runScript(script, ['slot', '1']);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /linked elsewhere/);
    await assertAccessible(handed, false);
    await rm(join(layout.ordersDir, 'kept'));

    await symlink(secret, order);
    const symlinked = runScript(script, ['slot', '1']);
    assert.equal(symlinked.status, 1);
    assert.match(symlinked.stderr, /not a regular file/);
    await assertAccessible(handed, false);
    const untouched = await readFile(secret, 'utf8');
    assert.equal(untouched, 'root:secret\n');

    await writeFile(order, 'x', { mode: 0o644 });
    await chmod(order, 0o644);
    const open = runScript(script, ['slot', '1']);
    assert.equal(open.status, 1);
    assert.match(open.stderr, /mode 644/);

    await writeFile(order, 'x', { mode: 0o600 });
    const foreign = runScript(script, ['slot', '1'], { writer: '999999' });
    assert.equal(foreign.status, 1);
    assert.match(foreign.stderr, /is not its writer's/);

    const strange = runScript(script, ['slot', '1;rm']);
    assert.equal(strange.status, 2);
  });

  it("copies the daemon's environment secret for the orchestrator through the file it checked, and leaves it the daemon's", async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerCredential(manifest, 'vespiary');
    const inbox = join(layout.secretsDir, 'claude');
    const given = join(inbox, 'environment-secret');
    const secret = join(dir, 'shadow');

    await mkdir(inbox, { recursive: true });
    await writeFile(secret, 'root:secret\n', { mode: 0o600 });
    await writeFile(given, 'env-secret', { mode: 0o600 });

    const accepted = runScript(script, ['orchestrator', 'claude']);
    assert.equal(accepted.status, 0, accepted.stderr);
    const copied = await readFile(join(dir, 'run', 'claude.secret'), 'utf8');
    assert.equal(copied, 'env-secret');
    const { mode } = await stat(join(dir, 'run', 'claude.secret'));
    assert.equal(mode & 0o777, 0o400);
    await assertAccessible(given, true, 'restarts read it again');

    await rm(given);
    await symlink(secret, given);
    const linked = runScript(script, ['orchestrator', 'claude']);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /not a regular file/);
    await assertAccessible(join(dir, 'run', 'claude.secret'), false);

    await rm(given);
    await writeFile(given, 'env-secret', { mode: 0o640 });
    await chmod(given, 0o640);
    const open = runScript(script, ['orchestrator', 'claude']);
    assert.equal(open.status, 1);
    assert.match(open.stderr, /mode 640/);

    // A directory the daemon swapped for a link to someone else's.
    const elsewhere = join(dir, 'elsewhere');
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, 'environment-secret'), 'x', {
      mode: 0o600,
    });
    await rm(inbox, { recursive: true });
    await symlink(elsewhere, inbox);
    const swapped = runScript(script, ['orchestrator', 'claude']);
    assert.equal(swapped.status, 1);
    assert.match(swapped.stderr, /no directory/);

    const strange = runScript(script, ['orchestrator', '../claude']);
    assert.equal(strange.status, 2);
  });

  it("copies from the daemon's directory root entered, even when the daemon swaps it for a link right after the check", async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerCredential(manifest, 'vespiary');
    const inbox = join(layout.secretsDir, 'claude');
    const elsewhere = join(dir, 'elsewhere');

    await mkdir(inbox, { recursive: true });
    await mkdir(elsewhere);
    await writeFile(join(inbox, 'environment-secret'), 'env-secret', {
      mode: 0o600,
    });
    await writeFile(join(elsewhere, 'environment-secret'), 'theirs', {
      mode: 0o600,
    });

    const raced = runScript(script, ['orchestrator', 'claude'], {
      swapDir: { dir: inbox, to: elsewhere },
    });
    assert.equal(raced.status, 0, raced.stderr);
    const copied = await readFile(join(dir, 'run', 'claude.secret'), 'utf8');
    assert.equal(copied, 'env-secret');
  });

  it('reads the secret as the daemon, never through a FIFO or a link swapped in after the check', async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerCredential(manifest, 'vespiary');
    const inbox = join(layout.secretsDir, 'claude');
    const given = join(inbox, 'environment-secret');
    const secret = join(dir, 'shadow');
    const handed = join(dir, 'run', 'claude.secret');

    await mkdir(inbox, { recursive: true });
    await writeFile(secret, 'root:secret\n', { mode: 0o600 });
    await writeFile(given, 'env-secret', { mode: 0o600 });

    const fifo = runScript(script, ['orchestrator', 'claude'], {
      swapFile: { name: 'environment-secret', to: 'fifo' },
    });
    assert.equal(fifo.status, 1, 'never waits on a FIFO');
    assert.match(fifo.stderr, /empty/);
    await assertAccessible(handed, false);

    await rm(given);
    await writeFile(given, 'env-secret', { mode: 0o600 });
    const linked = runScript(script, ['orchestrator', 'claude'], {
      swapFile: { name: 'environment-secret', to: secret },
    });
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /unreadable/);
    await assertAccessible(handed, false);
    const orchestratorClaudeExists = await isAccessible(
      join(layout.root, 'spool', 'orchestrator-claude')
    );
    assert.equal(
      orchestratorClaudeExists,
      false,
      'a refusal leaves nothing in the spool'
    );
  });

  it('hands on no more than it checked, though the writer grows the file after the check', async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerCredential(manifest, 'vespiary');
    const inbox = join(layout.secretsDir, 'claude');

    await mkdir(inbox, { recursive: true });
    await mkdir(layout.ordersDir, { recursive: true });
    await writeFile(join(inbox, 'environment-secret'), 'env-secret', {
      mode: 0o600,
    });
    await writeFile(join(layout.ordersDir, '1.jwt'), 'work-order', {
      mode: 0o600,
    });

    const secret = runScript(script, ['orchestrator', 'claude'], {
      growFile: { name: 'environment-secret', bytes: 70_000 },
    });
    assert.equal(secret.status, 1);
    assert.match(secret.stderr, /too large/);
    await assertAccessible(join(dir, 'run', 'claude.secret'), false);
    assert.deepEqual(statAnswers(dir, '/copy'), ['65537'], 'read no more');

    const order = runScript(script, ['slot', '1'], {
      growFile: { name: '/taken', bytes: 70_000 },
    });
    assert.equal(order.status, 1);
    assert.match(order.stderr, /too large/);
    await assertAccessible(join(dir, 'run', 'slot-1.order'), false);
    assert.deepEqual(statAnswers(dir, '/copy'), ['65537'], 'copied no more');
  });

  it('accepts the copy the spawn hook makes of a read-only work order', async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const order = join(dir, 'vendor-order.jwt');

    await mkdir(layout.ordersDir, { recursive: true });
    await mkdir(layout.orchestratorDir, { recursive: true });
    await writeFile(layout.slotsFile, '1\n2\n');
    await writeFile(order, 'work-order', { mode: 0o400 });
    await chmod(order, 0o400);

    const hook = runScript(renderSpawnHook(manifest), [], {
      env: {
        CLAUDE_RUNNER_WORK_ORDER_FILE: order,
        CLAUDE_RUNNER_ORDER_ID: 'order-1',
      },
    });
    assert.equal(hook.status, 0, hook.stderr);
    const copy = await stat(join(layout.ordersDir, '1.jwt'));
    assert.equal(copy.mode & 0o777, 0o600);

    const taken = runScript(renderRunnerCredential(manifest, 'vespiary'), [
      'slot',
      '1',
    ]);
    assert.equal(taken.status, 0, taken.stderr);
    const handed = await readFile(join(dir, 'run', 'slot-1.order'), 'utf8');
    assert.equal(handed, 'work-order');
  });
});

describe('runner start', () => {
  it("runs the binary with root's credential and the daemon's flags, word by word", async () => {
    const manifest = manifestHere();
    const layout = runnerLayout(manifest);
    const script = renderRunnerRun(manifest);

    await mkdir(layout.binDir, { recursive: true });
    await mkdir(layout.slotConfig(1), { recursive: true });
    await mkdir(layout.orchestratorDir, { recursive: true });
    await writeFile(layout.binary, '#!/bin/bash\nprintf "%s\\n" "$@"\n', {
      mode: 0o755,
    });
    await writeFile(
      join(layout.slotConfig(1), 'runner.env'),
      'RUNNER_ARGS=--capacity 1 --client-label office\nXDG_RUNTIME_DIR=/run/user/1\n'
    );
    await writeFile(
      join(layout.orchestratorDir, 'claude.env'),
      'ORCHESTRATOR_ARGS=--min-idle 0\n'
    );

    const slot = runScript(script, ['slot', '1']);
    assert.equal(slot.status, 0, slot.stderr);
    assert.deepEqual(slot.stdout.trim().split('\n'), [
      'self-hosted-runner',
      '--environment-secret-file',
      join(dir, 'run', 'slot-1.order'),
      '--capacity',
      '1',
      '--client-label',
      'office',
    ]);

    const orchestrator = runScript(script, ['orchestrator', 'claude']);
    assert.equal(orchestrator.status, 0, orchestrator.stderr);
    assert.deepEqual(orchestrator.stdout.trim().split('\n'), [
      'self-hosted-runner',
      'orchestrator',
      '--environment-secret-file',
      join(dir, 'run', 'claude.secret'),
      '--min-idle',
      '0',
    ]);

    await writeFile(
      join(layout.slotConfig(1), 'runner.env'),
      'RUNNER_ARGS=--client-label $(id)\n'
    );
    const refused = runScript(script, ['slot', '1']);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /not a plain word/);
    assert.equal(refused.stdout, '');
  });
});
