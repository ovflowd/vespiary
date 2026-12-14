import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createRegistry, escapeLabel } from '../prometheus.mjs';

describe('prometheus exposition', () => {
  it('renders HELP, TYPE and escaped labels, and skips empty families', () => {
    const registry = createRegistry();
    registry
      .family('vespiary_x', 'An x\nwith a newline')
      .set(1.5, { name: 'a "quoted" \\ value\n' });
    registry.family('vespiary_empty', 'nothing').set(null);
    registry.family('vespiary_total', 'count', 'counter').set(3);
    assert.equal(
      registry.render(),
      [
        '# HELP vespiary_x An x\\nwith a newline',
        '# TYPE vespiary_x gauge',
        'vespiary_x{name="a \\"quoted\\" \\\\ value\\n"} 1.5',
        '# HELP vespiary_total count',
        '# TYPE vespiary_total counter',
        'vespiary_total 3',
        '',
      ].join('\n')
    );
    assert.equal(escapeLabel('plain'), 'plain');
  });

  it('refuses invalid metric names', () => {
    assert.throws(() => createRegistry().family('bad-name', 'x'), TypeError);
  });
});
