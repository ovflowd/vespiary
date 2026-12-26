import assert from 'node:assert/strict';

/** @import { ProviderAdapter } from '#providers/types.d.ts' */
import { createFakeTmux } from './fixtures/fakes.mjs';

/** @import { createHarness } from './fixtures/fakes.mjs' */

/**
 * Records Enter without submitting the pane input.
 * @param {ReturnType<typeof createFakeTmux>} tmux - Session to intercept
 * @returns {() => void} Restores delivery
 */
export const holdEnter = tmux => {
  const send = tmux.sendKeys;
  tmux.sendKeys = async (...keys) => {
    if (keys[0] === 'Enter') {
      tmux.typed.push(keys);
      return;
    }
    await send(...keys);
  };
  return () => {
    tmux.sendKeys = send;
  };
};

/**
 * Fails the next headless turns in the supplied order.
 * @param {ProviderAdapter} provider - Fake provider
 * @param {string[]} errors - Queued stderr messages
 */
export const failNextTurns = (provider, errors) => {
  const build = provider.buildHeadlessTurn;
  assert.ok(build);
  provider.buildHeadlessTurn = options => {
    const invocation = build(options);
    const error = errors.shift();
    if (error) {
      invocation.args = [
        '-e',
        `process.stderr.write(${JSON.stringify(error)}); process.exit(1);`,
      ];
    }
    return invocation;
  };
};

/**
 * Drives the guard on a manual clock in tick-then-advance order.
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Test harness
 * @param {number} rounds - Tick count
 * @param {number} milliseconds - Clock step
 */
export const tickThenAdvance = async (h, rounds, milliseconds) => {
  for (let tick = 0; tick < rounds; tick++) {
    await h.orchestrator.tick();
    h.clock.advance(milliseconds);
  }
};

/**
 * Drives the guard on a manual clock in advance-then-tick order.
 * @param {Awaited<ReturnType<typeof createHarness>>} h - Test harness
 * @param {number} rounds - Tick count
 * @param {number} milliseconds - Clock step
 */
export const advanceThenTick = async (h, rounds, milliseconds) => {
  for (let tick = 0; tick < rounds; tick++) {
    h.clock.advance(milliseconds);
    await h.orchestrator.tick();
  }
};

/**
 * Creates and registers a fresh fake tmux for each session.
 * @param {Map<string, ReturnType<typeof createFakeTmux>>} sessions - Test sessions
 * @returns {(session: string) => ReturnType<typeof createFakeTmux>} The factory
 */
export const trackTmuxSessions = sessions => session => {
  const tmux = createFakeTmux();
  tmux.session = session;
  sessions.set(session, tmux);
  return tmux;
};
