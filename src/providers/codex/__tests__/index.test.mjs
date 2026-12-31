import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { nudgeText } from '#orchestrator/messages.mjs';
import { classifyPane } from '#orchestrator/pane-input.mjs';

import {
  buildOptions,
  LOGIN_ACCOUNT,
  MCP,
  noSecretIn,
  TOKEN,
} from '../../__tests__/fixtures/build-options.mjs';
import { createCodexAdapter } from '../index.mjs';

describe('codex', () => {
  const adapter = createCodexAdapter();
  const settings = defaultSettings().providers.codex;

  it('runs codex exec --json with the prompt from stdin and the last message to the result file', () => {
    const run = adapter.buildExec(buildOptions({ settings, model: 'gpt-5.5' }));
    assert.equal(run.args[0], 'exec');
    assert.ok(run.args.includes('--json'));
    assert.ok(run.args.includes('--skip-git-repo-check'));
    assert.equal(run.args.at(-1), '-');
    assert.equal(run.args[run.args.indexOf('-o') + 1], '/jobs/j_1/result.md');
    assert.equal(
      run.args[run.args.indexOf('--sandbox') + 1],
      'workspace-write'
    );
    assert.equal(run.args[run.args.indexOf('-C') + 1], '/work/tree');
    assert.equal(run.args[run.args.indexOf('-m') + 1], 'gpt-5.5');
    assert.ok(run.args.includes('sandbox_workspace_write.network_access=true'));
    assert.ok(
      run.args.includes('/repos/demo/.git'),
      'shared git dir is writable'
    );
    noSecretIn(run.args);
  });

  it('runs exec with approval policy never, whatever extraArgs ask for', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings: {
          ...settings,
          extraArgs: [
            '-c',
            'approval_policy="on-request"',
            '--ask-for-approval',
            'untrusted',
            '-a=on-request',
            '--ask-for-approval=on-failure',
            '--profile',
            'asks',
          ],
        },
      })
    );
    const policies = run.args.filter(arg => arg.startsWith('approval_policy='));
    assert.equal(policies.at(-1), 'approval_policy="never"');
    assert.ok(
      run.args.lastIndexOf('approval_policy="never"') >
        run.args.indexOf('--profile')
    );
    assert.ok(!run.args.includes('--ask-for-approval'));
    assert.ok(!run.args.includes('untrusted'));
    assert.ok(!run.args.some(arg => /^(-a|--ask-for-approval)=/.test(arg)));
    assert.equal(run.args.at(-1), '-');
  });

  it('keeps approval policy never when a headless turn resumes its session', () => {
    const run = adapter.buildHeadlessTurn?.(
      buildOptions({ settings, sessionId: 's_1' })
    );
    assert.ok(run);
    const never = run.args.indexOf('approval_policy="never"');
    assert.ok(never > 0);
    assert.ok(never < run.args.indexOf('resume'));
  });

  it('leaves the TUI asking before what its sandbox would block', () => {
    const run = adapter.buildInteractive(
      buildOptions({ settings, account: LOGIN_ACCOUNT })
    );
    assert.equal(
      run.args[run.args.indexOf('--ask-for-approval') + 1],
      'on-request'
    );
    assert.ok(!run.args.includes('approval_policy="never"'));
  });

  it('passes the MCP token by env var name', () => {
    const run = adapter.buildExec(buildOptions({ settings }));
    assert.ok(run.args.includes(`mcp_servers.vespiary.url="${MCP.url}"`));
    assert.ok(
      run.args.includes(
        'mcp_servers.vespiary.bearer_token_env_var="VESPIARY_TOKEN"'
      )
    );
    assert.equal(run.env.VESPIARY_TOKEN, TOKEN);
  });

  it('uses the read-only sandbox without extra writable roots for ro jobs', () => {
    const run = adapter.buildExec(buildOptions({ settings, mode: 'ro' }));
    assert.equal(run.args[run.args.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(!run.args.includes('--add-dir'));
  });

  it('leaves confinement of a review export to the executor sandbox', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        mode: 'ro',
        reviewExport: true,
        cwd: '/scratch/export',
        writableRoots: ['/scratch'],
      })
    );
    assert.equal(
      run.args[run.args.indexOf('--sandbox') + 1],
      'danger-full-access'
    );
    assert.equal(run.args[run.args.indexOf('-C') + 1], '/scratch/export');
    assert.ok(!run.args.includes('--add-dir'));
  });

  it("leaves a job that writes on a node with an agent user to the executor's sandbox", () => {
    const writes = { settings, mode: /** @type {const} */ ('rw') };
    const confined = adapter.buildExec(
      buildOptions({ ...writes, isolated: true, writableRoots: ['/scratch'] })
    );

    assert.equal(
      confined.args[confined.args.indexOf('--sandbox') + 1],
      'danger-full-access'
    );
    assert.ok(!confined.args.includes('--add-dir'));
    assert.equal(confined.confined, true);
    assert.equal(adapter.canCommit?.(settings), false);
  });

  it("keeps Codex's own sandbox for every other run", () => {
    for (const opts of [
      { mode: /** @type {const} */ ('rw'), isolated: false },
      { mode: /** @type {const} */ ('ro'), isolated: true },
    ]) {
      const run = adapter.buildExec(buildOptions({ settings, ...opts }));

      assert.equal(
        run.args[run.args.indexOf('--sandbox') + 1],
        opts.mode === 'ro' ? 'read-only' : 'workspace-write'
      );
      assert.equal(run.confined, false);
    }

    const open = adapter.buildExec(
      buildOptions({
        settings: { ...settings, sandbox: 'danger-full-access' },
        mode: 'rw',
        isolated: true,
      })
    );
    assert.equal(open.confined, false, 'the settings ask for no sandbox');
  });

  it('refuses a confined job that may not use the network, as it cannot keep it off', () => {
    assert.throws(
      () =>
        adapter.buildExec(
          buildOptions({
            settings: { ...settings, networkAccess: false },
            mode: 'rw',
            isolated: true,
          })
        ),
      /networkAccess/
    );
  });

  it('lets agents commit only outside the sandbox, which keeps git metadata read-only', () => {
    assert.equal(adapter.canCommit?.(settings), false);
    assert.equal(
      adapter.canCommit?.({ ...settings, sandbox: 'read-only' }),
      false
    );
    assert.equal(
      adapter.canCommit?.({ ...settings, sandbox: 'danger-full-access' }),
      true
    );
  });

  it('refuses to start the TUI with an API key account, which it would not read', () => {
    const apiKey = {
      id: 'a_1',
      authKind: /** @type {const} */ ('api_key'),
      secret: 'sk-x',
      home: '/acc/a_1',
    };
    assert.throws(
      () =>
        adapter.buildInteractive(buildOptions({ settings, account: apiKey })),
      /headless/
    );
    assert.ok(
      adapter.buildInteractive(
        buildOptions({ settings, account: LOGIN_ACCOUNT })
      ).command
    );
    assert.ok(
      adapter.buildHeadlessTurn?.(buildOptions({ settings, account: apiKey }))
    );
  });

  it("detects Codex's approval overlay but not approval words in ordinary output", () => {
    const idle = '\n› \n  95% context left';
    const nudge = nudgeText({
      requests: [],
      jobs: [],
      approvals: [/** @type {any} */ ({ ref: 'K7Q2', state: 'approved' })],
    });
    for (const line of [
      nudge,
      'Approval K7Q2 was approved by alice.',
      'verdict APPROVED, 2 MINOR findings recorded.',
      'go ahead, I approve the deploy',
      'Allow this request?',
    ]) {
      assert.equal(
        classifyPane(`${line}${idle}`, adapter.paneHints).dialog,
        false,
        line
      );
    }
    const overlay = [
      'Would you like to run the following command?',
      '  $ git push --force',
      '› 1. Yes, proceed',
      '  2. No, and tell Codex what to do differently',
    ].join('\n');
    assert.equal(classifyPane(overlay, adapter.paneHints).dialog, true);
  });

  it('gives each account its own CODEX_HOME', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        account: {
          id: 'a_1',
          authKind: 'api_key',
          secret: 'sk-x',
          home: '/acc/a_1',
        },
      })
    );
    assert.equal(run.env.CODEX_HOME, '/acc/a_1');
    assert.equal(run.env.CODEX_API_KEY, 'sk-x');
    noSecretIn(run.args);
  });
});
