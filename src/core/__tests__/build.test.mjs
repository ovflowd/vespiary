import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { packedFilename } from '#test/pack.mjs';
import { tempDirectory } from '#test/temp.mjs';

import { computeBuild, ownBuild } from '../build.mjs';
import { execFileAsync } from '../process.mjs';

const ROOT = join(import.meta.dirname, '../../..');

const FILES = {
  'package.json': '{"version":"1.0.0","dependencies":{"zod":"4.0.0"}}',
  'bin/run.mjs': 'run',
  'src/a.mjs': 'one',
  'src/b.mjs': 'two',
  'src/__tests__/a.test.mjs': 'test',
  'web/js/main.mjs': 'main',
};

/**
 * The build id of the small tree above in a folder of its own.
 *
 * @param {Record<string, string | null>} [changes] - Files to write
 * differently, null to leave one out
 * @returns {Promise<string>} The id
 */
const buildWith = async (changes = {}) => {
  await using dir = await tempDirectory('vespiary-build-');

  for (const [path, data] of Object.entries({ ...FILES, ...changes })) {
    if (data !== null) {
      const file = join(dir.path, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    }
  }

  const build = await computeBuild(dir.path);

  return build;
};

describe('build id', () => {
  it('is 12 hex characters, the same wherever the same files are', async () => {
    const build = await buildWith();
    const again = await buildWith();

    assert.match(build, /^[0-9a-f]{12}$/);
    assert.equal(again, build);
  });

  /** @type {[string, Record<string, string | null>][]} */
  const changed = [
    ['a changed file', { 'src/a.mjs': 'ONE' }],
    // Still the first file of src, so only its path differs.
    ['a renamed file', { 'src/a.mjs': null, 'src/aa.mjs': 'one' }],
    ['a removed file', { 'src/b.mjs': null }],
    ['text moved to the next file', { 'src/a.mjs': 'on', 'src/b.mjs': 'etwo' }],
    [
      'a changed dependency',
      { 'package.json': '{"version":"1.0.0","dependencies":{"zod":"4.0.1"}}' },
    ],
  ];

  for (const [what, changes] of changed) {
    it(`changes with ${what}`, async () => {
      const before = await buildWith();
      const after = await buildWith(changes);

      assert.notEqual(after, before);
    });
  }

  /** @type {[string, Record<string, string | null>][]} */
  const unchanged = [
    ['a changed test', { 'src/__tests__/a.test.mjs': 'other' }],
    ['a dotfile', { 'web/.DS_Store': 'x', 'src/.cache/a.mjs': 'x' }],
    [
      'the version and other fields of package.json',
      { 'package.json': '{"version":"2.0.0","dependencies":{"zod":"4.0.0"}}' },
    ],
    ['a file outside bin, src and web', { 'docs/cli.md': 'x' }],
  ];

  for (const [what, changes] of unchanged) {
    it(`stays with ${what}`, async () => {
      const before = await buildWith();
      const after = await buildWith(changes);

      assert.equal(after, before);
    });
  }

  it('is the same for this checkout and for its npm package', async () => {
    await using dir = await tempDirectory('vespiary-pack-');
    const packed = await execFileAsync(
      'npm',
      ['pack', '--ignore-scripts', '--json', '--pack-destination', dir.path],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          npm_config_cache: join(dir.path, 'cache'),
          npm_config_offline: 'true',
        },
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    const filename = packedFilename(packed.stdout);
    await execFileAsync('tar', ['-xzf', filename], { cwd: dir.path });

    const installed = await computeBuild(join(dir.path, 'package'));
    const own = await ownBuild();

    assert.equal(installed, own);
  });

  it('is null when the files cannot be read', async () => {
    await using dir = await tempDirectory('vespiary-build-');
    const copy = join(dir.path, 'src/core/build.mjs');
    await mkdir(dirname(copy), { recursive: true });
    await copyFile(join(ROOT, 'src/core/build.mjs'), copy);
    const lone = await import(pathToFileURL(copy).href);

    const build = await lone.ownBuild();

    assert.equal(build, null);
  });
});
