import { LOCAL_PROVIDER_IDS, PLATFORMS } from '#config/constants.mjs';
import { invalid } from '#core/errors.mjs';
import { listProviders } from '#providers/registry.mjs';
import { FILE_REMOTE_KINDS } from '#sources/constants.mjs';

/** @import { IntegrationKind } from './types.d.ts' */

/**
 * The git host kinds, and the `git accounts add` options each implies.
 *
 * @type {{ kind: string, label: string, defaults: Record<string, string>,
 * signIn: boolean }[]}
 */
const GIT_HOSTS = [
  {
    kind: 'github',
    label: 'GitHub',
    defaults: { '--host': 'github.com', '--type': 'github' },
    signIn: true,
  },
  {
    kind: 'gitlab',
    label: 'GitLab',
    defaults: { '--host': 'gitlab.com', '--type': 'gitlab' },
    signIn: true,
  },
  {
    kind: 'gitea',
    label: 'Gitea or Forgejo',
    defaults: { '--type': 'gitea' },
    signIn: false,
  },
  {
    kind: 'git',
    label: 'Other git host',
    defaults: { '--type': 'generic' },
    signIn: false,
  },
];

const FILE_LABELS = /** @type {Record<string, string>} */ ({
  sftp: 'SFTP server',
  scp: 'SCP server',
  smb: 'Samba share',
});

const CHAT_LABELS = /** @type {Record<string, string>} */ ({
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
});

/**
 * The agent kinds: one per provider. Accounts are added with `accounts add`;
 * local runtimes have no account, only a model to set.
 *
 * @returns {IntegrationKind[]} The kinds
 */
const agentKinds = () =>
  listProviders().map(adapter => {
    const local = /** @type {readonly string[]} */ (
      LOCAL_PROVIDER_IDS
    ).includes(adapter.id);
    const key = `providers.${adapter.id}.model`;
    const flags =
      adapter.id === 'perplexity'
        ? '--api-key -'
        : '--api-key - | --oauth-token - | --cli-login --login';

    return {
      kind: adapter.id,
      group: 'agent',
      label: adapter.label,
      add: local
        ? `vespiary config set ${key} <model>`
        : `vespiary accounts add ${adapter.id} ${flags}`,
      argv: local ? ['config', 'set', key] : ['accounts', 'add', adapter.id],
      defaults: {},
      signIn: !local && adapter.login !== null,
    };
  });

/**
 * Every kind of integration and the command that connects one. The umbrella
 * adds nothing of its own: each kind hands off to its group's command.
 *
 * @returns {IntegrationKind[]} The kinds, by group
 */
export const integrationKinds = () => [
  ...agentKinds(),
  ...GIT_HOSTS.map(host => ({
    ...host,
    group: /** @type {const} */ ('git'),
    add: `vespiary git accounts add <label> ${Object.entries(host.defaults)
      .map(pair => pair.join(' '))
      .join(' ')}${host.defaults['--host'] ? '' : ' --host <host>'} --secret -`,
    argv: ['git', 'accounts', 'add'],
  })),
  ...FILE_REMOTE_KINDS.map(kind => ({
    kind,
    group: /** @type {const} */ ('file'),
    label: FILE_LABELS[kind] ?? kind,
    add: `vespiary projects sources add <name> --kind ${kind} --host <host> --user <user> ${kind === 'smb' ? '--share <share> --password -' : '--key @<file>'}`,
    argv: ['projects', 'sources', 'add'],
    defaults: { '--kind': kind },
    signIn: false,
  })),
  {
    kind: 'github-actions',
    group: /** @type {const} */ ('ci'),
    label: 'GitHub Actions runners',
    add: 'vespiary runners add github --node <id> --scope org:<org> --account <git account> --count 2',
    argv: ['runners', 'add', 'github'],
    defaults: {},
    signIn: false,
  },
  ...PLATFORMS.map(platform => ({
    kind: platform,
    group: /** @type {const} */ ('chat'),
    label: CHAT_LABELS[platform] ?? platform,
    add: `vespiary messaging add ${platform}`,
    argv: ['messaging', 'add', platform],
    defaults: {},
    signIn: false,
  })),
];

/**
 * One kind by name.
 *
 * @param {string} kind - Such as `claude`, `github`, `sftp` or `telegram`
 * @returns {IntegrationKind} The kind
 * @throws {VespiaryError} E_INVALID for an unknown kind
 */
export const integrationKind = kind => {
  const found = integrationKinds().find(item => item.kind === kind);

  if (!found) {
    throw invalid(
      `unknown integration kind ${JSON.stringify(kind)}: one of ${integrationKinds()
        .map(item => item.kind)
        .join(', ')}`
    );
  }

  return found;
};
