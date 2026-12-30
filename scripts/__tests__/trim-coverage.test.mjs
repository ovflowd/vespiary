import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { tempDirectory } from '#test/temp.mjs';

import { trimCoverage } from '../trim-coverage.mjs';

it('keeps the coverage of the checkout alone, and files it cannot read as they are', async () => {
  await using dir = await tempDirectory('trim-coverage-');
  const root = '/checkout';
  const own = `${pathToFileURL(root).href}/src/a.mjs`;
  const functions = [{ functionName: '', ranges: [], isBlockCoverage: true }];
  const result = [
    own,
    `${pathToFileURL(root).href}/node_modules/zod/index.js`,
    `${pathToFileURL(root).href}-other/src/a.mjs`,
    'node:internal/url',
    '',
  ].map(url => ({ scriptId: '1', url, functions }));
  const whole = join(dir.path, 'coverage-1.json');
  const cut = join(dir.path, 'coverage-2.json');
  await writeFile(whole, JSON.stringify({ result, timestamp: 1 }));
  await writeFile(cut, '{"result":[');

  trimCoverage(dir.path, root);

  const text = await readFile(whole, 'utf8');
  assert.deepEqual(JSON.parse(text), {
    result: [{ scriptId: '1', url: own, functions }],
    timestamp: 1,
  });
  const untouched = await readFile(cut, 'utf8');
  assert.equal(untouched, '{"result":[');
});
