/** @import {AddressInfo} from 'node:net' */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

it('does not take a file that Git cannot read for one without a match', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'vespiary-grep-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = { ...gitEnv(process.env), LANGUAGE: 'de', LANG: 'de_DE.UTF-8' };
  const options = { cwd, env };
  await git(['init', '--quiet'], options);
  await writeFile(join(cwd, 'file'), 'text\n');
  await git(['add', 'file'], options);
  const blob = await git(['rev-parse', ':file'], options);
  await rm(join(cwd, '.git/objects', blob.slice(0, 2), blob.trim().slice(2)));

  await assert.rejects(
    git(['grep', '--cached', '-e', 'other'], {
      ...options,
      allowNoMatch: true,
    }),
    { message: /unable to read/ }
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

it('reports an untrusted HTTPS certificate from the installed Git', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vespiary-git-tls-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const files = { key: join(home, 'key.pem'), cert: join(home, 'cert.pem') };
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-nodes',
      '-days',
      '1',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-keyout',
      files.key,
      '-out',
      files.cert,
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' }
  );
  const key = await readFile(files.key);
  const cert = await readFile(files.cert);
  const server = httpsServer({ key, cert }, (_req, res) => res.end()).listen(
    0,
    '127.0.0.1'
  );
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  const url = `https://127.0.0.1:${port}/o/r.git`;
  await assert.rejects(git(['ls-remote', url], { env: gitEnv(process.env) }), {
    message: 'git transport failed: certificate not trusted',
  });
});

for (const [backend, said] of [
  ['OpenSSL', 'SSL certificate problem: self-signed certificate'],
  [
    'GnuTLS (Ubuntu 24.04)',
    'server certificate verification failed. CAfile: none CRLfile: none',
  ],
  [
    'GnuTLS (Debian 13, untrusted signer)',
    'server verification failed: certificate signer not trusted. (CAfile: none CRLfile: none)',
  ],
  [
    'GnuTLS (Debian 13, expired certificate)',
    'server verification failed: certificate has expired. (CAfile: none CRLfile: none)',
  ],
  [
    'Schannel',
    'schannel: SEC_E_UNTRUSTED_ROOT (0x80090325) - The certificate chain was issued by an authority that is not trusted.',
  ],
]) {
  it(`reports the certificate diagnostic from ${backend}`, async () => {
    const env = {
      ...gitEnv(process.env),
      GIT_SSH_COMMAND: `echo "fatal: unable to access 'https://example.org/o/r/': ${said}" >&2; false`,
    };
    await assert.rejects(
      git(['ls-remote', 'ssh://git@example.org/o/r'], { env }),
      { message: 'git transport failed: certificate not trusted' }
    );
  });
}

it('takes a refusal for one, also if its page names a certificate', async t => {
  const server = createServer((_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('server verification failed: certificate signer not trusted');
  }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
  await assert.rejects(
    git(['ls-remote', `http://127.0.0.1:${port}/o/r.git`], {
      env: gitEnv(process.env),
    }),
    { message: /^git transport failed: permission denied: / }
  );
});

for (const said of [
  'error adding trust anchors from file: /etc/ssl/missing.pem',
  'error setting certificate verify locations: CAfile: /etc/ssl/missing.pem CApath: none',
  'error setting certificate file: /etc/ssl/missing.pem',
]) {
  it(`tells a trust store Git cannot read from a host that is away: ${said.split(':')[0]}`, async () => {
    const env = {
      ...gitEnv(process.env),
      GIT_SSH_COMMAND: `echo "fatal: unable to access 'https://example.org/o/r/': ${said}" >&2; false`,
    };
    await assert.rejects(
      git(['ls-remote', 'ssh://git@example.org/o/r'], { env }),
      { message: 'git transport failed: certificate not trusted' }
    );
  });
}

it('classifies an HTTP error by the transport and still shows its body', async t => {
  let answer = { code: 500, body: 'Internal Server Error' };
  const server = createServer((_req, res) => {
    res.writeHead(answer.code, { 'Content-Type': 'text/plain' });
    res.end(answer.body);
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const { port } = /** @type {AddressInfo} */ (server.address());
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
