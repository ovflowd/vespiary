import { invalid } from '#core/errors.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { usageLogin } from '#providers/usage-login.mjs';
import { canProbe } from '#providers/usage-probe.mjs';

import { refToId } from './secrets.mjs';
import { sharedWindows } from './usage-limiter.mjs';
import { saveProbeWindows } from './usage-windows.mjs';

/** @import { Row, SqlValue } from '#store/types.d.ts' */
/** @import {Account,AccountsDeps,SecretsService,ServiceDeps} from './types.d.ts' */

/**
 * Only quota requests need to extract a token from a CLI-managed login.
 * @param {ServiceDeps} deps - Credential fingerprinting
 * @param {string} home - Daemon home
 * @param {{get:(id:string)=>Promise<Account>, credential:(id:string)=>Promise<string|null>}} accounts - Account readers
 */
export const resolveCredential = (deps, home, accounts) => {
  /**
   * @overload
   * @param {string} id
   * @returns {Promise<string|null>}
   */
  /**
   * @overload
   * @param {string} id
   * @param {'usage'} purpose
   * @returns {ReturnType<typeof usageLogin>}
   */
  /**
   * @param {string} id - Account id
   * @param {'usage'} [purpose] - Credential use
   */
  async function credential(id, purpose) {
    if (!purpose) {
      return accounts.credential(id);
    }
    const account = await accounts.get(id);
    if (account.authKind === 'cli_login') {
      return usageLogin(accountHome(home, id), account.provider);
    }
    const access = await accounts.credential(id);
    if (!access) {
      throw invalid('missing credential');
    }
    return { access, generation: deps.secrets.fingerprint(access, true) };
  }
  return credential;
};

/**
 * Stores a plaintext credential (or checks an existing ref).
 *
 * @param {SecretsService} secrets - The secrets service
 * @param {string} value - The plaintext or a `secret:<id>` ref
 * @param {{ authKind: string, name: string }} owner - The account's auth
 * kind and `provider/label`
 * @returns {Promise<string>} The secret id
 */
export const storeCredential = async (secrets, value, { authKind, name }) => {
  const ref = await secrets.toRef(value, {
    kind: `account.${authKind}`,
    label: name,
  });

  return refToId(ref);
};

/**
 * The SET clauses for an account's new credential. A replaced secret keeps
 * its id; a new one is stored; dropping one is only allowed for `cli_login`.
 * Any change clears the account's last error.
 *
 * @param {AccountsDeps} deps - The secrets service
 * @param {Row} row - The account's row
 * @param {string | null} value - The new credential, or null to drop it
 * @returns {Promise<{ sets: string[], params: SqlValue[] }>} The clauses and
 * their parameters
 */
export const credentialChange = async ({ secretsService }, row, value) => {
  /** @type {string[]} */
  const sets = [];
  /** @type {SqlValue[]} */
  const params = [];

  if (value === null) {
    if (row.auth_kind !== 'cli_login') {
      throw invalid('only cli_login accounts can drop their secret');
    }

    sets.push('secret_id = NULL');
  } else if (row.secret_id) {
    await secretsService.update(row.secret_id, value);
  } else {
    const secretId = await storeCredential(secretsService, value, {
      authKind: row.auth_kind,
      name: `${row.provider}/${row.label}`,
    });

    sets.push('secret_id = ?');
    params.push(secretId);
  }

  sets.push(
    'last_error = NULL, last_error_at = NULL',
    'execution_until = NULL, manual_until = NULL, probe_until = NULL, cooldown_until = NULL'
  );

  return { sets, params };
};

/**
 * Restore a stored subscription's limit before the account becomes schedulable.
 * @param {AccountsDeps} deps - Account services
 * @param {Account} account - Account being attached
 * @param {(deps:AccountsDeps,id:string)=>Promise<string|null>} credential - Stored secret reader
 */
export const seedUsage = async (deps, account, credential) => {
  if (
    !account.secret.set ||
    account.authKind === 'cli_login' ||
    !canProbe(account)
  ) {
    return;
  }
  const access = await credential(deps, account.id);
  if (access) {
    const windows = await sharedWindows(
      deps,
      account.provider,
      deps.secrets.fingerprint(access, true)
    );
    if (windows?.length) {
      await saveProbeWindows(deps, account, windows);
    }
  }
};
