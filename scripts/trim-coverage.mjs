import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @typedef {{ url: string }} Script */

/**
 * Drops Node's own modules and the packages from raw V8 coverage. The report
 * ignores them, but they are three quarters of what it would have to read.
 *
 * @param {string} dir - What `NODE_V8_COVERAGE` named
 * @param {string} [root] - The checkout the tests ran in
 */
export function trimCoverage(dir, root = process.cwd()) {
  const own = `${pathToFileURL(resolve(root)).href}/`;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let coverage;
    try {
      coverage = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      // A process killed while it wrote. The report skips the file too.
      continue;
    }
    coverage.result = coverage.result.filter(
      (/** @type {Script} */ { url }) =>
        url.startsWith(own) && !url.startsWith(`${own}node_modules/`)
    );
    writeFileSync(path, JSON.stringify(coverage));
  }
}

if (import.meta.main) {
  trimCoverage(process.argv[2] ?? 'coverage/tmp');
}
