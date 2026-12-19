import { invalid } from '#core/errors.mjs';
import { accountHome } from '#providers/accounts.mjs';
import { usageLogin } from '#providers/usage-login.mjs';

import { refToId } from './secrets.mjs';

/** @import {Account,SecretsService,ServiceDeps} from './types.d.ts' */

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
