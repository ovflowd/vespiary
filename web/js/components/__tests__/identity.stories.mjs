import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { loadPhoneNumbers } from '../../lib/identities.mjs';
import { Identity, PlatformIcon } from '../identity.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/** @type {Meta<typeof Identity>} */
export default {
  title: 'Foundations/Identity',
  component: Identity,
  subcomponents: { PlatformIcon },
  loaders: [loadPhoneNumbers],
  args: { platform: 'whatsapp', id: '4915112345678' },
  render: args =>
    html`<ul class="chips" aria-label="Chat identities">
      <li class="chip"><${Identity} ...${args} /></li>
    </ul>`,
};

/**
 * A WhatsApp number, stored as digits, formatted for dialling from abroad.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const PhoneNumber = {};

/**
 * A numeric user id, muted and said to be one.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const UserId = { args: { platform: 'telegram', id: '123456789' } };

/**
 * A username, after an `@`.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const Username = { args: { platform: 'discord', id: 'casey' } };

/**
 * Slack has no brand mark the dashboard may use, so it gets the chat icon.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const OwnIcon = { args: { platform: 'slack', id: 'U0123ABCD' } };

/**
 * Every platform's identity, as a person's card lists them.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const All = {
  render: () =>
    html`<ul class="chips" aria-label="Chat identities">
      ${[
        ['whatsapp', '5562996636283'],
        ['whatsapp', '556296636283'],
        ['telegram', '123456789'],
        ['telegram', 'casey'],
        ['discord', '80351110224678912'],
        ['slack', 'U0123ABCD'],
      ].map(
        ([platform, id]) =>
          html`<li class="chip">
            <${Identity} platform=${platform} id=${id} />
          </li>`
      )}
    </ul>`,
};

/**
 * The platform marks alone, as before a field's label.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const PlatformIcons = {
  render: () =>
    html`<ul class="stack">
      ${['whatsapp', 'telegram', 'discord', 'slack'].map(
        platform =>
          html`<li class="with-icon">
            <${PlatformIcon} platform=${platform} />${platform}
          </li>`
      )}
    </ul>`,
};

/**
 * Names the platform gave: the display name, then the `@username`, muted.
 * The id as stored is in a tooltip, and the copy button copies it.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const Named = {
  args: {
    platform: 'telegram',
    id: '123456789',
    names: { displayName: 'Ana Clara', username: 'anaclara' },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = canvas.getByRole('button', { name: /Ana Clara/ });
    await expect(name).toHaveTextContent('@anaclara');
    name.focus();
    const tip = /** @type {HTMLElement} */ (
      canvasElement.querySelector('[role="tooltip"]')
    );
    await waitFor(() => expect(tip).toBeVisible());
    await expect(tip).toHaveTextContent('ID 123456789');
    await userEvent.tab();
    await expect(document.activeElement).toBe(
      canvas.getByRole('button', { name: 'Copy Telegram ID 123456789' })
    );
  },
};

/**
 * A username alone, when the platform gave no display name.
 *
 * @type {StoryObj<typeof Identity>}
 */
export const NamedUsernameOnly = {
  args: {
    platform: 'discord',
    id: '80351110224678912',
    names: { displayName: null, username: 'casey' },
  },
};
