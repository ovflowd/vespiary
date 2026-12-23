import { createClaudeAdapter } from '#providers/claude/index.mjs';
import { createCodexAdapter } from '#providers/codex/index.mjs';

import { paneFixture } from './pane-fixture.mjs';

const claude = paneFixture('claude-login-method');
const wide = claude.replace('API\n usage', 'API usage');
const codex = paneFixture('codex-login');

export const logins = /** @type {const} */ ([
  [createCodexAdapter, 'codex-login', codex],
  [createCodexAdapter, 'wide Codex', codex.replace('plan\n  or', 'plan or')],
  [createClaudeAdapter, 'claude-login-method', claude],
  [createClaudeAdapter, 'wide Claude', wide],
  [
    createClaudeAdapter,
    'rewrapped Claude',
    wide.replace('or billed', 'or\n billed'),
  ],
  [createClaudeAdapter, 'claude-oauth', paneFixture('claude-oauth')],
]);

export const drafts = /** @type {const} */ ([
  [
    createCodexAdapter,
    'bare Codex choices',
    '› 1. Sign in with ChatGPT\n  2. Provide your own API key',
  ],
  [
    createCodexAdapter,
    'Codex continuation',
    '› 1. Sign in with ChatGPT\n  2. Provide your own API key\n  Which one should I use?',
  ],
  [
    createClaudeAdapter,
    'Claude suffix',
    'Select login method:\n  1. Claude account with subscription\n❯ 2. Anthropic Console account · explain this option',
  ],
  [
    createClaudeAdapter,
    'Claude continuation',
    `${paneFixture('claude-login-method')}  Which one should I use?`,
  ],
  [
    createClaudeAdapter,
    'partial Claude menu',
    'Select login method:\n❯ 1. Claude account with subscription',
  ],
  [
    createClaudeAdapter,
    'filled OAuth field',
    `${paneFixture('claude-oauth').trimEnd()} incomplete`,
  ],
]);
