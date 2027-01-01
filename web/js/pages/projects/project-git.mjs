import { CopyButton } from '../../components/buttons/copy-button.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { TruncatedText } from '../../components/truncated-text.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import {
  gitHostOf,
  isFileProject,
  kindLabel,
  repoOf,
} from '../../lib/project-sources.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { gitChoices } from './project-tokens.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} ProjectGit
 * @property {any[]} accounts - The Git accounts
 * @property {Map<string, any>} rows - What each project uses, by project id,
 * as GET /git/mappings resolves it
 * @property {Map<string, any>} remotes - The file remotes, by id
 * @property {boolean} accountReady - Both account and mapping data are available
 * @property {Error | null} accountError - A failed account or mapping load
 * @property {() => void} retryAccounts - Reload account and mapping data
 */

/**
 * The Git accounts, what each project resolves to and the file remotes, for
 * the projects table. A person limited to some projects reads no mappings
 * and no remotes, and sees those cells empty.
 *
 * @returns {ProjectGit} What it loaded so far
 */
export const useProjectGit = () => {
  const accounts = useResource(
    signal => api.get('/git/accounts', { signal }),
    [],
    { events: ['git.updated'] }
  );
  const mappings = useResource(
    signal => api.get('/git/mappings', { signal }),
    [],
    { events: ['git.updated', 'changed.project'] }
  );
  const remotes = useResource(
    signal => api.get('/sources/remotes', { signal }),
    [],
    { events: ['source.updated'] }
  );
  /** Retry loading the account choices and existing mappings. */
  const retryAccounts = () => {
    void accounts.reload();
    void mappings.reload();
  };

  return {
    accounts: accounts.data?.accounts ?? [],
    accountReady: Boolean(
      accounts.data && mappings.data && !accounts.error && !mappings.error
    ),
    accountError: accounts.error ?? mappings.error,
    retryAccounts,
    rows: new Map(
      (mappings.data?.projects ?? []).map((/** @type {any} */ row) => [
        row.projectId,
        row,
      ])
    ),
    remotes: new Map(
      (remotes.data?.remotes ?? []).map((/** @type {any} */ remote) => [
        remote.id,
        remote,
      ])
    ),
  };
};

/**
 * A git project's repository: the host's icon and `owner/repo`, linking to
 * its page, with the clone URL in a tooltip and a button that copies it.
 *
 * @param {{ project: any, icon: string }} props - The project and its
 * source's icon kind
 * @returns {Markup} The cell's content
 */
const GitSource = ({ project, icon }) => {
  const repo = repoOf(project.source);
  if (!repo) {
    return html`<span class="with-icon"
      ><${IntegrationIcon} kind=${icon} size="small" /><${TruncatedText}
        text=${project.source}
        ><code>${project.source}</code><//
      ></span
    >`;
  }

  return html`<span class="with-icon nowrap">
    <${IntegrationIcon} kind=${icon} size="small" />
    <${TruncatedText} text=${repo.path} detail=${project.source}>
      <a href=${repo.web} target="_blank" rel="noopener noreferrer"
        >${repo.path}</a
      >
    <//>
    <${CopyButton}
      text=${project.source}
      label="Copy clone URL"
      name=${`Copy the clone URL of ${project.name}`}
      compact=${true}
    />
  </span>`;
};

/**
 * Where a project's files come from: a git repository (see `GitSource`), a
 * file remote's server and folder, or a local folder.
 *
 * @param {{ project: any, icon: string, remote?: any }} props - The project,
 * its source's icon kind, and its file remote when it has one
 * @returns {Markup} The cell's content
 */
export const ProjectSource = ({ project, icon, remote }) => {
  if (project.sourceKind === 'git') {
    return html`<${GitSource} project=${project} icon=${icon} />`;
  }

  const server =
    isFileProject(project) && remote
      ? `${remote.host}${remote.share ? `/${remote.share}` : ''}:`
      : '';

  return html`<span class="with-icon">
    <${IntegrationIcon} kind=${icon} size="small" />
    <span
      ><code>${server}${project.source}</code>${' '}
      <span class="muted small nowrap">${kindLabel(icon)}</span></span
    >
  </span>`;
};

/**
 * The Git account a project uses: its own, or its host's default, said so.
 *
 * @param {{ row: any, accounts: any[] }} props - What the project resolves
 * to (GET /git/mappings), and the accounts
 * @returns {Markup} The cell's content
 */
export const ProjectAccount = ({ row, accounts }) => {
  const account = gitChoices(accounts, row).find(
    item => item.id === row?.accountId
  );
  if (!row?.repo) {
    return html`<span class="muted">${DASH}</span>`;
  }

  if (!account) {
    return html`<span class="muted">none</span>`;
  }

  return html`${account.label}
    <div class="muted small">
      ${row.accountFrom === 'mapping' ? 'Chosen' : `Default for ${account.host}`}
    </div>`;
};

/**
 * The accounts on a repository's host.
 *
 * @param {string | null} source - The repository URL, null for a project
 * that is not one
 * @param {any[]} accounts - The Git accounts
 * @returns {{ repo: any, onHost: any[] } | null} The repository and its
 * host's accounts, or null when the source names no repository
 */
const hostAccounts = (source, accounts) => {
  const url = source?.trim() ?? '';
  const repo = repoOf(url);
  if (!repo) {
    return null;
  }

  const sshHost = /^ssh:\/\//iu.test(url) ? gitHostOf(url) : null;
  return {
    repo,
    onHost: accounts.filter(item => {
      const host = item.host.toLowerCase();
      return host === repo.host || host === sshHost;
    }),
  };
};

/**
 * The account picked, if it is still on the repository's host: a source
 * moved to another host falls back to that host's default. A source that
 * names no repository keeps it.
 *
 * @param {string | null} source - The repository URL as typed
 * @param {any[]} accounts - The Git accounts
 * @param {string} picked - The account picked, '' for the default
 * @returns {string} The account to save, '' for the default
 */
export const accountOnHost = (source, accounts, picked) => {
  const found = hostAccounts(source, accounts);

  return !found || found.onHost.some(item => item.id === picked) ? picked : '';
};

/**
 * The Git account field of a project form: the repository host's default,
 * or one of the accounts on its host, following the URL as it is typed.
 *
 * @param {{ source: string | null, accounts: any[], value: string, onChange: (value: string) => void }}
 * props - The repository URL (null for a project that is not one), the
 * accounts, the account picked ('' for the default) and its change handler
 * @returns {Markup} The field, or nothing while the source names no
 * repository
 */
export const AccountField = ({ source, accounts, value, onChange }) => {
  const found = hostAccounts(source, accounts);
  if (!found) {
    return null;
  }

  const { repo, onHost } = found;
  const fallback = onHost.find(
    item => item.isDefault && item.host.toLowerCase() === repo.host
  );

  return html`<${SelectField}
    label="Git account"
    value=${accountOnHost(source, accounts, value)}
    onChange=${onChange}
    options=${[
      {
        value: '',
        label: fallback
          ? `Default for ${repo.host} (${fallback.label})`
          : `Default for ${repo.host} (none yet)`,
      },
      ...onHost.map(item => ({ value: item.id, label: item.label })),
    ]}
  />`;
};

/**
 * Waits for the saved mapping and account choices before offering edits.
 * @param {{source: string | null, git: ProjectGit, row?: any, value: string, onChange: (value: string) => void}} props - The Git account field and its data
 * @returns {Markup} The field or its load state
 */
export const EditAccountField = ({ source, git, row, value, onChange }) => {
  if (!source) {
    return null;
  }
  if (git.accountReady) {
    return html`<${AccountField}
      source=${source}
      accounts=${gitChoices(git.accounts, row)}
      value=${value}
      onChange=${onChange}
    />`;
  }
  if (git.accountError) {
    return html`<${ErrorNotice}
      title="Could not load Git accounts or mappings"
      error=${git.accountError}
      retry=${git.retryAccounts}
    />`;
  }
  return html`<${SkeletonText} label="Loading Git accounts and mappings" />`;
};

/**
 * Saves the account a project uses, keeping its profile and gh/glab choice.
 *
 * @param {any} project - The project
 * @param {any} row - What it resolves to now (GET /git/mappings)
 * @param {string} account - The account picked, '' for the host's default
 * @returns {Promise<void>}
 */
export const saveAccount = async (project, row, account) => {
  await api.put(`/git/mappings/${encodeURIComponent(project.id)}`, {
    account: account || null,
    profile: row?.profileFrom === 'mapping' ? row.profileId : null,
    tools: row?.tools ?? false,
  });
};
