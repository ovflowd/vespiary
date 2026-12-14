import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** @type {{ version: string }} */
const pkg = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8')
);

export const VERSION = pkg.version;
