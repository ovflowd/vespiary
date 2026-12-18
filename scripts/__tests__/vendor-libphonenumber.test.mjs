import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { sha256 } from '../vendor-lib.mjs';
import {
  BUNDLE,
  bundleModule,
  download,
  EXPORTS,
  TYPES_TEXT,
  vendor,
  VENDOR_DIR,
  withoutSourceMap,
} from '../vendor-libphonenumber.mjs';

const run = promisify(execFile);

const FILES = [
  'libphonenumber.mjs',
  'libphonenumber.d.mts',
  'LICENSE',
  'LICENSE.Apache',
  'vendor.json',
];

/** A UMD bundle shaped like the package's, defining what the module exports. */
const FAKE_BUNDLE = `!function(t,e){"object"==typeof exports&&"undefined"!=typeof module?e(exports):e((t=globalThis).libphonenumber={})}(this,function(t){"use strict";t.AsYouType=function(){},t.parsePhoneNumberFromString=function(n){return{number:n}}});
//# sourceMappingURL=libphonenumber-min.js.map
`;

/**
 * Answers the registry's metadata and tarball requests.
 *
 * @param {Buffer} tarball - The tarball to serve
 * @param {string} integrity - The integrity the metadata claims
 * @returns The fetch mock
 */
const registry = (tarball, integrity) =>
  mock.method(globalThis, 'fetch', async (/** @type {string} */ url) =>
    url.endsWith('.tgz')
      ? new Response(new Uint8Array(tarball))
      : Response.json({
          dist: { integrity, tarball: 'https://registry.test/lpn.tgz' },
        })
  );

/**
 * A tarball laid out as the npm package is.
 *
 * @param {string} dir - A scratch folder
 * @param {{ license?: string, bundle?: string }} [options] - The license its
 * package.json states and its bundle
 * @returns {Promise<Buffer>} The tarball
 */
const packTarball = async (
  dir,
  { license = 'MIT', bundle = FAKE_BUNDLE } = {}
) => {
  const root = join(dir, 'package');

  await mkdir(join(root, 'bundle'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ license }));
  await writeFile(join(root, BUNDLE), bundle);
  await writeFile(join(root, 'LICENSE'), '(The MIT License)\n');
  await writeFile(join(root, 'LICENSE.Apache'), 'Apache License\n');
  await run('tar', ['-czf', join(dir, 'lpn.tgz'), '-C', dir, 'package']);

  return readFile(join(dir, 'lpn.tgz'));
};

/**
 * The integrity the registry states for a tarball.
 *
 * @param {Buffer} tarball - The tarball
 * @returns {string} Its `sha512-` integrity
 */
const integrityOf = tarball =>
  `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

describe('vendoring libphonenumber-js', () => {
  it('refuses a tarball that does not match its integrity', async t => {
    const fetch = registry(Buffer.from('tampered'), 'sha512-AAAA');

    t.after(() => fetch.mock.restore());
    await assert.rejects(download('1.13.19'), /does not match its integrity/);
  });

  it('writes the module, its types, both licenses and their sums', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'lpn-t-'));
    const tarball = await packTarball(scratch.path);
    const integrity = integrityOf(tarball);
    const fetch = registry(tarball, integrity);
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await vendor('1.13.19', out);

    const text = await readFile(join(out, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);
    const module = await readFile(join(out, 'libphonenumber.mjs'), 'utf8');

    assert.equal(manifest.version, '1.13.19');
    assert.equal(manifest.integrity, integrity);
    assert.equal(manifest.license, 'MIT');
    assert.deepEqual(manifest.bundle, {
      path: BUNDLE,
      sha256: sha256(withoutSourceMap(FAKE_BUNDLE)),
    });
    assert.equal(manifest.sha256['libphonenumber.mjs'], sha256(module));
    assert.equal(manifest.sha256['libphonenumber.d.mts'], sha256(TYPES_TEXT));
    const apache = await readFile(join(out, 'LICENSE.Apache'), 'utf8');

    assert.equal(apache, 'Apache License\n');
    assert.doesNotMatch(module, /sourceMappingURL/);

    const loaded = await import(
      pathToFileURL(join(out, 'libphonenumber.mjs')).href
    );

    assert.deepEqual(Object.keys(loaded).toSorted(), EXPORTS.toSorted());
    assert.deepEqual(loaded.parsePhoneNumberFromString('+1'), { number: '+1' });
  });

  it('refuses a package under another license, and writes nothing', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'lpn-t-'));
    const tarball = await packTarball(scratch.path, { license: 'GPL-3.0' });
    const fetch = registry(tarball, integrityOf(tarball));
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await assert.rejects(
      vendor('1.13.19', out),
      /libphonenumber-js is GPL-3\.0, not MIT/
    );
    for (const name of FILES) {
      await assert.rejects(readFile(join(out, name)), { code: 'ENOENT' });
    }
  });

  it('refuses a bundle that is no UMD build or lacks an export', () => {
    assert.throws(
      () => bundleModule('export const AsYouType = 1;', '1.0.0'),
      /no longer a UMD build/
    );
    assert.throws(
      () =>
        bundleModule(
          FAKE_BUNDLE.replace('t.parsePhoneNumberFromString=', 't.Other='),
          '1.0.0'
        ),
      /no longer exports parsePhoneNumberFromString/
    );
  });
});

describe('the vendored libphonenumber-js', () => {
  it('matches the SHA-256 sums the script recorded, the bundle unchanged', async () => {
    const text = await readFile(join(VENDOR_DIR, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);

    assert.equal(manifest.package, 'libphonenumber-js');
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.license, 'MIT');
    assert.match(manifest.integrity, /^sha512-/);
    assert.deepEqual(
      Object.keys(manifest.sha256).toSorted(),
      FILES.filter(name => name !== 'vendor.json').toSorted()
    );
    for (const [name, sum] of Object.entries(manifest.sha256)) {
      const bytes = await readFile(join(VENDOR_DIR, name));

      assert.equal(sha256(bytes), sum, name);
    }

    const module = await readFile(
      join(VENDOR_DIR, 'libphonenumber.mjs'),
      'utf8'
    );
    const types = await readFile(
      join(VENDOR_DIR, 'libphonenumber.d.mts'),
      'utf8'
    );
    const start = 'const exports = module.exports;\n';
    const code = module.slice(
      module.indexOf(start) + start.length,
      module.lastIndexOf('\nexport const {')
    );

    assert.equal(types, TYPES_TEXT);
    assert.equal(sha256(code), manifest.bundle.sha256);
  });

  it('exports what the dashboard uses', async () => {
    const url = pathToFileURL(join(VENDOR_DIR, 'libphonenumber.mjs'));
    const loaded = await import(url.href);

    assert.deepEqual(Object.keys(loaded).toSorted(), EXPORTS.toSorted());
  });
});
