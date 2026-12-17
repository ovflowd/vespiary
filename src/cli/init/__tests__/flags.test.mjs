import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { inputFromFlags } from '../flags.mjs';

/** @import { CommandContext } from '../../types.d.ts' */

/**
 * A command context around parsed options.
 *
 * @param {Record<string, unknown>} opts - The parsed options
 * @returns {CommandContext} The context
 */
const contextFor = opts =>
  /** @type {CommandContext} */ (
    /** @type {unknown} */ ({ opts, io: { env: {}, cwd: '/' } })
  );

describe('inputFromFlags', () => {
  it('leaves the service, the agents and the public URL unset when no flag gives them', async () => {
    const input = await inputFromFlags(contextFor({}));
    assert.equal(input.service, undefined);
    assert.equal(input.installAgents, undefined);
    assert.equal('publicUrl' in input, false);
  });

  it('keeps an explicit none apart from a missing flag', async () => {
    const input = await inputFromFlags(
      contextFor({ service: 'none', installAgents: ['none'], publicUrl: '' })
    );
    assert.equal(input.service, 'none');
    assert.deepEqual(input.installAgents, []);
    assert.equal(input.publicUrl, '');
  });

  it('passes the capabilities through, an empty list included', async () => {
    const none = await inputFromFlags(contextFor({ capabilities: [] }));
    assert.deepEqual(none.capabilities, []);
    const unset = await inputFromFlags(contextFor({}));
    assert.equal(unset.capabilities, undefined);
  });

  it('parses the agents to install', async () => {
    const input = await inputFromFlags(
      contextFor({ installAgents: ['codex@latest'] })
    );
    assert.deepEqual(input.installAgents, [
      { name: 'codex', version: 'latest' },
    ]);
  });
});
