import { AccessGrid } from '../../components/access-grid.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */
/** @import { TokenSwitches } from '../../lib/token-types.d.ts' */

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

/**
 * What each permission of a token without switches lets a program do, in the
 * order the list says it.
 */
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
 * The switches there are, and which of them the person at the dashboard can
 * turn on, following their roles.
 *
 * @returns {Resource<TokenSwitches>} The resource
 */
export const useSwitches = () =>
  useResource(signal => api.get('/tokens/access', { signal }), [], {
    events: ['changed.person', 'changed.group'],
  });

/**
 * The switches of a token under their heading, once they are loaded.
 *
 * @param {{ switches: Resource<TokenSwitches>, offered: string[], value: string[], owner: boolean, onChange: (value: string[]) => void }}
 * props - The loaded catalogue, and what `AccessGrid` takes
 * @returns {Markup} The fieldset
 */
export const SwitchesField = ({ switches, ...grid }) =>
  html`<${Fieldset} legend="It may">
    <${ErrorNotice} error=${switches.error} retry=${switches.reload} />
    ${
      switches.data
        ? html`<${AccessGrid} rows=${switches.data.rows} ...${grid} />`
        : !switches.error && html`<${SkeletonText} count=${6} />`
    }
  <//>`;
