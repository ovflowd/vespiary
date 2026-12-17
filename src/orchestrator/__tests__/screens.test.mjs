import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { blocksTyping, classifyPane } from '../pane.mjs';

const CLAUDE = createClaudeAdapter().paneHints;
const CODEX = createCodexAdapter().paneHints;

/**
 * A pane snapshot from the fixtures.
 * @param {string} name
 */
const pane = name =>
  readFileSync(new URL(`fixtures/panes/${name}.txt`, import.meta.url), 'utf8');

/**
 * The screen a fixture shows, as a provider's hints read it.
 * @param {string} name
 * @param {typeof CLAUDE} hints
 */
const screenOf = (name, hints) => classifyPane(pane(name), hints).screen;

describe('sign-in and first-run screens in the pane', () => {
  it("reads Claude Code's sign-in screens", () => {
    assert.equal(screenOf('claude-login-method', CLAUDE), 'login');
    assert.equal(screenOf('claude-oauth', CLAUDE), 'login');
  });

  it("reads Claude Code's first-run screens", () => {
    assert.equal(screenOf('claude-theme', CLAUDE), 'setup');
    assert.equal(screenOf('claude-security-notes', CLAUDE), 'setup');
    assert.equal(screenOf('claude-trust', CLAUDE), 'setup');
  });

  it('ignores a reply that quotes those screens', () => {
    const text = pane('claude-reply-about-setup');
    const view = classifyPane(text, CLAUDE);
    assert.equal(view.screen, null);
    assert.equal(view.ready, true);
  });

  it('ignores a reply with a "Security notes:" heading of its own', () => {
    const view = classifyPane(pane('claude-reply-security-heading'), CLAUDE);
    assert.equal(view.screen, null);
    assert.equal(view.ready, true);
  });

  it('ignores a reply that lists the sign-in options and code field', () => {
    const view = classifyPane(pane('claude-reply-login-method'), CLAUDE);
    assert.equal(view.ready, true);
    assert.equal(view.screen, null);
    assert.equal(blocksTyping(view), false);
  });

  it("reads Claude Code's custom API key question as setup", () => {
    assert.equal(screenOf('claude-custom-api-key', CLAUDE), 'setup');
  });

  it('ignores a screen that scrolled out of the live tail', () => {
    const old = pane('claude-theme');
    const text = `${old}\n${Array.from({ length: 20 }, (_, i) => `⏺ line ${i}`).join('\n')}\n> \n`;
    assert.equal(classifyPane(text, CLAUDE).screen, null);
  });

  it('reads the ordinary session as no screen', () => {
    assert.equal(screenOf('claude-limit-newest', CLAUDE), null);
  });

  it("reads Codex's sign-in and trust screens", () => {
    assert.equal(screenOf('codex-login', CODEX), 'login');
    assert.equal(screenOf('codex-trust', CODEX), 'setup');
    assert.equal(screenOf('codex-trust', CLAUDE), null);
  });

  it('ignores a Codex reply that quotes those screens', () => {
    assert.equal(screenOf('codex-reply-about-trust', CODEX), null);
  });

  it('ignores a Codex reply that lists the sign-in options as numbers', () => {
    const view = classifyPane(pane('codex-reply-login-options'), CODEX);
    assert.equal(view.ready, true);
    assert.equal(view.screen, null);
    assert.equal(blocksTyping(view), false);
  });

  it('lets a permission dialog win over a sign-in screen quoted above it', () => {
    const text = [
      '⏺ The new VM shows:',
      '  Select login method:',
      '  1. Claude account with subscription',
      '  Paste code here if prompted >',
      '',
      ' Bash(ssh vm claude --version)',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
    ].join('\n');
    const view = classifyPane(text, CLAUDE);
    assert.equal(view.dialog, true);
    assert.equal(view.screen, null);
    assert.equal(blocksTyping(view), true);
  });

  it('finds no live input prompt on any real screen fixture', () => {
    /** @type {[string, typeof CLAUDE][]} */
    const screens = [
      ['claude-login-method', CLAUDE],
      ['claude-oauth', CLAUDE],
      ['claude-theme', CLAUDE],
      ['claude-security-notes', CLAUDE],
      ['claude-trust', CLAUDE],
      ['codex-login', CODEX],
      ['codex-trust', CODEX],
    ];
    for (const [name, hints] of screens) {
      assert.equal(classifyPane(pane(name), hints).ready, false, name);
    }
  });
});
