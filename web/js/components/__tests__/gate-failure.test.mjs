import assert from 'node:assert/strict';
import { it } from 'node:test';

import {
  gateFailureSummary,
  summarizeGateFailure,
} from '../../lib/gate-failure.mjs';
import { GATE_ERROR } from './gate-failure-output.mjs';

it('names the failed check and individual node:test failures', () => {
  assert.equal(
    gateFailureSummary({ error: GATE_ERROR }),
    'Check failed · npm run test:changed (exit 1). 2 tests failed · every scroll container positions its content, closes the menu with Escape'
  );
});

it('uses the saved summary when the evidence was cut', () => {
  const saved = gateFailureSummary({ error: GATE_ERROR });
  assert.equal(
    gateFailureSummary({
      error: `${GATE_ERROR.slice(0, 100)} … (cut, 616 more characters)`,
      metadata: { gateFailureSummary: saved },
    }),
    saved
  );
  assert.equal(gateFailureSummary({ error: 'Could not start Codex' }), null);
});

it('uses the last meaningful lines of unrecognized output without paths or IDs', () => {
  const summary = summarizeGateFailure(
    ['npm', 'run', 'lint'],
    '2',
    [
      'Error: Missing file /var/lib/vespiary/worktrees/web/j_01demo/src/index.js',
      'Could not verify job j_01demo',
      '    at load (file:///var/lib/vespiary/worktrees/web/j_01demo/index.js:2:1)',
      'npm error code 2',
      'Snapshots: 0 total',
      'Time: 9.432 s',
      'Ran all test suites.',
    ].join('\n')
  );
  assert.equal(
    summary,
    'Check failed · npm run lint (exit 2) · Error: Missing file [path] · Could not verify job [job]'
  );
});

it('recognizes a node:test TAP summary', () => {
  assert.equal(
    summarizeGateFailure(
      ['node', '--test'],
      '1',
      'not ok 1 - rejects empty input\n  ---\n  failureType: testCodeFailure\n  ...\n# tests 3\n# fail 1\n'
    ),
    'Check failed · node --test (exit 1). 1 test failed · rejects empty input'
  );
});
