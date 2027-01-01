import { CheckField } from '../../components/fields/check-field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { TOKEN_HINTS, TOKEN_PERMISSIONS } from '../../lib/constants.mjs';
import { sentenceCase } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, may } from '../../lib/rights.mjs';

/** @import { Markup, Right } from '../../types.d.ts' */

const SECONDS_PER_DAY = 86400;

/** How long a new token may live, in days. */
export const LIFETIMES = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: 'A year' },
  { value: 'never', label: 'Never' },
];

/**
 * What the API is sent for a lifetime.
 *
 * @param {string} days - One of `LIFETIMES`
 * @returns {number | null} The seconds, or null for never
 */
export const ttlSecOf = days =>
  days === 'never' ? null : Number(days) * SECONDS_PER_DAY;

/** What each permission lets a program do, in the order the form shows. */
export const PERMISSION_TEXT = /** @type {Record<string, string>} */ ({
  ask: 'talk to the orchestrator',
  request: 'ask for work',
  queue: 'run the queue',
  approve: 'decide approvals',
  steer: 'answer jobs',
  operate: 'run machines and queues',
  manage: 'manage projects and people',
  own: 'choose admins and delete projects',
  owner: 'everything an owner can do',
});

/**
 * What a new token may be offered: what its person may, and for an owner
 * everything. Talking to the orchestrator is left out, as no program can do
 * that with a token yet.
 *
 * @returns {string[]} The permissions
 */
export const offeredToNew = () =>
  TOKEN_PERMISSIONS.filter(name =>
    name === 'owner'
      ? isAdmin()
      : name !== 'ask' && may(/** @type {Right} */ (name))
  );

/**
 * What a token reads. Without everything an owner can do, it does not open
 * what only owners do.
 *
 * @param {string[]} permissions - The permissions ticked
 * @param {string[]} offered - Those there are to tick
 * @returns {string} The sentence
 */
const readsText = (permissions, offered) => {
  const what =
    isAdmin() && !permissions.includes('owner')
      ? "what everybody on the dashboard can read, not the owners' pages"
      : 'what you can read, but not your private notes';

  if (offered.length === 0) {
    return `It only reads ${what}.`;
  }

  return permissions.length > 0
    ? `It also reads ${what}.`
    : `With nothing ticked, it only reads ${what}.`;
};

/**
 * Ticks for what a token may do; everything an owner can do ticks them all.
 *
 * @param {{ offered: string[], value: string[], onChange: (permissions: string[]) => void }} props
 * - The permissions there are, those ticked, and what to do with a change
 * @returns {Markup} The fieldset
 */
export const AllowsField = ({ offered, value, onChange }) => {
  const full = value.includes('owner');

  return html`<${Fieldset} legend="It may">
    ${offered.map(
      name =>
        html`<${CheckField}
          key=${name}
          label=${sentenceCase(PERMISSION_TEXT[name] ?? name)}
          checked=${full || value.includes(name)}
          disabled=${full && name !== 'owner'}
          onChange=${(/** @type {boolean} */ on) => onChange(on ? [...value, name] : value.filter(item => item !== name))}
          hint=${TOKEN_HINTS[name]}
        />`
    )}
    <p class="muted small">
      ${readsText(value, offered)} MCP clients follow this list and your current
      project permissions. They can never approve anything.
    </p>
  <//>`;
};
