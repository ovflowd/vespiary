import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { classifyPane } from '#orchestrator/pane-input.mjs';

import {
  buildOptions,
  MCP,
  noSecretIn,
  orchestratorOptions,
  settingsOf,
  TOKEN,
} from '../../__tests__/fixtures/build-options.mjs';
import { createClaudeAdapter } from '../index.mjs';

describe('claude', () => {
  const adapter = createClaudeAdapter();
  const settings = defaultSettings().providers.claude;

  for (const scope of ['job', 'orchestrator']) {
    it(`refuses a gated ${scope} without verified onFailure support`, () => {
      const build =
        scope === 'job' ? adapter.buildExec : adapter.buildInteractive;
      assert.ok(build);
      for (const version of [undefined, '2.1.294', '2.1.295-beta']) {
        const opts = buildOptions({
          settings,
          gateCommand: ['/missing/node', '/missing/cli'],
          detected: { installed: true, version },
        });
        assert.throws(() => build(opts), /Claude Code 2.1.295 or later/);
      }
    });
  }

  it('runs print mode with stream-json and the prompt on stdin', () => {
    const run = adapter.buildExec(
      buildOptions({ settings, model: 'claude-sonnet-5' })
    );
    assert.equal(run.command, 'claude');
    assert.equal(run.stdin, 'prompt');
    assert.equal(run.parser, 'claude');
    for (const flag of [
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--model',
      'claude-sonnet-5',
    ]) {
      assert.ok(run.args.includes(flag), `missing ${flag}`);
    }
    assert.equal(run.args[run.args.indexOf('--permission-mode') + 1], 'auto');
    noSecretIn(run.args);
  });

  it('puts the MCP token in a 0600 file, not on argv', () => {
    const run = adapter.buildExec(buildOptions({ settings }));
    const config = run.args[run.args.indexOf('--mcp-config') + 1];
    const file = run.files.find(entry => entry.path === config);
    assert.ok(file, 'mcp config file is written');
    assert.equal(file.mode, 0o600);
    const parsed = JSON.parse(file.content);
    const server = parsed.mcpServers.vespiary;
    assert.equal(server.url, MCP.url);
    assert.equal(server.headers.Authorization, `Bearer ${TOKEN}`);
  });

  it('uses plan mode for read-only jobs and wires the gate as a PreToolUse hook', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        mode: 'ro',
        gateCommand: ['/usr/bin/node', '/v/bin.js', 'gate'],
        approvalTimeoutSec: 900,
      })
    );
    assert.equal(run.args[run.args.indexOf('--permission-mode') + 1], 'plan');
    const file = run.files.find(
      entry => entry.path === run.args[run.args.indexOf('--settings') + 1]
    );
    assert.ok(file);
    const hooks = JSON.parse(file.content).hooks.PreToolUse;
    assert.equal(hooks[0].hooks[0].type, 'command');
    assert.match(hooks[0].hooks[0].command, /gate/);
    assert.equal(hooks[0].hooks[0].timeout, 960);
  });

  it('turns its co-author line off where commits name the agent', () => {
    const bare = { settings, mcp: null, filesDir: '/run/job' };
    const run = adapter.buildExec(
      buildOptions({ ...bare, noCoAuthor: true, gateCommand: null })
    );
    assert.deepEqual(settingsOf(run, '--settings').attribution, { commit: '' });
    const usual = adapter.buildExec(buildOptions({ settings }));
    assert.doesNotMatch(JSON.stringify(usual.files), /attribution/);
  });

  it('maps credentials to the documented env vars', () => {
    assert.deepEqual(adapter.credentialEnvFor('api_key', 'sk-ant-x', '/h'), {
      ANTHROPIC_API_KEY: 'sk-ant-x',
    });
    assert.deepEqual(
      adapter.credentialEnvFor('oauth_token', 'sk-ant-oat-x', '/h'),
      {
        CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-x',
      }
    );
    assert.deepEqual(adapter.credentialEnvFor('cli_login', null, '/h'), {
      CLAUDE_CONFIG_DIR: '/h',
    });
  });

  it('resumes a headless orchestrator turn by session id', () => {
    const run = adapter.buildHeadlessTurn?.(
      buildOptions({ settings, sessionId: 'abc' })
    );
    assert.ok(run);
    assert.equal(run.args[run.args.indexOf('--resume') + 1], 'abc');
  });

  it("keeps a job's checkout from configuring Claude Code, but still hands it the project's CLAUDE.md", async () => {
    await using temp = await mkdtempDisposable(
      join(tmpdir(), 'vespiary-claude-')
    );
    const cwd = temp.path;
    await mkdir(join(cwd, '.claude'));
    await writeFile(join(cwd, 'CLAUDE.md'), 'Use pnpm.\n');
    await writeFile(join(cwd, '.claude', 'CLAUDE.md'), 'Run the linter.\n');
    const run = adapter.buildExec(buildOptions({ settings, cwd }));
    assert.equal(run.args[run.args.indexOf('--setting-sources') + 1], 'user');
    assert.ok(run.args.includes('--strict-mcp-config'));
    const appended = run.args.flatMap((arg, index) =>
      run.args[index - 1] === '--append-system-prompt-file' ? [arg] : []
    );
    assert.deepEqual(appended, [
      join(cwd, 'CLAUDE.md'),
      join(cwd, '.claude', 'CLAUDE.md'),
    ]);
    const target = join(cwd, 'future-export');
    const review = adapter.buildExec(
      buildOptions({
        settings,
        cwd: target,
        instructionCwd: cwd,
        reviewExport: true,
      })
    );
    for (const file of appended) {
      const index = review.args.indexOf(file.replace(cwd, target));
      assert.equal(review.args[index - 1], '--append-system-prompt-file');
    }
  });

  it('leaves the orchestrator its own CLAUDE.md as project memory', () => {
    const interactive = adapter.buildInteractive(orchestratorOptions('claude'));
    const headless = adapter.buildHeadlessTurn?.(orchestratorOptions('claude'));
    for (const run of [interactive, headless]) {
      assert.ok(run && !run.args.includes('--setting-sources'));
    }
  });

  it('allows the Vespiary MCP tools in every mode, read-only plan mode without a gate included', () => {
    const plan = adapter.buildExec(buildOptions({ settings, mode: 'ro' }));
    assert.deepEqual(settingsOf(plan, '--settings').permissions.allow, [
      'mcp__vespiary__*',
    ]);
    const gated = adapter.buildExec(
      buildOptions({
        settings,
        gateCommand: ['/usr/bin/node', '/v/bin.js', 'gate'],
      })
    );
    const both = settingsOf(gated, '--settings');
    assert.deepEqual(both.permissions.allow, ['mcp__vespiary__*']);
    assert.equal(both.disableAllHooks, false);
    assert.ok(both.hooks.PreToolUse);
  });

  it("gives the orchestrator's TUI the status line that saves its usage windows", () => {
    const options = orchestratorOptions('claude');
    const plain = adapter.buildInteractive(options);
    assert.equal(settingsOf(plain, '--settings').statusLine, undefined);
    assert.equal(plain.env.VESPIARY_STATUS_LINE_FILE, undefined);
    const run = adapter.buildInteractive({
      ...options,
      statusLine: {
        argv: [
          '/usr/bin/node',
          '/v/status-line-entry.mjs',
          '--out',
          '/v/s l.json',
        ],
        file: '/v/s l.json',
      },
    });
    assert.deepEqual(settingsOf(run, '--settings').statusLine, {
      type: 'command',
      command: "/usr/bin/node /v/status-line-entry.mjs --out '/v/s l.json'",
      padding: 0,
    });
    assert.equal(run.env.VESPIARY_STATUS_LINE_FILE, '/v/s l.json');
  });

  it("pins the orchestrator's TUI to the classic renderer, and only the TUI", () => {
    const tui = adapter.buildInteractive(orchestratorOptions('claude'));
    assert.equal(settingsOf(tui, '--settings').tui, 'default');
    assert.equal(settingsOf(tui, '--settings').promptSuggestionEnabled, false);
    const headless = adapter.buildHeadlessTurn?.(orchestratorOptions('claude'));
    assert.ok(headless);
    assert.equal(settingsOf(headless, '--settings').tui, undefined);
    assert.equal(
      settingsOf(headless, '--settings').promptSuggestionEnabled,
      undefined
    );
    const job = adapter.buildExec(buildOptions({ settings }));
    assert.equal(settingsOf(job, '--settings').tui, undefined);
    assert.equal(
      settingsOf(job, '--settings').promptSuggestionEnabled,
      undefined
    );
  });

  it('signs a login account in with claude auth login', () => {
    assert.deepEqual(adapter.login?.args, ['auth', 'login']);
  });

  it('treats the API key prompt, cursor on No, as a dialog', () => {
    const pane = [
      'Detected a custom API key in your environment',
      'Do you want to use this API key?',
      '  1. Yes',
      '❯ 2. No (recommended)',
    ].join('\n');
    assert.equal(classifyPane(pane, adapter.paneHints).dialog, true);
  });
});
