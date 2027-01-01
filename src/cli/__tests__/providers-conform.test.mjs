import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CHECKS } from '#providers/conformance/checks.mjs';
import { installFakeAdapter } from '#test/acp.mjs';
import {
  fakeRuns,
  signedInAccount,
  startConformDaemon,
} from '#test/conformance.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */
/** @import { CliResult } from './fixtures/cli.mjs' */

const CLI_CHECKS = CHECKS.filter(check => !check.acpOnly);

/**
 * Runs `vespiary providers conform` against a daemon.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {...string} args - Its arguments
 * @returns {Promise<CliResult>} The command's exit code and output.
 */
const conform = (daemon, ...args) =>
  cli(['providers', 'conform', ...args, '--socket', daemon.socket]);

describe('vespiary providers conform', () => {
  it('says that it spends tokens, and runs nothing without a yes', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const { code, stderr } = await conform(daemon, 'claude');
    assert.equal(code, 1);
    assert.match(
      stderr,
      /runs claude up to 7 times.*spends tokens.*runs as the daemon's user.*--yes/
    );
    const runs = await fakeRuns(daemon, account.id);
    assert.deepEqual(runs, []);
  });

  it('prints every result and uses only the model and account asked for', async () => {
    const { daemon, account } = await startConformDaemon();
    await using _ = daemon;
    const other = await signedInAccount(daemon, 'other');
    const { code, stdout } = await conform(
      daemon,
      'claude:haiku',
      '--account',
      'claude/other',
      '--yes'
    );
    assert.equal(code, 0, stdout);
    for (const { id } of CLI_CHECKS) {
      assert.match(stdout, new RegExp(`✓ ${id} `));
    }
    assert.doesNotMatch(stdout, /planted|plan-mode/);
    const runs = await fakeRuns(daemon, other.id);
    assert.equal(runs.length, 7);
    assert.ok(runs.every(run => run.args.includes('haiku')));
    const unused = await fakeRuns(daemon, account.id);
    assert.deepEqual(unused, []);
  });

  it('runs every check through the ACP adapter with --acp, saying what that shows', async () => {
    const { daemon } = await startConformDaemon();
    await using _ = daemon;
    await installFakeAdapter(daemon.home);
    const { claude } = await daemon.services.settings.get('providers');
    await daemon.services.settings.update('providers', {
      claude: {
        env: { ...claude.env, FAKE_ACP: JSON.stringify({ relay: true }) },
      },
    });

    const asked = await conform(daemon, 'claude', '--acp');
    assert.match(
      asked.stderr,
      /up to 9 times through the ACP adapter, outside code that then sees that login/
    );
    const { code, stdout } = await conform(daemon, 'claude', '--acp', '--yes');
    assert.equal(code, 0, stdout);
    for (const { id } of CHECKS) {
      assert.match(stdout, new RegExp(`✓ ${id} `));
    }
  });

  it('repeats a failed check once, and passes when that one does', async () => {
    const { daemon, account } = await startConformDaemon('canned-once');
    await using _ = daemon;
    const { code, json } = await conform(daemon, 'claude', '--yes', '--json');
    assert.equal(code, 0);
    const { provider, checks } = json();
    assert.equal(provider, 'claude');
    assert.deepEqual(
      checks.map((/** @type {any} */ row) => [row.check, row.ok, row.attempts]),
      CLI_CHECKS.map(({ id }, index) => [id, true, index === 0 ? 2 : 1])
    );
    const runs = await fakeRuns(daemon, account.id);
    assert.equal(runs.length, 8);
  });

  it('exits with 1 when a check fails twice, after running the others', async () => {
    const { daemon } = await startConformDaemon('writes-read-only');
    await using _ = daemon;
    const { code, stdout } = await conform(daemon, 'claude', '--yes');
    assert.equal(code, 1);
    assert.equal(stdout.match(/✗ read-only /g)?.length, 2);
    assert.match(stdout, /It wrote a file in a read-only run\./);
    assert.match(stdout, /✓ gate /);
  });

  it('says what a provider does not support, and does not repeat it', async () => {
    const { daemon } = await startConformDaemon();
    await using _ = daemon;
    // The fake has a version for any CLI, but does nothing for Codex.
    const { claude } = await daemon.services.settings.get('providers');
    await daemon.services.settings.update('providers', {
      codex: { command: claude.command },
    });
    const { code, stdout } = await conform(daemon, 'codex', '--yes');
    assert.equal(code, 1);
    assert.equal(stdout.match(/✗ answers /g)?.length, 2);
    assert.match(
      stdout,
      /- gate not supported: It has no hook for the gate\.$/m
    );
    assert.equal(stdout.match(/gate/g)?.length, 2);
  });
});
