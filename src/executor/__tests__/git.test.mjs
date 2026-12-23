import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';

import { HARDENED_GIT } from '../constants.mjs';
import { git, gitConfigEnv, gitEnv } from '../git.mjs';

describe('gitEnv', () => {
  it('drops inherited GIT_* variables except the ones choosing how to authenticate', () => {
    const env = gitEnv({
      PATH: '/bin',
      GIT_DIR: '/elsewhere/.git',
      GIT_WORK_TREE: '/elsewhere',
      GIT_SSH_COMMAND: 'ssh -i key',
      UNSET: undefined,
    });
    assert.deepEqual(env, {
      PATH: '/bin',
      GIT_SSH_COMMAND: 'ssh -i key',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_GRAFT_FILE: '/dev/null/none',
    });
  });
});

describe('gitConfigEnv', () => {
  it('passes config pairs as numbered variables, in order', () => {
    assert.deepEqual(
      gitConfigEnv([
        ['gpg.format', 'ssh'],
        ['safe.directory', '/job'],
      ]),
      {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'gpg.format',
        GIT_CONFIG_VALUE_0: 'ssh',
        GIT_CONFIG_KEY_1: 'safe.directory',
        GIT_CONFIG_VALUE_1: '/job',
      }
    );
  });

  it('sets nothing without pairs', () => {
    assert.deepEqual(gitConfigEnv([]), {});
  });
});

it('names the command that failed, not the settings before it', async () => {
  await assert.rejects(
    git([...HARDENED_GIT, 'rev-parse', '--verify', 'missing'], {
      env: gitEnv(process.env),
    }),
    { message: /^git rev-parse failed: / }
  );
});

it('scrubs credentials from git diagnostics before reporting them', async () => {
  await assert.rejects(
    git(
      [
        '-C',
        'https://test@example.org:password@example.invalid/repo',
        'status',
      ],
      {
        env: gitEnv(process.env),
      }
    ),
    error => {
      assert.match(String(error), /failed/);
      assert.doesNotMatch(String(error), /password/);
      return true;
    }
  );
});

it('masks spaced userinfo through the last @ in git diagnostics', async () => {
  const url = 'https://user@example.org:dummy @secret@primary.example.com/x';
  await assert.rejects(
    git(['-C', url, 'status'], { env: gitEnv(process.env) }),
    error => {
      assert.match(String(error), /https:\/\/primary\.example\.com\/x/);
      assert.doesNotMatch(String(error), /user@|dummy|secret/);
      return true;
    }
  );
});

it('distinguishes HTTP status codes from digits in a scratch path', async () => {
  for (const [path, reason] of [
    ['job37403y/scratch', 'rejected'],
    ['HTTP 401', 'authentication failed'],
    ['HTTP 403', 'permission denied'],
    ['403 Forbidden', 'permission denied'],
  ]) {
    await assert.rejects(
      git(['-C', path, 'ls-remote'], { env: gitEnv(process.env) }),
      { message: `git transport failed: ${reason}` }
    );
  }
});

it('tells an SSH key without access from a host that is away', async () => {
  for (const [said, reason] of [
    ['git@example.org: Permission denied (publickey).', 'permission denied'],
    ['ssh: connect to host example.org: timed out', 'network error'],
  ]) {
    const env = {
      ...gitEnv(process.env),
      GIT_SSH_COMMAND: `echo "${said}" >&2; false`,
    };
    await assert.rejects(
      git(['ls-remote', 'ssh://git@example.org/o/r'], { env }),
      {
        message: `git transport failed: ${reason}`,
      }
    );
  }
});

it('classifies an HTTP error by the transport and still shows its body', async t => {
  let answer = { code: 500, body: 'Internal Server Error' };
  const server = createServer((_req, res) => {
    res.writeHead(answer.code, { 'Content-Type': 'text/plain' });
    res.end(answer.body);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  const url = `http://127.0.0.1:${port}/o/r.git`;
  const list = () => git(['ls-remote', url], { env: gitEnv(process.env) });
  await assert.rejects(list(), {
    message: 'git transport failed: network error: Internal Server Error',
  });
  answer = { code: 403, body: 'Permission to o/r.git denied to bot.' };
  await assert.rejects(list(), {
    message:
      'git transport failed: permission denied: Permission to o/r.git denied to bot.',
  });
  for (const [code, name, reason] of /** @type {const} */ ([
    [500, 'authentication-svc', 'network error'],
    [404, 'network', 'rejected'],
  ])) {
    answer = { code, body: 'Request failed.' };
    const remote = `http://127.0.0.1:${port}/${name}.git`;
    await assert.rejects(
      git(['ls-remote', remote], { env: gitEnv(process.env) }),
      {
        message: `git transport failed: ${reason}: Request failed.`,
      }
    );
  }
});
