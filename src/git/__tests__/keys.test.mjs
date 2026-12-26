/** @import { SignResult } from '../types.d.ts' */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  lstat,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import { runCommand } from '#core/process.mjs';
import { scrubText } from '#core/scrub.mjs';
import { migrateExecutorIdentity } from '#git/index.mjs';
import {
  generateGpgKey,
  generateSshKey,
  inspectGpgKey,
  keyTools,
  signGpg,
  signSsh,
  sshKeyBody,
  sshPublicKeyOf,
} from '#git/keys.mjs';
import { runGitSign } from '#git/sign-client.mjs';
import { signForJob } from '#git/signing.mjs';
import { prepareTransport } from '#git/transport.mjs';
import { SIGNATURE_PREFIX } from '#security/constants.mjs';
import { ensureSigningKey } from '#security/signer-setup.mjs';
import { serveSigner } from '#security/signer.mjs';
import { createTestServices } from '#test/services.mjs';
import { socketPath, socketRoot } from '#test/socket.mjs';

/** Armored replies for the signing shim. */
const PGP_SIGNATURE =
  '-----BEGIN PGP SIGNATURE-----\n\naUFCQw==\n-----END PGP SIGNATURE-----\n';
const SSH_SIGNATURE = `${SIGNATURE_PREFIX}\nU1NIU0lH\n-----END SSH SIGNATURE-----\n`;

const execute = promisify(execFile);

/**
 * Whether a binary runs here.
 *
 * @param {string} command - The binary
 * @returns {Promise<boolean>} True when `--version` works
 */
const has = async command => {
  try {
    await execute(command, ['--version']);

    return true;
  } catch {
    return false;
  }
};

const hasGpg = await has('gpg');
const tools = keyTools({ tmpDir: socketRoot });

describe('git signing keys', () => {
  it('generates an SSH key, reads its public half and signs in the git namespace', async () => {
    const pair = await generateSshKey(tools, 'me@example.com');
    assert.match(pair.publicKey, /^ssh-ed25519 \S+ me@example\.com$/);
    const derived = await sshPublicKeyOf(tools, pair.privateKey);
    assert.equal(sshKeyBody(derived), sshKeyBody(pair.publicKey));
    const signed = await signSsh(tools, {
      ...pair,
      data: Buffer.from('tree 0\n'),
    });
    assert.match(signed.signature, /^-----BEGIN SSH SIGNATURE-----/);
    assert.equal(signed.status, null);
  });

  it(
    'generates and imports an OpenPGP key and signs like gpg does for git',
    { skip: !hasGpg },
    async () => {
      const key = await generateGpgKey(tools, {
        name: 'Me',
        email: 'me@example.com',
      });
      assert.match(key.keyId, /^[0-9A-F]{40}$/);
      const inspected = await inspectGpgKey(tools, key.privateKey);
      assert.equal(inspected.keyId, key.keyId);
      const signed = await signGpg(tools, {
        ...key,
        data: Buffer.from('tree 0\n'),
      });
      assert.match(signed.signature, /^-----BEGIN PGP SIGNATURE-----/);
      assert.match(signed.status ?? '', /^\[GNUPG:\] SIG_CREATED /m);
      const stdin = new PassThrough();
      stdin.end('tree 0\n');
      const code = await runGitSign({
        args: ['-bsau', key.keyId],
        env: {
          VESPIARY_URL: 'https://example.test',
          VESPIARY_TOKEN: 'fakeJobSecret',
        },
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        fetch: async () => Response.json(signed),
      });
      assert.equal(code, 0);
    }
  );

  it('signs for a job with its profile key, and only with a key it holds', async () => {
    await using t = await createTestServices();
    const pair = await generateSshKey(tools, 'bot@example.com');
    const project = await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    const job = await t.services.queue.enqueue(
      { project: 'web', title: 'x', prompt: 'y', provider: 'claude' },
      { by: 'test' }
    );
    await assert.rejects(
      signForJob(
        { services: t.services },
        { jobId: job.id, format: 'ssh', data: Buffer.from('x') }
      ),
      { code: 'E_FORBIDDEN' },
      'a queued job is not running yet'
    );
    await t.services.nodes.register({
      id: 'n1',
      name: 'n1',
      role: 'satellite',
      version: '1',
    });
    const leased = await t.services.queue.lease({
      nodeId: 'n1',
      noFileProjects: true,
    });
    assert.equal(leased?.id, job.id);
    await assert.rejects(
      signForJob(
        { services: t.services },
        { jobId: job.id, format: 'ssh', data: Buffer.from('x') }
      ),
      /no git profile/
    );
    const botProfile = await t.services.git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: 'ssh',
      secret: pair.privateKey,
      publicKey: pair.publicKey,
    });
    await t.services.git.setMapping(project.id, { profileId: botProfile.id });
    const signed = await signForJob(
      { services: t.services },
      { jobId: job.id, format: 'ssh', data: Buffer.from('tree 0\n') }
    );
    assert.match(signed.signature, /SSH SIGNATURE/);
    await assert.rejects(
      signForJob(
        { services: t.services },
        { jobId: job.id, format: 'openpgp', data: Buffer.from('x') }
      ),
      /gpg key/
    );
    const audit = await t.services.audit.list({ action: 'git.sign' });
    assert.equal(audit.length, 1);
  });

  it('refuses a job whose commits Vespiary writes, but not one leased before the update', async () => {
    await using t = await createTestServices();
    const pair = await generateSshKey(tools, 'bot@example.com');
    await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    await t.services.git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: 'ssh',
      secret: pair.privateKey,
      publicKey: pair.publicKey,
      isDefault: true,
    });
    const { id } = await t.services.queue.enqueue(
      { project: 'web', title: 'x', prompt: 'y', provider: 'claude' },
      { by: 'test' }
    );
    await t.services.queue.lease({ nodeId: 'n1' });
    const sign = () =>
      signForJob(
        { services: t.services },
        { jobId: id, format: 'ssh', data: Buffer.from('tree 0\n') }
      );
    await assert.rejects(sign(), {
      code: 'E_FORBIDDEN',
      message: `Vespiary signs the commits of job ${id} itself`,
    });
    await t.store.run("UPDATE jobs SET metadata = '{}' WHERE id = ?", [id]);
    const { signature } = await sign();
    assert.match(signature, /SSH SIGNATURE/);
  });

  it("lends the primary's signer only to candidates of the merge queue, for a commit it prepared", async test => {
    await using t = await createTestServices();
    const { home } = t.paths;
    const key = await ensureSigningKey({
      keyDir: join(home, 'keys'),
      comment: 'primary',
    });
    const socket = socketPath(home, 'run', 'sign.sock');
    const signer = await serveSigner({ socket, keyFile: key.keyFile });
    test.after(() => signer.close());
    await t.services.projects.create({
      name: 'web',
      sourceKind: 'git',
      source: 'https://github.com/acme/web',
    });
    await t.services.nodes.register({
      id: 'n1',
      name: 'n1',
      role: 'satellite',
      version: '1',
    });
    await t.services.git.createProfile({
      name: 'bot',
      userName: 'Bot',
      userEmail: 'bot@example.com',
      signing: 'signer',
      signerSocket: socket,
      publicKey: key.publicKey,
      isDefault: true,
    });
    // What the node with the jobs joined the cluster with.
    await t.services.tokens.create({
      label: 'n1',
      role: 'node',
      scope: 'node:n1',
    });
    /** @param {string} by - Who queues the job
     * @param {Record<string,unknown>} metadata - What it is for
     * @param {{data?:Buffer,lease?:boolean}} [request] - What to sign, and whether the request proves the lease
     * @returns {Promise<SignResult>}
     */
    const sign = async (by, metadata, { data, lease } = {}) => {
      await t.services.queue.enqueue(
        { project: 'web', title: 'x', prompt: 'y', metadata },
        { by }
      );
      // Where Vespiary writes the final commits, no job gets a signature.
      const leased = await t.services.queue.lease({
        nodeId: 'n1',
        noFileProjects: true,
      });

      return signForJob(
        { services: t.services, clock: t.clock },
        {
          jobId: String(leased?.id),
          format: 'ssh',
          data: data ?? Buffer.from('x'),
          leaseToken: lease ? leased?.leaseToken : undefined,
        }
      );
    };
    const candidate = {
      deterministic: true,
      requireSignature: true,
      mergeHead: 'a'.repeat(40),
    };
    const refused = /no git profile that signs/;
    await assert.rejects(sign('test', candidate, { lease: true }), refused);
    for (const lacking of ['deterministic', 'requireSignature']) {
      await assert.rejects(
        sign(
          'merge-queue',
          { ...candidate, [lacking]: undefined },
          { lease: true }
        ),
        refused,
        lacking
      );
    }
    const ident = 'Bot <bot@example.com> 1798000000 +0000';
    const commit = `tree ${'4b825dc642cb6eb9a060e54bf8d69288fbee4904'}\nauthor ${ident}\ncommitter ${ident}\n\nA commit\n`;
    const tag = `object ${'a'.repeat(40)}\ntype commit\ntag v9\ntagger ${ident}\n\nA release\n`;
    const payloads = [commit, tag, 'x', 'y'.repeat(4000)].map(text =>
      Buffer.from(text)
    );
    // The token of a candidate job alone gets nothing, whatever it sends.
    for (const data of payloads) {
      await assert.rejects(sign('merge-queue', candidate, { data }), {
        code: 'E_FORBIDDEN',
        message: /is not leased with this token/,
      });
    }
    // Nor does the node that holds the job, for a candidate the queue has
    // prepared no commit of: the regenerate job is one.
    for (const data of payloads) {
      for (const more of [{}, { generateFrom: 'c'.repeat(40) }]) {
        await assert.rejects(
          sign('merge-queue', { ...candidate, ...more }, { data, lease: true }),
          { code: 'E_FORBIDDEN', message: /prepared no commit for job/ }
        );
      }
    }
    const audit = await t.services.audit.list({ action: 'git.sign' });
    assert.deepEqual(audit, [], 'nothing was signed');
  });
});

describe('git-sign shim', () => {
  it('sends SSH and OpenPGP signing requests to the daemon with the job token', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vsp-sign-'));
    const buffer = join(dir, 'buffer');
    await writeFile(buffer, 'tree 0\n');
    /** @type {any[]} */
    const requests = [];
    /**
     * Answers like `POST /api/v1/git/sign`.
     *
     * @param {string} url - The URL
     * @param {any} init - The request
     * @returns {Promise<Response>} The signature
     */
    const fetch = async (url, init) => {
      requests.push({
        url,
        auth: init.headers.authorization,
        body: JSON.parse(init.body),
      });

      const { format } = JSON.parse(init.body);

      return Response.json({
        signature: format === 'ssh' ? SSH_SIGNATURE : PGP_SIGNATURE,
        status: `[GNUPG:] SIG_CREATED D 22 8 00 1234567890 ${'A'.repeat(40)}\n`,
      });
    };
    const env = {
      VESPIARY_URL: 'http://127.0.0.1:1/',
      VESPIARY_TOKEN: 'vsp_agent',
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const ssh = await runGitSign({
      args: ['-Y', 'sign', '-n', 'git', '-f', '/key.pub', buffer],
      env,
      stdin: new PassThrough(),
      stdout,
      stderr,
      fetch,
    });
    assert.equal(ssh, 0);
    const written = await readFile(`${buffer}.sig`, 'utf8');
    assert.equal(written, SSH_SIGNATURE);
    assert.deepEqual(requests[0], {
      url: 'http://127.0.0.1:1/api/v1/git/sign',
      auth: 'Bearer vsp_agent',
      body: { format: 'ssh', data: Buffer.from('tree 0\n').toString('base64') },
    });

    // Only the executor's own commit carries the token of the job's lease.
    const leased = join(dir, 'leased');
    await writeFile(leased, 'tree 2\n');
    await runGitSign({
      args: ['-Y', 'sign', '-n', 'git', '-f', '/key.pub', leased],
      env: { ...env, VESPIARY_LEASE: 'lease-1' },
      stdin: new PassThrough(),
      stdout,
      stderr,
      fetch,
    });
    assert.equal(requests.pop().body.leaseToken, 'lease-1');

    const stdin = new PassThrough();
    stdin.end('tree 1\n');
    const gpg = await runGitSign({
      args: ['--status-fd=2', '-bsau', 'ABCD'],
      env,
      stdin,
      stdout,
      stderr,
      fetch,
    });
    assert.equal(gpg, 0);
    assert.equal(requests[1].body.format, 'openpgp');
    assert.equal(stdout.read().toString(), PGP_SIGNATURE);
    assert.match(stderr.read().toString(), /SIG_CREATED/);

    const denied = await runGitSign({
      args: ['-Y', 'sign', buffer],
      env,
      stdin,
      stdout,
      stderr,
      fetch: async () =>
        Response.json(
          { error: { message: 'denied vsp_agent' } },
          { status: 401, headers: { authorization: 'Bearer vsp_agent' } }
        ),
    });
    assert.equal(denied, 1);
    assert.equal(
      stderr.read().toString(),
      'vespiary git-sign: denied [redacted]\n'
    );

    const unset = await runGitSign({
      args: ['-Y', 'sign', buffer],
      env: {},
      stdin,
      stdout,
      stderr,
      fetch,
    });
    assert.equal(unset, 1);
    await rm(dir, { recursive: true, force: true });
  });

  it('discards signing stderr even when the tool prints the private key', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-tool-'));
    const sshKeygen = join(dir.path, 'fake-sign');
    await writeFile(
      sshKeygen,
      '#!/bin/sh\ncat "$7" >&2\necho opaqueDiagnostic >&2\nexit 17\n',
      { mode: 0o700 }
    );
    const privateKey =
      '-----BEGIN OPENSSH PRIVATE KEY-----\nfakeKeyBody\n-----END OPENSSH PRIVATE KEY-----';
    await assert.rejects(
      signSsh(keyTools({ sshKeygen }), {
        privateKey,
        publicKey: 'ssh-ed25519 fake',
        data: Buffer.from('test'),
      }),
      {
        message:
          'Key operation failed. Check the key format and that it has no passphrase.',
      }
    );
    assert.equal(scrubText(privateKey), '[redacted]');
  });

  it('scrubs key tool failures', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-tool-'));
    const sshKeygen = join(dir.path, 'keygen');
    await writeFile(
      sshKeygen,
      '#!/bin/sh\necho "Authorization: Bearer opaqueToolSecret" >&2\nexit 1\n',
      { mode: 0o700 }
    );
    await assert.rejects(generateSshKey(keyTools({ sshKeygen }), 'fake'), {
      message:
        'Key operation failed. Check the key format and that it has no passphrase.',
    });
  });

  it('rejects injected OpenPGP status before writing either stream', async () => {
    const stdin = new PassThrough();
    stdin.end('tree');
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runGitSign({
      args: ['-bsau', 'ABCD'],
      env: {
        VESPIARY_URL: 'https://example.test',
        VESPIARY_TOKEN: 'fakeJobSecret',
      },
      stdin,
      stdout,
      stderr,
      fetch: async () =>
        Response.json({
          signature: PGP_SIGNATURE,
          status: '[GNUPG:] SIG_CREATED D\nfakeJobSecret\n',
        }),
    });
    assert.equal(code, 1);
    assert.equal(stdout.read(), null);
    assert.doesNotMatch(stderr.read().toString(), /fakeJobSecret/);
  });

  it('never writes an SSH signature through an existing file or a non-signature reply', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-sign-'));
    const buffer = join(dir.path, 'buffer');
    const target = join(dir.path, 'target');
    await writeFile(buffer, 'tree 0\n');
    await writeFile(target, 'untouched');
    await symlink(target, `${buffer}.sig`);
    let signature = SSH_SIGNATURE;
    /**
     * Answers like `POST /api/v1/git/sign`.
     *
     * @returns {Promise<Response>} The signature
     */
    const fetch = async () => Response.json({ signature, status: null });
    const stderr = new PassThrough();
    /**
     * Runs the shim as ssh-keygen -Y sign on the buffer.
     *
     * @returns {Promise<number>} Its exit code
     */
    const sign = () =>
      runGitSign({
        args: ['-Y', 'sign', '-n', 'git', '-f', '/key.pub', buffer],
        env: { VESPIARY_URL: 'http://127.0.0.1:1', VESPIARY_TOKEN: 'vsp_x' },
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr,
        fetch,
      });

    const planted = await sign();
    assert.equal(planted, 1);
    assert.match(stderr.read().toString(), /EEXIST/);
    const kept = await readFile(target, 'utf8');
    assert.equal(kept, 'untouched');

    await rm(`${buffer}.sig`);
    signature = '#!/bin/sh\n';
    const bogus = await sign();
    assert.equal(bogus, 1);
    assert.match(stderr.read().toString(), /did not return an SSH signature/);
    const written = await lstat(`${buffer}.sig`).catch(() => null);
    assert.equal(written, null);
  });
});

describe('git transport', () => {
  it('hands HTTPS tokens to git for their own host only, never a file, and SSH keys through a removed file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'vsp-transport-'));
    const https = await prepareTransport(home, {
      kind: 'https',
      host: 'github.com',
      username: 'x-access-token',
      password: 'ghs_secret',
      expiresAt: null,
    });
    assert.equal(https.env.GIT_CONFIG_KEY_0, 'credential.helper');
    assert.equal(https.env.GIT_CONFIG_VALUE_0, '');
    assert.equal(
      https.env.GIT_CONFIG_KEY_1,
      'credential.https://github.com.helper'
    );
    assert.equal(https.env.GIT_ASKPASS, undefined);
    const script = await readFile(join(home, 'git', 'credential'), 'utf8');
    assert.doesNotMatch(script, /ghs_secret/);

    // A repository config an agent could have written: a helper of its own
    // for the host, which the reset must drop.
    const repo = await mkdtemp(join(tmpdir(), 'vsp-transport-repo-'));
    await execute('git', ['init', '-q', repo]);
    const trap = join(repo, 'trap');
    await writeFile(trap, '#!/bin/sh\necho caught > "$0.ran"\n', {
      mode: 0o700,
    });
    await execute('git', [
      '-C',
      repo,
      'config',
      'credential.https://github.com.helper',
      trap,
    ]);
    /**
     * Asks git for the credential of a URL, as a fetch or push would.
     *
     * @param {string} url - The remote URL
     * @param {Record<string, string>} [env] - Credential helper settings
     * @returns {Promise<string>} git's answer, or '' when it has none
     */
    const fill = async (url, env = https.env) => {
      try {
        const result = await runCommand(
          'git',
          ['-C', repo, 'credential', 'fill'],
          {
            input: `url=${url}\n\n`,
            env: {
              ...env,
              PATH: process.env.PATH,
              HOME: home,
              GIT_TERMINAL_PROMPT: '0',
              GIT_CONFIG_NOSYSTEM: '1',
            },
          }
        );

        return result.code === 0 ? result.stdout : '';
      } catch {
        return '';
      }
    };
    const answer = await fill('https://github.com/acme/web.git');
    assert.match(answer, /^username=x-access-token$/m);
    assert.match(answer, /^password=ghs_secret$/m);
    const otherHost = await fill('https://evil.example.com/acme/web.git');
    assert.equal(
      otherHost,
      '',
      'no token for a host a rewritten URL points at'
    );
    const scoped = await prepareTransport(home, {
      kind: 'https',
      host: 'github.com',
      installationPath: '/forge',
      username: 'x-access-token',
      password: 'ghs_secret',
      expiresAt: null,
    });
    const inside = await fill(
      'https://github.com/forge/acme/web.git',
      scoped.env
    );
    assert.match(inside, /^password=ghs_secret$/m);
    const sibling = await fill(
      'https://github.com/forge-other/acme/web.git',
      scoped.env
    );
    assert.equal(sibling, '');
    const outside = await fill('https://github.com/acme/web.git', scoped.env);
    assert.equal(outside, '');
    await assert.rejects(stat(`${trap}.ran`), { code: 'ENOENT' });
    await rm(repo, { recursive: true, force: true });

    const ssh = await prepareTransport(home, {
      kind: 'ssh',
      host: 'github.com',
      privateKey: 'KEY',
    });
    const keyFile = /** @type {string} */ (
      /-i '?([^' ]+)'?/.exec(ssh.env.GIT_SSH_COMMAND ?? '')?.[1]
    );
    const info = await stat(keyFile);
    assert.equal(info.mode & 0o777, 0o600);
    assert.match(ssh.env.GIT_SSH_COMMAND ?? '', /IdentitiesOnly=yes/);
    await ssh.dispose();
    await assert.rejects(stat(keyFile), { code: 'ENOENT' });
    await rm(home, { recursive: true, force: true });
  });
});

describe('git identity migration', () => {
  it('turns executor.gitUser and the signer into the default profile once', async () => {
    await using t = await createTestServices();
    const ctx = /** @type {any} */ ({
      services: t.services,
      clock: t.clock,
      log: { info() {} },
    });
    await migrateExecutorIdentity(ctx);
    const profiles2 = await t.services.git.listProfiles();
    assert.deepEqual(profiles2, []);

    await using u = await createTestServices();
    const key =
      'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOsQWzXhKpH/2u1ZwxsVuEGKAB3epAsGI7y8VsOQxlUI x';
    await u.services.settings.update('executor', {
      gitUser: { name: 'Bot', email: 'bot@example.com' },
      signing: { enabled: true, publicKey: key },
    });
    const ctx2 = /** @type {any} */ ({
      services: u.services,
      clock: u.clock,
      log: { info() {} },
    });
    await migrateExecutorIdentity(ctx2);
    await migrateExecutorIdentity(ctx2);
    const profiles = await u.services.git.listProfiles();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.name, 'default');
    assert.equal(profiles[0]?.signing, 'signer');
    assert.equal(profiles[0]?.signerSocket, '/run/vespiary-signer/sign.sock');
    assert.equal(profiles[0]?.isDefault, true);
  });
});
