import assert from 'node:assert/strict';
import { it } from 'node:test';

import { nudgeText } from '../messages.mjs';

it('includes overflow counts for each category', () => {
  const items = Array.from({ length: 7 }, (_, i) => String(i + 2));
  const line = nudgeText({
    requests: items.map(id => ({ id: `r_${id.padStart(22, '0')}`, title: '' })),
    jobs: items.map(id => ({
      id: `j_${id.padStart(22, '0')}`,
      title: '',
      state: 'failed',
    })),
    approvals: items.map(id => ({
      ref: `AAA${id}`,
      state: 'approved',
      summary: '',
    })),
  });
  assert.equal(line.match(/and 2 more/gu)?.length, 3);
});
