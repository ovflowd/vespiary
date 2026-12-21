#!/usr/bin/env node
// Writes what the docs generate from the code: `node scripts/docs.mjs api`
// writes docs/api/openapi.json and the route index of docs/api.md
// (`node --run docs:api`), and `node scripts/docs.mjs site [dir]` builds the
// docs site into dir, .build/site by default (`node --run docs:build`).
import { join, resolve } from 'node:path';

import { writeApiFiles } from './docs/api.mjs';
import { buildSite } from './docs/site.mjs';

const ROOT = join(import.meta.dirname, '..');

const [command, out] = process.argv.slice(2);

if (command === 'api') {
  await writeApiFiles(ROOT, out === '--check');
} else if (command === 'site') {
  const pages = await buildSite({
    root: ROOT,
    out: resolve(ROOT, out ?? join('.build', 'site')),
  });

  process.stdout.write(`built ${pages} pages\n`);
} else {
  process.stderr.write('usage: node scripts/docs.mjs api | site [dir]\n');
  process.exitCode = 2;
}
