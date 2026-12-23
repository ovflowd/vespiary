import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { environmentKeys, loginKeys } from '../job-keys.mjs';
import { getProvider, listProviders } from '../registry.mjs';

const TOKENS = ['access-token-1234567890', 'refresh-token-1234567890'];
const [access, refresh] = TOKENS;

/** @type {Record<string, { file: string, folder: string, text: string }>} */
const LOGINS = {
  claude: {
    file: '.credentials.json',
    folder: '.claude',
    text: JSON.stringify({
      claudeAiOauth: {
        accessToken: access,
        refreshToken: refresh,
        expiresAt: 1,
        rateLimitTier: 'default_claude_max_20x',
      },
      organizationUuid: '6d0f0f7e-0000-4000-8000-000000000000',
    }),
  },
  codex: {
    file: 'auth.json',
    folder: '.codex',
    text: JSON.stringify({
      tokens: {
        access_token: access,
        refresh_token: refresh,
        account_id: '6d0f0f7e-0000-4000-8000-000000000000',
      },
      last_refresh: '2026-12-23T00:00:00.000Z',
    }),
  },
  grok: {
    file: 'auth.json',
    folder: '.grok',
    text: JSON.stringify({
      'https://accounts.example': {
        key: access,
        refresh_token: refresh,
        user_id: 'a-long-identifier-of-a-person',
      },
    }),
  },
  copilot: {
    file: 'config.json',
    folder: '.copilot',
    text: `// Managed by the CLI\n${JSON.stringify({
      authTokens: {
        'https://github.com:one': { token: access },
        'https://github.com:two': { token: refresh },
      },
    })}`,
  },
};

describe('the keys of a run', () => {
  it('are those of every provider and the token, never the folder of a login', () => {
    for (const adapter of listProviders()) {
      const env = {
        VESPIARY_TOKEN: 'token',
        ...adapter.credentialEnvFor(
          'api_key',
          'secret',
          '/home/account',
          'mistral/some-model'
        ),
      };
      const keys = environmentKeys(env).filter(Boolean);
      const usesKey = adapter.credentialEnv.length > 0;
      assert.deepEqual(
        [...new Set(keys)].toSorted(),
        usesKey ? ['secret', 'token'] : ['token'],
        adapter.id
      );
    }
    assert.deepEqual(environmentKeys().filter(Boolean), []);
  });

  for (const [id, { file, folder, text }] of Object.entries(LOGINS)) {
    it(`are the tokens in the login of ${id}, and nothing else it holds`, async () => {
      await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
      const adapter = getProvider(id);
      const home = join(dir.path, folder);
      await mkdir(home);
      const env = adapter.credentialEnvFor('cli_login', null, home);
      const none = await loginKeys(env, adapter);
      assert.deepEqual(none, []);

      await writeFile(join(home, file), text);
      const own = await loginKeys(env, adapter);
      assert.deepEqual(own, TOKENS);
      const usual = await loginKeys({ HOME: dir.path }, adapter);
      assert.deepEqual(usual, TOKENS);
    });
  }

  it('are only so many from a login file, which a job can write', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-keys-'));
    const adapter = getProvider('claude');
    await writeFile(
      join(dir.path, '.credentials.json'),
      Array.from({ length: 999 }, (_, i) => `"token":"${access}${i}"`).join()
    );
    const keys = await loginKeys({ CLAUDE_CONFIG_DIR: dir.path }, adapter);
    assert.equal(keys.length, 20);
    await writeFile(
      join(dir.path, '.credentials.json'),
      `"${'token'.repeat(200_000)}`
    );
    const started = process.cpuUsage();
    const none = await loginKeys({ CLAUDE_CONFIG_DIR: dir.path }, adapter);
    const { user } = process.cpuUsage(started);
    assert.deepEqual(none, []);
    assert.ok(user < 2e6, `${user / 1e6} s for an odd file`);
    const nobody = await loginKeys({ HOME: dir.path });
    assert.deepEqual(nobody, []);
  });
});
