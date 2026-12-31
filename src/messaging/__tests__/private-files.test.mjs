import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createLogger } from '#core/logger.mjs';

import { createHarness, PHONES } from './fixtures/harness.mjs';

const OPUS = Buffer.concat([
  Buffer.from('OggS'),
  Buffer.from([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]),
  Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 1, 19]),
  Buffer.from('OpusHead'),
  Buffer.from([1, 1, 56, 1, 128, 187, 0, 0, 0, 0, 0]),
  Buffer.alloc(64),
]);

describe('the name of a file sent on a chat platform', () => {
  for (const [where, chatKind] of /** @type {const} */ ([
    ['a private chat', 'dm'],
    ['the group', 'group'],
  ])) {
    it(`is ${chatKind === 'dm' ? 'left out of' : 'in'} the audit log and the daemon log for ${where}`, async () => {
      /** @type {string[]} */
      const lines = [];
      const h = await createHarness({
        log: createLogger({
          level: 'warn',
          destination: { write: line => lines.push(line) },
        }),
        transcriber: {
          enabled: async () => true,
          transcribe: async path => {
            throw new Error(`Command failed: ffmpeg -i ${path}`);
          },
        },
      });

      try {
        await h.receive({
          from: PHONES.alice,
          chatKind,
          ...(chatKind === 'dm' && { chatId: PHONES.alice }),
          mentionsBot: true,
          files: [{ kind: 'voice', mime: 'audio/ogg', data: OPUS }],
        });
        const [entry] = await h.services.audit.list({
          action: 'attachment.save',
        });
        const failed = lines.find(line =>
          line.includes('voice note transcription failed')
        );

        assert.ok(entry);
        assert.ok(failed);
        assert.equal(
          /\.(ogg|opus)$/.test(String(entry.target)),
          chatKind !== 'dm'
        );
        assert.equal(failed.includes(h.paths.files), chatKind !== 'dm');
      } finally {
        await h.stop();
      }
    });
  }
});
