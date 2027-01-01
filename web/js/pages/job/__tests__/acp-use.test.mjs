import assert from 'node:assert/strict';
import { it } from 'node:test';

import { acpUse } from '../../../lib/acp-use.mjs';
import { RunNotes } from '../run-notes.mjs';
import { joinedText } from './joined-text.mjs';

/**
 * @param {Record<string, unknown>} [metadata] - A job's metadata
 * @returns {string} What the page says of how it ran
 */
const notes = metadata =>
  joinedText(RunNotes({ metadata })).replaceAll(/\s+/g, ' ').trim();

it('says whether a job ran through the ACP adapter, and why not', () => {
  assert.equal(acpUse(undefined), undefined);
  assert.equal(acpUse({}), undefined);
  assert.equal(acpUse({ version: '0.120.1' }), 'version 0.120.1');
  assert.equal(
    acpUse({ fallback: 'this node has no pinned adapter' }),
    'not used: this node has no pinned adapter'
  );
  assert.equal(
    acpUse({ version: '0.120.1', fallback: 'the adapter stopped' }),
    'version 0.120.1; the CLI ran instead: the adapter stopped'
  );
});

it('shows it with the job, and nothing for other jobs', () => {
  assert.equal(notes(undefined), '');
  assert.equal(notes({}), '');
  assert.equal(notes({ acp: { version: '0.120.1' } }), 'version 0.120.1');
  assert.equal(
    notes({ fallback: { reason: 'the model was refused' } }),
    'the model was refused'
  );
});
