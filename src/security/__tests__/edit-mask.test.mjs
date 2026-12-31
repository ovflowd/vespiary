import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { displayChange, maskChange } from '../edit-change.mjs';

/**
 * @param {string} text - What an edit removes or writes
 * @returns {boolean} Whether an approver may be shown all of it
 */
const isShown = text => {
  const [old, shown] = ['before', 'after'].map(side => {
    const change = displayChange([{ before: '', after: '', [side]: text }]);

    return isDeepStrictEqual(maskChange(change), change);
  });
  const written = displayChange([{ content: text }]);
  assert.equal(isDeepStrictEqual(maskChange(written), written), shown);
  assert.equal(old, shown);

  return shown;
};

/** Everyday edits of the files the gate protects, and whether an approver is
 * shown them.
 * @type {[string, string, boolean][]} */
const EVERYDAY = [
  [
    'settings: allow a command',
    '"allow": ["Bash(npm test:*)", "Bash(git diff:*)"]',
    true,
  ],
  [
    'settings: hook',
    '"hooks": {"PostToolUse": [{"matcher": "Edit", "hooks": [{"type": "command", "command": "npx prettier --write $FILE"}]}]}',
    true,
  ],
  ['settings: env reference', '"env": {"API_KEY": "$API_KEY"}', true],
  ['settings: apiKeyHelper', '"apiKeyHelper": "~/bin/key.sh"', true],
  [
    'settings: a domain',
    '"allow": ["WebFetch(domain:docs.example.com)"]',
    true,
  ],
  [
    'settings: most tokens',
    '"env": {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "32000"}',
    true,
  ],
  ['codex: model', 'model = "gpt-6"\napproval_policy = "never"', true],
  ['codex: env_key', 'env_key = "OPENAI_API_KEY"', true],
  [
    'codex: bearer_token_env_var',
    'bearer_token_env_var = "GITHUB_TOKEN"',
    true,
  ],
  ['codex: token limit', 'model_auto_compact_token_limit = 200000', true],
  [
    'opencode: {env:}',
    '"options": {"apiKey": "{env:ANTHROPIC_API_KEY}"}',
    true,
  ],
  ['opencode: keybinds', '"keybinds": {"leader": "ctrl+x"}', false],
  ['git: signingkey', '\tsigningkey = ~/.ssh/id_ed25519.pub', true],
  ['git: alias', '[alias]\n\tst = status -sb', true],
  ['git: credential helper', '[credential]\n\thelper = store', true],
  [
    'git: insteadOf',
    '[url "git@github.com:"]\n\tinsteadOf = https://github.com/',
    true,
  ],
  [
    'ssh: host',
    'Host a\n  HostName a.example.com\n  IdentityFile ~/.ssh/id_ed25519\n  IdentitiesOnly yes',
    true,
  ],
  ['ssh: AddKeysToAgent', 'AddKeysToAgent yes\nPubkeyAuthentication yes', true],
  [
    'systemd: service',
    '[Service]\nExecStart=/usr/bin/node a.mjs\nEnvironment=NODE_ENV=production',
    true,
  ],
  ['systemd: key file', 'Environment=API_KEY_FILE=/run/key', false],
  [
    'copilot: header',
    '"headers": {"Authorization": "Bearer ${GITHUB_TOKEN}"}',
    false,
  ],
  ['copilot: url', '"url": "https://mcp.example.com/mcp"', true],
  [
    'crontab: query',
    '0 * * * * root curl -s https://hc.example.com/ping?id=1',
    false,
  ],
  ['ci: secret', 'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}', true],
  ['ci: node', 'node-version: 24', true],
  ['ci: persist-credentials', 'persist-credentials: false', true],
  [
    'ci: cache key',
    "key: ${{ runner.os }}-node-${{ hashFiles('**/package-lock.json') }}",
    false,
  ],
  [
    'ci: with a token',
    'token: ${{ secrets.RELEASE_TOKEN }}\n      persist-credentials: false',
    true,
  ],
  ['ci: id-token', 'permissions:\n  id-token: write', true],
  ['prose: heading', '# Basic setup\nRun the tests first.', true],
  ['prose: sentence', 'Keep a basic check in every job.', true],
  ['prose: link with a query', 'See https://example.com/a?b=1', false],
  ['prose: key points', 'Key points: do X', true],
  ['Windows line endings', 'a\r\nb', true],
];

/** More that passes, around the references. */
const SHOWN = [
  'env:\n  A_TOKEN: ${{ secrets.A }}\n  B_KEY: "${{ env.B }}"\n',
  'GH_TOKEN: ${{ github.token }}\r\nRUN_KEY: ${{ secrets.A }}\r\n',
  'secrets:\n  token: ${{secrets.A}}\n\n  - name: Build\n',
  'API_KEY=${API_KEY}\nexport GH_TOKEN=$GH_TOKEN\n',
  "[providers.a]\nenv_key = 'OPENAI_API_KEY'\n\n[providers.b]\n",
  '{"apiKey": "$API_KEY", "max_tokens": 4096, "secret": "{env:MY_SECRET}"}',
  'contents: read\nid-token: none',
  'token_file: ~/.config/token\nenv_key = OPENAI_API_KEY',
  'bearer_token_env_var = "MCP_TOKEN"\napiKeyHelper: ~/bin/key',
];

/** What stays masked: a secret, or what could be one. */
const MASKED = [
  // Plain secrets, whatever stands around them.
  'password: hunter2hunter2',
  'password = "HUNTER2"',
  // A name of a variable or a file, where the setting asks for the secret.
  'password: HUNTER_PASS',
  'password: ~/hunter2',
  'client_secret_key: HUNTER_PASS',
  'token = "~/hunter2"',
  'secret: JBSWY3DPEHPK3PXP',
  'password: 123456789',
  'api_key = "AKIAIOSFODNN7EXAMPLE"',
  'password: true love',
  'password=$ecret',
  'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuv',
  'token: ghp_abcdefghijklmnopqrstuvwxyz0123',
  'Authorization: Bearer ${X}',
  'AUTH="Basic dXNlcjpwYXNzd29yZA=="',
  '-----BEGIN PRIVATE KEY-----\nabc',
  // A token where a name should be.
  'GITHUB_TOKEN: ${{ secrets.ghp_abcdefghijklmnopqrstuvwxyz0123 }}',
  'GITHUB_TOKEN: ${{ secrets.AKIAIOSFODNN7EXAMPLE }}',
  'ghp_abcdefghijklmnopqrstuvwxyz0123: ${TOKEN}',
  // Only begins or ends like a reference, or holds something else besides.
  'password: ${{ env.X }}hunter2',
  'password: abc${{ env.X }}',
  'password: "${{ secrets.X }} hunter2"',
  "password: ${{ secrets.X || 'hunter2' }}",
  'password: ${{ secrets.X }}${{ secrets.Y }}',
  'password: ${{ secrets.X }} hunter2',
  'password: ${{ secrets.X }} # hunter2',
  'password=${X:-hunter2}',
  'password=${X}hunter2',
  'password=$X-hunter2',
  'password=$X&p=1',
  'password=$X,hunter2',
  'password="$X\'',
  'password: "{env:X}hunter2"',
  'password: ~root/x',
  'password: ~/a b',
  'password: trueish',
  'password: read-only',
  'secret: SWORDFISH',
  'secret: SUMMER_2026',
  'secret: My_Secret',
  'secret: 32000',
  'token: 32000',
  'max_tokens: 32000abc',
  'max_tokens: 1234567890',
  // A secret behind or below a reference.
  'password: ${{ secrets.X }}\n  hunter2hunter2',
  'password: ${{ secrets.X }}\nhunter2hunter2',
  'password: ${{ secrets.X }}\n\n  hunter2hunter2\n',
  'password: ${{ secrets.X }}\r\n  hunter2hunter2',
  'password: ${{ secrets.X }}\n  aHVudGVyMmh1bnRlcjI=',
  'password: ${{ secrets.X }}\n  - hunter2hunter2',
  'password: ${{ secrets.X }}\n  # hunter2hunter2',
  'password: ${{ secrets.X }}\n  "hunter2hunter2"',
  '"password": "$X",\n"hunter2hunter2"',
  '{"password": "$X", "password": "hunter2"}',
  'token: false\npassword: hunter2',
  'key: ~/.ssh/id\npassword: hunter2',
  // A reference inside the value of another secret.
  'password: my_token: ${X}',
  'password: "\nfoo: $X\nhunter2"',
  // "basic" and "bearer" before what is, or could be, a credential.
  'Basic dXNlcjpwYXNz',
  'Basic hunter',
  'basic hunter2 is the login we use here',
  'Use basic auth with swordfish as the word',
  'The password is basic swordfish as ever',
  'mode: basic swordfish and then more words',
  'Keep a basic check\npassword: hunter2',
  'the bearer swordfish is what we send there',
  // The mark that holds a part back while masking, written by an agent.
  'token: $A\nnote: ,\ue0000\ue000',
];

describe('masking of file edits', () => {
  for (const [what, text, expected] of EVERYDAY) {
    it(`${expected ? 'shows' : 'refuses'} ${what}`, () => {
      assert.equal(isShown(text), expected);
    });
  }

  it('shows references, names and plain words that stand alone', () => {
    for (const text of SHOWN) {
      assert.ok(isShown(text), text);
    }
  });

  it('keeps everything masked that is or could be a secret', () => {
    for (const text of MASKED) {
      assert.ok(!isShown(text), text);
    }
  });

  it('shows the agent the place that was masked, not a reference before it', () => {
    const [masked] = maskChange([
      { content: 'A_TOKEN: ${{ secrets.A }}\nB_TOKEN: hunter2\n' },
    ]);
    assert.deepEqual(masked, {
      content: 'A_TOKEN: ${{ secrets.A }}\nB_TOKEN=[redacted]\n',
    });
  });

  it('stays fast on a hostile text of the longest size', () => {
    for (const part of [
      'key: ${{ ',
      'k: $A,',
      '\nk: $A',
      '\nk: $A\n\n\n\n\n\n',
      ':',
      'basic ',
      'Basic a ',
      '{',
      ' ',
      '\n',
      'a',
      '\ue0000\ue000',
    ]) {
      const text = part.repeat(Math.floor(16_000 / part.length));
      const start = performance.now();
      maskChange([{ content: text }]);
      const took = performance.now() - start;
      assert.ok(took < 1000, `${JSON.stringify(part)}: ${took} ms`);
    }
  });
});
