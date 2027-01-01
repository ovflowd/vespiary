import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';

const CLI = join(import.meta.dirname, '../../../bin/vespiary.mjs');

/** Fails the run that loads a package only some commands use. */
const REFUSE = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from 'node:module';
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'file-type') {
        throw new Error('file-type was loaded at start');
      }
      return next(specifier, context);
    },
  });
`)}`;

it('starts without what only a file transfer needs', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    '--import',
    REFUSE,
    CLI,
    '--version',
  ]);

  assert.match(stdout, /^\d+\.\d+\.\d+/);
});
