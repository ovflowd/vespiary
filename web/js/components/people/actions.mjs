import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayEverywhere, mayGrant } from '../../lib/rights.mjs';
import { refreshAuth } from '../../lib/session.mjs';
import { toast } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { confirmAction } from '../dialog.mjs';
import { Icon } from '../icons.mjs';
import { removalText } from './removal-text.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { CardActions } from '../people.mjs' */

/**
 * What the viewer may do with a person. A link code is an owner's. Anyone else
 * who manages every project changes roles, never of an owner or of a list from
 * before roles, and removes somebody whose every role they could take.
 *
 * @param {any} person - A person from GET /people
 * @returns {{ link: boolean, edit: boolean, remove: boolean }} What
 */
const mayWith = person => {
  if (isAdmin()) {
    return { link: true, edit: true, remove: true };
  }

  const groups = person.groups ?? [];
  const edit =
    mayEverywhere('manage') &&
    !person.roles.includes('owner') &&
    !groups.some((/** @type {any} */ item) => item.group === null);
  const remove =
    edit &&
    groups.every((/** @type {any} */ { group, permissions, projects }) =>
      (projects ?? [null]).every((/** @type {string | null} */ id) =>
        mayGrant({ id: group, permissions }, id === null ? null : { id })
      )
    );

  return { link: false, edit, remove };
};

/**
 * A person's buttons: link code, edit and remove, named as the person's so
 * they can't be taken for their passkeys' buttons below.
 *
 * @param
 * {{ person: any, passkeys: number, me: boolean, kept?: boolean, actions: CardActions }}
 * props - The person, how many passkeys they have when the viewer may know,
 * whether it is the signed-in person, whether they are the only owner and so must stay, and the
 * card's actions
 * @returns {Markup} The button row
 */
export const PersonActions = ({ person, passkeys, me, kept, actions }) => {
  const id = encodeURIComponent(person.id);
  /** Creates a one-time link code for this person. */
  const createCode = async () => {
    const created = await api.post(`/people/${id}/link-code`, {});
    actions.onLinkCode({
      person,
      code: created.code,
      expiresAt: created.expiresAt,
    });
  };
  /** Removes the person after a confirmation. */
  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${person.name}?`,
      body: removalText(passkeys, me),
      confirmLabel: 'Remove person',
      danger: true,
    });
    if (!ok) {
      return;
    }

    await api.del(`/people/${id}`);
    toast(`${person.name} removed.`, 'ok');

    if (me && passkeys > 0) {
      await refreshAuth();
    } else {
      await actions.reload();
    }
  };

  const { link, edit, remove: removes } = mayWith(person);

  return html`<div class="row control-row end">
    ${
      link &&
      html`<${ActionButton} class="small" onClick=${createCode}
        ><${Icon} name="link" />Link code<//
      >`
    }
    ${
      edit &&
      html`<button
        type="button"
        class="small"
        aria-label=${`Edit person ${person.name}`}
        onClick=${() => actions.onEdit(person)}
      >
        <${Icon} name="edit" />Edit
      </button>`
    }
    ${
      removes &&
      !kept &&
      html`<${ActionButton}
        class="small danger"
        onClick=${remove}
        label=${`Remove person ${person.name}`}
        ><${Icon} name="trash" />Remove<//
      >`
    }
  </div>`;
};
