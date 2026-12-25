export const GATE_OUTPUT = [
  '> vespiary@0.3.0 test:changed',
  '> node scripts/affected.mjs test',
  '',
  '✖ navigation (5.692ms)',
  'ℹ tests 32',
  'ℹ pass 30',
  'ℹ fail 2',
  'ℹ duration_ms 148.597',
  '',
  '✖ failing tests:',
  '',
  'test at /var/lib/vespiary/worktrees/vespiary/j_01demo/web/__tests__/css.test.mjs:43:1',
  '✖ every scroll container positions its content (2.173ms)',
  '  AssertionError [ERR_ASSERTION]: Expected the scroll region to position its content',
  '      at TestContext.<anonymous> (file:///var/lib/vespiary/worktrees/vespiary/j_01demo/web/__tests__/css.test.mjs:50:12)',
  '',
  'test at web/__tests__/menu.test.mjs:32:1',
  '✖ closes the menu with Escape (1.113ms)',
  '  AssertionError [ERR_ASSERTION]: expected aria-expanded="false"',
  '  <img src=x onerror=alert(1)>',
].join('\n');

export const GATE_ERROR = `blocked: gate failing\n["npm","run","test:changed"] (1)\n${GATE_OUTPUT}`;
