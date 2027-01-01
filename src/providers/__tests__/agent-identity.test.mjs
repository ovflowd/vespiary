import assert from 'node:assert/strict';
import { it } from 'node:test';

import { agentIdentity } from '../agent-identity.mjs';

const ANTHROPIC = '<noreply@anthropic.com>';
const OPENAI = '<noreply@openai.com>';

it('names the model as the catalogue does, with its maker’s address', () => {
  for (const [provider, model, expected] of [
    ['claude', 'claude-opus-5-6', `Claude Opus 5.6 ${ANTHROPIC}`],
    ['claude', 'claude-opus-5-6[1m]', `Claude Opus 5.6 ${ANTHROPIC}`],
    ['claude', 'claude-sonnet-4-5-20250929', `Claude Sonnet 4.5 ${ANTHROPIC}`],
    ['codex', 'gpt-6.2-sol', `OpenAI Codex with GPT 6.2 Sol ${OPENAI}`],
    [
      'copilot',
      'claude-opus-5.6',
      `GitHub Copilot with Claude Opus 5.6 ${ANTHROPIC}`,
    ],
    [
      'opencode',
      'anthropic/claude-opus-5-6',
      `OpenCode with Claude Opus 5.6 ${ANTHROPIC}`,
    ],
  ]) {
    assert.equal(agentIdentity(provider, model), expected, model);
  }
});

it('keeps the id of a model it does not list', () => {
  assert.equal(
    agentIdentity('claude', 'opus'),
    `Claude Code with opus ${ANTHROPIC}`
  );
  assert.equal(
    agentIdentity('codex', 'gpt-99'),
    `OpenAI Codex with gpt-99 ${OPENAI}`
  );
  assert.equal(
    agentIdentity('ollama', 'gpt-oss:20b'),
    'Ollama (local) with gpt-oss:20b'
  );
});

it('names only the agent without a model, and no address it cannot know', () => {
  assert.equal(agentIdentity('codex', null), `OpenAI Codex ${OPENAI}`);
  assert.equal(agentIdentity('claude', 'default'), `Claude Code ${ANTHROPIC}`);
  assert.equal(agentIdentity('copilot', null), 'GitHub Copilot');
  assert.equal(agentIdentity('grok', 'grok-4'), 'Grok 4');
});
