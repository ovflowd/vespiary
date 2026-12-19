import assert from 'node:assert/strict';
import { it, mock } from 'node:test';

import * as proc from '#executor/proc.mjs';

mock.module('#executor/proc.mjs', {
  namedExports: { ...proc, processStartTime: async () => 100 },
});
const { createTmux } = await import('../tmux.mjs');
const { typeNudge } = await import('../tmux-input.mjs');
const { createHarness, READY_PANE } = await import('./fixtures/fakes.mjs');

for (const race of ['load-buffer', 'Enter']) {
  it(`queues the nudge if Claude switches to Grok during ${race}`, async t => {
    const h = await createHarness();
    t.after(() => h.close());
    await h.orchestrator.start();
    const session = 'orch-test';
    const original = `${session}:$1:%1:${process.pid}`;
    let switched = false;
    /** @type {string[]} */
    const leaked = [];
    const tmux = createTmux({
      session,
      run: async args => {
        if (args[0] === 'display-message') {
          return switched
            ? `0  ${session}:$1:%2:${process.pid} grok`
            : `0  ${original} claude`;
        }
        if (args[0] === 'capture-pane') {
          return READY_PANE;
        }
        const guarded = args[0] === 'if-shell';
        const command = guarded ? args[5] : args.join(' ');
        if (command.startsWith('load-buffer')) {
          switched = race === 'load-buffer';
        }
        if (!switched && command.endsWith(' Enter')) {
          switched = race === 'Enter';
        }
        if (guarded) {
          assert.equal(args[3], '%1');
          assert.ok(args[4].includes(`$1:%1:${process.pid}`));
          // A switch after the condition still has to be caught after Enter.
          assert.ok(args[4].includes('#{pane_active}'));
        }
        if (
          switched &&
          /^(paste-buffer|send-keys)/.test(command) &&
          !command.includes('-t %1')
        ) {
          leaked.push(command);
        }
        return '';
      },
    });
    Object.assign(h.tmux, tmux);
    const { runtime } = h.orchestrator;
    await h.orchestrator.tick();
    const text = race === 'load-buffer' ? 'owner\nmessage' : 'owner message';
    await assert.rejects(
      typeNudge(h.orchestrator.tmuxDriver, text),
      /identity mismatch/
    );
    assert.ok(switched);
    assert.deepEqual(leaked, []);
    assert.equal(runtime.identityMismatch, true);
    assert.equal(
      h.eventsOf('alert').filter(e => e.data.kind === 'orchestrator.identity')
        .length,
      1
    );
    const pending = await runtime.kvGet('pendingLines:claude');
    assert.deepEqual(pending, [text]);
  });
}
