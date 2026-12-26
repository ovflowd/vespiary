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
 * Removes an account of somebody else after a confirmation.
 *
 * @param {any} person - Whose
 * @param {PersonAccount} account - The account
 * @param {() => Promise<void>} reload - Reads them again
 * @returns {Promise<void>}
 */
const removeAccount = async (person, { id, host }, reload) => {
  const ok = await confirmAction({
    title: `Remove the ${host} account of ${person.name}?`,
    body: `Vespiary deletes its credential. Only ${person.name} can connect it again.`,
    confirmLabel: 'Remove',
    danger: true,
  });

  if (ok) {
    await api.del(
      `/people/${encodeURIComponent(person.id)}/git/${encodeURIComponent(id)}`
    );
    toast('Git account removed.', 'ok');
    await reload();
  }
};

/**
 * The Git accounts a person connected for themselves, as an owner sees them:
 * the host, the login there and a way to remove one. Nothing without any.
 *
 * @param {{ person: any }} props - The person
 * @returns {Markup} The section
 */
export const PersonGit = ({ person }) => {
  const titleId = usePrefixedId('git');
  const { data, reload } = useResource(
    signal => api.get(`/people/${encodeURIComponent(person.id)}`, { signal }),
    [person.id],
    { events: ['git.updated'] }
  );
  /** @type {PersonAccount[]} */
  const accounts = data?.git ?? [];

  if (accounts.length === 0) {
    return null;
  }

  return html`<section class="access" aria-labelledby=${titleId}>
    <h4 class="access-title" id=${titleId}>
      Git accounts<span class="sr-only"> of ${person.name}</span>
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
                label=${`Remove the ${account.host} account of ${person.name}`}
                onClick=${() => removeAccount(person, account, reload)}
                ><${Icon} name="trash"
              /><//>
            </span>
          </li>`
      )}
    </ul>
  </section>`;
};
