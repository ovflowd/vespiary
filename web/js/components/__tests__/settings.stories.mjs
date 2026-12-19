import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { z } from 'zod';

import { providersSchema } from '../../../../src/config/sections/agents.mjs';
import { messagingSchema } from '../../../../src/config/sections/messaging.mjs';
import { runnersSchema } from '../../../../src/config/sections/runners.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { SettingsPage } from '../../pages/settings.mjs';
import { activityLimit } from '../../pages/settings/dashboard.mjs';
import { ProviderListSetting } from '../model-picker.mjs';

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
    prefix: { type: 'string' },
    web: group('title'),
    progress: group('level'),
    voice: group('transcriber'),
  },
};

const schemas = {
  messaging: messagingSchema,
  providers: providersSchema,
  runners: runnersSchema,
};

const save = fn();

/** @type {Meta<typeof SettingsPage>} */
export default {
  title: 'Pages/Settings',
  component: SettingsPage,
  beforeEach: ({ args }) => {
    const section = args.section ?? 'messaging';
    const schema = schemas[/** @type {keyof typeof schemas} */ (args.section)];
    const real = globalThis.fetch;
    const previous = window.location.href;
    const route = location.value;
    navigate(`/settings/${section}/${args.tab ?? 'progress'}`, {
      replace: true,
    });
    save.mockClear();
    const value = schema
      ? schema.parse(undefined)
      : {
          channels: [],
          prefix: 'chat',
          web: { title: 'Inbox', enabled: true },
          progress: { level: 'normal' },
          voice: { transcriber: 'none' },
        };
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input), window.location.href);
      if (url.pathname.endsWith('/settings/schema')) {
        const form = schema
          ? z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' })
          : messaging;
        return Response.json({ sections: { [section]: form } });
      }
      if (url.pathname.endsWith('/nodes')) {
        return Response.json({ nodes: [] });
      }
      if (url.pathname.endsWith(`/settings/${section}`)) {
        if (init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body));
          save(patch);
          Object.assign(value, patch);
        }
        return Response.json({
          value,
          version: 1,
          updatedBy: 'Robin',
          updatedAt: Date.now() - 3_600_000,
        });
      }
      return real(input, init);
    };

    return () => {
      globalThis.fetch = real;
      window.history.replaceState(null, '', previous);
      location.value = route;
    };
  },
  render: () =>
    html`<${SettingsPage}
      section=${location.value.path.split('/')[2]}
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

/** @type {StoryObj<typeof SettingsPage>} */
export const SectionAndTabSearch = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = await canvas.findByRole('searchbox');
    for (const tab of ['web', 'voice']) {
      await userEvent.clear(search);
      await userEvent.type(search, `messaging ${tab}`);
      await waitFor(() =>
        expect(location.value.path).toBe(`/settings/messaging/${tab}`)
      );
      await expect(location.value.query.get('q')).toBe(`messaging ${tab}`);
    }
    await userEvent.clear(search);
    await waitFor(() =>
      expect(location.value.path).toBe('/settings/messaging/progress')
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const SaveAcrossTabs = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const level = await canvas.findByDisplayValue('normal');
    await userEvent.clear(level);
    await userEvent.type(level, 'quiet');
    await userEvent.click(canvas.getByRole('tab', { name: 'Voice' }));
    const transcriber = await canvas.findByDisplayValue('none');
    await userEvent.clear(transcriber);
    await userEvent.type(transcriber, 'local');
    await userEvent.click(canvas.getByRole('tab', { name: 'General' }));
    const prefix = await canvas.findByDisplayValue('chat');
    await userEvent.type(prefix, '-bot');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Save Messaging' })
    );
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        prefix: 'chat-bot',
        web: { title: 'Inbox', enabled: true },
        progress: { level: 'quiet' },
        voice: { transcriber: 'local' },
      })
    );
  },
};

/**
 * Check every prefix so a temporary tab switch cannot go unnoticed.
 *
 * @param {keyof typeof schemas} section - The section to type
 * @param {string} tab - The initial deep link
 * @returns {StoryObj<typeof SettingsPage>} The search interaction
 */
const sectionSearch = (section, tab) => ({
  args: { section, tab },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const search = await canvas.findByRole('searchbox');
    const selected = await canvas.findByRole('tab', { selected: true });
    await expect(selected.id).toBe(`tab-${section}-${tab}`);
    for (const letter of section) {
      await userEvent.type(search, letter);
      await new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      await expect(location.value.path).toBe(`/settings/${section}/${tab}`);
      await expect(selected).toHaveAttribute('aria-selected', 'true');
    }
    await expect(location.value.query.get('q')).toBe(section);
  },
});

export const MessagingSearch = sectionSearch('messaging', 'progress');
export const ProvidersSearch = sectionSearch('providers', 'grok');
/** @type {StoryObj<typeof SettingsPage>} */
export const GrokCommands = {
  args: { section: 'providers', tab: 'grok' },
  play: async ({ canvas }) => {
    const input = await canvas.findByLabelText('Allowed commands');
    await userEvent.type(input, 'Bash(cargo test){Enter}');
    await userEvent.click(canvas.getByRole('button', { name: 'Save Agents' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          grok: expect.objectContaining({ allowRules: ['Bash(cargo test)'] }),
        })
      )
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const ManageGrok = {
  args: { section: 'providers', tab: 'grok' },
  render: () =>
    html`<${ProviderListSetting} provider="grok" setting="allowRules" />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Allowed commands' })
    );
    const dialog = await within(document.body).findByRole('dialog');
    const form = within(dialog);
    await userEvent.type(
      form.getByLabelText('Allowed commands'),
      'Bash(make check){Enter}'
    );
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        grok: { allowRules: ['Bash(make check)'] },
      })
    );
  },
};

export const RunnersSearch = sectionSearch('runners', 'approval');

/** @type {StoryObj<typeof SettingsPage>} */
export const Dashboard = {
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: 'Dashboard' });
    await expect(link).toHaveAttribute('href', '#/settings/dashboard');
    navigate('/settings/dashboard', { replace: true });
    const count = await canvas.findByRole('spinbutton', {
      name: 'Live activity events',
    });
    const previous = activityLimit();
    try {
      await userEvent.clear(count);
      await userEvent.type(count, '100');
      await expect(activityLimit()).toBe(100);
      await userEvent.type(count, '1');
      await expect(count).toBeInvalid();
      await expect(activityLimit()).toBe(100);
      await expect(save).not.toHaveBeenCalled();
    } finally {
      await userEvent.clear(count);
      await userEvent.type(count, String(previous));
    }
  },
};
