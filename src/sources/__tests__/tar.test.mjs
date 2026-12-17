import assert from 'node:assert/strict';
import {
  mkdtempDisposable,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { tarArchive } from '#test/tar.mjs';

import { extractTar } from '../tar.mjs';

const LIMITS = { maxBytes: 1024 * 1024, maxFiles: 100 };

/**
 * Writes an archive and extracts it into a fresh folder.
 *
 * @param {string} base - A temporary folder
 * @param {Parameters<typeof tarArchive>[0]} entries - The archive's entries
 * @param {typeof LIMITS} [limits] - The limits
 * @returns {Promise<{ dest: string, report: Awaited<ReturnType<typeof extractTar>> }>}
 * Where it went and the report
 */
const extract = async (base, entries, limits = LIMITS) => {
  const file = join(base, 'a.tar');
  const dest = join(base, 'out');
  await writeFile(file, tarArchive(entries));
  const report = await extractTar(file, dest, limits);

  return { dest, report };
};

describe('extractTar', () => {
  it('writes files and folders, and skips links and unsafe names', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tar-'));
    const { dest, report } = await extract(base.path, [
      { name: './', type: '5' },
      { name: './docs/', type: '5' },
      { name: './docs/a.md', data: 'hello' },
      { name: './run.sh', data: '#!/bin/sh\n', mode: 0o755 },
      { name: './b.txt', data: 'x'.repeat(700) },
      { name: './link', type: '2', link: '/etc/passwd' },
      { name: './hard', type: '1', link: 'b.txt' },
      { name: '../escape', data: 'no' },
      { name: './.git/config', data: 'no' },
    ]);

    const a = await readFile(join(dest, 'docs', 'a.md'), 'utf8');
    assert.equal(a, 'hello');
    const b = await readFile(join(dest, 'b.txt'), 'utf8');
    assert.equal(b.length, 700);
    assert.equal(report.files, 3);
    assert.equal(report.bytes, 715);
    const script = await stat(join(dest, 'run.sh'));
    assert.equal(script.mode & 0o777, 0o700, 'the execute bit is kept');
    assert.deepEqual(report.skipped.map(entry => entry.path).toSorted(), [
      '../escape',
      '.git/config',
      'hard',
      'link',
    ]);
    const names = await readdir(dest);
    assert.deepEqual(names.toSorted(), ['b.txt', 'docs', 'run.sh']);
  });

  it('takes GNU long names', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tar-'));
    const long = `./${'d'.repeat(120)}/file.txt`;
    const { dest } = await extract(base.path, [
      { name: '././@LongLink', type: 'L', data: `${long}\0` },
      { name: 'truncated', data: 'long' },
    ]);
    const text = await readFile(
      join(dest, 'd'.repeat(120), 'file.txt'),
      'utf8'
    );
    assert.equal(text, 'long');
  });

  it('refuses archives over the limits and corrupt headers', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tar-'));
    await assert.rejects(
      extract(base.path, [{ name: 'a', data: 'xx' }], {
        maxBytes: 1,
        maxFiles: 10,
      }),
      /more than 1 bytes/
    );
    const file = join(base.path, 'bad.tar');
    const archive = tarArchive([{ name: 'a', data: 'x' }]);
    archive[0] = 0x41;
    await writeFile(file, archive);
    await assert.rejects(
      extractTar(file, join(base.path, 'bad'), LIMITS),
      /checksum/
    );
  });

  it('never lets an entry overwrite another', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tar-'));
    await assert.rejects(
      extract(base.path, [
        { name: 'same', data: '1' },
        { name: './same', data: '2' },
      ]),
      /EEXIST/
    );
  });

  it('strips the folder smbclient names entries under, and skips the rest', async () => {
    await using base = await mkdtempDisposable(join(tmpdir(), 'tar-'));
    const file = join(base.path, 'a.tar');
    const dest = join(base.path, 'out');
    await writeFile(
      file,
      tarArchive([
        { name: './Site/', type: '5' },
        { name: './Site/index.html', data: 'hi' },
        { name: './site/css/a.css', data: 'body{}' },
        { name: './siteX/no.txt', data: 'no' },
        { name: './other.txt', data: 'no' },
      ])
    );

    const report = await extractTar(file, dest, LIMITS, { prefix: 'site' });

    const names = await readdir(dest, { recursive: true });
    assert.deepEqual(names.toSorted(), ['css', 'css/a.css', 'index.html']);
    assert.deepEqual(
      report.skipped.map(entry => `${entry.path}: ${entry.reason}`),
      ['siteX/no.txt: outside the root', 'other.txt: outside the root']
    );
  });
});
