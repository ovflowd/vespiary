import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { CLI_ENTRY } from '#core/shell.mjs';
import { parseClaudeLine } from '#providers/claude/parser.mjs';
import { FAKE_ADAPTER, logLines, writeAcpCli } from '#test/acp.mjs';

const MODE = ['--permission-mode', 'auto'];

/**
 * A job's command with its files, as `buildClaudeExec` gives it.
 *
 * @param {string} dir - The test's folder
 * @returns {string[]} The arguments
 */
const jobArgs = dir => [
  '-p',
  '--output-format',
  'stream-json',
  '--verbose',
  '--setting-sources',
  'user',
  '--strict-mcp-config',
  ...MODE,
  '--mcp-config',
  join(dir, 'mcp.json'),
  '--settings',
  join(dir, 'claude-settings.json'),
  '--model',
  'claude-sonnet-5',
  '--add-dir',
  join(dir, 'scratch'),
  '--append-system-prompt-file',
  join(dir, 'CLAUDE.md'),
];

/**
 * Runs `vespiary acp-run` with the fakes, as the wrapper runs a job.
 *
 * @param {Record<string, unknown>} [scenario] - What the adapter does
 * @param {{ args?: (dir: string) => string[], options?: string[],
 * env?: Record<string, string> }} [change] - Other arguments or environment
 * @returns {Promise<{ code: number, records: any[], stderr: string,
 * messages: any[], started: string[], left: string[] }>} What came of it
 */
const bridge = async (scenario = {}, change = {}) => {
  await using folder = await mkdtempDisposable(join(tmpdir(), 'acp-run-'));
  const dir = folder.path;
  const command = join(dir, 'claude-cli');
  await writeAcpCli(command);
  await writeFile(join(dir, 'CLAUDE.md'), 'Be brief.\n');
  const child = spawn(
    process.execPath,
    [
      CLI_ENTRY,
      'acp-run',
      ...(change.options ?? []),
      FAKE_ADAPTER,
      command,
      ...(change.args ?? jobArgs)(dir),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        FAKE_ACP: JSON.stringify(scenario),
        FAKE_ACP_LOG: join(dir, 'acp.log'),
        FAKE_CLI_LOG: join(dir, 'cli.log'),
        ...change.env,
      },
    }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk;
  });
  child.stderr.on('data', chunk => {
    stderr += chunk;
  });
  child.stdin.end('do the thing');
  const [code] = await once(child, 'close');
  const messages = await logLines(join(dir, 'acp.log'));
  const started = await logLines(join(dir, 'cli.log'));
  const names = await readdir(dir);

  return {
    code,
    records: stdout
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line)),
    stderr: stderr.replaceAll(dir, '<dir>'),
    messages: messages.map(line => JSON.parse(line.replaceAll(dir, '<dir>'))),
    started: started.map(line => line.replaceAll(dir, '<dir>')),
    left: names.filter(name => name.startsWith('vsp-acp-')),
  };
};

/**
 * @param {any[]} messages - What the adapter received
 * @param {string} method - A method
 * @returns {any} The parameters of its first call
 */
const params = (messages, method) =>
  messages.find(message => message.method === method)?.params;

describe('vespiary acp-run', () => {
  it('prints what the CLI would, for the same parser', async () => {
    const run = await bridge();

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(
      run.records.map(record => record.type),
      ['system', 'assistant', 'result'],
      'without the prompt the adapter replays'
    );
    const events = run.records.map(record =>
      parseClaudeLine(JSON.stringify(record))
    );
    assert.equal(events[0]?.sessionId, 'sess-acp');
    assert.equal(events[2]?.text, 'through the adapter');
    assert.equal(events[2]?.usage?.scope, 'total');
    assert.deepEqual(run.left, [], 'the bridge removes its folder');
  });

  it('gives the adapter what the flags said, and no token or server', async () => {
    const run = await bridge();
    const opened = params(run.messages, 'session/new');

    assert.deepEqual(opened.mcpServers, []);
    assert.deepEqual(opened.additionalDirectories, ['<dir>/scratch']);
    assert.equal(opened._meta.systemPrompt.append, 'Be brief.\n');
    assert.deepEqual(opened._meta.claudeCode.options, {
      settingSources: ['user'],
      strictMcpConfig: true,
      extraArgs: {
        settings: '<dir>/claude-settings.json',
        'mcp-config': '<dir>/mcp.json',
      },
      model: 'claude-sonnet-5',
      allowDangerouslySkipPermissions: false,
      askWhenAutoModeCannotCheck: false,
    });
    assert.deepEqual(params(run.messages, 'session/set_mode'), {
      sessionId: 'sess-acp',
      modeId: 'auto',
    });
    assert.deepEqual(params(run.messages, 'session/prompt').prompt, [
      { type: 'text', text: 'do the thing' },
    ]);
  });

  it('starts Claude Code only through its guard, in the run’s mode', async () => {
    const read = await bridge(
      {},
      {
        args: dir => jobArgs(dir).map(arg => (arg === 'auto' ? 'plan' : arg)),
        env: { NODE_OPTIONS: '--no-warnings' },
      }
    );

    assert.equal(read.code, 0, read.stderr);
    assert.equal(read.started.length, 1);
    assert.match(read.started[0], /\|--permission-mode\|plan\|guard= node=/);
    assert.doesNotMatch(read.started[0], /\|auto\|/);
    assert.match(read.started[0], /node=--no-warnings$/);
    assert.match(read.started[0], /\|--setting-sources\|user\|/);
  });

  it('refuses the adapter the CLI’s other commands', async () => {
    const run = await bridge({ auth: true }, { env: { FAKE_CLI_AUTH: '1' } });

    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.messages.some(message => message.auth === 'refused'));
    assert.ok(!run.started.some(line => line.startsWith('auth|')));
  });

  it('continues a session', async () => {
    const run = await bridge(
      {},
      { args: dir => [...jobArgs(dir), '--resume', 'sess-earlier'] }
    );

    assert.equal(run.code, 0, run.stderr);
    assert.equal(
      params(run.messages, 'session/resume').sessionId,
      'sess-earlier'
    );
    assert.equal(run.records.at(-1).session_id, 'sess-earlier');
  });

  it('refuses what needs a permission, never with an allow', async () => {
    const run = await bridge({ ask: true });
    const reply = run.messages.find(
      message => message.method === undefined && 'result' in message
    );

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(reply.result, {
      outcome: { outcome: 'selected', optionId: 'no' },
    });
  });

  /** @type {[string, Record<string, unknown>, RegExp,
   * Parameters<typeof bridge>[1]][]} */
  const refused = [
    ['dies before a session', { die: 'session/new' }, /adapter stopped/, {}],
    [
      'stays silent',
      { silent: 'session/new' },
      /took longer than 500 ms/,
      { options: ['--start-timeout', '500'] },
    ],
    ['prints garbage', { garbage: true }, /not a message/, {}],
    ['prints a huge line', { huge: true }, /too long/, {}],
    ['keeps another mode', { modeKept: 'acceptEdits' }, /cannot use/, {}],
    [
      'loads the checkout’s settings',
      { drop: '--setting-sources', args: ['--setting-sources=user,project'] },
      /unexpected --setting-sources/,
      {},
    ],
    [
      'drops strict MCP',
      { drop: '--strict-mcp-config' },
      /unexpected --strict-mcp-config/,
      {},
    ],
    ['drops the gate', { drop: '--settings' }, /unexpected --settings/, {}],
    [
      'puts a server on the command line',
      { args: ['--mcp-config', '{"mcpServers":{}}'] },
      /unexpected --mcp-config/,
      {},
    ],
    [
      'allows bypass',
      { args: ['--allow-dangerously-skip-permissions'] },
      /bypassing/,
      {},
    ],
  ];
  for (const [name, scenario, reason, change] of refused) {
    it(`runs the CLI when the adapter ${name}`, async () => {
      const run = await bridge(scenario, change);

      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stderr, /Running the CLI instead of the ACP adapter/);
      assert.match(run.stderr, reason);
      assert.equal(run.records.at(-1).result, 'cli: do the thing');
      assert.equal(run.records[0].type, 'vespiary_fallback');
      assert.match(run.records[0].reason, reason);
      const ran = run.started.filter(line => line.startsWith('-p|'));
      assert.equal(ran.length, 1, run.started.join('\n'));
      assert.equal(params(run.messages, 'session/prompt'), undefined);
    });
  }

  it('runs the CLI for a flag it has no form for, without the adapter', async () => {
    const run = await bridge(
      {},
      { args: dir => [...jobArgs(dir), '--max-turns', '3'] }
    );

    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stderr, /no form for --max-turns/);
    assert.deepEqual(run.messages, []);
    assert.deepEqual(run.records[0], {
      type: 'vespiary_fallback',
      reason: 'it has no form for --max-turns',
    });
  });

  it('lets only itself say that the CLI ran instead', async () => {
    const run = await bridge({ forge: true });

    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(
      run.records.map(record => record.type),
      ['system', 'assistant', 'result']
    );
  });

  for (const [name, scenario, reason] of /** @type {const} */ ([
    ['the prompt fails', { promptError: 'usage limit' }, /usage limit/],
    ['the adapter dies in the turn', { die: 'session/prompt' }, /stopped/],
    ['the agent widens its mode', { widen: 'bypassPermissions' }, /changed/],
    ['the CLI starts in a wider mode', { initMode: 'auto' }, /changed/],
    ['no result comes', { noResult: true }, /without a result/],
  ])) {
    it(`fails and runs nothing twice when ${name}`, async () => {
      const run = await bridge(scenario, {
        args: dir =>
          jobArgs(dir).map(arg =>
            arg === 'auto' && scenario.initMode ? 'default' : arg
          ),
      });
      const last = run.records.at(-1);

      assert.equal(run.code, 1, run.stderr);
      assert.equal(last.type, 'error');
      assert.match(last.message, reason);
      assert.doesNotMatch(run.stderr, /Running the CLI instead/);
      assert.ok(!run.started.some(line => line.startsWith('-p|')));
    });
  }

  for (const [name, mode, scenario] of /** @type {const} */ ([
    ['starts in default', 'auto', { initMode: 'default' }],
    ['starts in acceptEdits', 'bypassPermissions', { initMode: 'acceptEdits' }],
    ['starts in dontAsk', 'default', { initMode: 'dontAsk' }],
    ['moves to acceptEdits', 'auto', { moved: 'acceptEdits' }],
    ['moves to auto', 'bypassPermissions', { moved: 'auto' }],
    ['moves to default', 'acceptEdits', { moved: 'default' }],
    ['enters plan', 'default', { moved: 'plan' }],
  ])) {
    it(`goes on when a run in ${mode} ${name}, which is narrower`, async () => {
      const run = await bridge(scenario, {
        args: dir => jobArgs(dir).map(arg => (arg === 'auto' ? mode : arg)),
      });

      assert.equal(run.code, 0, run.stderr);
      assert.equal(run.records.at(-1).result, 'through the adapter');
    });
  }

  for (const [mode, wider] of [
    ['plan', 'default'],
    ['default', 'acceptEdits'],
    ['acceptEdits', 'auto'],
    ['auto', 'bypassPermissions'],
    ['auto', 'a-mode-nobody-knows'],
  ]) {
    it(`ends a run in ${mode} that moves to ${wider}`, async () => {
      const run = await bridge(
        { widen: wider },
        { args: dir => jobArgs(dir).map(arg => (arg === 'auto' ? mode : arg)) }
      );

      assert.equal(run.code, 1, run.stderr);
      assert.match(run.records.at(-1).message, /changed its permission mode/);
    });
  }

  it('fails as the CLI does when the result is an error', async () => {
    const run = await bridge({ fail: true });

    assert.equal(run.code, 1);
    assert.equal(run.records.at(-1).type, 'result');
  });
});
