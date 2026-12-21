import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { identityName } from '../../lib/identities.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons.mjs';
import { Icon } from '../icons.mjs';
import { Identity, PlatformIcon } from '../identity.mjs';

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
      aria-label=${`Add identity for ${platformLabel(platform)}`}
      onClick=${onEdit}
    >
      Add identity
    </button>
  </li>`;

/**
 * Saved identities stay removable even after their channel is disconnected.
 * Web chat uses the dashboard account and has no separate link to remove.
 *
 * @param
 * {{ person: any, platforms?: string[] | null, onEdit?: () => void, reload?: () => Promise<void> }}
 * props - The person, profile channels and identity actions, none on a
 * read-only profile
 * @returns {Markup} The chips, or a note when none is linked
 */
export const ProfileIdentities = ({ person, platforms, onEdit, reload }) => {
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

  const identities = identitiesOf(person);
  const missing =
    platforms?.filter(
      platform => platform !== 'web' && !person.identities[platform]?.length
    ) ?? [];
  if (!platforms && identities.length === 0) {
    return html`<p class="muted small">No chat identity linked yet.</p>`;
  }

  return html`${platforms ? html`<h4>Chat identities</h4>` : null}
  ${platforms?.length === 0 ? html`<p class="muted small"><span>No chat channel connected</span> <a href=${href('/integrations/chat')}>Connect a channel</a></p>` : null}
  ${
    identities.length || platforms?.length
      ? html`<ul
          class="chips"
          aria-label=${`Chat identities of ${person.name}`}
        >
          ${identities.map(
            ([platform, platformId]) =>
              html`<li class="chip">
                ${platforms ? platformLabel(platform) : null}
                <${Identity}
                  platform=${platform}
                  id=${platformId}
                  names=${person.identityNames?.[`${platform}:${platformId}`]}
                />
                ${
                  reload &&
                  html`<${ActionButton}
                    label=${`Unlink ${identityName(platform, platformId)}`}
                    onClick=${() => unlink(platform, platformId)}
                    ><${Icon} name="close"
                  /><//>`
                }
              </li>`
          )}
          ${platforms?.includes('web') ? html`<li class="chip"><${Icon} name="chat" />Web chat · ${person.name}</li>` : null}
          ${onEdit ? missing.map(platform => html`<${MissingIdentity} platform=${platform} onEdit=${onEdit} />`) : null}
        </ul>`
      : null
  }`;
};
