import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { tmuxPanePid } from '../tmux.mjs';

describe('orchestrator pane', () => {
  it("asks the orchestrator's own tmux runner and reads a missing session as no pane", async () => {
    /** @type {string[][]} */
    const calls = [];
    const pid = await tmuxPanePid(async args => {
      calls.push(args);
      return '4242\n';
    });
    assert.equal(pid, 4242);
    assert.equal(calls[0]?.[0], 'list-panes');
    assert.equal(
      calls[0]?.[2],
      '=vespiary-orchestrator',
      "names main's session exactly, not a prefix of another's"
    );
    const missing = await tmuxPanePid(async () => {
      throw new Error('tmux list-panes failed: no server running');
    });
    assert.equal(missing, null);
  });
});
