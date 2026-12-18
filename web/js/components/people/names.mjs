import { useEffect } from 'preact/hooks';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { toast } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons.mjs';
import { Icon } from '../icons.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Asks the connected bots again for the names behind a person's chat
 * identities, then reloads.
 *
 * @param {any} person - The person
 * @param {() => Promise<void>} reload - Reloads the people
 * @returns {Promise<void>}
 */
const lookUpNames = async (person, reload) => {
  const { looked, learned } = await api.post('/people/identity-names', {
    person: person.id,
    force: true,
  });
  if (looked === 0) {
    toast('No connected chat channel can look these up.', 'info');
  } else {
    toast(learned ? 'Chat names updated.' : 'Chat names are up to date.', 'ok');
  }

  await reload();
};

/**
 * Looks up the chat names not looked up in the last day, and reloads when
 * any changed. A failure leaves the names as they were.
 *
 * @param {() => Promise<void>} reload - Reloads the people
 * @returns {Promise<void>}
 */
const lookUpStale = async reload => {
  try {
    const { learned } = await api.post('/people/identity-names', {});
    if (learned > 0) {
      await reload();
    }
  } catch {
    // A node that does not run messaging refuses; the names stay as they were.
  }
};

/**
 * Looks up, once the panel opens, the chat names not looked up in the last
 * day, and reloads when any changed. Only admins see identities; a node that
 * does not run messaging refuses, and the names simply stay as they were.
 *
 * @param {() => Promise<void>} reload - Reloads the people
 */
export const useNameLookup = reload => {
  useEffect(() => {
    if (!isAdmin()) {
      return;
    }

    void lookUpStale(reload);
  }, []);
};

/**
 * The button that looks a person's chat names up again, when they have a
 * chat identity.
 *
 * @param {{ person: any, reload: () => Promise<void> }} props - The person,
 * and what reloads the people
 * @returns {Markup} The button, or nothing
 */
export const LookUpNamesButton = ({ person, reload }) =>
  Object.values(person.identities ?? {}).some(ids => ids?.length > 0)
    ? html`<${ActionButton}
        class="small icon"
        label=${`Look up the chat names of ${person.name}`}
        onClick=${() => lookUpNames(person, reload)}
        ><${Icon} name="refresh"
      /><//>`
    : null;
