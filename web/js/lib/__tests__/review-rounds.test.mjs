import assert from 'node:assert/strict';
import { it } from 'node:test';

import { findingRows } from '../review-rounds.mjs';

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

it('keeps the original strict report and unassigned links', () => {
  const text = 'src/view.mjs:4 missing label\nReopen settings.';
  const { rows, links } = findingRows({ minors: [text], followUpIds: ['old'] });
  assert.equal(rows[0].path, 'src/view.mjs:4');
  assert.equal(rows[0].title, 'missing label');
  assert.equal(rows[0].text, text);
  assert.deepEqual(links, ['old']);
});
