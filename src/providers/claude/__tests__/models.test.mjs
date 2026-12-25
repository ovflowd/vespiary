import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

import { claudeModelResolutions } from '../models.mjs';

it('isolates Claude model discovery from the launch directory and project settings', async () => {
  await using home = await tempDirectory('claude-models-');
  const command = join(home.path, 'claude');
  const capture = join(home.path, 'invocation');
  await writeFile(
    command,
    `#!/bin/sh
pwd > "$CAPTURE"
printf '%s\\n' "$@" >> "$CAPTURE"
cat > /dev/null
`,
    { mode: 0o700 }
  );
  const claude = { command, env: { CAPTURE: capture } };
  const ctx = /** @type {any} */ ({
    paths: { home: home.path },
    services: {
      accounts: { credential: async () => 'fixture' },
      settings: { getAll: async () => ({ providers: { claude } }) },
    },
  });
  for (const authKind of [undefined, 'api_key', 'oauth_token', 'cli_login']) {
    claude.env.CAPTURE = capture + String(authKind);
    const account = authKind && { id: 'acc_1', authKind };
    await claudeModelResolutions(ctx, /** @type {any} */ (account));
    const invocation = await readFile(claude.env.CAPTURE, 'utf8');
    const [cwd, ...args] = invocation.trim().split('\n');
    assert.equal(cwd, home.path);
    assert.ok(args.includes('-p'));
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(!args.includes('--append-system-prompt-file'));
  }
});
