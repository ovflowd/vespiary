import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { SECTION_SCHEMAS, defaultSettings } from '#config/settings.mjs';
import { classifyPane } from '#orchestrator/pane-input.mjs';

import {
  buildOptions,
  noSecretIn,
  orchestratorOptions,
} from '../../__tests__/fixtures/build-options.mjs';
import { roleProblem } from '../../roles.mjs';
import { createGrokAdapter } from '../index.mjs';
import { grokChecks } from '../permissions.mjs';

describe('grok', () => {
  const adapter = createGrokAdapter();
  const settings = { ...defaultSettings().providers.grok, model: 'grok-4.7' };

  it('reserves Grok permission options in settings and invocations', () => {
    const mode = /** @type {const} */ ('ro');
    const build = (/** @type {string[]} */ extraArgs) =>
      adapter.buildExec(
        buildOptions({
          mode,
          settings: { ...settings, via: 'cli', extraArgs },
        })
      ).args;
    const expected = build(['--debug']);
    for (const flag of [
      '--allow',
      '--allowed-tools',
      '--allowedTools',
      '--deny',
      '--disallowedTools',
      '--disallowed-tools',
      '--tools',
      '--sandbox',
      '--permission-mode',
      '--add-dir',
    ]) {
      const value = flag === '--sandbox' ? 'disabled' : 'Bash';
      for (const args of [[flag, value], [`${flag}=${value}`]]) {
        const extraArgs = [...args, '--debug'];
        assert.equal(
          SECTION_SCHEMAS.providers.safeParse({ grok: { extraArgs } }).success,
          false,
          flag
        );
        assert.deepEqual(build(extraArgs), expected, flag);
      }
    }
  });

  it('runs Grok Build headless with a prompt file and streaming JSON', () => {
    const run = adapter.buildExec(
      buildOptions({ settings, detected: { installed: true, via: 'cli' } })
    );
    assert.equal(run.command, 'grok');
    assert.equal(run.stdin, 'ignore');
    assert.equal(
      run.args[run.args.indexOf('--prompt-file') + 1],
      '/jobs/j_1/prompt.md'
    );
    assert.equal(
      run.args[run.args.indexOf('--output-format') + 1],
      'streaming-json'
    );
    assert.equal(run.args[run.args.indexOf('--cwd') + 1], '/work/tree');
    assert.equal(
      run.args[run.args.indexOf('--permission-mode') + 1],
      'acceptEdits'
    );
    assert.ok(run.args.includes('Edit'));
    assert.ok(run.args.includes('Write'));
    assert.ok(run.args.includes('Bash(git diff *)'));
    assert.ok(!run.args.includes('Bash'));
    assert.ok(!run.args.includes('--always-approve'));

    assert.equal(run.args[run.args.indexOf('-m') + 1], 'grok-4.7');
    noSecretIn(run.args);
  });

  it("writes an orchestrator turn's prompt to a 0600 prompt file and trusts only the orchestrator's folder", () => {
    const opts = {
      ...orchestratorOptions('grok'),
      detected: { installed: true, via: /** @type {const} */ ('cli') },
    };
    const turn = adapter.buildHeadlessTurn?.(opts);
    assert.ok(turn);
    const promptFile = turn.args[turn.args.indexOf('--prompt-file') + 1];
    const file = turn.files.find(entry => entry.path === promptFile);
    assert.equal(file?.content, 'Resume your loop.');
    assert.equal(file?.mode, 0o600);
    assert.ok(turn.args.includes('--trust'));
    assert.ok(adapter.buildInteractive(opts).args.includes('--trust'));
    const job = adapter.buildExec(
      buildOptions({ settings, detected: { installed: true, via: 'cli' } })
    );
    assert.ok(!job.args.includes('--trust'));
  });

  it('refuses an orchestrator without an account home, where its MCP config would go', () => {
    const opts = {
      ...orchestratorOptions('grok'),
      account: null,
      detected: { installed: true, via: /** @type {const} */ ('cli') },
    };
    assert.throws(() => adapter.buildInteractive(opts), /accounts add grok/);
  });

  it('sees Grok Build working, which never shows an Esc hint', () => {
    const pane = '⠋ Reading src/index.ts  12s · send a message to interrupt';
    assert.equal(classifyPane(pane, adapter.paneHints).busy, true);
  });

  it('does not let read-only jobs edit', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings,
        mode: 'ro',
        detected: { installed: true, via: 'cli' },
      })
    );
    assert.equal(
      run.args[run.args.indexOf('--permission-mode') + 1],
      'dontAsk'
    );
  });

  it('limits reviews to read tools and appends operator grants', () => {
    const { args } = adapter.buildExec(
      buildOptions({
        settings: { ...settings, allowRules: ['Bash(cargo test)'] },
        review: true,
      })
    );
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(
      args[args.indexOf('--disallowed-tools') + 1],
      'search_replace,write,Delete,EditNotebook'
    );
    assert.equal(args[args.indexOf('--deny') + 1], 'Edit');
    const rules = args.filter((_, i) => args[i - 1] === '--allow');
    for (const name of [
      'log',
      'show',
      'diff',
      'status',
      'rev-parse',
      'ls-files',
      'grep',
      'cat-file',
      'merge-base',
      'blame',
      'describe',
    ]) {
      assert.ok(rules.includes(`Bash(git ${name} *)`));
    }
    assert.equal(rules.at(-1), 'Bash(cargo test)');
    assert.deepEqual(rules.slice(0, 3), ['Read', 'Grep', 'list_dir']);
    for (const rule of ['Edit', 'Write', 'Bash', 'Bash(git *)']) {
      assert.ok(!rules.includes(rule));
    }
  });

  it('infers checks without granting glob arguments or arbitrary scripts', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'grok-checks-'));
    const checks = [
      ['make', 'verify'],
      ['npm', 'run', '*'],
      ['unsafe;', 'echo'],
    ];
    const absent = await grokChecks(dir.path, checks);
    assert.deepEqual(absent, ['make verify']);
    const scripts = {
      test: 'node --test tests',
      lint: 'eslint .',
      typecheck: 'tsc --noEmit',
      deploy: 'ignored',
    };
    await writeFile(
      join(dir.path, 'package.json'),
      JSON.stringify({ scripts })
    );
    const commands = await grokChecks(dir.path, checks);
    assert.deepEqual(commands, [
      'make verify',
      'npm run test',
      'npm test',
      'node --test',
      'npm run lint',
      'npm run typecheck',
      'npx tsc',
    ]);
  });

  it('falls back to OpenCode with an xai/ model', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings: { ...settings, via: 'opencode' },
        detected: { installed: true, via: 'opencode' },
      })
    );
    assert.equal(run.args[0], 'run');
    assert.ok(!run.args.includes('--allow'));
    assert.equal(
      adapter.configurationError?.('permission required', null, run.args),
      null
    );
    assert.equal(run.args[run.args.indexOf('-m') + 1], 'xai/grok-4.7');
    assert.equal(run.parser, 'grok');
  });

  it('needs a model when it runs through OpenCode', () => {
    const problem = roleProblem('grok', {
      role: 'swarm',
      model: null,
      providers: {
        ...defaultSettings().providers,
        grok: { ...settings, via: 'opencode', model: null },
      },
    });
    assert.ok(problem);
  });

  it('needs a model when via auto falls back to OpenCode', () => {
    const query = {
      role: /** @type {const} */ ('swarm'),
      model: null,
      providers: {
        ...defaultSettings().providers,
        grok: { ...settings, via: 'auto', model: null },
      },
    };
    const fallback = roleProblem('grok', query, {
      installed: true,
      via: 'opencode',
    });
    assert.match(String(fallback), /needs a model/);
    const buildOnly = roleProblem('grok', query, {
      installed: true,
      via: 'cli',
    });
    assert.equal(buildOnly, null);
    assert.equal(roleProblem('grok', query), null);
  });
});
