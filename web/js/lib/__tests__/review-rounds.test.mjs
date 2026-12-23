import assert from 'node:assert/strict';
import { it } from 'node:test';

import { findingRows, findingUrl } from '../review-rounds.mjs';

it('matches filing order even when triage accepts a blocker later', () => {
  const round = {
    findings: [
      { blocks: true, id: 'b' },
      { blocks: false, id: 'm' },
    ],
    followUpIds: ['minor', 'triaged'],
  };
  const { rows, links } = findingRows(round);
  assert.deepEqual(
    rows.map(row => row.followUp),
    ['triaged', 'minor']
  );
  assert.deepEqual(links, []);
});

it('keeps recurring or unverified blockers open', () => {
  const item = { blocks: true, id: 'b' };
  const round = {
    findings: [item],
    responses: [{ id: 'B1', status: 'fixed' }],
  };
  assert.equal(findingRows(round).rows[0].status, 'Open');
  assert.equal(findingRows(round, round).rows[0].status, 'Open');
  assert.equal(
    findingRows(round, { findings: [] }).rows[0].status,
    'Fixed in next round'
  );
});

it('keeps a blocker open that comes back under another id', () => {
  const location = { file: 'src/a.mjs', symbol: 'save' };
  const item = { blocks: true, id: 'a', class: 'data-loss', location };
  const other = { ...item, id: 'b', location: { file: 'src/b.mjs' } };
  const round = {
    findings: [item, other],
    responses: ['B1', 'B2'].map(id => ({ id, status: 'fixed' })),
  };
  const back = { ...item, id: 'c', origin: 'previous-unfixed' };
  for (const [found, status] of /** @type {[any,string][]} */ ([
    [back, 'Open'],
    [{ ...back, class: 'crash-wedge' }, 'Open'],
    [{ ...back, location: { ...location, symbol: 'load' } }, 'Open'],
    [{ ...back, id: 'b' }, 'Fixed in next round'],
    [{ ...back, blocks: false }, 'Fixed in next round'],
    [{ ...back, origin: 'introduced-by-fix' }, 'Fixed in next round'],
  ])) {
    const [row] = findingRows(round, { findings: [found] }).rows;
    assert.equal(row.status, status, JSON.stringify(found));
  }
});

it('keeps a strict blocker open that comes back on another line', () => {
  const round = {
    blockers: ['src/a.mjs:4 loses the draft', 'src/b.mjs:2 crashes'],
    responses: ['B1', 'B2'].map(id => ({ id, status: 'fixed' })),
  };
  const next = {
    blockers: ['src/c.mjs:1 leaks', 'src/a.mjs:6 loses the draft'],
    recurring: ['B2'],
  };
  assert.deepEqual(
    findingRows(round, next).rows.map(row => row.status),
    ['Open', 'Fixed in next round']
  );
});

it('keeps the original strict report and unassigned links', () => {
  const text = 'src/view.mjs:4 missing label\nReopen settings.';
  const { rows, links } = findingRows({ minors: [text], followUpIds: ['old'] });
  assert.equal(rows[0].path, 'src/view.mjs:4');
  assert.equal(rows[0].title, 'missing label');
  assert.equal(rows[0].text, text);
  assert.deepEqual(links, ['old']);
});

it('separates source ranges and the first sentence from stored findings', () => {
  for (const dash of ['-', '–', '−']) {
    const path = `src/services/review/consolidation.mjs:42${dash}49`;
    const text = `1. **\`${
      path
    }\` — Parenthesized file locations can falsely indicate convergence.** Reproduced with \`crash in main\`.\n**Release blocker:** yes`;
    const [row] = findingRows({ blockers: [text] }).rows;
    assert.equal(
      row.title,
      'Parenthesized file locations can falsely indicate convergence.'
    );
    assert.equal(row.body, 'Reproduced with `crash in main`.');
    assert.equal(row.path, path);
    assert.equal(
      findingUrl(row.path, 'https://example.org/repo/commit/', 'abc'),
      'https://example.org/repo/blob/abc/src/services/review/consolidation.mjs#L42-L49'
    );
    assert.equal(row.text, text);
  }
});

it('keeps code in the title and nesting in the details across multiple files', () => {
  const body = '1. Open the form\n   - Change the title\n   - Save\n2. Reload';
  const text = `2) **MINOR — \`src/view.mjs:3-7\`, \`src/edit.mjs:8\` — \`save()\` fails.**\n${
    body
  }`;
  const [row] = findingRows({ minors: [text] }).rows;
  assert.deepEqual(row.paths, ['src/view.mjs:3-7', 'src/edit.mjs:8']);
  assert.equal(row.title, '`save()` fails.');
  assert.equal(row.body, body);
});

it('needs no location and keeps evidence separate from severity', () => {
  const [row] = findingRows({
    minors: ['MINOR — Missing label\nRelease blocker: no\n- Reopen settings'],
  }).rows;
  assert.equal(row.title, 'Missing label');
  assert.deepEqual(row.paths, []);
  assert.equal(row.body, '- Reopen settings');
});

it('links locations on separate lines without repeating them in the body', () => {
  const [row] = findingRows({
    blockers: [
      '1. Crash\nsrc/file:3\nRelease blocker: yes\nReproduction: foo || bar',
    ],
  }).rows;
  assert.equal(row.path, 'src/file:3');
  assert.equal(row.body, 'Reproduction: foo || bar');
});

for (const [text, title, path] of [
  [
    '1. **`src/__tests__/view.mjs:42` — Paths break.** Seen twice.',
    'Paths break.',
    'src/__tests__/view.mjs:42',
  ],
  [
    '`__proto__` is accepted as a key in src/view.mjs:3',
    '`__proto__` is accepted as a key in `src/view.mjs:3`',
    'src/view.mjs:3',
  ],
  [
    'Requests to localhost:8080 fail after 12:30.',
    'Requests to localhost:8080 fail after 12:30.',
    undefined,
  ],
  ['| Missing label |  | minor |', 'Missing label', undefined],
  ['| `src/view.mjs:4` | Wrong name | minor |', 'Wrong name', 'src/view.mjs:4'],
  [
    '| Missing label | src/foo.mjs:3 | minor |',
    'Missing label',
    'src/foo.mjs:3',
  ],
  [
    '1. | Missing label | `src/foo.mjs:3` | **Minor.** |',
    'Missing label',
    'src/foo.mjs:3',
  ],
  [
    '| Uses `a | b` | src/foo.mjs:3 | blocker |',
    'Uses `a | b`',
    'src/foo.mjs:3',
  ],
  ['__tests__/foo.mjs:42 is skipped', 'is skipped', '__tests__/foo.mjs:42'],
  ['src/__init__.py:3 is empty', 'is empty', 'src/__init__.py:3'],
  [
    'The __init__.py loader and foo.__proto__ fail',
    'The __init__.py loader and foo.__proto__ fail',
    undefined,
  ],
  [
    'Glob src/**/*.mjs misses files',
    'Glob src/**/*.mjs misses files',
    undefined,
  ],
  ['__Missing label.__', 'Missing label.', undefined],
]) {
  it(`reads "${title}" from a stored finding`, () => {
    const [row] = findingRows({ minors: [text], followUpIds: [] }).rows;
    assert.equal(row.title, title);
    assert.equal(row.path, path);
    assert.equal(row.text, text);
  });
}
