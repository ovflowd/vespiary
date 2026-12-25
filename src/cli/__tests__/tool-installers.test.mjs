import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  installRelease,
  listedSha256,
  parseToolList,
  planToolInstall,
} from '#providers/tool-installers.mjs';

import { runtimeStepCommand } from '../runtime-installers.mjs';

/** @import { ToolHost } from '#providers/tool-installers.mjs' */

/** The latest releases, as the vendors' APIs describe them. */
const LATEST = /** @type {Record<string, string>} */ ({
  'https://api.github.com/repos/cli/cli/releases/latest':
    '{"tag_name":"v2.108.0"}',
  'https://gitlab.com/api/v4/projects/gitlab-org%2Fcli/releases/permalink/latest':
    '{"tag_name":"v1.140.0"}',
});

/**
 * Answers downloads from a table.
 *
 * @param {Record<string, string | Buffer>} files - Contents by URL
 * @returns {(url: string) => Promise<{ bytes: Buffer } | { error: string }>}
 * The download
 */
const served = files => async url =>
  url in files
    ? { bytes: Buffer.from(files[url]) }
    : { error: `download ${url}: 404` };

/**
 * A machine with the given platform and commands on PATH.
 *
 * @param {string} platform - `process.platform`
 * @param {string[]} [tools] - Commands `which` finds
 * @param {string} [arch] - `process.arch`
 * @returns {ToolHost} The host
 */
const host = (platform, tools = [], arch = 'x64') => ({
  platform,
  arch,
  env: { PATH: '/usr/bin', HOME: '/home/me' },
  which: async name => (tools.includes(name) ? `/usr/bin/${name}` : null),
  download: served(LATEST),
});

describe('install tools', () => {
  it('installs gh and glab with Homebrew or winget, skipping those on PATH', async () => {
    const mac = await planToolInstall(['gh', 'glab'], host('darwin', ['brew']));
    assert.deepEqual(mac.steps.map(runtimeStepCommand), [
      'brew install gh',
      'brew install glab',
    ]);
    assert.deepEqual(mac.present, []);

    const linux = await planToolInstall(
      ['gh', 'glab'],
      host('linux', ['brew', 'gh'])
    );
    assert.deepEqual(linux.steps.map(runtimeStepCommand), [
      'brew install glab',
    ]);
    assert.deepEqual(linux.present, ['gh']);

    const windows = await planToolInstall(['glab'], host('win32'));
    assert.deepEqual(windows.steps.map(runtimeStepCommand), [
      'winget install --id GLab.GLab --exact --accept-source-agreements --accept-package-agreements',
    ]);
  });

  it("plans the vendor's release archive without Homebrew, into ~/.local/bin", async () => {
    const linux = await planToolInstall(['gh', 'glab'], host('linux'));
    assert.deepEqual(linux.steps, []);
    assert.deepEqual(linux.downloads, [
      {
        tool: 'gh',
        version: '2.108.0',
        asset: 'gh_2.108.0_linux_amd64.tar.gz',
        url: 'https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz',
        checksums:
          'https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_checksums.txt',
        member: 'gh_2.108.0_linux_amd64/bin/gh',
        binDir: '/home/me/.local/bin',
      },
      {
        tool: 'glab',
        version: '1.140.0',
        asset: 'glab_1.140.0_linux_amd64.tar.gz',
        url: 'https://gitlab.com/gitlab-org/cli/-/releases/v1.140.0/downloads/glab_1.140.0_linux_amd64.tar.gz',
        checksums:
          'https://gitlab.com/gitlab-org/cli/-/releases/v1.140.0/downloads/checksums.txt',
        member: 'bin/glab',
        binDir: '/home/me/.local/bin',
      },
    ]);

    const mac = await planToolInstall(['gh'], host('darwin', [], 'arm64'));
    assert.equal(mac.downloads[0]?.asset, 'gh_2.108.0_macOS_arm64.zip');
    assert.equal(mac.downloads[0]?.member, 'gh_2.108.0_macOS_arm64/bin/gh');
  });

  it('installs a release only when it matches its published SHA-256', async () => {
    const home = await mkdtemp(join(tmpdir(), 'vespiary-tools-'));
    const archive = Buffer.from('the glab archive');
    const digest = createHash('sha256').update(archive).digest('hex');
    const download = {
      tool: /** @type {const} */ ('glab'),
      version: '1.140.0',
      asset: 'glab_1.140.0_linux_amd64.tar.gz',
      url: 'https://example.test/glab.tar.gz',
      checksums: 'https://example.test/checksums.txt',
      member: 'bin/glab',
      binDir: join(home, '.local', 'bin'),
    };
    /** @type {string[][]} */
    const ran = [];
    /**
     * Unpacks like tar would, writing the member.
     *
     * @param {string} _command - tar
     * @param {string[]} args - Its arguments
     * @returns {Promise<any>} Success
     */
    const run = async (_command, args) => {
      ran.push(args);
      await mkdir(join(args[3] ?? '', 'bin'), { recursive: true });
      await writeFile(join(args[3] ?? '', 'bin', 'glab'), '#!/bin/sh\n');

      return { code: 0, stdout: '', stderr: '' };
    };

    try {
      const tampered = await installRelease(download, {
        download: served({
          [download.checksums]: `${'0'.repeat(64)}  ${download.asset}\n`,
          [download.url]: archive,
        }),
        run,
      });
      assert.deepEqual(tampered, {
        tool: 'glab',
        ok: false,
        error:
          'glab_1.140.0_linux_amd64.tar.gz does not match its published SHA-256',
      });
      assert.deepEqual(ran, []);

      const installed = await installRelease(download, {
        download: served({
          [download.checksums]: `${'f'.repeat(64)}  other.tar.gz\n${digest}  ${download.asset}\n`,
          [download.url]: archive,
        }),
        run,
      });
      const target = join(home, '.local', 'bin', 'glab');
      assert.deepEqual(installed, { tool: 'glab', ok: true, path: target });
      const info = await stat(target);
      assert.equal(info.mode & 0o777, 0o755);
      const text = await readFile(target, 'utf8');
      assert.equal(text, '#!/bin/sh\n');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('points at the package manager where it cannot install, and refuses unknown tools', async () => {
    await assert.rejects(planToolInstall(['gh'], host('freebsd')), {
      code: 'E_INVALID',
      message:
        /no gh release for freebsd-x64.*github\.com\/cli\/cli#installation/,
    });
    assert.equal(listedSha256('abc  x.tar.gz', 'x.tar.gz'), null);
    assert.deepEqual(parseToolList(['gh', 'glab', 'gh']), ['gh', 'glab']);
    assert.throws(() => parseToolList(['hub']), { code: 'E_INVALID' });
  });
});
