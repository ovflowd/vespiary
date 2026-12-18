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
  download,
  ICONS,
  iconModule,
  pickIcon,
  quote,
  vendor,
  VENDOR_DIR,
} from '../vendor-simple-icons.mjs';

const run = promisify(execFile);

const ROOT = join(import.meta.dirname, '..', '..');
const OXFMT = join(ROOT, 'node_modules', 'oxfmt', 'bin', 'oxfmt');
const OXFMT_CONFIG = join(ROOT, '.oxfmtrc.json');

/**
 * An icon file as Simple Icons ships it.
 *
 * @param {string} title - The brand
 * @param {string} path - Its path
 * @returns {string} The SVG
 */
const svgOf = (title, path) =>
  `<svg role="img" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><title>${title}</title><path d="${path}"/></svg>`;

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
          dist: { integrity, tarball: 'https://registry.test/si.tgz' },
        })
  );

/**
 * A tarball laid out as the npm package is, with every vendored mark.
 *
 * @param {string} dir - A scratch folder
 * @param {(slug: string) => object} entry - Each mark's data entry
 * @returns {Promise<Buffer>} The tarball
 */
const packTarball = async (dir, entry) => {
  const root = join(dir, 'package');

  await mkdir(join(root, 'icons'), { recursive: true });
  await mkdir(join(root, 'data'), { recursive: true });
  for (const slug of ICONS) {
    await writeFile(
      join(root, 'icons', `${slug}.svg`),
      svgOf(slug.toUpperCase(), `M0 0h${slug.length}v24H0z`)
    );
  }
  await writeFile(
    join(root, 'data', 'simple-icons.json'),
    JSON.stringify(ICONS.map(entry))
  );
  await writeFile(join(root, 'LICENSE.md'), '# CC0 1.0 Universal\n');
  await writeFile(join(root, 'DISCLAIMER.md'), '# Disclaimer\n');
  await run('tar', ['-czf', join(dir, 'si.tgz'), '-C', dir, 'package']);

  return readFile(join(dir, 'si.tgz'));
};

/**
 * The integrity the registry states for a tarball.
 *
 * @param {Buffer} tarball - The tarball
 * @returns {string} Its `sha512-` integrity
 */
const integrityOf = tarball =>
  `sha512-${createHash('sha512').update(tarball).digest('base64')}`;

describe('vendoring Simple Icons', () => {
  it('refuses a tarball that does not match its integrity', async t => {
    const fetch = registry(Buffer.from('tampered'), 'sha512-AAAA');

    t.after(() => fetch.mock.restore());
    await assert.rejects(download('16.41.0'), /does not match its integrity/);
  });

  it('writes the marks, their sources, the license, the disclaimer and their sums', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'si-t-'));
    const tarball = await packTarball(scratch.path, slug => ({
      slug,
      title: slug.toUpperCase(),
      source: `https://${slug}.example/press`,
      ...(slug === 'github'
        ? { guidelines: 'https://github.example/logos' }
        : {}),
    }));
    const integrity = integrityOf(tarball);
    const fetch = registry(tarball, integrity);
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await vendor('16.41.0', out);

    const text = await readFile(join(out, 'vendor.json'), 'utf8');
    const manifest = JSON.parse(text);
    const module = await readFile(join(out, 'icons.mjs'), 'utf8');

    assert.equal(manifest.version, '16.41.0');
    assert.equal(manifest.integrity, integrity);
    assert.equal(manifest.license, 'CC0-1.0');
    assert.equal(manifest.sha256['icons.mjs'], sha256(module));
    const disclaimer = await readFile(join(out, 'DISCLAIMER'));

    assert.equal(manifest.sha256.DISCLAIMER, sha256(disclaimer));
    assert.deepEqual(manifest.icons.github, {
      title: 'GITHUB',
      source: 'https://github.example/press',
      guidelines: 'https://github.example/logos',
    });
    assert.equal(manifest.icons.gitlab.guidelines, null);
    assert.match(module, /simple-icons 16\.41\.0/);
    assert.match(
      module,
      / {2}github: \{\n {4}title: 'GITHUB',\n {4}path: 'M0 0h6v24H0z',\n {2}\},/
    );
  });

  it('refuses a mark under another license, and writes nothing', async t => {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'si-t-'));
    const tarball = await packTarball(scratch.path, slug => ({
      slug,
      title: slug,
      ...(slug === 'gitea' ? { license: { type: 'CC-BY-SA-4.0' } } : {}),
    }));
    const fetch = registry(tarball, integrityOf(tarball));
    const out = join(scratch.path, 'out');

    t.after(() => fetch.mock.restore());
    await assert.rejects(
      vendor('16.41.0', out),
      /gitea is CC-BY-SA-4\.0, not CC0-1\.0/
    );
    for (const name of ['icons.mjs', 'LICENSE', 'DISCLAIMER', 'vendor.json']) {
      await assert.rejects(readFile(join(out, name)), { code: 'ENOENT' });
    }
  });

  it('refuses a brand Simple Icons removed, and an icon of several paths', () => {
    assert.throws(
      () => pickIcon([], 'slack', svgOf('Slack', 'M0 0')),
      /slack is no longer in Simple Icons/
    );
    assert.throws(
      () =>
        pickIcon(
          [{ slug: 'x', title: 'X', source: 'https://x.example' }],
          'x',
          '<svg><path d="M0 0"/><path d="M1 1"/></svg>'
        ),
      /x\.svg has 2 paths instead of one/
    );
    assert.deepEqual(
      pickIcon(
        [
          {
            slug: 'x',
            title: 'X',
            source: 'https://x.example',
            license: { type: 'CC0-1.0' },
          },
        ],
        'x',
        svgOf('X', 'M0 0h1')
      ),
      {
        slug: 'x',
        title: 'X',
        path: 'M0 0h1',
        source: 'https://x.example',
        guidelines: null,
      }
    );
  });

  it('quotes titles as the formatter does', async () => {
    assert.equal(quote('Git'), "'Git'");
    assert.equal(quote("Bob's \\ Git"), String.raw`"Bob's \\ Git"`);
    assert.equal(quote('Say "hi"'), `'Say "hi"'`);
    assert.equal(quote(`Bob's "x"`), String.raw`'Bob\'s "x"'`);

    await using scratch = await mkdtempDisposable(join(tmpdir(), 'si-t-'));
    const file = join(scratch.path, 'icons.mjs');
    const titles = ["Bob's", 'Say "hi"', `Bob's "x"`, `"a" 'b' 'c'`, 'a\\b'];

    await writeFile(
      file,
      iconModule(
        titles.map((title, index) => ({
          slug: `s${index}`,
          title,
          path: 'M0',
        })),
        '1.0.0'
      )
    );
    await run(process.execPath, [
      OXFMT,
      '--config',
      OXFMT_CONFIG,
      '--check',
      file,
    ]);
  });

  it('vendored the marks it lists, no more', async () => {
    const url = pathToFileURL(join(VENDOR_DIR, 'icons.mjs'));
    const { SIMPLE_ICONS } = await import(url.href);

    assert.deepEqual(Object.keys(SIMPLE_ICONS), ICONS);
  });
});
