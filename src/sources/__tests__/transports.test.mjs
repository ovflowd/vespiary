import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtempDisposable,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  createFakeRemote,
  FAKE_PASSWORD,
  FAKE_PRIVATE_KEY,
  fakeRemote,
  SFTP_SERVER,
} from '#test/remote.mjs';

import { writeRunFiles } from '../credentials.mjs';
import { quoteCommandArg } from '../names.mjs';
import { transportOf } from '../transports.mjs';

const run = promisify(execFile);

describe('file remote transports', () => {
  it('gives sftp the ssh options before -b, so a password login can prompt', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    const remote = fakeRemote({ auth: 'password' });
    const files = await writeRunFiles(base.path, remote, {
      password: FAKE_PASSWORD,
    });

    try {
      await transportOf('sftp').list(
        { tools: server.tools, remote, files },
        ''
      );
    } finally {
      await files.dispose();
    }

    const [call] = await server.calls();
    const args = call?.args ?? [];
    assert.ok(args.includes('BatchMode=no'));
    assert.ok(
      args.indexOf('BatchMode=no') < args.indexOf('-b'),
      'sftp turns -b into BatchMode=yes, and ssh keeps the first value'
    );
  });

  it('deletes nothing on a Samba share when a file could not be written', async () => {
    await using server = await createFakeRemote();
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    await writeFile(join(server.dir, 'keep.txt'), 'keep\n');
    const remote = fakeRemote({
      kind: 'smb',
      share: 'docs',
      hostKey: null,
      auth: 'password',
    });
    const files = await writeRunFiles(base.path, remote, {
      password: FAKE_PASSWORD,
    });

    try {
      await assert.rejects(
        transportOf('smb').write(
          { tools: server.tools, remote, files },
          [
            {
              action: 'put',
              path: 'new.txt',
              local: join(base.path, 'missing'),
            },
            { action: 'delete', path: 'keep.txt' },
          ],
          30_000
        ),
        /write on box failed/
      );
    } finally {
      await files.dispose();
    }

    const left = await readdir(server.dir);
    assert.ok(left.includes('keep.txt'), 'the delete never ran');
  });

  for (const kind of /** @type {const} */ (['sftp', 'scp', 'smb'])) {
    it(`replaces nothing when one file of a write fails (${kind})`, async () => {
      await using server = await createFakeRemote();
      await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
      await writeFile(join(server.dir, 'a.txt'), 'old a\n');
      await writeFile(join(server.dir, 'gone.txt'), 'keep\n');
      await writeFile(join(base.path, 'a'), 'new a\n');
      const remote = fakeRemote(
        kind === 'smb'
          ? { kind, share: 'docs', hostKey: null, auth: 'password' }
          : { kind }
      );
      const files = await writeRunFiles(
        base.path,
        remote,
        kind === 'smb'
          ? { password: FAKE_PASSWORD }
          : { privateKey: FAKE_PRIVATE_KEY }
      );

      try {
        await assert.rejects(
          transportOf(kind).write(
            { tools: server.tools, remote, files },
            [
              { action: 'put', path: 'a.txt', local: join(base.path, 'a') },
              {
                action: 'put',
                path: 'b.txt',
                local: join(base.path, 'missing'),
              },
              { action: 'delete', path: 'gone.txt' },
            ],
            30_000
          ),
          /write on box failed/
        );
      } finally {
        await files.dispose();
      }

      const a = await readFile(join(server.dir, 'a.txt'), 'utf8');
      assert.equal(a, 'old a\n', 'no file is renamed before all are written');
      const left = await readdir(server.dir);
      assert.deepEqual(left.toSorted(), ['a.txt', 'gone.txt']);
    });
  }

  it(
    'keeps glob characters literal in a quoted sftp argument',
    { skip: SFTP_SERVER ? false : 'no OpenSSH sftp-server here' },
    async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'tr-'));
      const app = join(dir.path, 'app');
      for (const folder of ['s', 'l', '[slug]']) {
        await mkdir(join(app, folder), { recursive: true });
        await writeFile(join(app, folder, 'page.tsx'), folder);
      }
      await writeFile(join(dir.path, 'a*b'), 'star');
      await writeFile(join(dir.path, 'acb'), 'other');
      const batch = join(dir.path, 'batch');
      await writeFile(
        batch,
        [
          `rm ${quoteCommandArg('app/[slug]/page.tsx')}`,
          `rm ${quoteCommandArg('a*b')}`,
          '',
        ].join('\n')
      );

      await run(
        'sftp',
        ['-D', /** @type {string} */ (SFTP_SERVER), '-b', batch],
        {
          cwd: dir.path,
          env: { PATH: process.env.PATH ?? '', LC_ALL: 'C' },
          timeout: 30_000,
        }
      );

      const slug = await readdir(join(app, '[slug]'));
      assert.deepEqual(slug, []);
      const s = await readFile(join(app, 's', 'page.tsx'), 'utf8');
      assert.equal(s, 's');
      const l = await readFile(join(app, 'l', 'page.tsx'), 'utf8');
      assert.equal(l, 'l');
      const other = await readFile(join(dir.path, 'acb'), 'utf8');
      assert.equal(other, 'other');
    }
  );
});
