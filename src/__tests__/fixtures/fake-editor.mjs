#!/usr/bin/env node
// Stands in for $EDITOR: `fake-editor.mjs <key> <value> <file>` sets a
// top-level key in the YAML file.
import { readFile, writeFile } from 'node:fs/promises';

import { parse, stringify } from 'yaml';

const [key, value, file] = process.argv.slice(2);
if (!key || value === undefined || !file) {
  process.stderr.write('usage: fake-editor.mjs <key> <value> <file>\n');
  process.exit(2);
}
const text = await readFile(file, 'utf8');
const document = parse(text) ?? {};
document[key] = value;
await writeFile(file, stringify(document));
