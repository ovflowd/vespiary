#!/usr/bin/env node
// Vendors Redoc's standalone build, which renders the API reference, into
// web/vendor/redoc: `node scripts/vendor-redoc.mjs <version>`. The tarball
// must match the registry's integrity; the bundle gets the changes in
// BUNDLE_PATCHES; vendor.json records the version, those changes and each
// file's SHA-256, which a test checks the files against.
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtempDisposable,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { minimalEnv } from '#core/process.mjs';

import { downloadTarball, sha256 } from './vendor-lib.mjs';

const run = promisify(execFile);

const TIMEOUT_MS = 60_000;

const REGISTRY = 'https://registry.npmjs.org/redoc';

export const VENDOR_DIR = join(
  import.meta.dirname,
  '..',
  'web',
  'vendor',
  'redoc'
);

/** The bundle, which the patches change. */
const BUNDLE = 'redoc.standalone.js';

/** The vendored files, and where each is in the package. */
export const VENDORED_FILES = {
  [BUNDLE]: 'package/bundles/redoc.standalone.js',
  LICENSE: 'package/LICENSE',
};

/**
 * What vendoring changes in the bundle, each found exactly once or the
 * vendoring fails. The sidebar's "API docs by" link shows Redocly's logo from
 * cdn.redoc.ly: the daemon's policy refuses it, which leaves the words alone
 * and an error in the console, and the docs site would ask Redocly for it on
 * every visit. The link names Redocly in text instead.
 */
export const BUNDLE_PATCHES = [
  {
    what: "the sidebar's Redocly logo from cdn.redoc.ly is the word Redocly",
    find: /\(0,\w+\.jsx\)\(`img`,\{alt:`redocly logo`,onError:\(\)=>\w+\(!1\),src:(\w+)\?`https:\/\/cdn\.redoc\.ly\/redoc\/logo-mini-full\.svg`:`https:\/\/cdn\.redoc\.ly\/redoc\/logo-mini\.svg`\}\)/g,
    replace: '($1?`Redocly`:null)',
  },
];

/**
 * Applies the patches to a bundle.
 *
 * @param {string} bundle - Redoc's standalone build
 * @param {string} version - Its version, for the error
 * @returns {string} The changed bundle
 * @throws {Error} When a patch does not match exactly once, as after an
 * update that changed what it replaces
 */
export const patchBundle = (bundle, version) => {
  let patched = bundle;

  for (const { what, find, replace } of BUNDLE_PATCHES) {
    const count = patched.match(find)?.length ?? 0;

    if (count !== 1) {
      throw new Error(
        `redoc ${version}: found ${count} places for "${what}" instead of one; change BUNDLE_PATCHES`
      );
    }

    patched = patched.replace(find, replace);
  }

  return patched;
};

/**
 * Downloads a version's tarball and checks it against its integrity.
 *
 * @param {string} version - An exact version
 * @returns {Promise<{ tarball: Buffer, integrity: string }>} The checked
 * tarball and its integrity
 */
export const download = version => downloadTarball(REGISTRY, version);

/**
 * Vendors one version and writes vendor.json.
 *
 * @param {string} version - An exact version, such as `3.4.1`
 * @param {string} [dir] - Where the files go
 * @returns {Promise<void>}
 */
export const vendor = async (version, dir = VENDOR_DIR) => {
  const { tarball, integrity } = await download(version);
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'redoc-'));
  const archive = join(scratch.path, 'redoc.tgz');

  await writeFile(archive, tarball);
  await mkdir(dir, { recursive: true });
  await run('tar', ['-xzf', archive, '-C', scratch.path], {
    env: minimalEnv(process.env),
    timeout: TIMEOUT_MS,
  });

  /** @type {Record<string, string>} */
  const sums = {};

  for (const [name, from] of Object.entries(VENDORED_FILES)) {
    const bytes = await readFile(join(scratch.path, from));
    const vendored =
      name === BUNDLE
        ? Buffer.from(patchBundle(bytes.toString('utf8'), version))
        : bytes;

    await writeFile(join(dir, name), vendored);
    sums[name] = sha256(vendored);
  }

  const manifest = {
    package: 'redoc',
    version,
    integrity,
    patched: BUNDLE_PATCHES.map(patch => patch.what),
    sha256: sums,
  };

  await writeFile(
    join(dir, 'vendor.json'),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
};

if (import.meta.main) {
  const [version] = process.argv.slice(2);

  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    process.stderr.write('usage: node scripts/vendor-redoc.mjs <x.y.z>\n');
    process.exitCode = 2;
  } else {
    await vendor(version);
  }
}
