import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { delayText } from '../../components/chat/waiting.mjs';
import { textOfMarkdown as plainText } from '../../components/markdown/parse.mjs';
import { api, ApiError } from '../api.mjs';
import { chatPaste } from '../chat-paste.mjs';
import { matchCommands } from '../chat/commands.mjs';
import {
  chatLoadError,
  dayLabel,
  loadChat,
  mergeMessages,
  rateLimitText,
  sameDay,
} from '../chat/messages.mjs';
import { clampWidth, MIN_WIDTH, shortcutLabel } from '../chat/preferences.mjs';
import { chatError, chatLoading, chatMessages } from '../chat/state.mjs';
import { unreadOf } from '../conversation.mjs';
import { sentence } from '../format.mjs';

/** @import { ChatMessage } from '../../types.d.ts' */

/**
 * A message of the thread.
 *
 * @param {number} id - Its id
 * @param {Partial<ChatMessage>} [fields] - What differs
 * @returns {ChatMessage} The message
 */
const message = (id, fields = {}) => ({
  id,
  direction: 'out',
  kind: 'text',
  text: `m${id}`,
  parts: [],
  requestId: null,
  receivedAt: null,
  createdAt: id,
  ...fields,
});

const COMMANDS = [
  { name: 'status', usage: '/status', help: 'at a glance' },
  { name: 'queue', usage: '/queue', help: 'next jobs' },
  { name: 'jobs', usage: '/jobs', help: 'running jobs' },
  { name: 'job', usage: '/job <id>', help: 'one job' },
];

describe('dashboard chat state', () => {
  it('merges a reload after a reconnect without duplicates, in order', () => {
    const before = [message(1), message(3)];
    const merged = mergeMessages(before, [
      message(3, { text: 'newer copy' }),
      message(2),
      message(4),
    ]);
    assert.deepEqual(
      merged.map(item => item.id),
      [1, 2, 3, 4]
    );
    assert.equal(merged[2]?.text, 'newer copy');
    assert.equal(mergeMessages(before, []), before);
  });

  it('counts only answers after the last one read', () => {
    const thread = [
      message(1),
      message(2, { direction: 'in' }),
      message(3),
      message(4),
      message(5, { kind: 'progress' }),
      message(6, { kind: 'notice' }),
      message(7, { kind: 'approval' }),
      message(8, { text: 'warning · Title · Details' }),
      message(9, { text: 'ℹ️ **Release notes**\nPublished\n\n_14:05 UTC_' }),
    ];
    assert.equal(unreadOf(thread, 0), 3);
    assert.equal(unreadOf(thread, 3), 1);
    assert.equal(unreadOf(thread, 4), 0);
  });

  it('explains a late reply and whether the message was delivered', () => {
    const wait = { requestId: 'r_1', since: 1, delivered: false, cause: null };
    assert.equal(delayText(null), '');
    assert.equal(delayText(wait), '', 'not late yet');
    for (const [cause, reason] of /** @type {const} */ ([
      ['stopped', /is stopped/],
      ['login', /blocked: .*sign in/],
      ['setup', /blocked: .*setup/],
      ['failed', /blocked: .*failed/],
      ['prompt', /blocked: .*prompt/],
      ['limit', /usage limit/],
      ['stale', /not responding/],
      ['busy', /is busy/],
    ])) {
      const text = delayText({ ...wait, cause });
      assert.match(text, /^Reply delayed\./);
      assert.match(text, reason);
      assert.match(text, /saved your .* delivers it when/);
      const delivered = delayText({ ...wait, cause, delivered: true });
      assert.match(delivered, /It has your .* message\.$/);
    }
    assert.match(
      delayText({ ...wait, cause: 'owner' }),
      /^Waiting for a person to answer your .* message\.$/
    );
  });

  it('suggests commands only for a slash and the start of a name', () => {
    assert.deepEqual(
      matchCommands('/jo', COMMANDS).map(command => command.name),
      ['jobs', 'job']
    );
    assert.equal(matchCommands('/', COMMANDS).length, 4);
    assert.deepEqual(matchCommands('/job 12', COMMANDS), []);
    assert.deepEqual(matchCommands('hello /jo', COMMANDS), []);
  });

  it('says when a rate-limited message may be sent again', () => {
    const now = 1_000_000;
    const limited = new ApiError(429, 'E_RATE_LIMITED', 'too many', {
      details: { retryAt: now + 125_000 },
    });
    assert.equal(
      rateLimitText(limited, now),
      'Too many messages. Try again in 3 min.'
    );
    assert.equal(rateLimitText(new Error('x'), now), null);
  });

  it('keeps the panel between its narrowest width and 60 % of the window', () => {
    assert.equal(clampWidth(100, 1600), MIN_WIDTH);
    assert.equal(clampWidth(2000, 1600), 960);
    assert.equal(clampWidth(500, 1600), 500);
    assert.equal(clampWidth(500, 400), MIN_WIDTH);
  });
});

describe('chat copy', () => {
  it('reads Markdown without its marks', () => {
    assert.equal(
      plainText(
        '**Orchestrator** running, see [the job](#/jobs/1).\n```sh\nvespiary status\n```\n- `a1` done'
      ),
      'Orchestrator running, see the job. vespiary status a1 done'
    );
    assert.equal(plainText('snake_case_name'), 'snake_case_name');
  });

  it('names the day of a message', () => {
    const now = new Date(2026, 11, 18, 15).getTime();
    assert.equal(
      dayLabel(new Date(2026, 11, 18, 0, 5).getTime(), now),
      'Today'
    );
    assert.equal(
      dayLabel(new Date(2026, 11, 17, 23).getTime(), now),
      'Yesterday'
    );
    assert.doesNotMatch(dayLabel(new Date(2026, 11, 12).getTime(), now), /day/);
    assert.ok(sameDay(now, new Date(2026, 11, 18, 1).getTime()));
    assert.ok(!sameDay(now, new Date(2026, 11, 17, 23).getTime()));
  });

  it('turns server sentences into panel copy', () => {
    assert.equal(sentence('type exe not accepted'), 'Type exe not accepted.');
    assert.equal(sentence('Done.'), 'Done.');
    assert.equal(sentence(' '), '');
  });

  it('tells a chat turned off from a node that is not the leader', () => {
    const off = new ApiError(503, 'E_UNAVAILABLE', 'off', {
      details: { reason: 'off' },
    });
    const follower = new ApiError(503, 'E_UNAVAILABLE', 'leader');
    const away = new ApiError(503, 'E_UNAVAILABLE', 'database', {
      details: { reason: 'store' },
    });
    const other = new Error('boom');

    assert.match(String(chatLoadError(off)?.message), /turned off/);
    assert.match(String(chatLoadError(follower)?.message), /cluster leader/);
    assert.equal(chatLoadError(away), away);
    assert.equal(chatLoadError(other), other);
    assert.equal(chatLoadError(null), null);
  });

  it('keeps loading, without an error, while the node still starts', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const starting = new ApiError(503, 'E_UNAVAILABLE', 'starting', {
      retryAfterSec: 2,
    });
    let asked = 0;
    t.mock.method(api, 'get', async () => {
      asked += 1;
      if (asked < 3) {
        throw starting;
      }
      return { messages: [message(1)], readId: 1, unread: 0 };
    });
    const loaded = loadChat();
    for (let wait = 0; wait < 2; wait += 1) {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(chatLoading.value, true);
      assert.equal(chatError.value, null);
      t.mock.timers.tick(2000);
    }
    await loaded;
    assert.equal(asked, 3);
    assert.equal(chatLoading.value, false);
    assert.equal(chatError.value, null);
    assert.deepEqual(
      chatMessages.value.map(item => item.id),
      [1]
    );
  });

  it('says the shortcut as the keyboard does', () => {
    assert.equal(shortcutLabel('MacIntel'), '⌘⇧.');
    assert.equal(shortcutLabel('Linux x86_64'), 'Ctrl+Shift+.');
  });
});

/**
 * @param {Partial<DataTransfer>} data - Available clipboard formats
 * @returns {{ files: File[]; snippet?: string }} The pasted files and optional text snippet.
 */
const paste = data => chatPaste(/** @type {DataTransfer} */ (data));

describe('chatPaste', () => {
  it('keeps short pastes inline through both thresholds', () => {
    for (const text of [
      '',
      'a'.repeat(1000),
      '😀'.repeat(500),
      'a\r\n'.repeat(19),
    ]) {
      assert.deepEqual(paste({ getData: () => text }).files, []);
    }
  });

  it('uploads long or many-line text verbatim', async () => {
    for (const text of [
      'a'.repeat(1001),
      '😀'.repeat(501),
      '\tλ  \r\n'.repeat(20),
    ]) {
      const { files, snippet } = paste({ getData: () => text });
      assert.equal(snippet, text);
      assert.equal(files[0]?.name, 'pasted.txt');
      const contents = await files[0]?.text();
      assert.equal(contents, text);
    }
  });

  it('falls back to file items without duplicating files or their text', () => {
    const image = new File(['pixels'], 'shot.png');
    const items = /** @type {unknown} */ ([
      { kind: 'file', getAsFile: () => image },
    ]);
    const data = { items: /** @type {DataTransferItemList} */ (items) };
    assert.deepEqual(paste(data).files, [image]);
    const files = /** @type {unknown} */ ([image, new File([], 'notes.md')]);
    assert.deepEqual(
      paste({ ...data, files: /** @type {FileList} */ (files) }).files,
      files
    );
  });
});
