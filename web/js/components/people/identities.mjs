import { api } from '../../lib/api.mjs';
import { platformLabel } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { identityName } from '../../lib/identities.mjs';
import { href } from '../../lib/router.mjs';
import { toast } from '../../lib/toast.mjs';
import { ActionButton } from '../buttons/action-button.mjs';
import { IconActionButton } from '../buttons/icon-action-button.mjs';
import { Icon } from '../icons.mjs';
import { Identity, PlatformIcon } from '../identity.mjs';
import { Badge } from '../ui/badge.mjs';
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
 * A link code for whichever account sends it.
 *
 * @param {{ onLink?: () => Promise<void> }} props - What makes the code
 * @returns {Markup | undefined} The button, when there is something to make one
 */
const AnotherAccount = ({ onLink }) =>
  onLink &&
  html`<div class="row control-row end">
    <${ActionButton} class="small" onClick=${onLink}
      ><${Icon} name="link" />Link code<//
    >
  </div>`;

/**
 * A platform with no account yet, and the link code that adds one.
 *
 * @param {{ platform: string, onLink: () => Promise<void> }} props - Channel and
 * what makes the code
 * @returns {Markup} Platform and action
 */
const MissingIdentity = ({ platform, onLink }) =>
  html`<li class="chip">
    <${PlatformIcon} platform=${platform} />${platformLabel(platform)}
    <${ActionButton}
      class="small"
      label=${`Link ${platformLabel(platform)}`}
      onClick=${onLink}
      ><${Icon} name="link" />Link<//
    >
  </li>`;

/**
 * @param {{platform:string,id:string,names:any,unproven?:boolean,unlink?:(platform:string,id:string)=>Promise<void>}} props - A linked account, whether no code came from it, and what unlinks it
 * @returns {Markup} Markup for the identity.
 */
const LinkedIdentity = ({ platform, id, names, unproven, unlink }) =>
  html`<li class="chip">
    <${Identity} platform=${platform} id=${id} names=${names} />
    ${unproven && html`<${Badge} tone="warn">Unproven<//>`}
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
 * @param {any} person - A person
 * @param {[string, string]} account - A platform and an id on it
 * @returns {boolean} Whether no link code came from it, so it cannot approve
 */
const unprovenOf = (person, [platform, id]) =>
  person.provenIdentities?.includes(`${platform}:${id}`) === false;

/**
 * What an unproven account cannot do, and the one step that proves it.
 *
 * @param {{ person: any, onProve?: () => Promise<void> }} props - Whose they
 * are, and what makes a link code where the viewer may
 * @returns {Markup | false} The note, when an account is unproven
 */
const Unproven = ({ person, onProve }) =>
  identitiesOf(person).some(account => unprovenOf(person, account)) &&
  html`<div class="row between">
    <p class="muted small">
      Unproven accounts cannot approve from chat.
      ${
        onProve
          ? html`To prove one, make a link code and send it from that account.`
          : html`Only ${person.name} can prove one, from their profile.`
      }
    </p>
    ${
      onProve &&
      html`<${ActionButton} class="small" onClick=${onProve}
        ><${Icon} name="link" />Prove an account<//
      >`
    }
  </div>`;

/**
 * Saved identities stay removable even after their channel is disconnected.
 * The dashboard chat uses the person's own account and has no separate link to
 * remove.
 *
 * @param
 * {{ person: any, platforms?: string[] | null, editable?: boolean, onLink?: () => Promise<void>, theirs?: boolean, onAnother?: () => Promise<void>, onProve?: () => Promise<void>, reload?: () => Promise<void> }}
 * props - The person, the chat channels, whether the viewer may unlink, what
 * makes a link code, whether only the person can make one, what makes one
 * beside the platforms, what proves an account, and the reload after a change.
 * The directory only lists what is linked
 * @returns {Markup} The chips, or a note when none is linked
 */
export const ProfileIdentities = ({
  person,
  platforms,
  editable,
  onLink,
  theirs,
  onAnother,
  onProve,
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
          unproven=${unprovenOf(person, [platform, id])}
          unlink=${editable && reload ? unlink : undefined}
        />`
    ),
    platforms?.includes('web') &&
      html`<li class="chip"><${Icon} name="chat" />Dashboard chat</li>`,
    ...(onLink ? unlinked(person, platforms) : []).map(
      platform =>
        html`<${MissingIdentity} platform=${platform} onLink=${onLink} />`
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
    ${channels && theirs && html`<p class="muted small">Only ${person.name} can link their chat accounts, from their profile.</p>`}
    <${Unproven} person=${person} onProve=${onProve} />
    <${AnotherAccount} onLink=${onAnother} />
  </div>`;
};

/** @param {any} person - A person
 * @param {string[]|null} [platforms] - Channels, when known
 * @returns {string[]} Those the person has no account on. The dashboard chat needs none */
const unlinked = (person, platforms) =>
  (platforms ?? []).filter(
    platform => platform !== 'web' && !person.identities[platform]?.length
  );
