import {
  Fieldset,
  SelectField,
  TextField,
} from '../../../components/fields.mjs';
import { api } from '../../../lib/api.mjs';
import { useResource } from '../../../lib/hooks.mjs';
import { html } from '../../../lib/html.mjs';
import { href } from '../../../lib/router.mjs';

/** @import { Markup } from '../../../types.d.ts' */
/** @import { KindFieldsProps, PoolDraft } from '../types.d.ts' */

/*
 * GitHub credentials live on the Integrations page as git accounts, and a
 * pool picks one. A pool may still hold an App or token of its own, as
 * `vespiary runners add github --app-id/--github-token` does; the API takes
 * either.
 */

/** Where a GitHub pool's credential comes from. */
const SOURCES = [
  { value: 'account', label: 'A GitHub App or token git account' },
  { value: 'app', label: 'A GitHub App of its own' },
  { value: 'token', label: 'A token of its own' },
];

/** The extra choice while changing a pool. */
const KEEP = { value: 'keep', label: 'Keep the current credential' };

/**
 * Whether a git account can register runners: github.com, a GitHub App or
 * a token, with its secret, as the API checks.
 *
 * @param {any} account - The account
 * @returns {boolean} Whether it can
 */
const runnerAccount = account =>
  account.host === 'github.com' &&
  account.hostType === 'github' &&
  (account.method === 'github-app' || account.method === 'token');

/**
 * The git accounts a pool may use, as select options.
 *
 * @returns {{ options: { value: string, label: string }[], loading: boolean }}
 * The options
 */
const useRunnerAccounts = () => {
  const git = useResource(signal => api.get('/git', { signal }), []);
  /** @type {any[]} */
  const accounts = git.data?.accounts ?? [];

  return {
    loading: git.loading,
    options: accounts.filter(runnerAccount).map(account => ({
      value: account.id,
      label: `${account.label} (${account.method === 'github-app' ? 'GitHub App' : 'token'})`,
    })),
  };
};

/**
 * A GitHub App's inputs: its id, its installation and its private key.
 *
 * @param {Pick<KindFieldsProps, 'setCredential' | 'errors'> & {
 * credential: Record<string, string> }} props - The inputs, their setter
 * and the server's errors
 * @returns {Markup} The inputs
 */
const AppInputs = ({ credential, setCredential, errors }) =>
  html`<div class="row">
      <${TextField}
        label="App id"
        inputmode="numeric"
        value=${credential.appId ?? ''}
        onInput=${setCredential('appId')}
        required=${true}
        error=${errors.appId}
      />
      <${TextField}
        label="Installation id"
        inputmode="numeric"
        value=${credential.installationId ?? ''}
        onInput=${setCredential('installationId')}
        error=${errors.installationId}
        hint="Looked up for the scope when empty."
      />
    </div>
    <${TextField}
      label="Private key"
      multiline=${true}
      mono=${true}
      value=${credential.appKey ?? ''}
      onInput=${setCredential('appKey')}
      required=${true}
      error=${errors.privateKey ?? errors.secret}
      hint="The App needs Self-hosted runners (organization) or Administration (repository): write. Stored encrypted, never shown again."
    />`;

/**
 * The inputs of the chosen source: an account, an App's id and key, or a
 * token. Secrets are write-only: nothing stored is shown. The server names
 * a refused credential's parts as its JSON does (`appId`, `privateKey`,
 * `installationId`, `token`), and a secret too long for any as `secret`.
 *
 * @param {KindFieldsProps & { accounts: { value: string, label: string }[] }}
 * props - The form, its setters and the usable accounts
 * @returns {Markup} The inputs
 */
export const SourceInputs = ({ draft, setCredential, errors, accounts }) => {
  const { credential } = draft;

  switch (credential.source) {
    case 'account':
      // Required with no value to choose while no account can register
      // runners, so the form cannot add a pool without a credential.
      return html`<${SelectField}
        label="Git account"
        value=${credential.account ?? ''}
        onChange=${setCredential('account')}
        options=${[
          { value: '', label: accounts.length ? 'Choose one' : 'None yet' },
          ...accounts,
        ]}
        error=${errors['options.account']}
        required=${true}
        hint=${
          accounts.length
            ? html`A github.com GitHub App or token account from
                <a href=${href('/integrations/git')}>Integrations → Git</a>.`
            : html`No git account can register runners yet: add a GitHub App or
                a token account for github.com under
                <a href=${href('/integrations/git')}>Integrations → Git</a>, or
                give the pool an App or token of its own.`
        }
      />`;
    case 'app':
      return html`<${AppInputs}
        credential=${credential}
        setCredential=${setCredential}
        errors=${errors}
      />`;
    case 'token':
      return html`<${TextField}
        label="Token"
        type="password"
        mono=${true}
        value=${credential.token ?? ''}
        onInput=${setCredential('token')}
        required=${true}
        error=${errors.token ?? errors.secret}
        hint="Fine-grained, with the same permission; a classic token also needs Accept a classic token. Stored encrypted, never shown again."
      />`;
    default:
      return null;
  }
};

/**
 * Where a GitHub pool's credential comes from, and its inputs.
 *
 * @param {KindFieldsProps} props - The form and its setters
 * @returns {Markup} The fields
 */
export const GithubCredentialFields = props => {
  const accounts = useRunnerAccounts();
  const sources = props.pool === null ? SOURCES : [KEEP, ...SOURCES];

  return html`<${Fieldset} legend="Credential">
    <${SelectField}
      label="Registers runners with"
      value=${props.draft.credential.source ?? 'account'}
      onChange=${props.setCredential('source')}
      options=${sources}
      hint=${
        props.pool === null
          ? undefined
          : html`Its card under CI on
              <a href=${href('/integrations')}>Integrations → All</a> tests the
              pool's credential and permissions.`
      }
    />
    <${SourceInputs} ...${props} accounts=${accounts.options} />
  <//>`;
};

/**
 * The credential inputs a form starts with: keep what a pool has, or pick
 * an account for a new one.
 *
 * @param {any} pool - The pool, or null for a new one
 * @returns {Record<string, string>} The inputs
 */
export const githubCredential = pool => ({
  source: pool === null ? 'account' : 'keep',
  account: pool?.options?.account ?? '',
});

/**
 * The `account` option the credential sets: the chosen account, none once
 * the pool holds its own credential, or nothing to keep it.
 *
 * @param {PoolDraft} draft - The form
 * @returns {{ account?: string | null }} The option
 */
export const accountOption = draft => {
  const { source, account } = draft.credential;

  if (source === 'account') {
    return { account: account || null };
  }

  return source === 'app' || source === 'token' ? { account: null } : {};
};

/**
 * The pool's own credential as the JSON the API stores, as the CLI's
 * `--app-id`/`--app-key` and `--github-token` build it; undefined for an
 * account or to keep the stored one.
 *
 * @param {PoolDraft} draft - The form
 * @returns {string | undefined} The secret
 */
export const githubSecret = draft => {
  const { source, appId, appKey, installationId, token } = draft.credential;

  if (source === 'token') {
    return JSON.stringify({ type: 'token', token: token?.trim() ?? '' });
  }

  if (source !== 'app') {
    return undefined;
  }

  const installation = installationId?.trim();

  return JSON.stringify({
    type: 'app',
    appId: Number(appId?.trim()),
    privateKey: appKey ?? '',
    ...(installation ? { installationId: Number(installation) } : {}),
  });
};
