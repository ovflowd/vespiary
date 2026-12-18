import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { passes, summaryOf } from '../commands/logs.mjs';

const EVENT = {
  type: 'job.failed',
  level: 'warning',
  category: 'jobs',
  nodeId: 'n1',
  subject: { kind: 'job', id: 'j1' },
  data: { projectId: 'p1', error: 'Tests failed\nin CI' },
};

describe('vespiary logs', () => {
  it('sums an entry up from its text, else its data', () => {
    assert.equal(summaryOf(EVENT), 'Tests failed in CI');
    assert.equal(summaryOf({ data: { count: 2 } }), '{"count":2}');
    assert.equal(summaryOf({}), '');
    assert.equal(summaryOf({ data: { text: 'x'.repeat(500) } }).length, 120);
  });

  it('follows only the events the filters keep', () => {
    assert.equal(passes({}, EVENT), true);
    assert.equal(passes({ level: 'error' }, EVENT), false);
    assert.equal(passes({}, { ...EVENT, level: 'debug' }), false);
    assert.equal(passes({ category: ['alerts'] }, EVENT), false);
    assert.equal(passes({ node: 'n2' }, EVENT), false);
    assert.equal(passes({ subject: 'job:j1' }, EVENT), true);
    assert.equal(passes({ project: 'p2' }, EVENT), false);
    assert.equal(passes({ search: 'tests FAILED' }, EVENT), true);
    assert.equal(passes({ search: 'nope' }, EVENT), false);
  });
});
