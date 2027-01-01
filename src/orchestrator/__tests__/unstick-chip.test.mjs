import assert from 'node:assert/strict';
import { it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';

import { observeInput } from '../own-text.mjs';

/** @import { GuardState } from '../types.d.ts' */

const RULE = '─'.repeat(40);

it('forgets the label of a paste once the box was seen empty', () => {
  const guard = /** @type {GuardState} */ (
    /** @type {unknown} */ ({
      typed: { text: 'a long message', chip: '[Pasted text #1 +7 lines]' },
    })
  );

  observeInput(
    guard,
    `Claude\n\n${RULE}\n> \n${RULE}\n`,
    createClaudeAdapter().paneHints
  );

  assert.equal(guard.typed?.chip, '');
});
