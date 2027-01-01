import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { guardArgs } from '../cli-guard.mjs';

/** @import { Policy } from '../cli-guard.mjs' */

/** @type {Policy} */
const POLICY = {
  cli: '/usr/bin/claude',
  mode: 'plan',
  settings: '/job/claude-settings.json',
  mcpConfig: '/job/mcp.json',
  addDirs: ['/job/scratch'],
  report: '/job/refused',
};

/** What the adapter's SDK passes, in both of its spellings. */
const STARTED = [
  '--output-format',
  'stream-json',
  '--verbose',
  '--input-format',
  'stream-json',
  '--thinking=adaptive',
  '--model=opus',
  '--permission-prompt-tool=stdio',
  '--disallowedTools=AskUserQuestion',
  '--tools=default',
  '--setting-sources=user',
  '--strict-mcp-config',
  '--permission-mode',
  'auto',
  '--include-partial-messages',
  '--add-dir',
  '/job/scratch',
  '--initialize-fields=disallowedTools',
  '--replay-user-messages',
  '',
  '--settings',
  '/job/claude-settings.json',
  '--mcp-config',
  '/job/mcp.json',
];

describe('the guard of Claude Code', () => {
  it('passes the adapter’s start on, in the run’s mode', () => {
    const args = guardArgs(STARTED, POLICY);

    assert.deepEqual(args.slice(-2), ['--permission-mode', 'plan']);
    assert.ok(!args.includes('auto'));
    assert.ok(!args.includes(''));
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  });

  for (const [name, args, reason] of /** @type {const} */ ([
    [
      'the checkout’s settings',
      ['--setting-sources=project'],
      /setting-sources/,
    ],
    ['other settings', ['--settings', '/work/evil.json'], /--settings/],
    ['another MCP file', ['--mcp-config', '/work/.mcp.json'], /mcp-config/],
    ['a folder nobody gave', ['--add-dir', '/'], /add-dir/],
    ['allowed tools', ['--allowedTools=Bash'], /argument --allowedTools/],
    ['bypass', ['--dangerously-skip-permissions'], /dangerously/],
    [
      'bypass to be allowed',
      ['--allow-dangerously-skip-permissions'],
      /bypassing/,
    ],
    ['another prompt tool', ['--permission-prompt-tool=mcp'], /prompt-tool/],
    ['settings over stdin', ['--initialize-fields=settings'], /stdin|checked/],
    ['a prompt', ['do it'], /argument do it/],
    ['an unknown flag', ['--plugin-dir', '/work'], /argument --plugin-dir/],
    ['a value on a switch', ['--verbose=1'], /argument --verbose/],
  ])) {
    it(`refuses ${name}`, () => {
      assert.throws(() => guardArgs([...STARTED, ...args], POLICY), reason);
    });
  }

  it('refuses a start without the isolation, and other commands', () => {
    const without = STARTED.filter(arg => arg !== '--strict-mcp-config');

    assert.throws(() => guardArgs(without, POLICY), /strict-mcp-config/);
    assert.throws(
      () => guardArgs(['auth', 'status', '--json'], POLICY),
      /argument auth/
    );
  });

  it('allows bypass to a run that has it', () => {
    const args = guardArgs(
      [...STARTED, '--allow-dangerously-skip-permissions'],
      { ...POLICY, mode: 'bypassPermissions' }
    );

    assert.ok(args.includes('--allow-dangerously-skip-permissions'));
  });
});
