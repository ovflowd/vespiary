import { useState } from 'preact/hooks';

import { html } from '../../lib/html.mjs';
import { loadPhoneNumbers } from '../../lib/identities.mjs';
import { IdentitiesField } from '../forms/identities-field.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * An identities field that keeps its edits.
 *
 * @param {any} props - The field's props; `identities` is the start
 * @returns {any} The field
 */
const Controlled = props => {
  const [identities, setIdentities] = useState(props.identities);

  return html`<form>
    <${IdentitiesField}
      ...${props}
      identities=${identities}
      onChange=${setIdentities}
    />
  </form>`;
};

/** @type {Meta<typeof IdentitiesField>} */
export default {
  title: 'Forms/IdentitiesField',
  component: IdentitiesField,
  loaders: [loadPhoneNumbers],
  args: {
    identities: {
      whatsapp: ['4915112345678'],
      telegram: ['123456789', 'casey'],
    },
    saved: {},
    configured: ['whatsapp', 'telegram', 'discord', 'slack'],
    onChange: () => {},
  },
  render: args => html`<${Controlled} ...${args} />`,
};

/**
 * Numbers formatted, usernames after an `@`, ids muted, each platform's mark
 * before its name and in its chips.
 *
 * @type {StoryObj<typeof IdentitiesField>}
 */
export const WithIdentities = {};

/**
 * Nothing linked yet: each input shows an example.
 *
 * @type {StoryObj<typeof IdentitiesField>}
 */
export const Empty = { args: { identities: {} } };

/**
 * A saved Discord id with no Discord channel: it can only be removed.
 *
 * @type {StoryObj<typeof IdentitiesField>}
 */
export const NoChannel = {
  args: {
    configured: ['whatsapp'],
    identities: { discord: ['80351110224678912'] },
    saved: { discord: ['80351110224678912'] },
  },
};
