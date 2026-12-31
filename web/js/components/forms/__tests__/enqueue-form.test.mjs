import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { jobBody } from '../enqueue-form.mjs';

describe('jobBody', () => {
  const draft = { project: 'demo', prompt: 'Train it\nwith care' };

  it('sends a model or a level only when one was chosen', () => {
    const job = jobBody(
      { ...draft, model: 'claude-haiku-4-5', effort: '' },
      []
    );
    assert.equal(job.model, 'claude-haiku-4-5');
    assert.equal('effort' in job, false);
    const bare = jobBody({ ...draft, model: '', effort: '' }, []);
    assert.equal('model' in bare || 'effort' in bare, false);
  });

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

it('sends CPU choices in cores and omits empty overrides', () => {
  const draft = { project: 'demo', prompt: 'test' };
  assert.equal('cpu' in jobBody(draft, []), false);
  assert.deepEqual(
    jobBody({ ...draft, cpuCores: '1.5', cpuAffinity: '0,2' }, []).cpu,
    { cores: 1.5, affinity: '0,2' }
  );
});
