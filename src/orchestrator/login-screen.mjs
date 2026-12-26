/**
 * A numbered draft, or a reply quoting the options, can read like a sign-in
 * screen, and ending the session would lose it. So every row must be the
 * CLI's own; its alert still tells a person about one that is not.
 */

import { PROMPT_PREFIX } from './composer.mjs';
import { inputPane } from './pane-input.mjs';

/** @import { PaneHints } from '#providers/types.d.ts' */
/** @import { PaneView } from './types.d.ts' */
/** @import { TmuxDriver } from './tmux/driver.mjs' */

const CODEX_CHOICES = [
  /^(?:[>›]\s*)?1\.\s+Sign in with ChatGPT$/u,
  /^(?:[>›]\s*)?2\.\s+Provide your own API key$/u,
];
const CLAUDE_CHOICES = [
  /^(?:❯\s*)?1\.\s+Claude account with subscription(?: · Pro, Max, Team, or Enterprise)?$/u,
  /^(?:❯\s*)?2\.\s+Anthropic Console account(?: · API usage billing)?$/u,
  /^(?:❯\s*)?3\.\s+3rd-party platform(?: · Amazon Bedrock, Microsoft Foundry, or Google Vertex AI)?$/u,
];

/**
 * A terminal may wrap the introduction at any word boundary. Consume only
 * a complete match so an extra line still blocks replacement.
 * @param {string[]} rows - Trimmed pane lines
 * @param {string} intro - Provider introduction
 * @returns {string[]}
 * Rows after the complete introduction, or the original rows.
 */
const withoutIntro = (rows, intro) => {
  let remaining = intro;
  for (const [index, row] of rows.entries()) {
    if (row === remaining) {
      return rows.slice(index + 1);
    }
    if (!remaining.startsWith(`${row} `)) {
      break;
    }
    remaining = remaining.slice(row.length + 1);
  }
  return rows;
};

/**
 * @param {string[]} rows - All nonblank rows
 * @returns {boolean} Whether only the expected Codex login choices are visible.
 */
const codexLogin = rows => {
  let lines = rows;
  if (lines[0] === ">_ Welcome to Codex, OpenAI's command-line coding agent") {
    lines = lines.slice(1);
  }
  lines = withoutIntro(
    lines,
    'Sign in with ChatGPT to use Codex as part of your paid plan or connect an API key for usage-based billing'
  );
  // Bare choices and a generic Enter hint can be editable prompt text.
  const hasHeader = lines.length < rows.length;
  if (lines.at(-1) === 'Press Enter to continue') {
    lines = lines.slice(0, -1);
  }
  if (
    lines[1] === 'Usage included with Plus, Pro, Team, and Enterprise plans' &&
    lines[3] === 'Pay for what you use' &&
    lines.length === 4
  ) {
    lines = [lines[0], lines[2]];
  } else if (!hasHeader) {
    return false;
  }
  return (
    lines.length === 2 &&
    CODEX_CHOICES.every((choice, i) => choice.test(lines[i])) &&
    lines.filter(line => PROMPT_PREFIX.test(line)).length === 1
  );
};

/**
 * @param {string[]} rows - All nonblank rows
 * @returns {boolean} Whether the pane shows the official Claude browser flow.
 */
const claudeLogin = rows => {
  let lines = rows;
  if (
    /^╭─+╮$/u.test(lines[0]) &&
    /^│\s*✻ Welcome to Claude Code\s*│$/u.test(lines[1]) &&
    /^╰─+╯$/u.test(lines[2])
  ) {
    lines = lines.slice(3);
  }
  if (lines[0] === 'Opening browser to sign in…') {
    return (
      lines[1] ===
        "Browser didn't open? Use the url below to sign in (c to copy)" &&
      /^https:\/\/claude\.(?:ai|com)\/(?:cai\/)?oauth\/authorize\?[A-Za-z0-9._~%+=&-]+$/u.test(
        lines.slice(2, -1).join('')
      ) &&
      lines.at(-1) === 'Paste code here if prompted >'
    );
  }
  lines = withoutIntro(
    lines,
    'Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.'
  );
  const options = lines.slice(1);
  return (
    lines[0] === 'Select login method:' &&
    options.length >= 2 &&
    options.every((option, i) => CLAUDE_CHOICES[i]?.test(option)) &&
    options.filter(line => PROMPT_PREFIX.test(line)).length === 1
  );
};

/**
 * Whether the sign-in screen in place of the prompt can be a draft.
 * @param {Pick<TmuxDriver, 'pendingTurn'>} driver - Active session
 * @param {PaneView} view - What the pane shows
 * @param {string} text - Captured pane
 * @param {PaneHints} hints - Provider markers
 * @returns {boolean} Whether replacement could overwrite unconfirmed input.
 */
export const unconfirmedLogin = ({ pendingTurn }, view, text, hints) => {
  if (view.screen !== 'login' || view.ready) {
    return false;
  }
  const rows = inputPane(text, hints)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  const complete = hints.composer === 'codex' ? codexLogin : claudeLogin;
  return Boolean(pendingTurn) || !complete(rows);
};
