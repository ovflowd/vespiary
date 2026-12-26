import assert from 'node:assert/strict';
import { it } from 'node:test';

import { droppedFiles, filterFiles, walkFiles } from '../file-selection.mjs';

/** @param {string} name - Folder name
 * @param {any[][]} batches - Directory reader pages
 * @returns {{ name: string; isDirectory: boolean; isFile: boolean; createReader: () => { readEntries: (resolve: (batch: any[]) => void) => void } }} The name and void.
 */
const folder = (name, ...batches) => ({
  name,
  isDirectory: true,
  isFile: false,
  /**
   * Create a paged browser cursor.
   * @returns {{ readEntries: (resolve: (batch: any[]) => void) => void }} A test double that delivers successive batches of directory entries.
   */
  createReader: () => ({
    /**
     * @param {(batch:any[])=>void} resolve - Next batch
     * @returns {void} No return value.
     */
    readEntries: resolve => resolve(batches.shift() ?? []),
  }),
});

it('captures mixed drops and walks all batches with relative paths', async () => {
  const note = new File(['ok'], 'a.md');
  const dir = folder(
    'notes',
    [
      folder('sub', [
        {
          name: 'a.md',
          isFile: true,
          isDirectory: false,
          /**
           * @param {(file:File)=>void} resolve - Read file
           * @returns {void} No return value.
           */
          file: resolve => resolve(note),
        },
      ]),
    ],
    [
      {
        name: 'bad',
        isFile: true,
        isDirectory: false,
        /** Simulate a revoked entry. */
        file: () => {
          throw new Error('revoked');
        },
      },
    ]
  );
  const roots = droppedFiles(
    /** @type {any} */ ({
      items: [
        { kind: 'file', webkitGetAsEntry: () => dir },
        { kind: 'file', getAsFile: () => note },
      ],
    })
  );
  const rows = await walkFiles(roots, 2);
  assert.deepEqual(rows, [
    { path: 'notes/sub/a.md', file: note },
    { path: 'notes/bad', reason: 'Cannot read entry' },
    { path: 'a.md', file: note },
  ]);
});
it('limits depth for drops and the folder picker', async () => {
  const note = new File(['ok'], 'x.txt');
  Object.defineProperty(note, 'webkitRelativePath', { value: 'one/two/x.txt' });
  const rows = await walkFiles(
    [/** @type {any} */ (folder('one', [folder('two')])), note],
    1
  );
  assert.deepEqual(
    rows.map(row => row.reason),
    Array(2).fill('Folder depth limit exceeded')
  );
});
it('applies count and byte limits across additions without charging skipped entries', async () => {
  const rows = await walkFiles(
    ['1.md', 'icon.png', '2.md', '3.md', '4.md', '5.md'].map(
      (name, i) => new File(['x'.repeat([2, 4, 4, 6, 3, 1][i])], name)
    ),
    1
  );
  const result = filterFiles(rows.slice(0, 1), rows.slice(1), {
    maxFiles: 2,
    maxDepth: 1,
    maxBytes: 5,
    /**
     * @param {File} file - Candidate
     * @returns {boolean} Whether the check passes for candidate.
     */
    accept: file => file.name.endsWith('.md'),
  });
  assert.deepEqual(
    result.map(row => row.reason),
    [
      'Unsupported file type',
      'Total size limit exceeded',
      'File too large',
      undefined,
      'File count limit reached',
    ]
  );
});
