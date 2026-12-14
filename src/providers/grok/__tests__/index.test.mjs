import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { defaultSettings } from '#config/settings.mjs';
import { classifyPane } from '#orchestrator/pane.mjs';

import {
  buildOptions,
  noSecretIn,
  orchestratorOptions,
} from '../../__tests__/fixtures/build-options.mjs';
import { roleProblem } from '../../roles.mjs';
import { createGrokAdapter } from '../index.mjs';

describe('grok', () => {
  const adapter = createGrokAdapter();
  const settings = { ...defaultSettings().providers.grok, model: 'grok-4.7' };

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
      'bypassPermissions'
    );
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

  it('falls back to OpenCode with an xai/ model', () => {
    const run = adapter.buildExec(
      buildOptions({
        settings: { ...settings, via: 'opencode' },
        detected: { installed: true, via: 'opencode' },
      })
    );
    assert.equal(run.args[0], 'run');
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
