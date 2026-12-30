import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createMcpModule } from '#mcp/index.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { createProvidersModule } from '#providers/index.mjs';
import { startTestDaemon } from '#test/daemon.mjs';
import { reviewedAccount } from '#test/terms.mjs';

/** @import { Logger } from 'pino' */
/** @import { Account } from '#services/types.d.ts' */
/** @import { TestDaemon } from '#test/types.d.ts' */

const FAKE_CLAUDE = join(import.meta.dirname, 'fake-claude.mjs');

/**
 * Adds a login account that is signed in and whose terms are accepted.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {string} label - Its label
 * @returns {Promise<Account>} The account
 */
export const signedInAccount = async (daemon, label) => {
  const account = await reviewedAccount(daemon.services, {
    provider: 'claude',
    label,
    authKind: 'cli_login',
  });
  const home = accountHome(daemon.home, account.id);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(join(home, '.credentials.json'), '{}');

  return account;
};

/**
 * A daemon whose `claude` is `fake-claude.mjs`, with one account for it.
 *
 * @param {string} [misbehaves] - The fake's `FAKE_CLAUDE`
 * @param {{ log?: Logger }} [options] - The daemon's logger
 * @returns {Promise<{ daemon: TestDaemon, account: Account }>} The daemon, to
 * stop when done, and the account
 */
export const startConformDaemon = async (misbehaves, options = {}) => {
  const daemon = await startTestDaemon({
    ...options,
    modules: [createProvidersModule(), createMcpModule()],
  });
  await daemon.services.settings.update('providers', {
    claude: {
      command: FAKE_CLAUDE,
      env: misbehaves ? { FAKE_CLAUDE: misbehaves } : {},
    },
  });
  const account = await signedInAccount(daemon, 'personal');

  return { daemon, account };
};

/**
 * What the fake was run with, oldest first.
 *
 * @param {TestDaemon} daemon - The daemon
 * @param {string} accountId - The account
 * @returns {Promise<{ args: string[], prompt: string, cwd: string, vespiary: string[], gated: boolean, pid: number }[]>}
 * One entry per turn
 */
export const fakeRuns = async (daemon, accountId) => {
  try {
    const log = await readFile(
      join(accountHome(daemon.home, accountId), 'runs.jsonl'),
      'utf8'
    );

    return log
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
  } catch {
    return [];
  }
};
