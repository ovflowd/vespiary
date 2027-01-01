import { useEffect, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { FieldRow } from '../../components/field-row.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Notice } from '../../components/notice.mjs';
import { reviewTerms } from '../../components/terms.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast, toastError } from '../../lib/toast.mjs';
import { CheckBadge } from '../git/shared.mjs';

/** @import { useDraftForm } from '../../lib/use-draft-form.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/** What the daemon calls a project's token for its GitHub Projects. */
const PROJECTS_TOKEN = 'GitHub Projects token';

/** Where the project's draft notes a token that is typed but not stored. */
const UNSTORED = 'projectToken';

const TEST_TONES = /** @type {Record<string, 'ok' | 'info' | 'danger'>} */ ({
  ok: 'ok',
  warn: 'info',
  fail: 'danger',
});

/**
 * @param {Record<string, unknown>} pending - A project draft's unfinished
 * inputs
 * @returns {boolean} Whether a typed token has not been stored
 */
export const hasUnstoredToken = pending =>
  Object.keys(pending).some(path => path.startsWith(`${UNSTORED}.`));

/**
 * The accounts a project can clone and push with: the shared ones and its own
 * token, but not the one it keeps for GitHub Projects.
 *
 * @param {any[]} accounts - The shared accounts
 * @param {any} row - The project, as GET /git/mappings resolves it
 * @returns {any[]} The accounts
 */
export const gitChoices = (accounts, row) => [
  ...accounts,
  ...(row?.projectAccounts ?? []).filter(
    (/** @type {any} */ account) => account.label !== PROJECTS_TOKEN
  ),
];

/**
 * @param {string} id - The project, as a path part
 * @param {object} body - The token and the accepted terms
 * @returns {Promise<any>} The account that holds it
 */
const saveGitToken = (id, body) =>
  api.put(`/git/mappings/${id}/tokens/git`, body);

/**
 * @param {string} id - The project, as a path part
 * @param {object} body - The token and the accepted terms
 * @returns {Promise<any>} The account that holds it
 */
const saveProjectsToken = (id, body) =>
  api.put(`/git/mappings/${id}/tokens/github-projects`, body);

/**
 * @param {string} id - The project, as a path part
 * @returns {Promise<any>} The check
 */
const testGitToken = id => api.post(`/git/mappings/${id}/tokens/git/test`);

/**
 * @param {string} id - The project, as a path part
 * @returns {Promise<any>} The check
 */
const testProjectsToken = id =>
  api.post(`/git/mappings/${id}/tokens/github-projects/test`);

/**
 * @param {string} id - The project, as a path part
 * @returns {Promise<any>} Once it is gone
 */
const removeGitToken = id => api.del(`/git/mappings/${id}/tokens/git`);

/**
 * @param {string} id - The project, as a path part
 * @returns {Promise<any>} Once it is gone
 */
const removeProjectsToken = id =>
  api.del(`/git/mappings/${id}/tokens/github-projects`);

const TOKENS = [
  {
    use: 'git',
    held: 'Project token',
    label: 'Token for this project only',
    testName: 'Test token for this project',
    removeName: 'Remove token for this project',
    save: saveGitToken,
    test: testGitToken,
    remove: removeGitToken,
  },
  {
    use: 'github-projects',
    held: PROJECTS_TOKEN,
    label: 'Token for GitHub Projects only',
    testName: 'Test token for GitHub Projects',
    removeName: 'Remove token for GitHub Projects',
    save: saveProjectsToken,
    test: testProjectsToken,
    remove: removeProjectsToken,
  },
];

/**
 * Stores a token after its host's terms, and says how its test went.
 *
 * @param {(typeof TOKENS)[number]} token - Which token
 * @param {string} id - The project, as a path part
 * @param {{ target: { kind: string }, secret: string }} entry - The host and
 * the token typed
 * @returns {Promise<void>}
 */
const storeToken = async (token, id, { target, secret }) => {
  const receipt = await reviewTerms(target.kind);
  const account = await token.save(id, { ...receipt, secret });
  const failed = account.lastCheck?.status === 'fail';
  toast(
    failed
      ? `Token saved, but its test failed: ${account.lastCheck.detail}`
      : 'Token saved.',
    failed ? 'danger' : 'ok'
  );
};

/**
 * What the project uses once a token of it is gone.
 *
 * @param {(typeof TOKENS)[number]} token - Which token
 * @param {{ row: any, held: any, accounts: any[] }} of - The project, the
 * token's account and the shared accounts
 * @returns {string} The sentence
 */
const afterRemoval = ({ use }, { row, held, accounts }) => {
  if (use === 'github-projects') {
    return row.projectsAccountId === held.id
      ? 'Its GitHub Projects are then read with the project’s Git account.'
      : 'Its GitHub Projects account does not change.';
  }
  if (row.accountId !== held.id) {
    return 'The project’s Git account does not change.';
  }
  const fallback = accounts.find(
    account => account.isDefault && account.host === held.host
  );

  return fallback
    ? `The project then uses the default account for ${held.host}, “${fallback.label}”.`
    : `There is no default account for ${held.host}, so the project then has no Git account.`;
};

/**
 * Removes a token after a confirmation.
 *
 * @param {(typeof TOKENS)[number]} token - Which token
 * @param {{ row: any, held: any, accounts: any[] }} of - The project, the
 * token's account and the shared accounts
 * @returns {Promise<void>}
 */
const removeToken = async (token, of) => {
  const ok = await confirmAction({
    title: `${token.removeName}?`,
    body: `This deletes the stored token of “${of.row.project}”. ${afterRemoval(token, of)}`,
    confirmLabel: 'Remove',
    danger: true,
  });
  if (ok) {
    await token.remove(encodeURIComponent(of.row.projectId));
    toast('Token removed.', 'ok');
  }
};

/**
 * A stored token: how its last test went, when it expires, and what can be
 * done with it without typing it again.
 *
 * @param {{ row: any, held: any, accounts: any[], token: (typeof TOKENS)[number], named: boolean }} props
 * - The project, the token's account, the shared accounts, which token and
 * whether no field above says which
 * @returns {Markup} The lines
 */
const StoredToken = ({ row, held, accounts, token, named }) => {
  const check = held.lastCheck;
  /** Asks the host about the token again. */
  const test = async () => {
    const result = await token.test(encodeURIComponent(row.projectId));
    toast(result.detail, TEST_TONES[result.status] ?? 'info');
  };

  return html`<div class="stack">
    <div class="small">
      <span
        >${named ? `${token.label}: stored` : 'Stored'} for ${held.host}.
      </span>
      <${CheckBadge} check=${check} />
      ${check && html`<span class="muted"> Tested <${Time} at=${check.at} />.</span>`}
      ${held.expiresAt && html`<span class="muted"> Expires <${Time} at=${held.expiresAt} />.</span>`}
    </div>
    ${check && check.status !== 'ok' && html`<div class="muted small">${check.detail}</div>`}
    <div class="row control-row">
      <${ActionButton} class="small" label=${token.testName} onClick=${test}
        >Test token<//
      >
      <${ActionButton}
        class="small"
        label=${token.removeName}
        opensDialog=${true}
        onClick=${() => removeToken(token, { row, held, accounts })}
        >Remove token<//
      >
    </div>
  </div>`;
};

/**
 * One token of a project: entered and saved by itself, never with the form
 * around it, and never kept in its draft.
 *
 * @param {{ row: any, accounts: any[], token: (typeof TOKENS)[number], form?: ReturnType<typeof useDraftForm> }} props
 * - The project, the shared accounts, which token and the form around it
 * @returns {Markup | null} The field and what is stored, or nothing where no
 * token can go and none is
 */
const TokenEntry = ({ row, accounts, token, form }) => {
  const [secret, setSecret] = useState('');
  const typed = Boolean(secret.trim());
  const entry = `${UNSTORED}.${token.use}`;
  // The form is told that something is typed, not what, so that saving it does
  // not drop the token unnoticed.
  useEffect(() => {
    if (!typed) {
      return undefined;
    }
    form?.setPending(entry, 'not stored', true);

    return () => form?.clearPending(entry);
  }, [typed, entry]);
  const target = row.tokenTargets[token.use];
  const held = row.projectAccounts.find(
    (/** @type {any} */ account) => account.label === token.held
  );
  if (!target && !held) {
    return null;
  }
  /** Stores the typed token, if there is one. */
  const save = async () => {
    if (typed) {
      const id = encodeURIComponent(row.projectId);
      await storeToken(token, id, { target, secret });
      setSecret('');
    }
  };
  /** @param {KeyboardEvent} event - Enter saves the token, not the form */
  const keyDown = async event => {
    if (event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    try {
      await save();
    } catch (error) {
      toastError(error);
    }
  };

  return html`<div class="stack">
    ${
      target &&
      html`<${FieldRow}>
        <${TextField}
          label=${token.label}
          type="password"
          autocomplete="new-password"
          value=${secret}
          onInput=${setSecret}
          onKeyDown=${keyDown}
          hint=${`${held ? 'One is stored; saving replaces it' : 'Sealed, and used by this project alone'}. For ${target.host}.`}
        />
        <${ActionButton} onClick=${save} disabled=${!typed}
          >${held ? 'Replace token' : 'Save token'}<//
        >
      <//>`
    }
    ${held && html`<${StoredToken} ...${{ row, held, accounts, token }} named=${!target} />`}
  </div>`;
};

/**
 * Which account the project's GitHub Projects are read with.
 *
 * @param {{ row: any, accounts: any[] }} props - The project and the shared
 * accounts
 * @returns {Markup} The field
 */
const ProjectsAccountField = ({ row, accounts }) => {
  const [picked, setPicked] = useState(/** @type {string | null} */ (null));
  useEffect(() => setPicked(null), [row.projectsAccountId]);
  const github = [...accounts, ...row.projectAccounts].filter(
    account => account.hostType === 'github' && account.method !== 'ssh'
  );
  /** @param {string} value - The account, '' for the project's */
  const choose = async value => {
    setPicked(value);
    try {
      await api.put(
        `/git/mappings/${encodeURIComponent(row.projectId)}/projects-account`,
        { account: value || null }
      );
      toast('GitHub Projects account saved.', 'ok');
    } catch (error) {
      setPicked(null);
      toastError(error);
    }
  };

  return html`<${SelectField}
    label="GitHub Projects account"
    value=${picked ?? row.projectsAccountId ?? ''}
    onChange=${choose}
    hint="Saved as soon as you pick it."
    options=${[
      { value: '', label: 'The project’s Git account' },
      ...github.map(account => ({ value: account.id, label: account.label })),
    ]}
  />`;
};

/**
 * A project's own tokens and its GitHub Projects account.
 *
 * @param {{ row: any, accounts: any[], form?: ReturnType<typeof useDraftForm> }} props
 * - The project, as GET /git/mappings resolves it, the shared accounts and the
 * form the section is in
 * @returns {Markup | null} The section, once the project is loaded
 */
export const ProjectTokens = ({ row, accounts, form }) => {
  if (!row?.tokenTargets) {
    return null;
  }

  return html`<${Disclosure} label="Project tokens and GitHub Projects">
    <div class="stack">
      <${ProjectsAccountField} row=${row} accounts=${accounts} />
      ${row.projectsNote && html`<${Notice} tone="warn"><p>${row.projectsNote}</p><//>`}
      ${TOKENS.map(token => html`<${TokenEntry} key=${token.use} ...${{ row, accounts, token, form }} />`)}
    </div>
  <//>`;
};
