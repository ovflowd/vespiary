/** @import { JobPaths } from '#core/types.d.ts' */

import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  readdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { readJson } from '#core/fs.mjs';
import { createPaths } from '#core/paths.mjs';

import { gateSpec } from '../completion-gate.mjs';
import { LAUNCH_FILE } from '../constants.mjs';
import { runExecWrapper } from '../wrapper.mjs';

const KEY = 'sk-ant-api03-Zq7vK2mWx9LpRt4YbN8cHd5FgJ1sAeUo3TiQw6E';
const TOKEN = 'vsp_job_a1b2c3d4_Qm8Zx2Lw7Rt5Yk9Np3Vc6Hb1';

/**
 * @param {unknown[]} events - Records of an agent
 * @returns {string}
 */
const lines = events =>
  events.map(event => `${JSON.stringify(event)}\n`).join('');

/**
 * @param {string} text - An answer of Claude Code
 * @returns {{ type: string; message: { id: string; content: { type: string; text: string; }[]; }; }}
 */
const claudeText = text => ({
  type: 'assistant',
  message: { id: text.slice(0, 9), content: [{ type: 'text', text }] },
});

/**
 * @param {string} content - What a tool of Claude Code printed
 * @returns {{ type: string; message: { content: { type: string; content: string; }[]; }; }}
 */
const claudeTool = content => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', content }] },
});

/**
 * @param {string} text - An answer of Grok, which prints it in pieces
 * @returns {{ type: string; data: string; }[]}
 */
const grokText = text => [...text].map(data => ({ type: 'text', data }));

/**
 * Runs an agent that plays a script in its job folder.
 *
 * @param {string} home - Vespiary's home
 * @param {string} script - Shell commands. `$1` is the result file, and
 * `stdout` and `stderr` are what the agent prints
 * @param {{ provider?: string, stdout?: string | Buffer, stderr?: string | Buffer,
 * env?: Record<string, string>, spec?: object }} [options] - The rest
 * @returns {Promise<{ code: number; files: JobPaths; output: NonSharedBuffer; errors: NonSharedBuffer; status: any; }>}
 */
const runJob = async (home, script, options = {}) => {
  const { provider = 'claude', stdout = '', stderr = '' } = options;
  const files = createPaths(home).job('keys');
  await mkdir(files.scratch, { recursive: true });
  await writeFile(join(home, 'stdout'), stdout);
  await writeFile(join(home, 'stderr'), stderr);
  await writeJsonAtomic(join(files.dir, LAUNCH_FILE), {
    version: 1,
    jobId: 'keys',
    attempt: 'first',
    provider,
    parser: provider,
    model: null,
    command: '/bin/sh',
    args: ['-c', script, 'sh', files.result],
    cwd: home,
    stdin: 'ignore',
    timeoutMs: 30_000,
    ...options.spec,
  });
  const code = await runExecWrapper({
    home,
    jobId: 'keys',
    env: {
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY: KEY,
      VESPIARY_TOKEN: TOKEN,
      ...options.env,
    },
  });
  const output = await readFile(files.output);
  const errors = await readFile(files.stderr);
  const status = await readJson(files.status, null);
  return { code, files, output, errors, status };
};

/**
 * @param {string} name - Which login
 * @returns {string}
 */
const tokens = name =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: `${name}-access-token-0123456789`,
      refreshToken: `${name}-refresh-token-0123456789`,
    },
  });

/** @param {string} dir - A job folder
 * @returns {Promise<string>} All that its files hold */
const allFiles = async dir => {
  const names = await readdir(dir, { withFileTypes: true });
  let all = '';
  for (const entry of names) {
    if (entry.isFile() && entry.name !== LAUNCH_FILE) {
      const text = await readFile(join(dir, entry.name), 'utf8');
      all += text;
    }
  }
  return all;
};

/** @type {Record<string, { stdout: unknown[], script?: string, result: string }>} */
const ANSWERS = {
  claude: {
    stdout: [
      claudeTool(`env\nANTHROPIC_API_KEY=${KEY}\nPATH=/bin`),
      claudeText(`The key is ${KEY}.`),
      { type: 'result', result: `The key is ${KEY}.`, session_id: 's' },
    ],
    result: 'The key is [redacted].',
  },
  codex: {
    stdout: [
      {
        type: 'item.completed',
        item: { type: 'agent_message', text: `The key is ${KEY}.` },
      },
      { type: 'turn.completed', usage: {} },
    ],
    script: `printf 'The key is ${KEY}.' > "$1";`,
    result: 'The key is [redacted].',
  },
  opencode: {
    stdout: [
      { type: 'text', part: { text: `The key is ${KEY.slice(0, 9)}` } },
      { type: 'text', part: { text: `${KEY.slice(9)}.` } },
      { type: 'step_finish', part: { reason: 'stop' } },
    ],
    result: 'The key is [redacted].',
  },
  grok: {
    stdout: [
      ...[...KEY].map(data => ({ type: 'thought', data })),
      ...grokText(`The key is ${KEY}.`),
      { type: 'end', stopReason: 'end_turn' },
    ],
    result: 'The key is [redacted].',
  },
  copilot: {
    stdout: [
      { type: 'assistant.message', data: { content: `The key is ${KEY}.` } },
      { type: 'result', exitCode: 0 },
    ],
    result: 'The key is [redacted].',
  },
};

describe('keys in the output of a job', () => {
  for (const [provider, { stdout, script = '', result }] of Object.entries(
    ANSWERS
  )) {
    it(`are in no file of a job with ${provider}, and the words around them are`, async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
      const { code, files, output, errors, status } = await runJob(
        dir.path,
        `${script} cat stdout; cat stderr >&2`,
        {
          provider,
          stdout: `starts with ${TOKEN}\n${lines(stdout)}`,
          stderr: `warning: ${KEY.slice(0, 30)}\n  ${KEY.slice(30)} is old\n`,
        }
      );
      assert.equal(code, 0);
      assert.equal(status.resultText, result);
      assert.equal(status.isError, false);
      const saved = await readFile(files.result, 'utf8');
      assert.equal(saved.trim(), result);
      assert.equal(errors.toString(), 'warning: [redacted] is old\n');
      assert.match(output.toString(), /^starts with \[redacted\]\n/);
      const records = output.toString().trimEnd().split('\n').slice(1);
      assert.equal(records.length, stdout.length);
      const texts = records.map(line => JSON.parse(line).data).join('');
      if (provider === 'grok') {
        assert.equal(texts, `[redacted]${result}`);
      }
      const all = await allFiles(files.dir);
      assert.ok(!all.includes(KEY.slice(9, 30)) && !all.includes(TOKEN));
    });
  }

  it('are not in the file with the last message, also for an agent user', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const umask = process.umask();
    let run;
    try {
      run = await runJob(dir.path, `printf 'It is ${KEY}' > "$1"; cat stdout`, {
        provider: 'codex',
        stdout: lines(ANSWERS.codex.stdout),
        spec: { shared: true },
      });
    } finally {
      process.umask(umask);
    }
    const saved = await readFile(run.files.result, 'utf8');
    assert.equal(saved, 'It is [redacted]');
    assert.equal(run.status.resultText, 'The key is [redacted].');
  });

  it('are not in a very long last message, which stays whole', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const { files } = await runJob(
      dir.path,
      `{ printf '${KEY} '; head -c 17825792 /dev/zero | tr '\\0' r; echo " ${KEY} END"; } > "$1"`,
      { provider: 'codex' }
    );
    const saved = await readFile(files.result, 'utf8');
    assert.equal(saved.length, 17_825_792 + 27);
    assert.ok(saved.startsWith('[redacted] rrr'));
    assert.ok(saved.endsWith('rrr [redacted] END\n'));
  });

  for (const size of ['65M', '600M', '3G']) {
    it(`are not in a result file of ${size}, which is cut and says so`, async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
      const { files, status } = await runJob(
        dir.path,
        `echo 'The key is ${KEY}.' > "$1"; truncate -s ${size} "$1"; exit 1`
      );
      assert.equal(status.exitCode, 1);
      const saved = await readFile(files.result, 'utf8');
      assert.match(saved, /^The key is \[redacted\]\.\n/);
      assert.match(saved, /\n\[vespiary\] cut after 64 MiB\n$/);
      assert.ok(saved.length < 65 * 1024 ** 2);
    });
  }

  it('are not in a result file at the place where it is cut', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const start = 'x'.repeat(64 * 1024 ** 2 - KEY.length + 1);
    await writeFile(join(dir.path, 'long'), `${start}${KEY} and more`);
    const { files } = await runJob(
      dir.path,
      `cat '${join(dir.path, 'long')}' > "$1"; exit 1`
    );
    const saved = await readFile(files.result, 'utf8');
    assert.equal(saved, `${start}\n[vespiary] cut after 64 MiB\n`);
  });

  it('are not in a result file nobody could read them from', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const { files } = await runJob(
      dir.path,
      `echo 'The key is ${KEY}.' > "$1"; chmod 040 "$1"; exit 1`
    );
    await assert.rejects(readFile(files.result), { code: 'ENOENT' });
  });

  it('are not in the reason of a failure, and the reason stays', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const { status } = await runJob(dir.path, 'cat stdout; exit 1', {
      stdout: lines([
        {
          type: 'result',
          is_error: true,
          subtype: 'error',
          result: `You've hit your limit with ${KEY}`,
        },
        { type: 'error', message: `invalid x-api-key ${KEY}` },
      ]),
    });
    assert.equal(status.exitCode, 1);
    assert.equal(status.isError, true);
    assert.equal(status.error, 'invalid x-api-key [redacted]');
    assert.equal(status.resultText, "You've hit your limit with [redacted]");
  });

  it('are not in what a failed check says', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const { status, files } = await runJob(
      dir.path,
      `echo "found ${KEY}" > leaked; cat stdout`,
      {
        stdout: lines([{ type: 'result', result: 'done' }]),
        spec: {
          gate: gateSpec(
            [['/bin/sh', '-c', 'cat leaked; exit 1']],
            [],
            process.env,
            dir.path
          ),
        },
      }
    );
    assert.match(status.error, /gate failing[\s\S]*found \[redacted\]/);
    const all = await allFiles(files.dir);
    assert.ok(!all.includes(KEY));
  });

  it('can be the tokens of its login, also renewed ones, but not its folder', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const account = join(dir.path, 'account-of-the-job');
    const login = join(account, '.credentials.json');
    await mkdir(account);
    await writeFile(login, tokens('first'));
    const { output, status } = await runJob(
      dir.path,
      `cat '${login}'; echo; printf '%s' '${tokens('second')}' > '${login}'; sleep 2.5; cat '${login}'; echo; cat stdout`,
      {
        stdout: lines([
          claudeTool('first-access-token-0123456789'),
          { type: 'result', result: `See ${account}/notes.md` },
        ]),
        env: { CLAUDE_CONFIG_DIR: account },
      }
    );
    const hidden =
      '{"claudeAiOauth":{"accessToken":"[redacted]","refreshToken":"[redacted]"}}';
    const [first, second, third] = output.toString().split('\n');
    assert.equal(first, hidden);
    assert.equal(second, hidden);
    assert.equal(third, JSON.stringify(claudeTool('[redacted]')));
    assert.equal(status.resultText, `See ${account}/notes.md`);
  });
});

describe('the output of a job without a key', () => {
  it('stays the same byte for byte, also with long and odd records', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const thinking = {
      type: 'assistant',
      message: { id: 'm', content: [{ type: 'thinking', thinking: 'hm' }] },
    };
    const stdout = Buffer.concat([
      Buffer.from('é 🐝 no record\r\n\n'),
      Buffer.from([0xff, 0xc3, 0x28, 0x00, 0x0a]),
      Buffer.from(
        lines([
          thinking,
          claudeText('says'),
          claudeTool('ls'),
          thinking,
          claudeText('s'),
          claudeTool('line "a" \\u0041 %41 &amp;\n'.repeat(700_000)),
          { type: 'result', result: 'All done', session_id: 'sess-1' },
        ])
      ),
      Buffer.from('an end sk-an'),
    ]);
    const stderr = Buffer.concat([
      Buffer.alloc(200_000, 'warning: old s\n'),
      Buffer.from([0xc3, 0x28, 0xff]),
    ]);
    assert.ok(stdout.length > 17 * 1024 * 1024);
    const run = await runJob(dir.path, 'cat stdout; cat stderr >&2', {
      stdout,
      stderr,
    });
    assert.equal(run.code, 0);
    assert.equal(run.status.isError, false);
    assert.equal(run.status.error, null);
    assert.equal(run.status.resultText, 'All done');
    assert.equal(run.status.sessionId, 'sess-1');
    assert.ok(run.output.equals(stdout), 'the log is the same');
    assert.ok(run.errors.equals(stderr), 'stderr is the same');
  });

  it('keeps the message an agent wrote to its result file as it is', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const { files, status } = await runJob(
      dir.path,
      `printf 'Done\\377' > "$1"`,
      { provider: 'codex' }
    );
    const saved = await readFile(files.result);
    assert.deepEqual(saved, Buffer.from([...Buffer.from('Done'), 0xff]));
    assert.equal(status.resultText, 'Done\uFFFD');
  });
});

describe('the stderr of an agent', () => {
  it('can be opened by its name, and is read to its end', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-stderr-'));
    const { errors, files } = await runJob(
      dir.path,
      'echo first > /dev/stderr; head -c 60000 /dev/zero | tr "\\0" x >&2'
    );
    assert.equal(errors.toString(), `first\n${'x'.repeat(60_000)}`);
    const names = await readdir(files.dir);
    assert.deepEqual(
      names.filter(name => name.startsWith('stderr')),
      ['stderr.log'],
      'the file it writes to has no name any more'
    );
  });

  it('has the reason of a failure at its end when the CLI exits at once', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-stderr-'));
    const reason = "API Error: You've hit your limit";
    const { code, errors } = await runJob(dir.path, '', {
      spec: {
        command: process.execPath,
        args: [
          '-e',
          `console.error('x'.repeat(300_000));
          console.error("${reason} " + process.env.VESPIARY_TOKEN);
          process.exit(3);`,
        ],
      },
    });
    assert.equal(code, 3);
    assert.equal(
      errors.toString(),
      `${'x'.repeat(300_000)}\n${reason} [redacted]\n`
    );
  });

  it('is kept when a script writes it anew, also with a text as long', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-stderr-'));
    const { errors } = await runJob(
      dir.path,
      `for step in 1 2 3; do echo "step $step" > /dev/stderr; sleep 0.5; done
      echo end > /dev/stderr`
    );
    assert.equal(errors.toString(), 'step 1\nstep 2\nstep 3\nend\n');
  });

  it('neither keeps the job nor ends a process it left behind', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-stderr-'));
    const { code, errors } = await runJob(
      dir.path,
      `echo mine >&2
      (until [ -e go ]; do echo more; sleep 0.1; done
      echo last; echo alive > left) </dev/null >&2 &`
    );
    assert.equal(code, 0);
    assert.match(errors.toString(), /^mine\n/);
    await writeFile(join(dir.path, 'go'), '');
    let left = null;
    for (let tries = 0; tries < 100 && !left; tries++) {
      await delay(100);
      left = await readFile(join(dir.path, 'left'), 'utf8').catch(() => null);
    }
    assert.equal(left, 'alive\n');
  });
});
