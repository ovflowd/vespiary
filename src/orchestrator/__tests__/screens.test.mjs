import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { ALERT_COOLDOWN_MS, PROMPT_ALERT_MS } from '../constants.mjs';
import { initialGuardState } from '../guard.mjs';
import { blocksTyping, classifyPane } from '../pane-input.mjs';
import { watchPrompt } from '../screens.mjs';
import { ADVERSARIAL_PANES } from './fixtures/adversarial-panes.mjs';
import { paneFixture as pane } from './fixtures/pane-fixture.mjs';

/** @import { GuardAction, PanePrompt } from '../types.d.ts' */
/** @import { SetupScreen } from '#providers/types.d.ts' */

const CLAUDE = createClaudeAdapter().paneHints;
const CODEX = createCodexAdapter().paneHints;

/**
 * The screen a fixture shows, as a provider's hints read it.
 * @param {string} name
 * @param {typeof CLAUDE} hints
 * @returns {SetupScreen | null}
 */
const screenOf = (name, hints) => classifyPane(pane(name), hints).screen;

describe('sign-in and first-run screens in the pane', () => {
  it("reads Claude Code's sign-in screens", () => {
    assert.equal(screenOf('claude-login-method', CLAUDE), 'login');
    assert.equal(screenOf('claude-oauth', CLAUDE), 'login');
  });

  it("reads Claude Code's first-run screens", () => {
    assert.equal(screenOf('claude-theme', CLAUDE), 'setup');
    assert.equal(screenOf('claude-theme-auto', CLAUDE), 'setup');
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
      ['claude-theme-auto', CLAUDE],
      ['claude-fullscreen-renderer', CLAUDE],
      ['claude-select-unknown', CLAUDE],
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

/**
 * The select prompt a pane shows, as Claude Code's hints read it.
 * @param {string} text
 * @returns {PanePrompt | null}
 */
const promptOf = text => classifyPane(text, CLAUDE).prompt;

/**
 * What an adversarial pane reads as.
 * @param {string} text
 * @returns {"dialog" | "none" | "prompt" | SetupScreen}
 */
const showsOf = text => {
  const view = classifyPane(text, CLAUDE);
  if (view.screen) {
    return view.screen;
  }
  if (view.dialog) {
    return 'dialog';
  }
  return view.prompt ? 'prompt' : 'none';
};

describe('select prompts in the pane', () => {
  it('recognizes the theme picker, old and new, as a first-run screen and names it', () => {
    for (const name of ['claude-theme', 'claude-theme-auto']) {
      const view = classifyPane(pane(name), CLAUDE);
      assert.equal(view.screen, 'setup', name);
      assert.equal(view.prompt?.id, 'theme', name);
      assert.equal(
        view.prompt?.title,
        'Choose the text style that looks best with your terminal',
        name
      );
      assert.equal(blocksTyping(view), true, name);
    }
  });

  it('recognizes the fullscreen renderer offer, with its options, as a prompt and not a dialog', () => {
    const view = classifyPane(pane('claude-fullscreen-renderer'), CLAUDE);
    assert.deepEqual(view.prompt, {
      id: 'fullscreen-renderer',
      title: 'Try the new fullscreen renderer?',
      options: ['Yes, try it', 'Not now'],
    });
    assert.equal(view.dialog, false);
    assert.equal(view.busy, false, '"esc to cancel" is not a spinner here');
    assert.equal(blocksTyping(view), true);
  });

  it('recognizes a select prompt it does not know, with its question and options', () => {
    const view = classifyPane(pane('claude-select-unknown'), CLAUDE);
    assert.deepEqual(view.prompt, {
      id: null,
      title: 'Keep a summary of each session for the next one?',
      options: ['Keep summaries', 'Not now'],
    });
    assert.equal(view.busy, false);
    assert.equal(blocksTyping(view), true);
  });

  it('leaves permission dialogs and setup screens to their own handling', () => {
    const permission = [
      ' Bash(git push --force)',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      "   2. Yes, and don't ask again for git push commands",
      '   3. No',
      '',
      ' enter to confirm · esc to cancel',
    ].join('\n');
    const view = classifyPane(permission, CLAUDE);
    assert.equal(view.dialog, true);
    assert.equal(view.prompt, null);
    for (const name of ['claude-trust', 'claude-custom-api-key']) {
      assert.equal(promptOf(pane(name)), null, name);
    }
  });

  it('reads no pane of the adversarial review as the theme picker or the renderer offer, and each one blocks typing', () => {
    const expected = {
      'folder-trust': 'setup',
      'folder-trust-new': 'setup',
      'api-key': 'setup',
      'login-method': 'login',
      'oauth-code': 'login',
    };
    for (const [name, { shows, lines }] of Object.entries(ADVERSARIAL_PANES)) {
      const text = lines.join('\n');
      const view = classifyPane(text, CLAUDE);
      assert.equal(showsOf(text), shows, name);
      assert.equal(
        view.screen,
        /** @type {Record<string, string>} */ (expected)[name] ?? null,
        name
      );
      assert.equal(blocksTyping(view), true, name);
      const named = view.prompt?.id ?? null;
      assert.ok(
        named === null ||
          (name === 'fullscreen-real-plus-perm-tail' &&
            named === 'fullscreen-renderer'),
        `${name}: ${named}`
      );
    }
  });

  it('ignores a reply that quotes a select prompt above the live input prompt', () => {
    const text = `⏺ It asked:\n${pane('claude-select-unknown')}\n> \n? for shortcuts\n`;
    const view = classifyPane(text, CLAUDE);
    assert.equal(view.ready, true);
    assert.equal(view.prompt, null);
    assert.equal(blocksTyping(view), false);
  });

  it('does not read text typed into the input box as a select prompt', () => {
    const view = classifyPane(pane('claude-typed-input'), CLAUDE);
    assert.equal(view.prompt, null);
    assert.equal(blocksTyping(view), false);
  });

  it('sees no prompt for a provider without select hints', () => {
    assert.equal(
      classifyPane(pane('claude-select-unknown'), CODEX).prompt,
      null
    );
  });
});

/**
 * One pass of the prompt alert.
 * @param {ReturnType<typeof initialGuardState>} state
 * @param {number} now
 * @param {{ title: string, options: string[] } | null} prompt
 * @returns {GuardAction | null}
 */
const at = (state, now, prompt) =>
  watchPrompt(
    state,
    {
      alive: true,
      busy: false,
      dialog: false,
      signature: 'pane',
      prompt: prompt && { cli: 'Claude Code', ...prompt },
    },
    now
  );

describe('the alert for a select prompt', () => {
  const start = ALERT_COOLDOWN_MS;
  const keep = { title: 'Keep it?', options: ['Yes', 'No'] };

  it('fires once a prompt stays, with its title, options and the attach command', () => {
    const state = initialGuardState(start);
    assert.equal(at(state, start, keep), null);
    assert.equal(at(state, start + PROMPT_ALERT_MS / 2, keep), null);
    const alert = at(state, start + PROMPT_ALERT_MS, keep);
    assert.equal(alert?.type, 'alert');
    assert.equal(alert?.type === 'alert' && alert.kind, 'orchestrator.prompt');
    assert.match(
      alert?.type === 'alert' ? alert.text : '',
      /waiting on a Claude Code prompt: "Keep it\?" \(options: Yes \/ No\)\. .*\nTo do: .*vespiary orchestrator attach/
    );
    assert.equal(at(state, start + 10 * PROMPT_ALERT_MS, keep), null, 'once');
  });

  it('is cleared when the prompt goes away, and not raised again for it within the cooldown', () => {
    const state = initialGuardState(start);
    at(state, start, keep);
    at(state, start + PROMPT_ALERT_MS, keep);
    const cleared = at(state, start + PROMPT_ALERT_MS + 1, null);
    assert.equal(
      cleared?.type === 'alert' && cleared.kind,
      'orchestrator.prompt_cleared'
    );
    assert.equal(state.prompt, null);
    at(state, start + 2 * PROMPT_ALERT_MS, keep);
    assert.equal(at(state, start + 4 * PROMPT_ALERT_MS, keep), null);
  });

  it('says nothing about a prompt that went away before its alert', () => {
    const state = initialGuardState(start);
    at(state, start, keep);
    assert.equal(at(state, start + PROMPT_ALERT_MS / 2, null), null);
    assert.equal(state.prompt, null);
  });

  it('times a different prompt from when it appeared', () => {
    const state = initialGuardState(start);
    at(state, start, keep);
    const other = { title: 'Other?', options: ['A', 'B'] };
    assert.equal(at(state, start + PROMPT_ALERT_MS, other), null);
    const alert = at(state, start + 2 * PROMPT_ALERT_MS, other);
    assert.match(alert?.type === 'alert' ? alert.text : '', /"Other\?"/);
  });
});
