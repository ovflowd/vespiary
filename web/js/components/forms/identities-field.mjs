import { PLATFORMS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import {
  identityDraft,
  identityName,
  identityPlaceholder,
} from '../../lib/identities.mjs';
import { href } from '../../lib/router.mjs';
import { ChipsField } from '../chips-field.mjs';
import { Fieldset } from '../fields/fieldset.mjs';
import { Identity, PlatformIcon } from '../identity.mjs';

/** @import { DraftForm } from '../draft-status.mjs' */
/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} IdentityPlatform
 * @property {string} id - Platform id
 * @property {string} label - Platform name
 * @property {boolean} configured - Whether a chat channel of it is set up
 */

/** Where the dashboard sets up a chat channel, outside the setup wizard. */
const CHAT_SETUP_PATH = '/integrations/chat';

/**
 * The platforms to ask for identities on: those with a chat channel, then
 * those without one where the person has an identity, saved or in the edit,
 * so that no id is ever hidden. Every platform while the channels are
 * unknown.
 *
 * @param {string[] | null} configured - Platforms with a channel, or null when
 * the channels could not be loaded
 * @param {Record<string, string[]>} saved - The person's saved identities
 * @param {Record<string, string[]>} draft - The identities as edited
 * @returns {IdentityPlatform[]} The platforms, in that order
 */
export const identityPlatforms = (configured, saved, draft) => {
  /**
   * @param {string} id - Platform id
   * @returns {boolean} Whether has channel.
   */
  const hasChannel = id => !configured || configured.includes(id);
  /**
   * @param {string} id - Platform id
   * @returns {boolean} Whether the check passes for platform id.
   */
  const held = id => Boolean(saved[id]?.length || draft[id]?.length);

  return [
    ...PLATFORMS.filter(platform => hasChannel(platform.id)).map(
      ({ id, label }) => ({ id, label, configured: true })
    ),
    ...PLATFORMS.filter(
      platform => !hasChannel(platform.id) && held(platform.id)
    ).map(({ id, label }) => ({ id, label, configured: false })),
  ];
};

/**
 * Why a platform without a channel still has a field, and what to do: remove
 * its ids, or set the channel up. Once they are all removed, what saving does.
 *
 * @param {string} label - Platform name
 * @param {string[]} values - Its ids as edited
 * @returns {string} The hint
 */
const noChannelHint = (label, values) =>
  values.length > 0
    ? `No ${label} channel is set up, so Vespiary can’t hear from or reach these ids. Remove them, or set up a ${label} channel.`
    : `Saving removes their ${label} ids. Cancel keeps them.`;

/**
 * How to fill in the field: a link code when a channel is set up, otherwise
 * where to set one up.
 *
 * @param {{ anyChannel: boolean, chatSetup: string }} props - Whether any
 * platform has a channel, and where to set one up
 * @returns {Markup} The paragraph
 */
const IdentitiesIntro = ({ anyChannel, chatSetup }) =>
  anyChannel
    ? html`<p class="muted small">
        Enter this person’s number or user ID on each platform. It’s easier to
        save, create a link code and have them send
        <code>/link CODE</code> in a private message to the bot.
      </p>`
    : html`<p class="muted small">
        No chat channel is set up yet.
        <a href=${href(chatSetup)}>Set up a chat channel</a>, then link their
        account here or with a link code.
      </p>`;

/**
 * The chat user ids of a person, on the platforms that have a chat channel,
 * and on any other where they already have one, marked as unreachable and
 * only removable.
 *
 * @param
 * {{ identities: Record<string, string[]>, saved: Record<string, string[]>, configured: string[] | null, chatSetup?: string, draftForm?: DraftForm, onChange: (identities: Record<string, string[]>) => void }}
 * props - Ids by platform as edited and as saved, the platforms with a
 * channel (null when unknown), where to set up a channel (Integrations → Chat
 * by default), and the change handler
 * @returns {Markup} The fieldset
 */
export const IdentitiesField = ({
  identities,
  saved,
  configured,
  chatSetup = CHAT_SETUP_PATH,
  draftForm,
  onChange,
}) => {
  const platforms = identityPlatforms(configured, saved, identities);

  return html`<${Fieldset} legend="Chat identities">
    <${IdentitiesIntro}
      anyChannel=${platforms.some(platform => platform.configured)}
      chatSetup=${chatSetup}
    />
    ${platforms.map(({ id, label, configured: hasChannel }) => {
      const values = identities[id] ?? [];

      return html`<${ChipsField}
        key=${id}
        draftEntry=${draftForm ? { form: draftForm, path: `identities.${id}` } : null}
        label=${hasChannel ? label : `${label} (no channel)`}
        values=${values}
        onChange=${(/** @type {string[]} */ next) => onChange({ ...identities, [id]: next })}
        placeholder=${identityPlaceholder(id)}
        canAdd=${hasChannel}
        hint=${hasChannel ? undefined : noChannelHint(label, values)}
        icon=${html`<${PlatformIcon} platform=${id} />`}
        display=${(/** @type {string} */ value) => html`<${Identity} platform=${id} id=${value} />`}
        name=${(/** @type {string} */ value) => identityName(id, value)}
        parse=${(/** @type {string} */ draft) => identityDraft(id, draft)}
      />`;
    })}
  <//>`;
};
