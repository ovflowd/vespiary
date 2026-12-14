import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const AGENT = join(import.meta.dirname, 'fixtures', 'fake-agent.mjs');
const temp = await mkdtempDisposable(join(tmpdir(), 'vespiary-fake-agent-'));
const dir = temp.path;
after(() => temp.remove());

/**
 * Runs the fake agent with only PATH and `env` in its environment.
 *
 * @param {string[]} args - Agent arguments
 * @param {Record<string, string>} env - Agent environment
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string }>} How it ended and
 *   what it printed
 */
const runAgent = async (args, env) => {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [AGENT, ...args],
      { env: { PATH: process.env.PATH ?? '', ...env } }
    );
    return { code: 0, signal: null, stdout, stderr };
  } catch (error) {
    const failure =
      /** @type {{ code?: number, signal?: string, stdout: string, stderr: string }} */ (
        error
      );
    return {
      code: failure.code ?? null,
      signal: failure.signal ?? null,
      stdout: failure.stdout,
      stderr: failure.stderr,
    };
  }
};

describe('fake agent helper', () => {
  it('echoes argv, streams JSON lines with usage and writes the result file', async () => {
    const result = join(dir, 'result.md');
    const { code, stdout, stderr } = await runAgent(
      ['exec', '-o', result, '--json'],
      {
        FAKE_AGENT_RESULT: 'patched it',
        FAKE_AGENT_STDERR: 'note',
        VESPIARY_TOKEN: 'x',
      }
    );
    assert.equal(code, 0);
    const lines = stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.deepEqual(lines[0].argv, ['exec', '-o', result, '--json']);
    assert.deepEqual(lines[0].env, [
      'FAKE_AGENT_RESULT',
      'FAKE_AGENT_STDERR',
      'VESPIARY_TOKEN',
    ]);
    assert.equal(lines.find(line => line.type === 'usage')?.input_tokens, 1200);
    assert.equal(lines.at(-1).type, 'result');
    assert.equal(stderr.trim(), 'note');
    const written = await readFile(result, 'utf8');
    assert.equal(written, 'patched it\n');
  });

  it('prints the lines file verbatim and exits with the configured code', async () => {
    const linesFile = join(dir, 'lines.jsonl');
    await writeFile(linesFile, '{"type":"custom"}\nplain text\n');

    const custom = await runAgent([], {
      FAKE_AGENT_LINES_FILE: linesFile,
      FAKE_AGENT_EXIT: '3',
    });

    assert.equal(custom.code, 3);
    assert.deepEqual(custom.stdout.trim().split('\n').slice(1), [
      '{"type":"custom"}',
      'plain text',
    ]);
  });

  it('kills itself before writing a result when told to crash', async () => {
    const crashed = await runAgent(['--result', join(dir, 'never.md')], {
      FAKE_AGENT_CRASH: '1',
    });
    assert.equal(crashed.signal, 'SIGKILL');
    await assert.rejects(readFile(join(dir, 'never.md')), { code: 'ENOENT' });
  });
});
