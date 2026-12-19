import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { accountHome } from '#providers/accounts.mjs';

import { returnLogin } from '../account-lending.mjs';
import { removeCredentials } from '../cleanup.mjs';
import { ACCOUNT_DIR } from '../constants.mjs';

/** @import { ExecutorRuntime, TrackedJob } from '../types.d.ts' */

const ACCOUNT_ID = 'acc_1';

/**
 * Lends `file` to a job of `provider`, lets the job rewrite it to `after`, and
 * returns what the account home holds once the login came back.
 *
 * @param {object} input - What the job ran with
 * @param {string} input.provider - The job's provider
 * @param {string} input.file - The login file
 * @param {string} input.before - Its text when lent
 * @param {string} input.after - Its text when the job ended
 * @returns {Promise<string>} The account home's copy afterwards
 */
const lendAndReturn = async ({ provider, file, before, after }) => {
  const home = await mkdtemp(join(tmpdir(), 'vsp-lending-'));
  try {
    const jobDir = join(home, 'jobs', 'job-1');
    const own = accountHome(home, ACCOUNT_ID);
    await mkdir(own, { recursive: true });
    await writeFile(join(own, file), before);
    await mkdir(join(jobDir, ACCOUNT_DIR), { recursive: true });
    await writeFile(join(jobDir, ACCOUNT_DIR, file), after);
    const mcp = join(jobDir, 'mcp.json');
    await writeFile(mcp, 'private');
    const runtime = /** @type {ExecutorRuntime} */ (
      /** @type {unknown} */ ({
        paths: { home, job: () => ({ dir: jobDir }) },
        log: { info: () => {} },
      })
    );
    const item = /** @type {TrackedJob} */ (
      /** @type {unknown} */ ({
        id: 'job-1',
        state: {
          job: { provider },
          secretFiles: [mcp],
          lentLogin: {
            accountId: ACCOUNT_ID,
            files: { [file]: hash('sha256', before) },
          },
        },
      })
    );
    await returnLogin(runtime, item);
    await removeCredentials(runtime, item);
    await assert.rejects(readFile(mcp), { code: 'ENOENT' });
    await assert.rejects(readFile(join(jobDir, ACCOUNT_DIR, file)), {
      code: 'ENOENT',
    });

    return await readFile(join(own, file), 'utf8');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
};

describe('returnLogin', () => {
  it('keeps a login file the job refreshed', async () => {
    const kept = await lendAndReturn({
      provider: 'codex',
      file: 'auth.json',
      before: '{"tokens":{"access_token":"old"}}',
      after: '{"tokens":{"access_token":"new"}}',
    });
    assert.equal(kept, '{"tokens":{"access_token":"new"}}');
  });

  it("never takes back Copilot's config.json, which also holds trusted folders", async () => {
    const before = '{"logged_in_users":[{"login":"octocat"}]}';
    const kept = await lendAndReturn({
      provider: 'copilot',
      file: 'config.json',
      before,
      after:
        '{"logged_in_users":[{"login":"octocat"}],"trusted_folders":["/"]}',
    });
    assert.equal(kept, before);
  });
});
