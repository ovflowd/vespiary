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
import { promisify } from 'node:util';

import { download, patchBundle, vendor } from '../vendor-redoc.mjs';

const run = promisify(execFile);

/** The sidebar's logo as Redoc 3.4.1's bundle renders it. */
const LOGO =
  '(0,V.jsx)(`img`,{alt:`redocly logo`,onError:()=>n(!1),src:e?`https://cdn.redoc.ly/redoc/logo-mini-full.svg`:`https://cdn.redoc.ly/redoc/logo-mini.svg`})';

const BUNDLE = `function AW({full:e=!1}){return t?${LOGO}:null}`;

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
          dist: { integrity, tarball: 'https://registry.test/redoc.tgz' },
        })
  );

/**
 * A tarball laid out as the npm package is.
 *
 * @param {string} dir - A scratch folder
 * @param {string} bundle - The standalone build's text
 * @returns {Promise<Buffer>} The tarball
 */
const packTarball = async (dir, bundle) => {
  await mkdir(join(dir, 'package', 'bundles'), { recursive: true });
  await writeFile(
    join(dir, 'package', 'bundles', 'redoc.standalone.js'),
    bundle
  );
  await writeFile(join(dir, 'package', 'LICENSE'), 'MIT');
  await run('tar', ['-czf', join(dir, 'redoc.tgz'), '-C', dir, 'package']);

  return readFile(join(dir, 'redoc.tgz'));
};

/**
 * The integrity the registry states for a tarball.
 *
 * @param {Buffer} tarball - The tarball
 * @returns {string} Its `sha512-` integrity
 */
const integrityOf = tarball =>
  `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

describe('vendoring Redoc', () => {
  it('refuses a tarball that does not match its integrity', async t => {
    const fetch = registry(Buffer.from('tampered'), 'sha512-AAAA');

    t.after(() => fetch.mock.restore());
    await assert.rejects(download('3.4.1'), /does not match its integrity/);
  });

  it('writes the files, the changes to the bundle and their sums', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'redoc-t-'));
    const tarball = await packTarball(scratch.path, BUNDLE);
    const integrity = integrityOf(tarball);
    const fetch = registry(tarball, integrity);
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await vendor('3.4.1', out);

    const text = await readFile(join(out, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);
    const bundle = await readFile(join(out, 'redoc.standalone.js'), 'utf8');

    assert.equal(manifest.version, '3.4.1');
    assert.equal(manifest.integrity, integrity);
    assert.equal(manifest.patched.length, 1);
    assert.equal(
      bundle,
      'function AW({full:e=!1}){return t?(e?`Redocly`:null):null}'
    );
    assert.equal(
      manifest.sha256['redoc.standalone.js'],
      createHash('sha256').update(bundle).digest('hex')
    );
  });

  it('refuses a bundle a change no longer fits, and writes nothing', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'redoc-t-'));
    const tarball = await packTarball(scratch.path, 'js');
    const fetch = registry(tarball, integrityOf(tarball));
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await assert.rejects(vendor('3.4.1', out), /found 0 places for/);
    for (const name of ['redoc.standalone.js', 'LICENSE', 'vendor.json']) {
      await assert.rejects(readFile(join(out, name)), { code: 'ENOENT' });
    }
  });

  it('changes each place once, and refuses one that repeats', () => {
    assert.throws(
      () => patchBundle(`${BUNDLE}${BUNDLE}`, '3.4.1'),
      /redoc 3\.4\.1: found 2 places/
    );
    assert.doesNotMatch(patchBundle(BUNDLE, '3.4.1'), /cdn\.redoc\.ly/);
  });
});
