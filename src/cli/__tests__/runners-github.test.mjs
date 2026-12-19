import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createRunnersModule } from '#runners/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';

import { cli } from './fixtures/cli.mjs';

/** @import { TestDaemon } from '#test/types.d.ts' */

const TOKEN = 'github_pat_11CLICLICLICLICLI000000000000000';

describe('vespiary runners for GitHub Actions', () => {
  /** @type {TestDaemon} */
  let d;
  /** @type {string} */
  let node;

  before(async () => {
    const runners = createRunnersModule();

    d = await startTestDaemon({
      // Routes only: the reconciler would drive systemd.
      modules: [{ name: runners.name, routes: runners.routes }],
    });
    const nodes = await d.services.nodes.list();
    node = nodes[0]?.id ?? '';
  });

  after(() => d.stop());

  /**
   * Runs the CLI against the test daemon.
   *
   * @param {string[]} args - The arguments
   * @param {Record<string, string>} [env] - Extra environment
   * @returns {ReturnType<typeof cli>} The result
   */
  const run = (args, env = {}) =>
    cli(args, { env: { VESPIARY_SOCKET: d.socket, ...env }, cwd: d.home });

  it('adds a GitHub pool from flags with a token, warns about what it loosens and never prints the token', async () => {
    const added = await run(
      [
        'runners',
        'add',
        '--accept-terms',
        'github',
        '--node',
        node,
        '--scope',
        'org:acme',
        '--group',
        'ci',
        '--labels',
        'gpu,big',
        '--count',
        '2',
        '--job-timeout',
        '30',
        '--persistent',
        '--github-token',
        'env:RUNNER_TOKEN',
      ],
      { RUNNER_TOKEN: TOKEN }
    );

    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /added github-/);
    assert.match(
      added.stderr + added.stdout,
      /persistent runners keep their registration/
    );
    assert.equal((added.stdout + added.stderr).includes(TOKEN), false);

    const pools = await d.services.runners.listPools();
    const pool = pools.find(item => item.kind === 'github');
    assert.equal(pool?.instances, 2);
    assert.equal(pool?.mcpEnabled, false);
    assert.deepEqual(pool?.options.labels, ['gpu', 'big']);
    assert.equal(pool?.options.jobTimeoutMin, 30);
    const secret = await d.services.runners.revealSecret(pool?.id ?? '');
    assert.deepEqual(JSON.parse(String(secret)), {
      type: 'token',
      token: TOKEN,
    });

    const shown = await run(['runners', 'show', pool?.name ?? '', '--json']);
    assert.equal(shown.code, 0, shown.stderr);
    const body = shown.json();
    assert.deepEqual(body.jobs, []);
    assert.equal(body.warnings.length, 1);
    assert.equal(shown.stdout.includes(TOKEN), false);

    const human = await run(['runners', 'show', pool?.name ?? '']);
    assert.match(human.stdout, /org:acme/);
    assert.match(human.stdout + human.stderr, /no jobs yet/);

    const logs = await run(['runners', 'logs', pool?.name ?? '']);
    assert.notEqual(logs.code, 0);
  });

  it('changes options and swaps the credential for a GitHub App', async () => {
    const pools = await d.services.runners.listPools();
    const pool = pools.find(item => item.kind === 'github');
    const key = `-----BEGIN RSA PRIVATE KEY-----\nMIIfake${'A'.repeat(80)}\n-----END RSA PRIVATE KEY-----`;
    const set = await run(
      [
        'runners',
        'set',
        pool?.name ?? '',
        '--count',
        '1',
        '--allow-public',
        '--app-id',
        '42',
        '--app-key',
        'env:APP_KEY',
        '--installation-id',
        '7',
      ],
      { APP_KEY: key }
    );

    assert.equal(set.code, 0, set.stderr);
    assert.match(set.stderr + set.stdout, /allowPublic/);
    const updated = await d.services.runners.getPool(pool?.id ?? '');
    assert.equal(updated.instances, 1);
    assert.equal(updated.options.allowPublic, true);
    assert.equal(updated.secretVersion, 2);
    const secret = await d.services.runners.revealSecret(updated.id);
    assert.deepEqual(JSON.parse(String(secret)), {
      type: 'app',
      appId: 42,
      privateKey: key,
      installationId: 7,
    });

    const both = await run(
      [
        'runners',
        'set',
        pool?.name ?? '',
        '--app-id',
        '1',
        '--github-token',
        'env:X',
      ],
      { X: TOKEN }
    );
    assert.notEqual(both.code, 0);
    assert.match(both.stderr, /not both/);

    const scope = await run([
      'runners',
      'set',
      pool?.name ?? '',
      '--scope',
      'nope',
    ]);
    assert.notEqual(scope.code, 0);
    assert.match(scope.stderr, /invalid github runner options/);
  });

  it('registers with a git account by label, refusing one that cannot register runners', async () => {
    const pools = await d.services.runners.listPools();
    const pool = pools.find(item => item.kind === 'github');
    const name = pool?.name ?? '';
    const id = pool?.id ?? '';
    const account = await d.services.git.createAccount({
      label: 'acme-ci',
      host: 'github.com',
      hostType: 'github',
      method: 'token',
      secret: TOKEN,
    });
    await d.services.git.createAccount({
      label: 'lab',
      host: 'gitlab.com',
      hostType: 'gitlab',
      method: 'token',
      secret: 'glpat-xxxxxxxxxxxxxxxxxxxx',
    });

    const set = await run(['runners', 'set', name, '--account', 'acme-ci']);
    assert.equal(set.code, 0, set.stderr);
    const updated = await d.services.runners.getPool(id);
    assert.equal(updated.options.account, account.id);
    const shown = await run(['runners', 'show', name]);
    assert.match(shown.stdout, new RegExp(`git account ${account.id}`));

    const gitlab = await run(['runners', 'set', name, '--account', 'lab']);
    assert.notEqual(gitlab.code, 0);
    assert.match(gitlab.stderr, /runners need a github\.com account/);

    // A credential of its own the server refuses leaves the account in use.
    const refused = await run(
      [
        'runners',
        'set',
        name,
        '--account',
        'none',
        '--github-token',
        'env:BAD',
      ],
      { BAD: 'not a token' }
    );
    assert.notEqual(refused.code, 0);
    const kept = await d.services.runners.getPool(id);
    assert.equal(kept.options.account, account.id);

    const cleared = await run(['runners', 'set', name, '--account', 'none']);
    assert.equal(cleared.code, 0, cleared.stderr);
    const back = await d.services.runners.getPool(id);
    assert.equal(back.options.account, null);
  });

  it('puts an option back to its default with --option key=', async () => {
    const pools = await d.services.runners.listPools();
    const pool = pools.find(item => item.kind === 'github');
    const limited = await run([
      'runners',
      'set',
      pool?.name ?? '',
      '--memory',
      '8G',
    ]);
    assert.equal(limited.code, 0, limited.stderr);

    const cleared = await run([
      'runners',
      'set',
      pool?.name ?? '',
      '--option',
      'memory=',
    ]);
    assert.equal(cleared.code, 0, cleared.stderr);
    const back = await d.services.runners.getPool(pool?.id ?? '');
    assert.equal('memory' in back.options, false);
  });

  it('prints the GitHub install plan, alone or on top of Claude slots', async () => {
    const plan = await run([
      'install',
      'runners',
      '--kind',
      'github',
      '--max-slots',
      '2',
      '--arch',
      'x64',
      '--print',
    ]);

    assert.equal(plan.code, 0, plan.stderr);
    assert.match(plan.stdout, /useradd .* vespiary-ci-2/);
    assert.match(plan.stdout, /vespiary-ci@\.service/);
    assert.doesNotMatch(plan.stdout, /vespiary-runner-orch/);

    const claude = await run(['install', 'runners', '--print']);
    assert.notEqual(claude.code, 0);
    assert.match(claude.stderr, /--instances/);
  });
});
