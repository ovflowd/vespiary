import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { jobBody } from '../enqueue-form.mjs';

describe('jobBody', () => {
  const draft = { project: 'demo', prompt: 'Train it\nwith care' };

  it('asks for the GPU as queue add --gpu does', () => {
    const body = jobBody(draft, ['big'], true);
    assert.equal(body.gpu, true);
    assert.deepEqual(body.labels, ['big']);
    assert.equal(body.title, 'Train it');
  });

  it('leaves gpu out of a job that did not ask for it', () => {
    assert.equal('gpu' in jobBody(draft, []), false);
  });
});
