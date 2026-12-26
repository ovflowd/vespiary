import { expect, userEvent, within } from 'storybook/test';

import { THEME_KEY } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { setTheme, theme } from '../../lib/theme.mjs';
import { ProfilePage } from '../../pages/profile.mjs';

/** @import { StoryObj } from '@storybook/preact-vite' */

const person = {
  id: 'person_story',
  name: 'Claudio',
  roles: ['owner'],
  identities: {},
  permissions: { actions: [], projects: [] },
};

export default {
  title: 'Pages/Profile',
  component: ProfilePage,
};

/** @type {StoryObj<typeof ProfilePage>} */
export const General = {
  render: () => html`<${ProfilePage} />`,
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async input => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/people')) {
        return Response.json({ people: [person] });
      }
      return Response.json({ channels: [], passkeys: [], invites: [] });
    };
    return () => {
      globalThis.fetch = fetch;
    };
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const browser = await canvas.findByRole('heading', {
      name: 'This browser',
    });
    const card = browser.closest('.card');
    await expect(card).toHaveTextContent(person.name);
    await expect(
      canvas.queryByRole('heading', { name: 'Appearance' })
    ).toBeNull();
    await expect(
      canvas.queryByRole('navigation', { name: /pagination/i })
    ).toBeNull();
    const choices = within(canvas.getByRole('group', { name: 'Theme' }));
    const previous = theme.value;
    const root = document.documentElement;
    const attribute = root.getAttribute('data-theme');
    try {
      for (const choice of ['Light', 'Dark', 'System']) {
        const button = choices.getByRole('button', { name: choice });
        await userEvent.click(button);
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(localStorage.getItem(THEME_KEY)).toBe(
          choice === 'System' ? null : choice.toLowerCase()
        );
      }
    } finally {
      setTheme(previous);
      if (attribute === null) {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', attribute);
      }
    }
  },
};
