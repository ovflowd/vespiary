import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { toast } from '../../lib/toast.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { confirmAction } from '../dialog.mjs';
import { Icon } from '../icons.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ id: string, host: string, login: string | null }} PersonAccount */

/**
 * Removes an account somebody else connected or linked, after a confirmation.
 *
 * @param {{ title: string, body: string, done: string,
 * remove: () => Promise<unknown> }} removal - What to say before and after,
 * and what removes it
 * @param {() => Promise<void>} reload - Reads them again
 * @returns {Promise<void>}
 */
const removeAccount = async ({ title, body, done, remove }, reload) => {
  const ok = await confirmAction({
    title,
    body,
    confirmLabel: 'Remove',
    danger: true,
  });

  if (ok) {
    await remove();
    toast(done, 'ok');
    await reload();
  }
};

/**
 * Accounts on Git hosts, each with its host, the login there and a way to
 * remove it. Nothing without any.
 *
 * @param {{ title: string, of?: string, accounts: PersonAccount[],
 * removeLabel: (account: PersonAccount) => string,
 * onRemove: (account: PersonAccount) => Promise<void> }} props - The heading,
 * whose they are if not the reader's, the accounts and their removal
 * @returns {Markup} The section
 */
export const GitAccountList = ({
  title,
  of,
  accounts,
  removeLabel,
  onRemove,
}) => {
  const titleId = usePrefixedId('git');

  if (accounts.length === 0) {
    return null;
  }

  return html`<section class="access" aria-labelledby=${titleId}>
    <h4 class="access-title" id=${titleId}>
      ${title}${of ? html`<span class="sr-only"> of ${of}</span>` : null}
    </h4>
    <ul class="access-list">
      ${accounts.map(
        account =>
          html`<li key=${account.id} class="access-item">
            <${Icon} name="git" />
            <span class="access-name">
              <span>${account.login ?? account.host}</span>
              ${account.login ? html`<span class="muted small">${account.host}</span>` : null}
            </span>
            <span class="row-actions control-row" data-size="small">
              <${ActionButton}
                class="small icon danger"
                label=${removeLabel(account)}
                onClick=${() => onRemove(account)}
                ><${Icon} name="trash"
              /><//>
            </span>
          </li>`
      )}
    </ul>
  </section>`;
};

/**
 * The Git accounts a person connected for themselves, as an owner sees them.
 * Nothing without any.
 *
 * @param {{ person: any }} props - The person
 * @returns {Markup} The section
 */
export const PersonGit = ({ person }) => {
  const { data, reload } = useResource(
    signal => api.get(`/people/${encodeURIComponent(person.id)}`, { signal }),
    [person.id],
    { events: ['git.updated'] }
  );
  const personId = encodeURIComponent(person.id);

  return html`<${GitAccountList}
    title="Git accounts"
    of=${person.name}
    accounts=${data?.git ?? []}
    removeLabel=${(/** @type {PersonAccount} */ { host }) => `Remove the ${host} account of ${person.name}`}
    onRemove=${(/** @type {PersonAccount} */ { id, host }) =>
      removeAccount(
        {
          /** @returns {Promise<unknown>} Once it is gone */
          remove: () =>
            api.del(`/people/${personId}/git/${encodeURIComponent(id)}`),
          title: `Remove the ${host} account of ${person.name}?`,
          body: `Vespiary deletes its credential. Only ${person.name} can connect it again.`,
          done: 'Git account removed.',
        },
        reload
      )}
  />`;
};

/**
 * The accounts somebody else linked, on their card for an owner. Nothing
 * without any.
 *
 * @param {{ person: any, reload: () => Promise<void> }} props - The person, as
 * the list of people has them, and what reads it again
 * @returns {Markup} The section
 */
export const PersonLinks = ({ person, reload }) => {
  const personId = encodeURIComponent(person.id);

  return html`<${GitAccountList}
    title="Linked Git accounts"
    of=${person.name}
    accounts=${person.links ?? []}
    removeLabel=${(/** @type {PersonAccount} */ { host }) => `Remove the linked ${host} account of ${person.name}`}
    onRemove=${(/** @type {PersonAccount} */ { id, host }) =>
      removeAccount(
        {
          /** @returns {Promise<unknown>} Once it is gone */
          remove: () =>
            api.del(`/people/${personId}/git-links/${encodeURIComponent(id)}`),
          title: `Remove the linked ${host} account of ${person.name}?`,
          body: `What ${host} shows under it no longer counts as theirs. Only ${person.name} can link it again.`,
          done: 'Linked account removed.',
        },
        reload
      )}
  />`;
};
