import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { chatView, chatViewOf } from '../chat-view.mjs';
import { viewableCapture } from '../pane-capture.mjs';
import { paneFixture } from './fixtures/pane-fixture.mjs';

const CLAUDE = { provider: 'claude', hints: createClaudeAdapter().paneHints };
const CODEX = { provider: 'codex', hints: createCodexAdapter().paneHints };

const FIXTURES = new URL('fixtures/panes/', import.meta.url);
const RULE = '─'.repeat(80);

/**
 * A pane snapshot from the fixtures, as the pane route reads it.
 * @param {string} name
 * @returns {string}
 */
const pane = name => viewableCapture(paneFixture(name));

/**
 * The chat view of a fixture, with the CLI its name starts with.
 * @param {string} name
 * @returns {string}
 */
const chatOf = name =>
  chatView(pane(name), name.startsWith('codex') ? CODEX : CLAUDE);

describe('the chat view of a pane', () => {
  it("drops Claude Code's box, status line, mode hint and done line", () => {
    const chat = chatOf('claude-idle-status-line');
    assert.equal(
      chat.split('\n').at(-1),
      '⏺ Nothing waits on you: the docs job finished and its PR is open for review.'
    );
    assert.doesNotMatch(chat, /Sautéed|─|❯|week 26%|auto mode/);
  });

  it("drops Claude Code's spinner and its tip while it works", () => {
    const chat = chatOf('claude-working-spinner');
    assert.equal(
      chat.split('\n').at(-1),
      '  ⎿  j_41 docs: done · j_42 lint fixes: done'
    );
    assert.doesNotMatch(chat, /Pondering|Tip:|esc to interrupt/);
  });

  it("drops Claude Code's spinner and the todo list under it", () => {
    const chat = chatOf('claude-working-todos');
    assert.equal(
      chat.split('\n').at(-1),
      '⏺ Working through the release checklist.'
    );
    assert.doesNotMatch(chat, /Running the release checks|☐|☒/);
  });

  it('keeps a todo list that has no spinner above it', () => {
    const text = [
      '⏺ Update Todos',
      '  ⎿  ☒ Read the changelog',
      '     ☐ Tag the release',
      '',
      RULE,
      '❯ ',
      RULE,
    ].join('\n');
    assert.equal(
      chatView(text, CLAUDE),
      '⏺ Update Todos\n  ⎿  ☒ Read the changelog\n     ☐ Tag the release'
    );
  });

  it('keeps a line above the box that only looks like a spinner', () => {
    for (const line of [
      '* Rewrote everything for 3s',
      '· Notes… for later',
      '* Waiting… (the user has to press esc to interrupt it)',
    ]) {
      const text = ['⏺ Done.', '', line, '', RULE, '❯ ', RULE].join('\n');
      assert.equal(chatView(text, CLAUDE), `⏺ Done.\n\n${line}`, line);
    }

    const done = ['⏺ Done.', '', '✻ Worked for 1m 5s', '', RULE, '❯ ', RULE];
    assert.equal(chatView(done.join('\n'), CLAUDE), '⏺ Done.');
  });

  it('drops input typed into the box over several lines', () => {
    const chat = chatOf('claude-typed-input');
    assert.equal(
      chat.split('\n').at(-1),
      '⏺ Queued job j_43 (release notes) on claude.'
    );
    assert.doesNotMatch(chat, /changelog|Unreleased/);
  });

  it("drops Codex's composer, its footer and its working line", () => {
    const idle = chatOf('codex-idle-composer');
    assert.equal(idle.split('\n').at(-1), '  start once a runner frees up.');
    assert.doesNotMatch(idle, /Ask Codex|context left/);

    const working = chatOf('codex-working');
    assert.equal(working.split('\n').at(-1), "• Reading the job's log first.");
    assert.doesNotMatch(working, /Working|⏎ send/);

    const older = chatOf('codex-reply-login-options');
    assert.equal(
      older.split('\n').at(-1),
      '  Press Enter to continue picks the highlighted one.'
    );
  });

  it('keeps every reply line of every fixture, in order', () => {
    for (const file of readdirSync(FIXTURES)) {
      const name = file.replace(/\.txt$/, '');
      const cli = name.startsWith('codex') ? CODEX : CLAUDE;
      const raw = pane(name).split('\n');
      const chat = chatOf(name).split('\n');
      assert.deepEqual(chat, raw.slice(0, chat.length), name);
      for (const line of raw.slice(chat.length)) {
        const reply = cli.hints.reply.some(pattern => pattern.test(line));
        assert.ok(
          !reply || /Tip:|Working \(|[☐☒]/.test(line),
          `${name}: ${line}`
        );
      }
    }
  });

  it('leaves sign-in, first-run and dialog panes as they are', () => {
    for (const name of [
      'claude-login-method',
      'claude-oauth',
      'claude-theme',
      'claude-security-notes',
      'claude-trust',
      'claude-custom-api-key',
      'codex-login',
      'codex-trust',
    ]) {
      assert.equal(chatOf(name), pane(name), name);
    }

    const dialog = [
      '⏺ Bash(rm -r build)',
      RULE,
      '❯ ',
      RULE,
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
    ].join('\n');
    assert.equal(chatView(dialog, CLAUDE), dialog);
  });

  it('reads the rounded box of older Claude Code versions', () => {
    const text = [
      '⏺ Done.',
      '',
      `╭${'─'.repeat(40)}╮`,
      '│ >                                      │',
      `╰${'─'.repeat(40)}╯`,
      '  ? for shortcuts',
    ].join('\n');
    assert.equal(chatView(text, CLAUDE), '⏺ Done.');
  });

  it('keeps a Codex reply that mentions esc or starts with Working', () => {
    for (const reply of [
      '• Press esc to interrupt me while I work.',
      '• Working (on it) — the migration is 80% done.',
    ]) {
      const text = [
        '› how do I stop you?',
        '',
        reply,
        '',
        '› Ask Codex to do anything',
        '',
        '  ? for shortcuts      98% context left',
      ].join('\n');
      assert.equal(
        chatView(text, CODEX),
        `› how do I stop you?\n\n${reply}`,
        reply
      );
    }
  });

  it('keeps a box quoted in a reply when the pane has no input box', () => {
    const quotes = [
      [
        '⏺ The UI looks like:',
        '',
        `  ${RULE}`,
        '  ❯ hello',
        `  ${RULE}`,
        '  and the end of my reply, which matters.',
        '  more text',
        '',
        '  Showing detailed transcript · ctrl+o to toggle',
      ],
      [
        '⏺ Look:',
        '',
        '  ────────────────',
        '  > npm test',
        '  ────────────────',
        '  passing 30',
        '  failing 0',
        '  done',
      ],
      [
        '⏺ The summary:',
        '  ──────── Summary ────────',
        '  > note: important',
        '  ──────── End ────────',
        '  final words',
      ],
      [
        '⏺ It was drawn like this:',
        `  ╭${'─'.repeat(20)}╮`,
        '  │ > hi               │',
        `  ╰${'─'.repeat(20)}╯`,
        '  That was it, last line.',
      ],
      [
        '⏺ The plan:',
        `  ${RULE}`,
        '  › step one',
        `  ${RULE}`,
        '',
        'Resume this session with: claude --resume 1234',
        'user@host:~$',
      ],
    ];
    for (const lines of quotes) {
      const text = lines.join('\n');
      assert.equal(chatView(text, CLAUDE), text, lines[0]);
    }
  });

  it('keeps a pane whose bottom is not an input box', () => {
    const quoted = [
      '> what does the box look like?',
      RULE,
      '❯ ',
      RULE,
      '⏺ Like the lines above: two rules around the prompt.',
    ].join('\n');
    assert.equal(chatView(quoted, CLAUDE), quoted);

    const noPrompt = ['⏺ A table:', RULE, '  a | b', RULE].join('\n');
    assert.equal(chatView(noPrompt, CLAUDE), noPrompt);

    const codexReply = ['› hi', '', '• Press ctrl + c to quit.'].join('\n');
    assert.equal(chatView(codexReply, CODEX), codexReply);
  });

  it('leaves other providers as they are', () => {
    const text = pane('claude-idle-status-line');
    assert.equal(
      chatView(text, { provider: 'opencode', hints: CLAUDE.hints }),
      text
    );
    assert.equal(
      chatView(text, { provider: 'constructor', hints: CLAUDE.hints }),
      text
    );
  });

  it('leaves a pane as it is when its provider is not known', () => {
    const text = pane('claude-idle-status-line');
    assert.notEqual(chatViewOf(text, 'claude', createClaudeAdapter), text);
    assert.equal(chatViewOf(text, null, createClaudeAdapter), text);
    assert.equal(
      chatViewOf(text, 'gone', id => {
        throw new Error(`unknown provider ${id}`);
      }),
      text
    );
  });
});
