import assert from 'node:assert/strict';
/** @import { Output } from '../types.d.ts' */
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';

import { fakeSystem } from '#updates/__tests__/fake-system.mjs';
import { imageCommand } from '#updates/system.mjs';

import { capabilityList } from '../arguments.mjs';
import { attach, attachArgs } from '../commands/orchestrator-session.mjs';
import { accountBody } from '../commands/queue-changes.mjs';
import { actionCell, printItems } from '../commands/updates-items.mjs';
import { uncheckedNames } from '../commands/updates.mjs';
import {
  parseAccountArg,
  parseListen,
  parsePersonArg,
  parseProjectArg,
  splitBranch,
} from '../init/arguments.mjs';
import { readSecret, readValueArg } from '../input.mjs';
import { createOutput } from '../output.mjs';
import { tempDir } from './fixtures/cli.mjs';

describe('init flag parsers', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  before(async () => {
    temp = await tempDir();
  });
  after(async () => {
    await temp.cleanup();
  });

  it('parses capability lists, none and repeats', () => {
    assert.deepEqual(capabilityList('agents, files', undefined), [
      'agents',
      'files',
    ]);
    assert.deepEqual(capabilityList('files', ['agents', 'files']), [
      'agents',
      'files',
    ]);
    assert.deepEqual(capabilityList('none', undefined), []);
    assert.throws(() => capabilityList('agents,gpu', undefined), {
      message: /capability must be one of agents, runners, files/,
    });
  });

  it('parses --listen', () => {
    assert.deepEqual(parseListen('7700'), { host: '127.0.0.1', port: 7700 });
    assert.deepEqual(parseListen('0.0.0.0:8080'), {
      host: '0.0.0.0',
      port: 8080,
    });
    assert.deepEqual(parseListen('[::1]:7700'), { host: '::1', port: 7700 });
    assert.throws(() => parseListen('70000'), /expected \[host:\]port/);
    assert.throws(() => parseListen('host:'), /expected \[host:\]port/);
  });

  it('splits a branch without breaking scp-style or URL user info', () => {
    assert.deepEqual(splitBranch('git@github.com:org/repo.git'), {
      source: 'git@github.com:org/repo.git',
      branch: null,
    });
    assert.deepEqual(splitBranch('git@github.com:org/repo.git@main'), {
      source: 'git@github.com:org/repo.git',
      branch: 'main',
    });
    assert.deepEqual(splitBranch('https://user@host/repo.git'), {
      source: 'https://user@host/repo.git',
      branch: null,
    });
    assert.deepEqual(splitBranch('https://user@host/repo.git@dev'), {
      source: 'https://user@host/repo.git',
      branch: 'dev',
    });
    assert.deepEqual(splitBranch('/srv/repo@release/1.x'), {
      source: '/srv/repo',
      branch: 'release/1.x',
    });
    assert.deepEqual(splitBranch('./repo'), { source: './repo', branch: null });
  });

  it('parses --project for git and path sources', () => {
    assert.deepEqual(
      parseProjectArg('web=git@github.com:org/web.git@main', '/'),
      {
        name: 'web',
        sourceKind: 'git',
        source: 'git@github.com:org/web.git',
        defaultBranch: 'main',
      }
    );
    assert.deepEqual(parseProjectArg('api=https://example.com/api.git', '/'), {
      name: 'api',
      sourceKind: 'git',
      source: 'https://example.com/api.git',
    });
    assert.deepEqual(parseProjectArg('local=.', temp.dir), {
      name: 'local',
      sourceKind: 'path',
      source: temp.dir,
    });
    assert.throws(
      () => parseProjectArg('gone=./missing', temp.dir),
      /does not exist/
    );
    assert.throws(() => parseProjectArg('Bad Name=.', temp.dir), /lower-case/);
    assert.throws(
      () => parseProjectArg('noequals', temp.dir),
      /name=<git-url\|path>/
    );
    assert.throws(() => parseProjectArg('web=', temp.dir), /is empty/);
  });

  it('parses --person with roles after the last colon', () => {
    assert.deepEqual(parsePersonArg('Alice Smith:owner'), {
      name: 'Alice Smith',
      roles: ['owner'],
    });
    assert.throws(
      () => parsePersonArg('Alice Smith'),
      /expects name:role.*--owner/
    );
    assert.throws(() => parsePersonArg('Alice:'), /expects name:role/);
    assert.deepEqual(parsePersonArg('Bob:approver,observer'), {
      name: 'Bob',
      roles: ['approver', 'observer'],
    });
    assert.throws(() => parsePersonArg('Eve:emperor'), /role/);
    assert.throws(() => parsePersonArg(':owner'), /needs a name/);
  });

  it('parses --account kinds and sources', () => {
    assert.deepEqual(parseAccountArg('claude=env:ANTHROPIC_API_KEY'), {
      provider: 'claude',
      kind: 'api_key',
      source: 'env:ANTHROPIC_API_KEY',
    });
    assert.deepEqual(parseAccountArg('claude:oauth=-'), {
      provider: 'claude',
      kind: 'oauth_token',
      source: '-',
    });
    assert.deepEqual(parseAccountArg('codex:login'), {
      provider: 'codex',
      kind: 'cli_login',
      source: null,
    });
    assert.deepEqual(parseAccountArg('grok=login'), {
      provider: 'grok',
      kind: 'cli_login',
      source: null,
    });
    assert.throws(() => parseAccountArg('gemini=env:X'), /unknown provider/);
    assert.throws(() => parseAccountArg('claude:magic=env:X'), /kind must be/);
    assert.throws(() => parseAccountArg('codex:login:typo'), /kind must be/);
    assert.throws(() => parseAccountArg('claude'), /needs =<env:VAR/);
  });
});

describe('secret and value arguments', () => {
  /** @type {{ dir: string, cleanup: () => Promise<void> }} */
  let temp;
  before(async () => {
    temp = await tempDir();
    await writeFile(join(temp.dir, 'token'), 's3cret\n');
    await writeFile(join(temp.dir, 'empty'), '\n');
    await writeFile(join(temp.dir, 'prompt.md'), 'line one\nline two\n');
  });
  after(async () => {
    await temp.cleanup();
  });

  /**
   * @param {string} [stdin] @param {Record<string, string>} [env]
   * @returns
   * {{ io: { stdin: Readable & { isTTY: boolean; }; stdout: Writable; stderr: Writable; env: Record<string, string>; cwd: string; interactive: boolean; }; out: Output; err: string[]; }}
   */
  const setup = (stdin, env = {}) => {
    /** @type {string[]} */
    const err = [];
    const io = {
      stdin: Object.assign(Readable.from(stdin === undefined ? [] : [stdin]), {
        isTTY: false,
      }),
      stdout: new Writable({
        write: (_chunk, _encoding, callback) => callback(),
      }),
      stderr: new Writable({
        write(chunk, _encoding, callback) {
          err.push(String(chunk));
          callback();
        },
      }),
      env,
      cwd: temp.dir,
      interactive: false,
    };
    return { io, out: createOutput(io), err };
  };

  it('reads secrets from stdin, files and the environment without warnings', async () => {
    const piped = setup('from-stdin\n');
    const fromStdin = await readSecret({
      ...piped,
      flag: '--api-key',
      value: '-',
    });
    assert.equal(fromStdin, 'from-stdin');
    const bare = setup('bare\n');
    const fromBareFlag = await readSecret({
      ...bare,
      flag: '--api-key',
      value: true,
    });
    assert.equal(fromBareFlag, 'bare');
    const files = setup();
    const fromAt = await readSecret({
      ...files,
      flag: '--api-key',
      value: '@token',
    });
    const fromFile = await readSecret({
      ...files,
      flag: '--api-key',
      value: `file:${join(temp.dir, 'token')}`,
    });
    assert.equal(fromAt, 's3cret');
    assert.equal(fromFile, 's3cret');
    const envs = setup(undefined, { KEY: 'from-env' });
    const fromEnv = await readSecret({
      ...envs,
      flag: '--api-key',
      value: 'env:KEY',
    });
    assert.equal(fromEnv, 'from-env');
    assert.deepEqual(
      [...piped.err, ...bare.err, ...files.err, ...envs.err],
      []
    );
  });

  it('warns about literal secrets and rejects empty or missing sources', async () => {
    const literal = setup();
    const value = await readSecret({
      ...literal,
      flag: '--api-key',
      value: 'sk-literal',
    });
    assert.equal(value, 'sk-literal');
    assert.match(
      literal.err.join(''),
      /--api-key was given on the command line/
    );
    await assert.rejects(
      readSecret({ ...setup(''), flag: '--token', value: '-' }),
      /nothing on stdin/
    );
    await assert.rejects(
      readSecret({ ...setup(), flag: '--token', value: '@empty' }),
      /the file is empty/
    );
    await assert.rejects(
      readSecret({ ...setup(), flag: '--token', value: '@nope' }),
      /cannot read/
    );
    await assert.rejects(
      readSecret({ ...setup(), flag: '--token', value: 'env:UNSET' }),
      /UNSET is not set/
    );
  });

  it('reads stdin only once per invocation', async () => {
    const { io, out } = setup('once');
    await readSecret({ io, out, flag: '--a', value: '-' });
    await assert.rejects(
      readSecret({ io, out, flag: '--b', value: '-' }),
      /already read/
    );
  });

  it('reads plain values from stdin, @file or the argument', async () => {
    const piped = setup('multi\nline\n');
    const fromStdin = await readValueArg(piped.io, '-');
    assert.equal(fromStdin, 'multi\nline');
    const fromFile = await readValueArg(setup().io, '@prompt.md');
    assert.equal(fromFile, 'line one\nline two');
    const literal = await readValueArg(setup().io, 'fix the bug');
    assert.equal(literal, 'fix the bug');
  });
});

describe('orchestrator attach', () => {
  it('names the tmux session exactly, never by prefix', () => {
    assert.deepEqual(
      attachArgs({
        socket: 'vespiary',
        session: 'vespiary-orchestrator',
        readOnly: false,
      }),
      ['-L', 'vespiary', 'attach-session', '-t', '=vespiary-orchestrator']
    );
    assert.deepEqual(
      attachArgs({
        socket: 'vespiary',
        session: 'vespiary-orchestrator-night',
        readOnly: true,
      }),
      [
        '-L',
        'vespiary',
        'attach-session',
        '-r',
        '-t',
        '=vespiary-orchestrator-night',
      ]
    );
  });

  it('says that a headless orchestrator has no terminal, and what to use instead', async () => {
    for (const { base, pane, nudge } of [
      {
        base: undefined,
        pane: 'vespiary orchestrator pane',
        nudge: 'vespiary orchestrator nudge',
      },
      {
        base: '/orchestrators/night',
        pane: 'vespiary orchestrators pane night',
        nudge: 'vespiary orchestrators nudge night',
      },
    ]) {
      const client = {
        target: { kind: 'socket' },
        get: async () => ({
          mode: 'headless',
          attach: { socket: 'vespiary-test', session: 'none' },
        }),
      };
      const ctx = /** @type {any} */ ({
        io: { interactive: true, env: { PATH: '' } },
        opts: {},
        client: async () => client,
      });
      await assert.rejects(attach(ctx, base), {
        code: 'E_CONFLICT',
        message: `this orchestrator runs headless, so it has no terminal: watch it with \`${pane}\` and write to it with \`${nudge}\``,
      });
    }
  });
});

describe('updates action cell', () => {
  it('renders copyable container upgrade scripts', async t => {
    /** @type {Record<string, Record<string, string>>} */
    const hosts = {
      compose: {},
      cluster: { VESPIARY_COMPOSE_FILE: 'compose.cluster.yaml' },
      helm: { KUBERNETES_SERVICE_HOST: 'localhost' },
    };
    for (const [name, env] of Object.entries(hosts)) {
      await t.test(name, () => {
        let text = '';
        const stdout = new Writable({
          write(chunk, _encoding, callback) {
            text += String(chunk);
            callback();
          },
        });
        const out = createOutput({
          stdin: Object.assign(Readable.from([]), { isTTY: false }),
          stdout,
          stderr: stdout,
          env: {},
          cwd: '/',
          interactive: false,
        });
        const command = imageCommand(
          fakeSystem({ env }),
          '0.3.0-rc.4',
          'outdated'
        );
        assert.ok(command);
        const row = {
          id: 'vespiary',
          state: 'outdated',
          install: 'image',
          command,
          note: 'Drain first.',
        };
        printItems(out, { id: 'self' }, [row], '');
        const script = text.slice(text.indexOf('\n(\n') + 1);
        assert.equal(script, `${command}\n`);
        assert.match(text, /Drain first/);
        assert.doesNotMatch(text, /\\x0a/);
        execFileSync('sh', ['-n'], { input: script });
        text = '';
        printItems(
          out,
          { id: 'self' },
          [{ ...row, command: 'echo ok\n# \u001b[2J' }],
          ''
        );
        assert.ok(text.endsWith('echo ok\n# \\x1b[2J\n'));
      });
    }
  });

  it("names another node's id in the update it prints", () => {
    const row = { id: 'agent:claude', state: 'outdated', applicable: true };
    assert.equal(
      actionCell(row, { id: 'n_self', self: true }),
      'vespiary updates apply agent:claude'
    );
    assert.equal(
      actionCell(row, { id: 'n_other', self: false }),
      'vespiary updates apply agent:claude --node n_other'
    );
    const manual = { ...row, applicable: false, command: 'sudo npm i -g x' };
    assert.equal(actionCell(manual, { id: 'n_other' }), 'sudo npm i -g x');
    assert.equal(actionCell({ ...row, state: 'current' }, { id: 'n' }), '');
  });

  it('names what no node could check, leaving out the tools a container image brings', () => {
    const nodes = [
      {
        name: 'mac-mini',
        report: {
          items: [
            {
              id: 'system:git',
              kind: 'system',
              state: 'unknown',
              install: 'other',
            },
            {
              id: 'agent:claude',
              kind: 'agent',
              state: 'current',
              install: 'native',
            },
          ],
        },
      },
      {
        name: 'docker',
        report: {
          items: [
            {
              id: 'system:git',
              kind: 'system',
              state: 'unknown',
              install: 'image',
            },
            {
              id: 'vespiary',
              kind: 'vespiary',
              state: 'unknown',
              install: 'image',
            },
          ],
        },
      },
      { name: 'new', report: null },
    ];
    assert.deepEqual(uncheckedNames(nodes), [
      'system:git on mac-mini',
      'vespiary on docker',
    ]);
  });

  it('prints the restart of a pre-release waiting on disk, and the note of one ahead of every release', () => {
    const rc = {
      id: 'vespiary',
      kind: 'vespiary',
      state: 'current',
      installed: '0.3.0-rc.1',
      applicable: false,
      command: 'systemctl --user restart vespiary',
      note: '0.3.0-rc.2 is installed: restart the daemon to run it',
      restartPending: true,
    };
    assert.equal(
      actionCell(rc, { id: 'n' }),
      'systemctl --user restart vespiary'
    );
    const ahead = {
      ...rc,
      restartPending: false,
      command: null,
      note: 'newer than the latest release 0.2.0',
    };
    assert.equal(
      actionCell(ahead, { id: 'n' }),
      'newer than the latest release 0.2.0'
    );
  });
});

it('sends --account-failover without --account', () => {
  const accountFailover = true;
  assert.deepEqual(accountBody({ accountFailover }), { accountFailover });
  assert.deepEqual(accountBody({ account: 'auto', accountFailover }), {
    accountId: null,
    accountFailover,
  });
  assert.deepEqual(accountBody({}), {});
});
