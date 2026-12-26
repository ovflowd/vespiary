import assert from 'node:assert/strict';

/**
 * npm 12 keys the pack report by package name. Older versions give an array.
 * @param {string} report - JSON from packing this checkout
 * @returns {string} The single Vespiary tarball
 */
export function packedFilename(report) {
  const packages = Object.values(JSON.parse(report));
  assert.equal(packages.length, 1);
  const [entry] = packages;
  assert.equal(entry.name, 'vespiary');
  assert.match(entry.filename, /^vespiary-[\w.+-]+\.tgz$/);
  return entry.filename;
}
