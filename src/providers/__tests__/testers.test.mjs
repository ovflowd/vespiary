import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { accountHome } from '../accounts.mjs';
import { createClaudeAdapter } from '../claude/index.mjs';
import { createCodexAdapter } from '../codex/index.mjs';
import { createGrokAdapter } from '../grok/index.mjs';
import { createPerplexityAdapter } from '../perplexity/index.mjs';
import { createAccountTester } from '../testers.mjs';

/** @import { Account } from '#services/types.d.ts' */

/** @param {Partial<Account>} fields */
const account = fields =>
  /** @type {Account} */ ({
    id: 'acc_1',
    ...fields,
  });

/** @param {number} status */
const fakeFetch = status => {
  /** @type {{ url: string, headers: Record<string, string> }[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fn = async (url, init) => {
    calls.push({
      url: String(url),
      headers: /** @type {Record<string, string>} */ (init?.headers),
    });
    return new Response(JSON.stringify(init?.headers), {
      status,
      headers: init?.headers,
    });
  };
  return { fn, calls };
};

describe('account testers', () => {
  const deps = { home: '/v', providers: async () => ({}) };

  it('explains how to replace unsupported legacy Perplexity logins', async () => {
    const test = createAccountTester(createPerplexityAdapter(), deps);
    const unsupported = await test(account({ authKind: 'cli_login' }), null);
    assert.equal(unsupported.ok, false);
    assert.match(unsupported.detail ?? '', /requires a project API key/);
  });

  it('checks an Anthropic key against the models endpoint', async () => {
    const { fn, calls } = fakeFetch(200);
    const test = createAccountTester(createClaudeAdapter(), {
      ...deps,
      fetch: fn,
    });
    const result = await test(account({ authKind: 'api_key' }), 'sk-ant-api');
    assert.equal(result.ok, true);
    assert.equal(calls[0]?.url, 'https://api.anthropic.com/v1/models');
    assert.equal(calls[0]?.headers['x-api-key'], 'sk-ant-api');
  });

  it('never returns invalid header values or fetch diagnostics', async () => {
    const test = createAccountTester(createClaudeAdapter(), {
      ...deps,
      fetch: async () => {
        throw new Error('private value');
      },
    });
    for (const key of ['private\nvalue', 'private value']) {
      const result = await test(account({ authKind: 'api_key' }), key);
      assert.equal(result.ok, false);
      assert.doesNotMatch(result.detail ?? '', /private|value/);
    }
  });

  it('reports a rejected key', async () => {
    const { fn } = fakeFetch(401);
    const test = createAccountTester(createGrokAdapter(), {
      ...deps,
      fetch: fn,
    });
    const result = await test(account({ authKind: 'api_key' }), 'xai-bad');
    assert.equal(result.ok, false);
    assert.match(result.detail ?? '', /401/);
    assert.doesNotMatch(JSON.stringify(result), /xai-bad/);
  });

  it('scrubs an API key from a network failure', async () => {
    const test = createAccountTester(createGrokAdapter(), {
      ...deps,
      fetch: async () => {
        throw new Error('connection refused opaqueSecret');
      },
    });
    const result = await test(account({ authKind: 'api_key' }), 'opaqueSecret');
    assert.match(result.detail ?? '', /connection refused \[redacted\]/);
  });

  it('recognises Claude Code OAuth tokens without a network call', async () => {
    const test = createAccountTester(createClaudeAdapter(), deps);
    const good = await test(
      account({ authKind: 'oauth_token' }),
      'sk-ant-oat01-abc'
    );
    const bad = await test(
      account({ authKind: 'oauth_token' }),
      'sk-ant-api-abc'
    );
    assert.equal(good.ok, true);
    assert.equal(bad.ok, false);
    assert.match(bad.detail ?? '', /setup-token/);
  });

  it('refuses an empty credential', async () => {
    const test = createAccountTester(createCodexAdapter(), deps);
    const result = await test(account({ authKind: 'api_key' }), null);
    assert.equal(result.ok, false);
  });

  it('asks Claude Code whether a login account is signed in', async () => {
    await using temp = await mkdtempDisposable(
      join(tmpdir(), 'vespiary-tester-')
    );
    const home = temp.path;
    const claude = join(home, 'claude');
    await writeFile(
      claude,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "2.1.99 (Claude Code)"; exit 0; fi',
        'if [ "$1 $2" = "auth status" ]; then test -f "$CLAUDE_CONFIG_DIR/.credentials.json"; exit $?; fi',
        'exit 2',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const test = createAccountTester(createClaudeAdapter(), {
      home,
      providers: async () => ({ claude: { command: claude } }),
    });
    const before = await test(account({ authKind: 'cli_login' }), null);
    assert.equal(before.ok, false);
    assert.match(before.detail ?? '', /not logged in/);
    await mkdir(accountHome(home, 'acc_1'), { recursive: true });
    await writeFile(
      join(accountHome(home, 'acc_1'), '.credentials.json'),
      '{}'
    );
    const after = await test(account({ authKind: 'cli_login' }), null);
    assert.deepEqual(after, { ok: true, detail: 'logged in' });
  });
});
