import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { buildClaudeExec } from '#providers/claude/invocation.mjs';

import { claudeSession } from '../flags.mjs';

/** @import { BuildOptions } from '../../types.d.ts' */

/**
 * The invocation of a job with every option that adds a flag.
 *
 * @param {Partial<BuildOptions>} [change] - Others
 * @returns {Promise<string[]>} Its arguments
 */
const jobArgs = async change => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'acp-flags-'));
  await writeFile(join(dir.path, 'CLAUDE.md'), 'Rules.\n');
  const run = buildClaudeExec({
    cwd: dir.path,
    settings: {
      command: 'claude',
      permissionMode: 'auto',
      extraArgs: [],
      env: {},
    },
    mode: 'rw',
    model: 'opus',
    effort: 'high',
    sessionId: 'VESPIARY_RESUME_SESSION',
    mcp: { url: 'http://127.0.0.1:1/mcp', token: 'vsp_made_up' },
    gateCommand: ['node', 'gate'],
    detected: { installed: true, version: '2.1.353' },
    filesDir: '/job',
    writableRoots: ['/job/scratch', '/repo/.git'],
    noCoAuthor: true,
    ...change,
  });

  return run.args;
};

describe('the session of a job’s command', () => {
  it('has a form for every flag a job gets', async () => {
    const args = await jobArgs();
    const mapped = claudeSession(args);

    assert.ok('session' in mapped, JSON.stringify(mapped));
    const { promptFiles, ...session } = mapped.session;
    assert.equal(promptFiles.length, 1);
    assert.deepEqual(session, {
      resume: 'VESPIARY_RESUME_SESSION',
      mode: 'auto',
      mcpConfig: '/job/mcp.json',
      settings: '/job/claude-settings.json',
      effort: 'high',
      model: 'opus',
      addDirs: ['/job/scratch', '/repo/.git'],
    });
  });

  it('keeps a read-only job in plan mode', async () => {
    const args = await jobArgs({ mode: 'ro' });
    const mapped = claudeSession(args);

    assert.ok('session' in mapped);
    assert.equal(mapped.session.mode, 'plan');
  });

  for (const [name, change, unmapped] of /** @type {const} */ ([
    ['a new flag', ['--max-turns', '3'], '--max-turns'],
    ['a flag without a value', ['--betas'], '--betas'],
    ['a flag twice', ['--model', 'sonnet'], '--model'],
    ['other setting sources', ['--setting-sources', 'project'], 'sources'],
  ])) {
    it(`leaves ${name} to the CLI`, async () => {
      const args = await jobArgs();
      const mapped = claudeSession([...args, ...change]);

      assert.ok('unmapped' in mapped);
      assert.match(mapped.unmapped, new RegExp(unmapped));
    });
  }

  it('leaves a mode the adapter lacks, and an open checkout', async () => {
    const args = await jobArgs();
    const dontAsk = args.map(arg => (arg === 'auto' ? 'dontAsk' : arg));
    const open = args.filter(arg => arg !== '--strict-mcp-config');

    assert.deepEqual(claudeSession(dontAsk), {
      unmapped: '--permission-mode dontAsk',
    });
    assert.deepEqual(claudeSession(open), {
      unmapped: 'a run without --strict-mcp-config',
    });
  });
});
