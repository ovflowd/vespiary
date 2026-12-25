import assert from 'node:assert/strict';
import { it } from 'node:test';

import { bulkScope, defaults, filterFindings } from '../followup-filters.mjs';

const item = {
  id: 'a',
  project: 'Web',
  projectId: 'web',
  canExport: true,
  finding: {
    class: 'logic',
    severity: 'low',
    location: { file: 'app.js', line: 9 },
    reproduction: 'Save twice',
  },
};
const other = {
  ...item,
  id: 'b',
  projectId: 'cli',
  project: 'CLI',
  canExport: false,
};
const dismissed = { ...item, id: 'c', dismissedAt: 1 };
it('counts dispositions after search and facets across the registry', () => {
  const items = [
    item,
    other,
    dismissed,
    { ...item, issueUrl: 'issue' },
    { ...item, jobId: 'job' },
  ];
  for (const search of [' SAVE ', 'app.js:9']) {
    const result = filterFindings(items, {
      ...defaults,
      search,
      project: 'Web',
      severity: 'low',
      category: 'logic',
      status: 'Dismissed',
    });
    assert.deepEqual(result.rows, [dismissed]);
    assert.deepEqual(result.counts, {
      Open: 1,
      Dismissed: 1,
      Exported: 1,
      'Job queued': 1,
    });
  }
  for (const change of [
    { search: 'missing' },
    { category: 'docs' },
    { severity: 'high' },
  ]) {
    assert.deepEqual(
      filterFindings(items, { ...defaults, ...change }).rows,
      []
    );
  }
});
it('limits bulk operations to checked open rows on this page and one job project', () => {
  const ids = ['a', 'b', 'c'];
  assert.deepEqual(bulkScope([item, dismissed], ids), {
    selected: [item],
    queueable: true,
    exportable: true,
  });
  const mixed = bulkScope([item, other], ids);
  assert.equal(mixed.queueable, false);
  assert.equal(mixed.exportable, false);
  // The job carries the private marker on. A public issue cannot.
  const hidden = bulkScope([{ ...item, privateContext: true }], ids);
  assert.equal(hidden.queueable, true);
  assert.equal(hidden.exportable, false);
});
