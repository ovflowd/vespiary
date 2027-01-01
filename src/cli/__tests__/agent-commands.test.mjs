import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createPaths } from '#core/paths.mjs';
import { CLI_ENTRY } from '#core/shell.mjs';
import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import { SYSTEM_PATH } from '#test/constants.mjs';
import { requiresSshKeygen } from '#test/host.mjs';
import { socketPath } from '#test/socket.mjs';

import { fakeBin } from './fixtures/cli.mjs';

/** @import { AddressInfo } from 'node:net' */
/** @import { SignerServer } from '#security/types.d.ts' */

/**
 * @typedef {object} Case
 * @property {string[]} args - The command, with HOME and URL to fill in
 * @property {string} [stdin] - What it reads, with HOME to fill in
 * @property {boolean} [unreadable] - Its stdin cannot be read
 * @property {Record<string, string>} [env] - Its environment, the same
 * @property {string} [config] - Its `gate.json`
 * @property {'closed' | 'full'} [output] - Nobody reads stdout, or its disk is
 * full
 * @property {number} [code] - The exit code, 0 if left out
 * @property {RegExp} [stdout] - What it prints, nothing if left out
 * @property {RegExp} [stderr] - What it reports, nothing if left out
 */

const PRELOAD = pathToFileURL(
  join(
    import.meta.dirname,
    '../../__tests__/fixtures/agent-command-preload.mjs'
  )
).href;

const SSH_SIGNATURE =
  '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----\n';
const PGP_SIGNATURE =
  '-----BEGIN PGP SIGNATURE-----\n\nabcd\n-----END PGP SIGNATURE-----\n';

const ROOT = pathToFileURL(join(import.meta.dirname, '../../..')).href;

/** The most modules of its own Vespiary may load, for a case of each command. */
const MOST_MODULES = {
  'gate: a yes': 40,
  'git-sign: an SSH signature': 22,
  'sign: a commit': 18,
};

/** Folders and packages that a command agents run never needs. */
const NEVER =
  /^src\/(?:cli\/(?!agent-commands|io|streams)|(?:api|config|store)\/|services\/(?!approval-input|constants))|node_modules\/(?!zod\/|entities\/)/;

const GATE = ['gate', '--scope', 'job', '--config', 'HOME/gate.json'];
const SSH = ['-Y', 'sign', '-n', 'git', '-f', '/key.pub'];
const PGP = ['--status-fd=2', '-bsau', 'ABCD'];
const DAEMON = { VESPIARY_URL: 'URL', VESPIARY_TOKEN: 'vsp_agent' };

/**
 * @param {string} command - What the agent wants to run
 * @returns {string} The hook's input
 */
const bash = command =>
  JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/w' });

const DENIED = bash('gh auth token');

/**
 * Answers like the daemon: an approval ends as the command's last word says.
 *
 * @param {string} path - The path asked for
 * @param {any} body - The request
 * @returns {{ status?: number, body: unknown }} The answer
 */
const answer = (path, body) => {
  if (path === '/api/v1/approvals') {
    const state = body.detail.command.split(' ').at(-1);

    return state === 'broken'
      ? { status: 500, body: {} }
      : { body: { ref: 'K7Q2', state, decidedBy: 'alice' } };
  }

  if (path === '/api/v1/git/sign') {
    const data = Buffer.from(body.data, 'base64').toString();

    return data === 'refuse'
      ? { status: 401, body: { error: { message: 'no vsp_agent here' } } }
      : {
          body: {
            signature: body.format === 'ssh' ? SSH_SIGNATURE : PGP_SIGNATURE,
            status: `[GNUPG:] SIG_CREATED D 22 8 00 1234567890 ${'A'.repeat(40)}\n`,
          },
        };
  }

  return { body: { recorded: true } };
};

/**
 * Everything in a folder that a command may have written, without the time.
 *
 * @param {string} dir - The folder
 * @returns {Promise<Record<string, string>>} The files and their content
 */
const contents = async dir => {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  /** @type {Record<string, string>} */
  const files = {};

  for (const entry of entries.filter(found => found.isFile())) {
    const path = join(entry.parentPath, entry.name);
    const content = await readFile(path, 'utf8');
    files[path.slice(dir.length)] = content.replaceAll(/"t":"[^"]+"/g, '');
  }

  return files;
};

/** @type {string} */
let dir;
/** @type {string} */
let signer;
/** @type {SignerServer} */
let server;

/**
 * Runs the program with a home and a daemon of its own.
 *
 * @param {Case} options - The invocation
 * @param {Record<string, string>} [preload] - What the preload is told
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string,
 * requests: unknown[], files: Record<string, string> }>} All it did
 */
const invoke = async (options, preload = {}) => {
  const home = await mkdtemp(join(dir, 'h-'));
  /** @type {unknown[]} */
  const requests = [];
  await using daemon = createServer(async (request, response) => {
    const sent = await text(request);
    const { method, url = '', headers } = request;
    const body = JSON.parse(sent);
    const reply = answer(url.split('?')[0] ?? '', body);
    requests.push({ method, url, token: headers.authorization, body });
    response.writeHead(reply.status ?? 200, {
      'content-type': 'application/json',
      connection: 'close',
    });
    response.end(JSON.stringify(reply.body));
  });
  daemon.listen(0, '127.0.0.1');
  await once(daemon, 'listening');

  const { port } = /** @type {AddressInfo} */ (daemon.address());
  await writeFile(
    join(home, 'gate.json'),
    options.config ?? '{"extraAsk":["^deploy"]}'
  );
  await writeFile(join(home, 'commit'), 'tree 0\n');
  await writeFile(join(home, 'refused'), 'refuse');

  /**
   * @param {string} value - An argument or variable of a case
   * @returns {string} What it is in this run
   */
  const fill = value =>
    value
      .replace('HOME', home)
      .replace('URL', `http://127.0.0.1:${port}`)
      .replace('SIGNER', signer)
      .replace('MISSING_SOCKET', () => socketPath(dir, 'none'));
  const env = Object.entries({
    PATH: `${join(dir, 'bin')}:${SYSTEM_PATH}`,
    VESPIARY_HOME: 'HOME/data',
    ...options.env,
  }).map(([name, value]) => [name, fill(value)]);
  // Only open for writing, so nothing can read from it either.
  await using full = await open('/dev/full', 'w');
  const child = spawn(
    process.execPath,
    ['--import', PRELOAD, CLI_ENTRY, ...options.args.map(fill)],
    {
      cwd: home,
      env: { ...Object.fromEntries(env), ...preload },
      stdio: [
        options.unreadable ? full.fd : 'pipe',
        options.output === 'full' ? full.fd : 'pipe',
        'pipe',
      ],
    }
  );
  child.stdin?.on('error', () => {});
  child.stdin?.end(fill(options.stdin ?? ''));

  if (options.output === 'closed') {
    child.stdout?.destroy();
  }

  const [stdout, stderr, [code]] = await Promise.all([
    options.output || !child.stdout ? '' : text(child.stdout),
    child.stderr ? text(child.stderr) : '',
    once(child, 'close'),
  ]);
  const files = await contents(home);
  // The frames of a crash name the modules it went through.
  const said = stderr.replaceAll(/^ +at .*\n/gm, '');
  const seen = JSON.stringify({ stdout, stderr: said, requests, files })
    .replaceAll(home, 'HOME')
    .replaceAll(String(port), 'PORT');

  return { code, ...JSON.parse(seen) };
};

const JOB = ['exec-wrapper', '--job', 'j_none', '--home', 'HOME/data'];

/** @type {Record<string, Case>} */
const CASES = {
  'exec-wrapper: a job without its files': {
    args: JOB,
    code: 1,
    stderr: /expected object/,
  },
  'exec-wrapper: the options the other way round': {
    args: ['exec-wrapper', '--home=HOME/data', '--job', 'j_none'],
    code: 1,
    stderr: /expected object/,
  },
  'exec-wrapper: no job': {
    args: ['exec-wrapper', '--home', 'HOME/data'],
    code: 1,
    stderr: /needs --job or --socket/,
  },
  'exec-wrapper: an option it does not know': {
    args: [...JOB, '--other'],
    code: 1,
    stderr: /unknown option '--other'/,
  },
  'gate: an ordinary command': { args: GATE, stdin: bash('npm test') },
  'gate: a credential': { args: GATE, stdin: DENIED, stdout: /"deny"/ },
  'gate: a question without a daemon': {
    args: GATE,
    stdin: bash('deploy approved'),
    stdout: /"ask"/,
  },
  'gate: a daemon without a token': {
    args: GATE,
    stdin: bash('deploy approved'),
    env: { VESPIARY_URL: 'URL' },
    stdout: /"ask"/,
  },
  'gate: a yes': {
    args: GATE,
    stdin: bash('deploy approved'),
    env: DAEMON,
    stdout: /"allow"/,
  },
  'gate: a no': {
    args: GATE,
    stdin: bash('deploy denied'),
    env: DAEMON,
    stdout: /"deny".*denied by alice/,
  },
  'gate: nobody answered in time': {
    args: GATE,
    stdin: bash('deploy expired'),
    env: DAEMON,
    stdout: /"deny".*nobody approved it/,
  },
  'gate: a daemon that fails': {
    args: GATE,
    stdin: bash('deploy broken'),
    env: DAEMON,
    stdout: /"deny".*request failed/,
  },
  'gate: a daemon that is not there': {
    args: GATE,
    stdin: bash('deploy approved'),
    env: { ...DAEMON, VESPIARY_URL: 'http://127.0.0.1:1' },
    stdout: /"deny".*could not be reached/,
  },
  'gate: no input': { args: GATE },
  'gate: broken JSON': { args: GATE, stdin: DENIED.slice(0, -2) },
  'gate: an input of another shape': {
    args: GATE,
    stdin: '{"tool_name":"Bash","tool_input":"gh auth token"}',
  },
  'gate: a very long command': {
    args: GATE,
    stdin: bash(`echo ${'x'.repeat(2_000_000)}; gh auth token`),
    stdout: /"deny"/,
  },
  'gate: a broken config and a rule of the owner': {
    args: GATE,
    stdin: DENIED,
    config: '{',
    stdout: /"deny"/,
  },
  'gate: a log of its own': {
    args: GATE,
    stdin: bash('npm test'),
    config: '{"extraDeny":["npm"],"auditLog":"audit/log.jsonl"}',
    stdout: /"deny"/,
  },
  'gate: a decision nobody reads': {
    args: GATE,
    stdin: DENIED,
    output: 'closed',
  },
  'gate: a decision that cannot be written': {
    args: GATE,
    stdin: DENIED,
    output: 'full',
    code: 1,
    stderr: /ENOSPC/,
  },
  'gate: an input that cannot be read': {
    args: GATE,
    unreadable: true,
    code: 1,
    stderr: /^error: EBADF/,
  },
  'gate: a relative config': {
    args: ['gate', '--scope', 'job', '--config', 'gate.json'],
    stdin: bash('deploy approved'),
    stdout: /"ask"/,
  },
  'gate: other arguments': {
    args: ['gate', '--config=HOME/gate.json'],
    stdin: bash('deploy approved'),
    env: DAEMON,
    stdout: /"allow"/,
  },
  'gate: an unknown option': {
    args: [...GATE, '--json'],
    stdin: DENIED,
    code: 1,
    stderr: /unknown option/,
  },
  'gate: help': { args: [...GATE, '--help'], stdout: /^Usage: vespiary gate/ },
  'sign: a commit': {
    args: ['sign', ...SSH, 'commit'],
    env: { VESPIARY_SIGNER_SOCKET: 'SIGNER' },
  },
  'sign: another namespace': {
    args: ['sign', '-Y', 'sign', '-n', 'file', 'commit'],
    env: { VESPIARY_SIGNER_SOCKET: 'SIGNER' },
    code: 1,
    stderr: /only signs the git namespace/,
  },
  'sign: no signer': {
    args: ['sign', ...SSH, 'commit'],
    env: { VESPIARY_SIGNER_SOCKET: 'MISSING_SOCKET' },
    code: 1,
    stderr: /vespiary sign: connect ENOENT/,
  },
  'git-sign: an SSH signature': {
    args: ['git-sign', ...SSH, 'commit'],
    env: { ...DAEMON, VESPIARY_LEASE: 'lease-1' },
  },
  'git-sign: an OpenPGP signature': {
    args: ['git-sign', ...PGP],
    stdin: 'tree 1\n',
    env: DAEMON,
    stdout: /BEGIN PGP SIGNATURE/,
    stderr: /SIG_CREATED/,
  },
  'git-sign: a signature nobody reads': {
    args: ['git-sign', ...PGP],
    stdin: 'tree 1\n',
    env: DAEMON,
    output: 'closed',
    stderr: /SIG_CREATED/,
  },
  'git-sign: a refusal that names the token': {
    args: ['git-sign', ...SSH, 'refused'],
    env: DAEMON,
    code: 1,
    stderr: /no \[redacted\] here/,
  },
  'git-sign: no token': {
    args: ['git-sign', ...SSH, 'commit'],
    code: 1,
    stderr: /this job cannot sign/,
  },
};

for (const name of ['sign', 'git-sign']) {
  CASES[`${name}: a check of a signature`] = {
    args: [name, '-Y', 'verify', '--json', '--', '', '--help'],
    stdin: 'tree 0\n',
    code: 7,
    stdout: /^\[-Y\]\[verify\]\[--json\]\[--\]\[\]\[--help\]tree 0\n$/,
  };
  CASES[`${name}: no program to check with`] = {
    args: [name, '-Y', 'verify'],
    env: { PATH: '/nonexistent' },
    code: 127,
    stderr: /cannot run ssh-keygen/,
  };
}

CASES['git-sign: arguments after --'] = {
  args: ['git-sign', '--', '--verify', 'commit'],
  code: 7,
  stdout: /^\[--verify\]\[commit\]/,
};

describe(
  'the commands agents run all the time',
  { concurrency: 4, skip: process.platform !== 'linux' || requiresSshKeygen() },
  () => {
    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'vsp-fast-'));
      const tool = `for arg in "$@"; do printf '[%s]' "$arg"; done; cat; exit 7`;
      await fakeBin(dir, { gpg: tool, 'ssh-keygen': tool });
      const { keyFile } = await ensureSigningKey({ keyDir: join(dir, 'keys') });
      signer = socketPath(dir, 'run', 'sign.sock');
      server = await serveSigner({ socket: signer, keyFile });
    });

    after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    for (const [name, options] of Object.entries(CASES)) {
      it(`end as with the whole CLI: ${name}`, async () => {
        const { code = 0, stdout = /^$/, stderr = /^$/ } = options;
        const [short, whole] = await Promise.all([
          invoke(options),
          invoke(options, { TEST_WHOLE_CLI: '1' }),
        ]);
        assert.deepEqual(short, whole);
        assert.equal(short.code, code, short.stderr);
        assert.match(short.stdout, stdout);
        assert.match(short.stderr, stderr);
      });
    }

    it('do the same as root, for whom the CLI refuses other commands', async () => {
      for (const name of [
        'gate: a credential',
        'sign: a commit',
        'git-sign: an SSH signature',
      ]) {
        const options = /** @type {Case} */ (CASES[name]);
        const user = await invoke(options);
        const root = await invoke(options, { TEST_AS_ROOT: '1' });
        const whole = await invoke(options, {
          TEST_AS_ROOT: '1',
          TEST_WHOLE_CLI: '1',
        });
        assert.deepEqual(root, user);
        assert.deepEqual(whole, user);
      }
    });

    it('fail, and never stay silent, where a module cannot be loaded', async () => {
      for (const [module, args] of /** @type {const} */ ([
        ['/src/cli/agent-commands.mjs', GATE],
        ['/src/cli/streams.mjs', GATE],
        ['/src/cli/index.mjs', ['gate', '--config=HOME/gate.json']],
        ['/src/security/gate.mjs', GATE],
        ['/src/security/gate-rules.mjs', GATE],
        ['/src/executor/wrapper.mjs', JOB],
        ['/zod/index.js', GATE],
        ['/src/security/signer.mjs', ['sign', ...SSH, 'commit']],
        ['/src/git/sign-client.mjs', ['git-sign', ...SSH, 'commit']],
      ])) {
        const failed = await invoke(
          { args: [...args], stdin: DENIED, env: DAEMON },
          { TEST_BROKEN: module }
        );
        // Claude Code blocks a call whose hook ends with 1.
        assert.equal(failed.code, 1, module);
        assert.equal(failed.stdout, '', module);
        assert.match(
          failed.stderr,
          /^(?:error|vespiary): this module is broken\n$/
        );
        assert.equal(failed.files['/commit.sig'], undefined);
      }
    });

    it('run a job without the commands and the API of the CLI', async () => {
      const home = await mkdtemp(join(dir, 'job-'));
      const files = createPaths(home).job('j_one');
      await mkdir(files.scratch, { recursive: true });
      const launch = {
        version: 1,
        jobId: 'j_one',
        attempt: 'first',
        provider: 'claude',
        parser: 'claude',
        model: null,
        command: '/bin/echo',
        args: ['{"type":"result","subtype":"success","result":"done"}'],
        cwd: files.scratch,
        stdin: 'ignore',
        timeoutMs: 20_000,
        cancelGraceMs: 500,
        setup: null,
      };
      await writeFile(join(files.dir, 'launch.json'), JSON.stringify(launch));
      const list = join(home, 'loaded.json');
      const ended = await invoke(
        { args: ['exec-wrapper', '--job', 'j_one', '--home', home] },
        { TEST_LOADED: list }
      );
      assert.deepEqual([ended.code, ended.stderr], [0, '']);
      const status = await readFile(files.status, 'utf8');
      assert.equal(JSON.parse(status).resultText, 'done');
      const loaded = await readFile(list, 'utf8');
      /** @type {string[]} */
      const urls = JSON.parse(loaded);
      assert.ok(urls.some(url => url.endsWith('/src/executor/wrapper.mjs')));
      assert.deepEqual(
        urls.filter(url =>
          /\/src\/(?:cli\/(?:index|commands)|api)\b|\/node_modules\/(?:commander|pg|fastify)\//.test(
            url
          )
        ),
        []
      );
    });

    it('load nothing but what they need', async () => {
      for (const [name, most] of Object.entries(MOST_MODULES)) {
        const list = join(dir, `${name.split(':')[0]}.json`);
        await invoke(/** @type {Case} */ (CASES[name]), { TEST_LOADED: list });
        const saved = await readFile(list, 'utf8');
        /** @type {string[]} */
        const urls = JSON.parse(saved);
        const paths = urls
          .filter(url => url.startsWith('file:'))
          .map(url => url.replace(/^.*\/(?=node_modules\/)/, ''))
          .map(url => url.replace(`${ROOT}/`, ''));
        const own = paths.filter(path => !path.startsWith('node_modules/'));
        assert.ok(own.includes('src/cli/agent-commands.mjs'), name);
        assert.ok(own.length <= most, `${name}: ${own.length} ${own}`);
        assert.deepEqual(
          paths.filter(path => NEVER.test(path)),
          [],
          name
        );
      }
    });
  }
);
