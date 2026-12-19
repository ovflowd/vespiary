import { CopyButton } from '../../components/buttons.mjs';
import { SelectField } from '../../components/fields.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import { Tooltip } from '../../components/tooltip.mjs';
import { api } from '../../lib/api.mjs';
import { DASH } from '../../lib/format.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { isFileProject, kindLabel, repoOf } from './sources.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

/**
 * @typedef {object} ProjectGit
 * @property {Resource<unknown> | undefined} pending - A Git resource still
 * loading or awaiting a retry before editing
 * @property {any[]} accounts - The Git accounts
 * @property {Map<string, any>} rows - What each project uses, by project id,
 * as GET /git/mappings resolves it
 * @property {Map<string, any>} remotes - The file remotes, by id
 */

/**
 * The Git accounts, what each project resolves to and the file remotes, for
 * the projects table. A person limited to some projects reads no mappings
 * and no remotes, and sees those cells empty.
 *
 * @param {number} revision - Reload mappings after each save
 * @returns {ProjectGit} What it loaded so far
 */
export const useProjectGit = revision => {
  const accounts = useResource(
    signal => api.get('/git/accounts', { signal }),
    []
  );
  const mappings = useResource(
    signal => api.get('/git/mappings', { signal }),
    [revision]
  );
  const remotes = useResource(
    signal => api.get('/sources/remotes', { signal }),
    []
  );

  return {
    pending: [accounts, mappings].find(item => item.loading || item.error),
    accounts: accounts.data?.accounts ?? [],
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
      ><${IntegrationIcon} kind=${icon} size="small" /><code
        >${project.source}</code
      ></span
    >`;
  }

  return html`<span class="with-icon nowrap">
    <${IntegrationIcon} kind=${icon} size="small" />
    <${Tooltip} content=${html`<code>${project.source}</code>`}>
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
      ><code>${server}${project.source}</code>
      <span class="muted small">${kindLabel(icon)}</span></span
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
  const account = accounts.find(item => item.id === row?.accountId);
  if (!row?.repo) {
    return html`<span class="muted">${DASH}</span>`;
  }

  if (!account) {
    return html`<span class="muted">none</span>`;
  }

  return html`${account.label}
    <div class="muted small">
      ${row.accountFrom === 'mapping' ? 'chosen' : `default for ${account.host}`}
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
  const repo = source ? repoOf(source.trim()) : null;

  return repo
    ? {
        repo,
        onHost: accounts.filter(item => item.host.toLowerCase() === repo.host),
      }
    : null;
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
  const fallback = onHost.find(item => item.isDefault);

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
