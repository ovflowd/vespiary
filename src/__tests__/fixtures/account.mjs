/** @import { UserInfo } from 'node:os' */

/**
 * How a command that root refuses says to run it as an account: `sudo -i` needs
 * a login shell, which the user of jobs has not.
 *
 * @param {UserInfo<string>} account - The account that owns the files
 * @returns {string} The start of the command
 */
export const runAs = ({ username, shell }) =>
  /\/(?:nologin|false)$/.test(shell ?? '')
    ? `sudo -u ${username} -H`
    : `sudo -iu ${username}`;
