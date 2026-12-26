import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { identityName } from '../../lib/identities.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { IconActionButton } from '../buttons/icon-action-button.mjs';
import { Icon } from '../icons.mjs';
import { Identity, PlatformIcon } from '../identity.mjs';
import { LookUpNamesButton } from './names.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Every chat identity of a person, as `[platform, id]` pairs.
 *
 * @param {any} person - A person from GET /people
 * @returns {[string, string][]} Platform and user id of each identity
 */
export const identitiesOf = person =>
  Object.entries(
    /** @type {Record<string, string[]>} */ (person.identities)
  ).flatMap(([platform, ids]) =>
    ids.map(id => /** @type {[string, string]} */ ([platform, id]))
  );

/**
 * Opens the person editor for an unlinked chat account.
 *
 * @param {{ platform: string, onEdit: () => void }} props - Channel and edit action
 * @returns {Markup} Platform and action
 */
const MissingIdentity = ({ platform, onEdit }) =>
  html`<li class="chip">
    <${PlatformIcon} platform=${platform} />${platformLabel(platform)}
    <button
      type="button"
      class="small"
      aria-label=${`Link ${platformLabel(platform)}`}
      onClick=${onEdit}
    >
      Link
    </button>
  </li>`;

/**
 * @param {{platform:string,id:string,names:any,unlink?:(platform:string,id:string)=>Promise<void>}} props - A linked account and what unlinks it
 * @returns {Markup} Markup for the identity.
 */
const LinkedIdentity = ({ platform, id, names, unlink }) =>
  html`<li class="chip">
    <${Identity} platform=${platform} id=${id} names=${names} />
    ${
      unlink &&
      html`<${IconActionButton}
        icon="close"
        label=${`Unlink ${identityName(platform, id)}`}
        onClick=${() => unlink(platform, id)}
      />`
    }
  </li>`;

/**
 * Saved identities stay removable even after their channel is disconnected.
 * The dashboard chat uses the person's own account and has no separate link to
 * remove.
 *
 * @param
 * {{ person: any, platforms?: string[] | null, editable?: boolean, onEdit?: () => void, reload?: () => Promise<void> }}
 * props - The person, the chat channels and identity actions, none on a
 * read-only profile. The directory only lists what is linked
 * @returns {Markup} The chips, or a note when none is linked
 */
export const ProfileIdentities = ({
  person,
  platforms,
  editable,
  onEdit,
  reload,
}) => {
  /**
   * Removes one chat identity.
   *
   * @param {string} platform - Platform id
   * @param {string} platformId - User id on that platform
   * @returns {Promise<void>}
   */
  const unlink = async (platform, platformId) => {
    await api.del(
      `/people/${encodeURIComponent(person.id)}/identities/${encodeURIComponent(platform)}/${encodeURIComponent(platformId)}`
    );
    toast(`Unlinked ${identityName(platform, platformId)}.`, 'ok');
    await reload?.();
  };

  const chips = [
    ...identitiesOf(person).map(
      ([platform, id]) =>
        html`<${LinkedIdentity}
          platform=${platform}
          id=${id}
          names=${person.identityNames?.[`${platform}:${id}`]}
          unlink=${editable && reload ? unlink : undefined}
        />`
    ),
    platforms?.includes('web') &&
      html`<li class="chip"><${Icon} name="chat" />Dashboard chat</li>`,
    ...(editable && onEdit ? unlinked(person, platforms) : []).map(
      platform =>
        html`<${MissingIdentity} platform=${platform} onEdit=${onEdit} />`
    ),
  ].filter(Boolean);
  const channels = platforms?.length !== 0;

  return html`<div class="person-chat">
    <div class="row between">
      <h4 class="access-title">Chat accounts</h4>
      ${channels && editable && reload && html`<${LookUpNamesButton} person=${person} reload=${reload} />`}
    </div>
    ${!channels && html`<p class="muted small">No chat channel is connected.${editable && html` <a href=${href('/integrations/chat')}>Connect a channel</a>`}</p>`}
    ${channels && !chips.length && html`<p class="muted small">No chat account linked yet.</p>`}
    ${
      chips.length > 0 &&
      html`<ul class="chips" aria-label=${`Chat accounts of ${person.name}`}>
        ${chips}
      </ul>`
    }
  </div>`;
};

/** @param {any} person - A person
 * @param {string[]|null} [platforms] - Channels, when known
 * @returns {string[]} Those the person has no account on. The dashboard chat needs none */
const unlinked = (person, platforms) =>
  (platforms ?? []).filter(
    platform => platform !== 'web' && !person.identities[platform]?.length
  );
