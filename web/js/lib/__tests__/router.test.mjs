import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// The router reads the location when it loads.
globalThis.window = /** @type {any} */ ({
  location: { hash: '#/' },
  addEventListener() {},
});
const { jobPath, match } = await import('../router.mjs');

describe('router', () => {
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
