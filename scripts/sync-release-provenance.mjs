// Copies src/updates/release-provenance.mjs into the install scripts that
// carry it: they run before any Vespiary is on the machine. Run it after a
// change to that module; a test fails until the copies match.

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

const SOURCE = 'src/updates/release-provenance.mjs';

/** Each script, with the lines the copy stands between. */
const EMBEDDED = Object.freeze({
  'scripts/install.sh': /(<<'PROVENANCE'\n)[\s\S]*?(^PROVENANCE$)/m,
  'scripts/install.ps1': /(-Value @'\n)[\s\S]*?(^'@$)/m,
});

/** The Azure VM template can only upload files of its own folder. */
const COPY = 'deploy/coder/vm-azure/cloud-init/release-provenance.mjs';

/**
 * What every file with a copy should hold.
 *
 * @returns {Promise<{ path: string, current: string, expected: string }[]>}
 * Each file as it is and as it should be
 */
export const provenanceCopies = async () => {
  const source = await readFile(join(ROOT, SOURCE), 'utf8');
  /** @type {{ path: string, current: string, expected: string }[]} */
  const copies = [];

  for (const [name, marks] of Object.entries(EMBEDDED)) {
    const path = join(ROOT, name);
    const current = await readFile(path, 'utf8');

    if (!marks.test(current)) {
      throw new Error(`${name} has no place for the copy`);
    }

    const expected = current.replace(
      marks,
      (_match, before, after) => `${before}${source}${after}`
    );

    copies.push({ path, current, expected });
  }

  const path = join(ROOT, COPY);
  const current = await readFile(path, 'utf8').catch(() => '');

  copies.push({ path, current, expected: source });

  return copies;
};

if (import.meta.main) {
  const copies = await provenanceCopies();

  for (const { path, current, expected } of copies) {
    if (current !== expected) {
      await writeFile(path, expected);
      process.stdout.write(`updated ${path}\n`);
    }
  }
}
