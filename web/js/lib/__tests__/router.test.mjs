import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { stubWindow } from '../../__tests__/window.mjs';

const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
after(() => {
  if (original) {
    Object.defineProperty(globalThis, 'window', original);
  } else {
    Reflect.deleteProperty(globalThis, 'window');
  }
});

// The router reads the location when it loads.
stubWindow('#/jobs?q=one?two&filter=open');
const { jobPath, location, match } = await import('../router.mjs');

describe('router', () => {
  it('preserves question marks within the query', () => {
    assert.equal(location.value.path, '/jobs');
    assert.equal(location.value.query.get('q'), 'one?two');
    assert.equal(location.value.query.get('filter'), 'open');
  });

  it('decodes the parameters of a matching path', () => {
    assert.deepEqual(match('/jobs/:id', '/jobs/a%20b'), { id: 'a b' });
    assert.equal(match('/jobs/:id', '/nodes/a'), null);
  });

  it('matches nothing when a parameter is malformed percent-encoding', () => {
    assert.equal(match('/jobs/:id', '/jobs/%E0'), null);
    assert.equal(match('/invite/:code', '/invite/%'), null);
  });

  it('builds the path of a job with its id encoded', () => {
    assert.equal(jobPath('j_1'), '/jobs/j_1');
    assert.equal(jobPath('a/b c'), '/jobs/a%2Fb%20c');
    assert.deepEqual(match('/jobs/:id', jobPath('a/b c')), { id: 'a/b c' });
  });
});
