import { expect, userEvent, waitFor, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { SettingsPage } from '../../pages/settings.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A group with a single text setting.
 *
 * @param {string} name - The field key
 * @returns The group schema
 */
const group = name => ({
  type: 'object',
  properties: { [name]: { type: 'string' } },
});

const messaging = {
  type: 'object',
  properties: {
    channels: { type: 'array' },
    progress: group('level'),
    voice: group('transcriber'),
  },
};

/** @type {Meta<typeof SettingsPage>} */
export default {
  title: 'Pages/Settings',
  component: SettingsPage,
  beforeEach: () => {
    const real = globalThis.fetch;
    const previous = window.location.href;
    const route = location.value;
    navigate('/settings/messaging/progress', { replace: true });
    globalThis.fetch = async input => {
      const url = new URL(String(input), window.location.href);
      if (url.pathname.endsWith('/settings/schema')) {
        return Response.json({ sections: { messaging } });
      }
      if (url.pathname.endsWith('/settings/messaging')) {
        return Response.json({
          value: {
            channels: [],
            web: { enabled: true },
            progress: { level: 'normal' },
            voice: { transcriber: 'none' },
          },
          updatedBy: 'Robin',
          updatedAt: Date.now() - 3_600_000,
        });
      }
      return real(input);
    };

    return () => {
      globalThis.fetch = real;
      window.history.replaceState(null, '', previous);
      location.value = route;
    };
  },
  render: () =>
    html`<${SettingsPage}
      section="messaging"
      tab=${location.value.path.split('/')[3]}
    />`,
};

/** @type {StoryObj<typeof SettingsPage>} */
export const GroupSearch = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const progress = await canvas.findByRole('tab', { name: 'Progress' });
    await expect(progress).toHaveAttribute('aria-selected', 'true');
    await expect(canvas.getByText(/Changed by Robin/)).toBeVisible();
    await userEvent.type(canvas.getByRole('searchbox'), 'transcriber');
    await waitFor(() =>
      expect(location.value.path).toBe('/settings/messaging/voice')
    );
    await expect(canvas.getByDisplayValue('none')).toBeVisible();
    await userEvent.click(canvas.getByRole('button', { name: 'CLI commands' }));
    await expect(
      canvas.getByText('vespiary config get messaging.voice')
    ).toBeVisible();
    await expect(
      canvas.getByText('vespiary config set messaging.voice.<key> <value>')
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const General = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const general = await canvas.findByRole('tab', { name: 'General' });
    await userEvent.click(general);
    await expect(
      canvas.getByText(
        /Notifications reach 1 chat channel, including the dashboard chat/
      )
    ).toBeVisible();
    await expect(location.value.path).toBe('/settings/messaging/general');
    await expect(
      canvas.getByRole('link', { name: /Integrations/ })
    ).toHaveAttribute('href', '#/integrations/chat');
    await userEvent.click(canvas.getByRole('button', { name: 'CLI commands' }));
    await expect(
      canvas.getByText('vespiary config get messaging')
    ).toBeVisible();
  },
};
