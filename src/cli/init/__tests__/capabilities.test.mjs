import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { askCapabilities, jobAgents } from '../capabilities.mjs';

/** @import { CommandContext, InitInput } from '../../types.d.ts' */

/**
 * Asks the capability question on a platform and returns what it offered.
 *
 * @param {string} platform - `process.platform`
 * @returns {Promise<{ options: { value: string, hint: string }[], initialValues: string[] }>}
 * The question's options and preselection
 */
const offered = async platform => {
  /** @type {any} */
  let question;
  const ctx = /** @type {CommandContext} */ (
    /** @type {unknown} */ ({
      prompt: {
        multiselect: async (/** @type {any} */ asked) => {
          question = asked;

          return asked.initialValues;
        },
      },
    })
  );
  const input = /** @type {InitInput} */ ({});

  await askCapabilities(ctx, input, platform);
  assert.deepEqual(input.capabilities, question.initialValues);

  return question;
};

describe('the capability question', () => {
  it('preselects agents on Linux only', async () => {
    const linux = await offered('linux');
    assert.deepEqual(
      linux.options.map(option => option.value),
      ['agents', 'runners', 'files']
    );
    assert.deepEqual(linux.initialValues, ['agents']);
    assert.match(linux.options[0]?.hint ?? '', /agent CLIs and accounts/);

    const mac = await offered('darwin');
    assert.deepEqual(
      mac.options.map(option => option.value),
      ['agents', 'files']
    );
    assert.deepEqual(mac.initialValues, [], 'a Mac runs jobs only when asked');
    assert.match(mac.options[0]?.hint ?? '', /local-model jobs only/);

    const windows = await offered('win32');
    assert.deepEqual(
      windows.options.map(option => option.value),
      ['files']
    );
  });

  it('offers a Mac only OpenCode among the agent CLIs', () => {
    assert.deepEqual(jobAgents('darwin'), ['opencode']);
    assert.deepEqual(jobAgents('linux'), [
      'claude',
      'codex',
      'opencode',
      'grok',
      'copilot',
    ]);
    assert.deepEqual(jobAgents('win32'), []);
  });
});
