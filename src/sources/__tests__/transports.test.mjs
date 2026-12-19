import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  appendFile,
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
import { runTool } from '../run.mjs';
import { transportOf } from '../transports.mjs';

const run = promisify(execFile);

/**
 * Tools whose every command succeeds with the same stdout, and which record
 * what they ran.
 *
 * @param {string} stdout - What each command prints
 * @returns {import('../types.d.ts').SourceTools & { calls: { command: string, args: string[] }[] }}
 * The tools
 */
const stubTools = stdout => {
  /** @type {{ command: string, args: string[] }[]} */
  const calls = [];
  /**
   * Records a call and answers it.
   *
   * @param {string} command - The executable
   * @param {string[]} args - Its arguments
   * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
   * Success, with the stdout
   */
  const answer = async (command, args) => {
    calls.push({ command, args });

    return { code: 0, stdout, stderr: '' };
  };

  return {
    run: answer,
    stream: answer,
    bin: {
      sftp: ['sftp'],
      scp: ['scp'],
      ssh: ['ssh'],
      keyscan: ['ssh-keyscan'],
      smbclient: ['smbclient'],
    },
    env: {},
    calls,
  };
};

describe('file remote transports', () => {
  it('removes credentials from remote tool failures', async () => {
    const tools = stubTools('');
    tools.run = async () => ({
      code: 1,
      stdout: '',
      stderr: `refused ${FAKE_PASSWORD} Authorization: Basic leaked`,
    });
    await assert.rejects(
      runTool(
        {
          tools,
          remote: fakeRemote(),
          password: FAKE_PASSWORD,
          files: { dir: '.', dispose: async () => {} },
        },
        ['sftp'],
        { args: [], env: {}, timeoutMs: 1000, what: 'list' }
      ),
      { message: /refused \[redacted\] Authorization: \[redacted\]$/ }
    );
  });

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
    it(`deletes nothing once a file of a write fails (${kind})`, async () => {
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

      const left = await readdir(server.dir);
      assert.deepEqual(left.toSorted(), ['a.txt', 'gone.txt']);
    });
  }

  it('takes a folder sftp could not list for one that holds something', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    const remote = fakeRemote({ root: 'site' });
    const op = {
      tools: stubTools('sftp> -ls -lan "site/www"\n'),
      remote,
      files: {
        dir: base.path,
        knownHosts: join(base.path, 'known_hosts'),
        key: join(base.path, 'key'),
        dispose: async () => {},
      },
    };

    const stats = await transportOf('sftp').inspect(op, ['www/new'], 30_000);
    assert.deepEqual(stats.get('www/new'), { type: 'other' });
  });

  it('fails a check on an ls line it cannot read rather than take it for nothing', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    const op = {
      // An owner name with a space shifts every field after it.
      tools: stubTools(
        'lrwxrwxrwx 1 web admins www 6 Dec 17 12:00 site/current -> r1\n'
      ),
      remote: fakeRemote({ kind: 'scp', root: 'site' }),
      files: {
        dir: base.path,
        knownHosts: join(base.path, 'known_hosts'),
        key: join(base.path, 'key'),
        dispose: async () => {},
      },
    };

    await assert.rejects(
      transportOf('scp').inspect(op, ['current'], 30_000),
      /could not read/
    );
    const call = op.tools.calls[0];
    assert.match(String(call?.args.at(-1)), /ls -ldn --/);
  });

  it('fails a Samba pull on an error it cannot pin on one file', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    const op = {
      tools: stubTools('NT_STATUS_IO_DEVICE_ERROR reading \\proj\\x\n'),
      remote: fakeRemote({
        kind: 'smb',
        share: 'docs',
        hostKey: null,
        root: 'proj',
      }),
      files: {
        dir: base.path,
        smbAuth: join(base.path, 'auth'),
        dispose: async () => {},
      },
    };

    await assert.rejects(
      transportOf('smb').pull(op, join(base.path, 'tree'), {
        maxBytes: 1000,
        maxFiles: 10,
        timeoutMs: 30_000,
      }),
      /pull on box failed: NT_STATUS_IO_DEVICE_ERROR/
    );
  });

  for (const kind of ['sftp', 'scp', 'smb']) {
    it(`kills a ${kind} pull once it writes past the limits, before the timeout`, async () => {
      await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
      const dest = join(base.path, 'tree');
      let killed = false;
      /**
       * A tool that writes 64 KiB at a time where the pull goes, until it
       * is killed.
       *
       * @param {string} _command - The executable
       * @param {string[]} args - Its arguments
       * @param {{ outFile?: string, signal?: AbortSignal }} options - Where
       * stdout goes and the kill switch
       * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
       * How it ended
       */
      const flood = async (_command, args, options) => {
        const tar = args.indexOf('-Tc');
        const file = options.outFile ?? (tar >= 0 ? args[tar + 1] : undefined);
        if (!file) {
          await mkdir(dest, { recursive: true });
        }
        for (let i = 0; !options.signal?.aborted; i += 1) {
          assert.ok(i < 2000, 'never killed');
          const chunk = Buffer.alloc(64 * 1024);
          await (file
            ? appendFile(file, chunk)
            : writeFile(join(dest, `f${i}`), chunk));
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        killed = true;

        return { code: null, stdout: '', stderr: '' };
      };
      const tools = { ...stubTools(''), run: flood, stream: flood };
      const remote =
        kind === 'smb'
          ? fakeRemote({ kind, share: 'docs', hostKey: null })
          : fakeRemote({ kind, auth: 'password' });
      const sshFiles = await writeRunFiles(base.path, remote, {
        password: FAKE_PASSWORD,
      });
      const files =
        kind === 'smb'
          ? {
              dir: base.path,
              smbAuth: join(base.path, 'auth'),
              dispose: async () => {},
            }
          : sshFiles;
      const op = { tools, remote, files };

      await assert.rejects(
        transportOf(kind).pull(op, dest, {
          maxBytes: 1024 * 1024,
          // A tar may pass maxBytes by a KiB a file.
          maxFiles: 100,
          timeoutMs: 60_000,
        }),
        error =>
          /** @type {any} */ (error).code === 'E_INVALID' &&
          /more than 1048576 bytes/.test(/** @type {Error} */ (error).message)
      );
      assert.ok(killed);
    });
  }

  it('kills an sftp pull once it writes more files than allowed', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tr-'));
    const dest = join(base.path, 'tree');
    /**
     * A tool that writes empty files into the tree until it is killed.
     *
     * @param {string} _command - The executable
     * @param {string[]} _args - Its arguments
     * @param {{ signal?: AbortSignal }} options - The kill switch
     * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
     * How it ended
     */
    const many = async (_command, _args, options) => {
      await mkdir(join(dest, 'sub'), { recursive: true });
      for (let i = 0; !options.signal?.aborted; i += 1) {
        assert.ok(i < 5000, 'never killed');
        await writeFile(join(dest, 'sub', `f${i}`), '');
        await new Promise(resolve => setTimeout(resolve, 1));
      }

      return { code: null, stdout: '', stderr: '' };
    };
    const remote = fakeRemote({ kind: 'sftp', auth: 'password' });
    const files = await writeRunFiles(base.path, remote, {
      password: FAKE_PASSWORD,
    });
    const op = { tools: { ...stubTools(''), run: many }, remote, files };

    await assert.rejects(
      transportOf('sftp').pull(op, dest, {
        maxBytes: 1024 * 1024,
        maxFiles: 50,
        timeoutMs: 60_000,
      }),
      /more than 50 files/
    );
  });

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
