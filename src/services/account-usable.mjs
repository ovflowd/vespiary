/** @import { AccountsDeps, AccountTester } from './types.d.ts' */

/**
 * Tells who waits for an account that it can be used now, once the change that
 * did it is committed.
 *
 * @param {AccountsDeps} deps - The transactor and the listeners
 * @param {string} id - The account id
 * @returns {void}
 */
export const announceUsable = ({ tx, usableListeners }, id) =>
  tx.onCommit(() => {
    for (const listener of usableListeners) {
      listener(id);
    }
  });

/**
 * Hears of each account that signed in, passed its test or got a new
 * credential on this node.
 *
 * @param {AccountsDeps} deps - The listeners
 * @param {(accountId: string) => void} listener - Must not throw
 * @returns {() => void} Stops listening
 */
export const onUsable = ({ usableListeners }, listener) => {
  usableListeners.add(listener);

  return () => {
    usableListeners.delete(listener);
  };
};

/**
 * Registers how to verify a provider's accounts.
 *
 * @param {AccountsDeps} deps - The testers
 * @param {string} provider - The provider
 * @param {AccountTester} tester - The check
 * @returns {() => void} Unregisters the tester, unless replaced since
 */
export const registerTester = ({ testers }, provider, tester) => {
  testers.set(provider, tester);

  return () => {
    if (testers.get(provider) === tester) {
      testers.delete(provider);
    }
  };
};
