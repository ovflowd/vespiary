import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { z } from 'zod';

import {
  orchestratorSchema,
  providersSchema,
  swarmSchema,
} from '../../../../src/config/sections/agents.mjs';
import { messagingSchema } from '../../../../src/config/sections/messaging.mjs';
import { requestSettingsSchema } from '../../../../src/config/sections/requests.mjs';
import { runnersSchema } from '../../../../src/config/sections/runners.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import { SettingsPage } from '../../pages/settings.mjs';
import { activityLimit } from '../../pages/settings/dashboard.mjs';
import { ConfirmHost } from '../dialog.mjs';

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
  orchestrator: orchestratorSchema,
  providers: providersSchema,
  runners: runnersSchema,
  swarm: swarmSchema,
  requests: requestSettingsSchema,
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
    if (section === 'providers') {
      /** @type {ReturnType<typeof providersSchema.parse>} */ (value).grok.env =
        { MULTILINE: 'line one\nline two', MODE: 'old' };
    }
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
      if (url.pathname.endsWith('/settings/executor')) {
        return Response.json({ value: { limits: { memoryMax: null } } });
      }
      if (url.pathname.endsWith(`/settings/${section}`)) {
        if (init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body));
          save(patch);
          Object.assign(value, patch);
        }
        return Response.json({
          value,
          version: save.mock.calls.length,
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
        progress: { level: 'quiet' },
        voice: { transcriber: 'local' },
      })
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const ProviderEnvironment = {
  args: { section: 'providers', tab: 'grok' },
  play: async ({ canvas }) => {
    const multiline = await canvas.findByLabelText('MULTILINE');
    await expect(multiline).toHaveValue('line one\nline two');
    const mode = canvas.getByLabelText('MODE');
    await userEvent.clear(mode);
    await userEvent.type(mode, 'new');
    const entry = canvas.getByLabelText('New entry');
    await userEvent.type(entry, 'NEW=value');
    const button = canvas.getByRole('button', { name: 'Save Providers' });
    await userEvent.click(button);
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'You have an unfinished entry'
    );
    await expect(save).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole('button', { name: 'Add entry' }));
    await userEvent.click(button);
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        grok: { env: { MODE: 'new', NEW: 'value' } },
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
    const panel = await canvas.findByRole('tabpanel', {
      name: new RegExp(section, 'i'),
    });
    const selected = await within(panel).findByRole('tab', { selected: true });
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
export const RunnersSearch = sectionSearch('runners', 'approval');

/**
 * Holds each response in the reset flow so the form can be checked during both.
 * @param {'orchestrator' | 'swarm'} section - The section to reset
 * @param {string} label - The field to edit
 * @param {string} edit - The draft value
 * @param {string | number} defaultValue - The reset field value
 * @returns {StoryObj<typeof SettingsPage>} The reset interaction
 */
const resetPending = (section, label, edit, defaultValue) => {
  const reset = fn();
  const reload = fn();
  let write = Promise.withResolvers();
  let read = Promise.withResolvers();

  return {
    args: { section, tab: '' },
    decorators: [story => html`${story()}<${ConfirmHost} />`],
    beforeEach: () => {
      const fetch = globalThis.fetch;
      write = Promise.withResolvers();
      read = Promise.withResolvers();
      reset.mockClear();
      reload.mockClear();
      globalThis.fetch = async (input, init) => {
        if (String(input).endsWith(`/settings/${section}`)) {
          if (init?.method === 'PUT') {
            reset();
            await write.promise;
          } else if (reset.mock.calls.length) {
            reload();
            await read.promise;
          }
        }
        return fetch(input, init);
      };
      return () => {
        write.resolve(undefined);
        read.resolve(undefined);
        globalThis.fetch = fetch;
      };
    },
    play: async ({ canvasElement }) => {
      const canvas = within(canvasElement);
      const field = await canvas.findByLabelText(label, { exact: true });
      const resetButton = canvas.getByRole('button', {
        name: 'Reset to defaults',
      });
      const saveButton = canvas.getByRole('button', {
        name: `Save ${humanize(section)}`,
      });
      const discard = canvas.getByRole('button', { name: 'Discard changes' });
      await userEvent.clear(field);
      await userEvent.type(field, edit);
      await expect(saveButton).toBeEnabled();
      await userEvent.click(resetButton);
      const confirm = await canvas.findByRole('button', {
        name: /^Reset$/,
      });
      await userEvent.click(confirm);
      await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
      for (const control of [field, resetButton, saveButton, discard]) {
        await expect(control).toBeDisabled();
      }
      write.resolve(undefined);
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      for (const control of [field, resetButton, saveButton, discard]) {
        await expect(control).toBeDisabled();
      }
      read.resolve(undefined);
      await waitFor(() => expect(field).toBeEnabled());
      await expect(field).toHaveValue(defaultValue);
      await expect(saveButton).toBeDisabled();
      await userEvent.clear(field);
      await userEvent.type(field, edit);
      await expect(saveButton).toBeEnabled();
    },
  };
};

export const SwarmResetPending = resetPending(
  'swarm',
  'Memory Tokens',
  '2600',
  1500
);
/** @type {StoryObj<typeof SettingsPage>} */
export const ConsoleSettings = {
  args: { section: 'orchestrator', tab: 'console' },
  play: async ({ canvas }) => {
    const toggle = await canvas.findByRole('checkbox', {
      name: 'Resize to fit the viewer',
    });
    await expect(toggle).toBeChecked();
    await expect(canvas.getByLabelText('Columns')).toHaveValue(160);
    await expect(canvas.getByLabelText('Rows')).toHaveValue(50);
    await userEvent.click(toggle);
    await expect(toggle).not.toBeChecked();
  },
};
export const OrchestratorResetPending = resetPending(
  'orchestrator',
  'Prompt Append',
  'New draft prompt',
  ''
);

/** @type {StoryObj<typeof SettingsPage>} */
export const Dashboard = {
  play: async ({ canvas }) => {
    const tab = await canvas.findByRole('tab', { name: 'Dashboard' });
    await userEvent.click(tab);
    await expect(location.value.path).toBe('/settings/dashboard');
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

/** @type {StoryObj<typeof SettingsPage>} */
export const StandingAnswers = {
  args: { section: 'requests' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const empty = await canvas.findByText('No standing answers');
    await expect(empty).toBeVisible();
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'When a job asks' }),
      'Where is the report?'
    );
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'Answer with' }),
      'See the reports folder.'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add standing answer' })
    );
    const saved = await canvas.findByText('See the reports folder.');
    await expect(saved).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: /Remove Where is the report/ })
    );
    const removed = await canvas.findByText('No standing answers');
    await expect(removed).toBeVisible();
  },
};
