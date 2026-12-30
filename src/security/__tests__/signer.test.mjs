import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  mkdtempDisposable,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

import { requiresSshKeygen, useFixtureUmask } from '#test/host.mjs';
import { socketPath as fixtureSocket } from '#test/socket.mjs';

import { SIGNATURE_PREFIX } from '../constants.mjs';
import {
  allowedSignersLine,
  ensureSigningKey,
  renderSignerUnit,
  signerGitConfig,
  writeSignProgram,
} from '../signer-setup.mjs';
import {
  requestSignature,
  runSign,
  serveSigner,
  signerStatus,
} from '../signer.mjs';

/** @import { SignerServer } from '../types.d.ts' */

const execFileAsync = promisify(execFile);

describe(
  'signer',
  {
    skip: requiresSshKeygen(),
  },
  () => {
    /** @type {string} */
    let dir;
    /** @type {SignerServer} */
    let server;
    /** @type {string} */
    let publicKey;
    /** @type {string} */
    let socketPath;

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), 'vsp-sign-'));
      const key = await ensureSigningKey({
        keyDir: join(dir, 'keys'),
        comment: 'test',
      });
      publicKey = key.publicKey;
      socketPath = fixtureSocket(dir, 'run', 'sign.sock');
      server = await serveSigner({
        socket: socketPath,
        keyFile: key.keyFile,
        maxBytes: 1024 * 1024,
      });
    });

    after(async () => {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    });

    it('creates the key once, with private permissions and a public key next to it', async () => {
      const again = await ensureSigningKey({ keyDir: join(dir, 'keys') });
      assert.equal(again.created, false);
      assert.equal(again.publicKey, publicKey);
      assert.match(publicKey, /^ssh-ed25519 /);
      const info = await stat(join(dir, 'keys', 'key'));
      assert.equal(info.mode & 0o777, 0o600);
    });

    it('writes a public key without its comment and through no link', async () => {
      const keyDir = join(dir, 'commented');
      const target = join(dir, 'elsewhere');
      await mkdir(keyDir);
      await ensureSigningKey({ keyDir, comment: 'x\nsecond line\n#' });
      await rm(join(keyDir, 'key.pub'));
      await symlink(target, join(keyDir, 'key.pub'));
      const key = await ensureSigningKey({ keyDir });
      assert.match(key.publicKey, /^ssh-ed25519 [\w+/=]+$/);
      const saved = await readFile(join(keyDir, 'key.pub'), 'utf8');
      assert.equal(saved, `${key.publicKey}\n`);
      await assert.rejects(stat(target), { code: 'ENOENT' });

      await rename(join(keyDir, 'key'), target);
      await symlink(target, join(keyDir, 'key'));
      await chmod(target, 0o644);
      await assert.rejects(ensureSigningKey({ keyDir }), /is a link/);
      const info = await stat(target);
      assert.equal(info.mode & 0o777, 0o644);
    });

    it('signs a buffer as git would ask and the signature verifies', async () => {
      const buffer = join(dir, 'commit.txt');
      const payload = 'tree 0000\nauthor a <a@b> 1 +0000\n\nmessage\n';
      await writeFile(buffer, payload);
      const code = await runSign({
        args: ['-Y', 'sign', '-n', 'git', '-f', '/ignored.pub', buffer],
        env: { VESPIARY_SIGNER_SOCKET: socketPath },
      });
      assert.equal(code, 0);
      const signature = await readFile(`${buffer}.sig`, 'utf8');
      assert.ok(signature.startsWith(SIGNATURE_PREFIX));
      const allowed = join(dir, 'allowed_signers');
      await writeFile(
        allowed,
        allowedSignersLine('bot@example.com', publicKey)
      );
      const verify = execFileAsync('ssh-keygen', [
        '-Y',
        'verify',
        '-f',
        allowed,
        '-I',
        'bot@example.com',
        '-n',
        'git',
        '-s',
        `${buffer}.sig`,
      ]);
      verify.child.stdin?.end(payload);
      const { stdout } = await verify;
      assert.match(stdout, /Good "git" signature for bot@example.com/);
    });

    it('refuses other namespaces and missing buffers with an exit code and a message', async () => {
      /** @type {string[]} */
      const messages = [];
      const stderr = /** @type {NodeJS.WritableStream} */ (
        /** @type {unknown} */ ({
          write: (/** @type {string} */ text) => messages.push(text),
        })
      );
      const otherNamespace = await runSign({
        args: ['-Y', 'sign', '-n', 'file', 'x'],
        socket: socketPath,
        stderr,
      });
      assert.equal(otherNamespace, 1);
      const noBuffer = await runSign({
        args: ['-Y', 'sign', '-n', 'git', '-f'],
        socket: socketPath,
        stderr,
      });
      assert.equal(noBuffer, 1);
      const missingFile = await runSign({
        args: ['-Y', 'sign', join(dir, 'missing')],
        socket: socketPath,
        stderr,
      });
      assert.equal(missingFile, 1);
      assert.match(messages[0] ?? '', /only signs the git namespace/);
      assert.match(messages[1] ?? '', /missing the file/);
      assert.match(messages[2] ?? '', /ENOENT/);
    });

    it('answers without a signature, and goes on, when ssh-keygen leaves none', async () => {
      const silent = join(dir, 'silent-keygen');
      await writeFile(silent, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const path = fixtureSocket(dir, 'run', 'silent.sock');
      await using signer = await serveSigner({
        socket: path,
        keyFile: join(dir, 'keys', 'key'),
        sshKeygen: silent,
      });
      assert.equal(signer.socket, path);

      for (let i = 0; i < 2; i += 1) {
        await assert.rejects(
          requestSignature(path, Buffer.from('tree 0000\n')),
          /returned no signature/
        );
      }
    });

    it('closes without a signature for oversized requests', async () => {
      await assert.rejects(
        requestSignature(socketPath, Buffer.alloc(2 * 1024 * 1024, 1))
      );
    });

    it('passes non-sign operations to ssh-keygen', async () => {
      const code = await runSign({
        args: ['-l', '-f', join(dir, 'keys', 'key.pub')],
      });
      assert.equal(code, 0);
    });

    it('calls no signature good that ssh-keygen refuses', async () => {
      for (const operation of ['verify', 'check-novalidate']) {
        const code = await runSign({
          args: ['-Y', operation, '-n', 'git', '-s', join(dir, 'any.sig')],
          sshKeygen: 'false',
        });
        assert.equal(code, 1, operation);
      }
    });

    it('reports whether the signer answers', async () => {
      const up = await signerStatus({ socket: socketPath });
      assert.equal(up.reachable, true);
      const down = await signerStatus({ socket: join(dir, 'nope.sock') });
      assert.equal(down.reachable, false);
    });
  }
);

describe('signer program', () => {
  useFixtureUmask();
  it('writes an executable gpg.ssh.program wrapper and the git config to use it', async () => {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'sign-'));
    const dir = temp.path;
    const socketPath = join(dir, 'sign.sock');
    const program = await writeSignProgram({
      path: join(dir, 'bin', 'vespiary-ssh-sign'),
      socket: socketPath,
      nodePath: '/usr/bin/node',
      cliPath: '/opt/v/bin/vespiary.mjs',
    });
    const text = await readFile(program, 'utf8');
    assert.equal(
      text,
      `#!/bin/sh\nVESPIARY_SIGNER_SOCKET=${socketPath} exec /usr/bin/node /opt/v/bin/vespiary.mjs sign "$@"\n`
    );
    const info = await stat(program);
    assert.equal(info.mode & 0o777, 0o755);
    const config = Object.fromEntries(
      signerGitConfig({
        program,
        signingKey: '/k.pub',
        allowedSignersFile: '/a',
      })
    );
    assert.equal(config['gpg.format'], 'ssh');
    assert.equal(config['gpg.ssh.program'], program);
    assert.equal(config['gpg.ssh.allowedSignersFile'], '/a');
  });
});

describe('signer unit', () => {
  it("renders a hardened unit for the signer user with the daemon's group", () => {
    const unit = renderSignerUnit({
      group: 'vespiary',
      nodePath: '/usr/bin/node',
      cliPath: '/opt/v/bin/vespiary.mjs',
    });
    assert.match(unit, /^User=vespiary-signer$/m);
    assert.match(unit, /^Group=vespiary$/m);
    assert.match(unit, /^StateDirectory=vespiary-signer$/m);
    assert.match(unit, /^RuntimeDirectory=vespiary-signer$/m);
    assert.match(
      unit,
      /^ExecStart=\/usr\/bin\/node \/opt\/v\/bin\/vespiary.mjs signer serve --socket \/run\/vespiary-signer\/sign.sock --key \/var\/lib\/vespiary-signer\/key$/m
    );
  });

  it('rejects unsafe names and locations', () => {
    assert.throws(
      () => renderSignerUnit({ group: 'a b' }),
      /system account names/
    );
    assert.throws(
      () => renderSignerUnit({ group: 'g', keyDir: '/home/x' }),
      /under \/var\/lib/
    );
    assert.throws(
      () => allowedSignersLine('nope', 'ssh-ed25519 AAAA'),
      /not an email/
    );
  });
});
