import { CheckField } from '../../components/fields/check-field.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {{ cli: string | null, reason: string | null, fix: string | null }} JobTools
 * What gh or glab jobs can get, as the daemon's `jobTools` says it
 */

/**
 * The account a project's jobs clone with: the one picked, else the default
 * account of its repository's host, as the daemon resolves it.
 *
 * @param {any[]} accounts - Every git account
 * @param {{ host: string } | null} repo - The project's repository
 * @param {string} picked - An account id, or '' for the host's default
 * @returns {any | null} The account, or null when there is none
 */
export const accountFor = (accounts, repo, picked) => {
  if (picked) {
    return accounts.find(account => account.id === picked) ?? null;
  }

  if (!repo) {
    return null;
  }

  return (
    accounts.find(account => account.isDefault && account.host === repo.host) ??
    null
  );
};

/**
 * A host without its port, as the daemon compares them.
 *
 * @param {string} host - `host` or `host:port`
 * @returns {string} The host name
 */
const hostOnly = host => host.replace(/:\d+$/, '');

/**
 * What gh or glab a project's jobs can get with an account, as the daemon
 * decides it: nothing without a remote repository, which uses no account,
 * nor without an account, nor with one of another host that could otherwise
 * mint the token, else the account's own `jobTools`.
 *
 * @param {any | null} account - The account the jobs would clone with
 * @param {{ host: string } | null} repo - The project's repository
 * @returns {JobTools} The CLI, or why there is none and what would fix it
 */
export const toolsFor = (account, repo) => {
  if (!repo) {
    return {
      cli: null,
      reason:
        'This project has no remote repository, so its jobs use no git account',
      fix: null,
    };
  }

  if (!account) {
    return {
      cli: null,
      reason: `No account is picked, and ${repo.host} has no default account`,
      fix: 'connect',
    };
  }

  // An account of a kind that mints nothing says so before its host does.
  if (
    account.jobTools.fix !== 'connect' &&
    hostOnly(account.host) !== hostOnly(repo.host)
  ) {
    return {
      cli: null,
      reason: `${account.label} is an account on ${account.host}, and the repository is on ${repo.host}`,
      fix: 'connect',
    };
  }

  return account.jobTools;
};

/**
 * Whether gh or glab stay ticked when the account changes: only while the
 * new account gives jobs the same CLI. A switch to one that mints no token
 * clears the tick, and so does one from gh to glab, whose token can write to
 * unprotected branches where gh's cannot push at all.
 *
 * @param {boolean} checked - Whether they are ticked
 * @param {JobTools} before - What the account before gave
 * @param {JobTools} after - What the account after gives
 * @returns {boolean} Whether they stay ticked
 */
export const keepsJobTools = (checked, before, after) =>
  checked && after.cli !== null && after.cli === before.cli;

/**
 * @typedef {object} MappingDraft
 * @property {string} account - The account picked, '' for the host's default
 * @property {string} profile - The profile picked, '' for the default
 * @property {boolean} tools - Whether jobs get gh or glab
 */

/**
 * The starting values of a project's Git settings: its own account and
 * profile, and its gh/glab tick only when its account can honour it.
 *
 * @param {any} row - The project row of GET /git
 * @param {any[]} accounts - Every git account
 * @returns {MappingDraft} The draft
 */
export const mappingDraft = (row, accounts) => {
  const account =
    row.mapped && row.accountFrom === 'mapping' ? row.accountId : '';
  const tools = toolsFor(accountFor(accounts, row.repo, account), row.repo);

  return {
    account,
    profile: row.mapped && row.profileFrom === 'mapping' ? row.profileId : '',
    tools: keepsJobTools(row.tools, tools, tools),
  };
};

/**
 * The draft with another account picked, its gh/glab tick cleared unless the
 * new account gives jobs the same CLI.
 *
 * @param {MappingDraft} draft - The draft
 * @param {string} picked - The account picked, '' for the host's default
 * @param {{ repo: { host: string } | null, accounts: any[] }} context - The
 * project's repository and every git account
 * @returns {MappingDraft} The new draft
 */
export const withAccount = (draft, picked, { repo, accounts }) => ({
  ...draft,
  account: picked,
  tools: keepsJobTools(
    draft.tools,
    toolsFor(accountFor(accounts, repo, draft.account), repo),
    toolsFor(accountFor(accounts, repo, picked), repo)
  ),
});

/**
 * Older mappings may still request a token. The daemon ignores that flag.
 * @param {{ tools: JobTools, checked: boolean, onChange: (checked: boolean) => void }} props - Legacy mapping
 * @returns {Markup} Credential policy
 */
export const JobToolsField = ({ onChange }) =>
  html`<${CheckField}
    label="Give jobs gh or glab"
    disabled=${true}
    checked=${false}
    onChange=${onChange}
    hint="Only the daemon uses Git account credentials. Configure pull requests in Git policy."
  />`;

/**
 * @param {{tools:boolean,jobTools:JobTools}} props - Stored mapping
 * @returns {Markup} Legacy mapping warning
 */
export const JobToolsBadge = ({ tools }) =>
  tools
    ? html`<${Badge} tone="warn" detail="Jobs receive no Git CLI credentials."
        >gh/glab off<//
      >`
    : null;
