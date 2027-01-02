import { expect, fn, userEvent, waitFor, within } from 'storybook/test';
import { z } from 'zod';

import {
  orchestratorSchema,
  providersSchema,
  swarmSchema,
} from '../../../../src/config/sections/agents.mjs';
import { gitPolicySchema } from '../../../../src/config/sections/git-policy.mjs';
import { landingSchema } from '../../../../src/config/sections/landing.mjs';
import { mergeQueueSchema } from '../../../../src/config/sections/merge-queue.mjs';
import { messagingSchema } from '../../../../src/config/sections/messaging.mjs';
import { requestSettingsSchema } from '../../../../src/config/sections/requests.mjs';
import { runnersSchema } from '../../../../src/config/sections/runners.mjs';
import {
  dashboardSchema,
  executorSchema,
  instanceSchema,
  janitorSchema,
  securitySchema,
} from '../../../../src/config/sections/system.mjs';
import { html } from '../../lib/html.mjs';
import { location, navigate } from '../../lib/router.mjs';
import { humanize } from '../../lib/settings-labels.mjs';
import { toasts } from '../../lib/toast.mjs';
import { ProfileForm } from '../../pages/git/profile-form.mjs';
import { SettingsPage } from '../../pages/settings.mjs';
import { activityLimit } from '../../pages/settings/dashboard.mjs';
import { ConfirmHost } from '../dialog.mjs';
import { ProviderTable } from '../providers.mjs';
import { Toasts } from '../toasts.mjs';
import {
  expectCardGaps,
  expectFooterPadding,
  expectPagePadding,
  main,
} from './card-spacing.mjs';
import { saveWithoutEnter } from './pending-chip.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

/**
 * A group with a single text setting.
 *
 * @param {string} name - The field key
 * @returns {{ type: string; properties: { [x: string]: { type: string; }; }; }} The group schema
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
  dashboard: dashboardSchema,
  executor: executorSchema,
  gitPolicy: gitPolicySchema,
  instance: instanceSchema,
  janitor: janitorSchema,
  landing: landingSchema,
  mergeQueue: mergeQueueSchema,
  security: securitySchema,
  messaging: messagingSchema,
  orchestrator: orchestratorSchema,
  providers: providersSchema,
  runners: runnersSchema,
  swarm: swarmSchema,
  requests: requestSettingsSchema,
};

const save = fn();

/** A page reads other sections too: the Dashboard page's sign-in timers, the
 * executor's limits and a project's landing approvals on the merge queue page.
 *
 * @param {string} section - The page's own section
 * @param {string} path - What it asks for
 * @returns {object | undefined} What another section holds */
const besideSection = (section, path) => {
  const others = {
    dashboard: () => ({ value: dashboardSchema.parse(undefined), version: 1 }),
    executor: () => ({ value: { limits: { memoryMax: null } } }),
    landing: () => ({ value: landingSchema.parse(undefined) }),
  };
  const [, answer] =
    Object.entries(others).find(
      ([name]) => name !== section && path.endsWith(`/settings/${name}`)
    ) ?? [];
  return answer?.();
};

/** @type {Meta<typeof SettingsPage>} */
export default {
  title: 'Pages/Settings',
  component: SettingsPage,
  decorators: [main],
  beforeEach: ({ args, parameters }) => {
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
      ? schema.parse(parameters.stored)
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
      const other = besideSection(section, url.pathname);
      if (other) {
        return Response.json(other);
      }
      if (url.pathname.endsWith('/projects')) {
        return Response.json({
          projects: [
            { id: 'project_story', name: 'Dashboard', sourceKind: 'git' },
          ],
        });
      }
      if (url.pathname.endsWith(`/settings/${section}`)) {
        if (init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body));
          save(patch);
          const previousRules = /** @type {any} */ (value).notifications;
          const previousAnswers = /** @type {any} */ (value).approvals;
          Object.assign(value, patch);
          if (patch.approvals) {
            Object.assign(value, {
              approvals: { ...previousAnswers, ...patch.approvals },
            });
          }
          if (patch.notifications) {
            Object.assign(value, {
              notifications: { ...previousRules, ...patch.notifications },
            });
          }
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

/** Opens a tab, which a phone may keep in the list of those that do not fit.
 * @param {ReturnType<typeof within>} canvas - The page
 * @param {string} name - The tab */
const openTab = async (canvas, name) => {
  const tab = canvas.queryByRole('tab', { name });
  if (tab) {
    await userEvent.click(tab);
    return;
  }
  await userEvent.selectOptions(
    canvas.getByRole('combobox', { name: /^More / }),
    canvas.getByRole('option', { name: new RegExp(`^${name}`) })
  );
};

/** @type {StoryObj<typeof SettingsPage>} */
export const GroupSearch = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const progress = await canvas.findByRole('tab', { name: 'Progress' });
    await expect(progress).toHaveAttribute('aria-selected', 'true');
    await expect(canvas.getByText(/^Changed by/)).toHaveTextContent(
      /^Changed by .*Robin,/
    );
    await userEvent.type(canvas.getByRole('searchbox'), 'transcriber');
    await waitFor(() =>
      expect(location.value.path).toBe('/settings/messaging/voice')
    );
    await expect(canvas.getByDisplayValue('none')).toBeVisible();
    const cli = canvas.queryByRole('button', { name: 'CLI commands' });
    if (!cli) {
      // A phone has no terminal to type them in.
      await expect(matchMedia('(max-width: 600px)').matches).toBe(true);
      return;
    }
    await userEvent.click(cli);
    await expect(
      canvas.getByText('vespiary config get messaging.voice')
    ).toBeVisible();
    await expect(
      canvas.getByText(
        'vespiary config set messaging.voice.transcriber <value>'
      )
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const General = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole('tab', { name: 'Progress' });
    await openTab(canvas, 'General');
    await expect(
      canvas.getByText(
        /Notifications reach 1 chat channel, including the dashboard chat/
      )
    ).toBeVisible();
    await expect(location.value.path).toBe('/settings/messaging/general');
    await expect(
      canvas.getByRole('link', { name: /Integrations/ })
    ).toHaveAttribute('href', '#/integrations/chat');
    const cli = canvas.queryByRole('button', { name: 'CLI commands' });
    if (!cli) {
      return;
    }
    await userEvent.click(cli);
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
      await userEvent.type(search, `messaging ${tab}`, { skipClick: true });
      await expect(search).toHaveFocus();
      await expect(search).toHaveValue(`messaging ${tab}`);
      await waitFor(() =>
        expect(location.value.path).toBe(`/settings/messaging/${tab}`)
      );
      await expect(location.value.query.get('q')).toBe(`messaging ${tab}`);
    }
    // Clear and start typing again before the browser paints the restored tab.
    for (const value of ['', 'm']) {
      /** @type {HTMLInputElement} */ (search).value = value;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    }
    await waitFor(() =>
      expect(location.value.path).toBe('/settings/messaging/progress')
    );
    await expect(search).toHaveValue('m');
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
    await openTab(canvas, 'Voice');
    const transcriber = await canvas.findByDisplayValue('none');
    await userEvent.clear(transcriber);
    await userEvent.type(transcriber, 'local');
    await openTab(canvas, 'General');
    const prefix = await canvas.findByDisplayValue('chat');
    await userEvent.type(prefix, '-bot');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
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
    const multiline = await canvas.findByLabelText('Value 1');
    await expect(multiline).toHaveValue('line one\nline two');
    const argument = canvas.getByLabelText('New argument');
    await userEvent.type(argument, '--profile{Enter}');
    await userEvent.type(
      canvas.getByLabelText('New argument'),
      'Demo project{Enter}'
    );
    const mode = canvas.getByLabelText('Value 2');
    await userEvent.clear(mode);
    await userEvent.type(mode, 'new');
    const entry = canvas.getByLabelText('New variable name');
    await userEvent.type(entry, 'NEW{Enter}');
    const input = canvas.getByLabelText('New variable value');
    await expect(input).toHaveFocus();
    await userEvent.type(input, 'value');
    const add = canvas.getByRole('button', { name: 'Add variable' });
    await expect(add.getBoundingClientRect().top).toBe(
      entry.getBoundingClientRect().top
    );
    const button = canvas.getByRole('button', { name: 'Save' });
    await userEvent.click(button);
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'You have an unfinished entry'
    );
    await expect(save).not.toHaveBeenCalled();
    await userEvent.click(add);
    await expect(canvas.getByLabelText('New variable name')).toHaveFocus();
    await userEvent.click(button);
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        grok: {
          extraArgs: ['--profile', 'Demo project'],
          env: { MODE: 'new', NEW: 'value' },
        },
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
      name: new RegExp(humanize(section), 'i'),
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
/** @type {StoryObj<typeof SettingsPage>} */
export const GrokCommands = {
  args: { section: 'providers', tab: 'grok' },
  play: async ({ canvas, canvasElement }) => {
    await saveWithoutEnter(
      canvasElement,
      'Allowed commands',
      'Bash(cargo test)',
      { button: 'Save' }
    );
    await expect(save).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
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
  name: 'Manage Grok – Save without Enter',
  args: { section: 'providers', tab: 'grok' },
  render: () =>
    html`<${ProviderTable}
      list=${[{ id: 'grok', enabled: true, detected: { installed: true, version: '1.0.112' } }]}
    />`,
  play: async ({ canvas }) => {
    await userEvent.click(
      canvas.getByRole('button', { name: 'Allowed commands for Grok' })
    );
    const dialog = await within(document.body).findByRole('dialog');
    const form = within(dialog);
    await saveWithoutEnter(dialog, 'Allowed commands', 'Bash(make check)');
    await expect(save).not.toHaveBeenCalled();
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        grok: { allowRules: ['Bash(make check)'] },
      })
    );
    await waitFor(() =>
      expect(within(document.body).queryByRole('dialog')).toBeNull()
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const PendingProfileHost = {
  render: () =>
    html`<${ProfileForm}
      profile=${{ id: 'work', name: 'Work', userName: 'Robin', userEmail: 'robin@example.org', signing: 'none' }}
      accounts=${[]}
      onDone=${fn()}
    />`,
  play: async ({ canvasElement }) => {
    await saveWithoutEnter(
      canvasElement,
      'Default profile for these hosts',
      'example.org'
    );
  },
};

export const RunnersSearch = sectionSearch('runners', 'approval');

/**
 * Checks that a section says what it applies to and links there.
 *
 * @param {keyof typeof schemas} section - The section
 * @param {string} tab - Its open tab
 * @param {string} text - Its description, link included
 * @param {string} path - Where the link leads
 * @returns {StoryObj<typeof SettingsPage>} The story
 */
const sharedSettings = (section, tab, text, path) => ({
  args: { section, tab },
  play: async ({ canvas }) => {
    const link = await canvas.findByRole('link', { name: /^View / });
    await expect(link).toHaveAttribute('href', `#${path}`);
    await expect(link.parentElement).toHaveTextContent(text);
  },
});

export const SharedProviders = sharedSettings(
  'providers',
  'codex',
  'For every account of a provider: CLI command, extra arguments and environment. View agent accounts',
  '/integrations/agents'
);
export const SharedMessaging = sharedSettings(
  'messaging',
  'progress',
  'For every chat channel: what reaches it, approvals, attachments, voice notes and rate limits. View chat channels',
  '/integrations/chat'
);
export const SharedRunners = sharedSettings(
  'runners',
  'approval',
  'For every runner pool: health polling, alerts and approval of jobs after a runner request. View runner pools',
  '/integrations/runners'
);

/** @type {StoryObj<typeof SettingsPage>} */
export const SearchLink = {
  args: { section: 'providers', tab: 'codex' },
  play: async ({ canvas, canvasElement }) => {
    navigate('/settings/providers/codex?q=sandbox', { replace: true });
    const tab = await canvas.findByRole('tab', { name: /^OpenAI Codex/ });
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await waitFor(() =>
      expect(
        [...canvasElement.querySelectorAll('.setting-match')].map(match =>
          match.getAttribute('data-path')
        )
      ).toEqual(['providers.codex.sandbox'])
    );
    await expect(location.value.path).toBe('/settings/providers/codex');
  },
};

/**
 * Holds each response in the reset flow so the form can be checked during both.
 * @param {'orchestrator' | 'swarm'} section - The section to reset
 * @param {{ label: string, edit: string, defaultValue: string | number }} field - The field to edit, its draft value and its value once reset
 * @param {Record<string, unknown>} kept - Stored values the reset keeps
 * @returns {StoryObj<typeof SettingsPage>} The reset interaction
 */
const resetPending = (section, { label, edit, defaultValue }, kept) => {
  const reset = fn();
  const reload = fn();
  let write = Promise.withResolvers();
  let read = Promise.withResolvers();

  return {
    args: { section, tab: '' },
    parameters: { stored: kept },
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
            reset(
              JSON.parse(String(init.body)),
              new Headers(init.headers).get('if-match')
            );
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
      const [saveButton] = canvas.getAllByRole('button', { name: 'Save' });
      const [discard] = canvas.getAllByRole('button', { name: 'Discard' });
      await userEvent.clear(field);
      await userEvent.type(field, edit);
      await expect(saveButton).toBeEnabled();
      await userEvent.click(resetButton);
      const confirm = await canvas.findByRole('button', {
        name: /^Reset$/,
      });
      await userEvent.click(confirm);
      await waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
      const stored = Object.entries(schemas[section].parse(kept));
      await expect(reset).toHaveBeenCalledWith(
        Object.fromEntries(stored.filter(([key]) => key in kept)),
        '"0"'
      );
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
  { label: 'Memories per job (tokens)', edit: '2600', defaultValue: 1500 },
  {
    nodeModels: [{ nodeId: 'n_demo', provider: 'claude' }],
    memory: { maxTotal: '50%' },
    maxConcurrentJobs: 6,
  }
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
    const submit = canvas.getByRole('button', { name: 'Save' });
    const discard = canvas.getByRole('button', { name: 'Discard' });
    const box = canvas.getByRole('group', { name: 'Default size' });
    for (const input of box.querySelectorAll('input')) {
      await expect(input.getBoundingClientRect().right).toBeLessThan(
        box.getBoundingClientRect().right
      );
    }
    await expect(submit.getBoundingClientRect().top).toBeCloseTo(
      discard.getBoundingClientRect().top,
      0
    );
    await userEvent.click(toggle);
    await expect(toggle).not.toBeChecked();
  },
};
export const OrchestratorResetPending = resetPending(
  'orchestrator',
  { label: 'Your instructions', edit: 'New draft prompt', defaultValue: '' },
  { instances: [{ id: 'docs', provider: 'codex' }] }
);

/** @type {StoryObj<typeof SettingsPage>} */
export const ResetChangedElsewhere = {
  args: { section: 'orchestrator', tab: '' },
  decorators: [story => html`${story()}<${ConfirmHost} /><${Toasts} />`],
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) =>
      init?.method === 'PUT'
        ? Response.json(
            {
              error: {
                code: 'E_CONFLICT',
                message:
                  'settings section orchestrator changed (version 2, expected 1)',
              },
            },
            { status: 409 }
          )
        : fetch(input, init);
    return () => {
      globalThis.fetch = fetch;
      toasts.value = [];
    };
  },
  play: async ({ canvas }) => {
    const reset = await canvas.findByRole('button', {
      name: 'Reset to defaults',
    });
    await userEvent.type(
      canvas.getByLabelText('Your instructions'),
      'My draft'
    );
    await userEvent.click(reset);
    const confirm = await canvas.findByRole('button', { name: 'Reset' });
    await userEvent.click(confirm);
    const refusal = await canvas.findByText(
      'Settings changed elsewhere. Review them and reset again.'
    );
    await expect(refusal).toBeVisible();
    await waitFor(() => expect(reset).toBeEnabled());
    await expect(canvas.getByLabelText('Your instructions')).toHaveValue(
      'My draft'
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const Dashboard = {
  play: async ({ canvas }) => {
    const picker = await canvas.findByLabelText('Settings sections', {
      selector: 'select',
    });
    if (picker.offsetWidth) {
      await userEvent.selectOptions(picker, 'settings-dashboard');
    } else {
      await userEvent.click(canvas.getByRole('tab', { name: 'Dashboard' }));
    }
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

/**
 * An owner sets how long one passkey confirmation counts.
 *
 * @type {StoryObj<typeof SettingsPage>}
 */
export const SignInTimers = {
  args: { section: 'dashboard' },
  play: async ({ canvas }) => {
    const field = await canvas.findByRole('spinbutton', {
      name: 'Ask for the passkey again after (min)',
    });
    await expect(field).toHaveValue(10);
    await expect(field).toHaveAttribute('min', '1');
    await expect(field).toHaveAttribute('max', '60');
    await userEvent.clear(field);
    await userEvent.type(field, '30');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        confirmationMinutes: 30,
        sessionTtlHours: 168,
      })
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const StandingAnswers = {
  args: { section: 'requests' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const empty = await canvas.findByText('No standing answers yet.');
    await expect(empty).toBeVisible();
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'When a job asks' }),
      'Where is the report?'
    );
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'Answer with' }),
      'See the reports folder.'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Add' }));
    const saved = await canvas.findByText('See the reports folder.');
    await expect(saved).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: /Remove Where is the report/ })
    );
    const removed = await canvas.findByText('No standing answers yet.');
    await expect(removed).toBeVisible();
  },
};

/**
 * @param {string} section - Runtime settings section
 * @param {number} cards - Number of cards in the active panel
 * @param {string} [tab] - Entry within the section
 * @returns {StoryObj<typeof SettingsPage>}
 */
const sectionSpacing = (section, cards, tab) => ({
  args: { section, tab },
  play: async ({ canvas, canvasElement }) => {
    const title = humanize(section);
    await canvas.findByRole('heading', {
      name: section === 'mergeQueue' ? 'Merge queue defaults' : title,
    });
    if (section !== 'dashboard') {
      await canvas.findAllByRole('button', { name: 'Save' });
      // Keys belong to the command line, not to a person's form.
      const panel = /** @type {HTMLElement} */ (
        canvasElement.querySelector(`#panel-settings-${section}`)
      );
      await expect(panel.innerText).not.toMatch(
        new RegExp(`\\b${section}\\.[a-z]`)
      );
    }
    if (section === 'mergeQueue') {
      await canvas.findByRole('heading', { name: 'Settings of one project' });
    }
    if (section === 'dashboard') {
      await canvas.findByRole('heading', { name: 'Sign-in' });
    }
    if (section === 'swarm') {
      await canvas.findByRole('heading', { name: 'Capacity' });
    }
    const panels = [
      ...canvasElement.querySelectorAll(`#panel-settings-${section} > .card`),
    ];
    await expect(panels).toHaveLength(cards);
    await expectCardGaps(panels, cards - 1);
    await expectPagePadding(panels[cards - 1]);
    if (section !== 'dashboard') {
      await expectFooterPadding(panels[0]);
    }
    if (section === 'mergeQueue') {
      await userEvent.selectOptions(
        canvas.getByRole('combobox', { name: 'Git project' }),
        'project_story'
      );
      await canvas.findByRole('heading', { name: 'Merge queue', level: 3 });
      await expectFooterPadding(panels[1]);
    }
  },
});

export const InstanceSpacing = sectionSpacing('instance', 1);
export const OrchestratorSpacing = sectionSpacing('orchestrator', 1);
export const SwarmSpacing = sectionSpacing('swarm', 2);
export const ProvidersSpacing = sectionSpacing('providers', 1, 'grok');
export const MessagingSpacing = sectionSpacing('messaging', 1);
export const DashboardSpacing = sectionSpacing('dashboard', 2);
export const ExecutorSpacing = sectionSpacing('executor', 1);
export const GitPolicySpacing = sectionSpacing('gitPolicy', 1);

/**
 * Settings that nothing acts on yet say so, so nobody relies on them.
 *
 * @type {StoryObj<typeof SettingsPage>}
 */
export const GitPolicyInactive = {
  args: { section: 'gitPolicy', tab: 'general' },
  play: async ({ canvas }) => {
    await canvas.findByRole('tab', { name: 'General' });
    // Its own group keeps its name, and a narrow window lists it under More.
    const groups = [
      ...canvas.queryAllByRole('tab'),
      ...canvas.queryAllByRole('option'),
    ].map(item => item.textContent);
    await expect(groups).toContain('Landing');
    const delivery = await canvas.findByRole('combobox', {
      name: 'Deliver work as',
    });
    await expect(delivery).toHaveAccessibleDescription(/you only get an alert/);
    for (const name of ['Before a merge', 'After a merge']) {
      await expect(
        canvas.getByText(new RegExp(`^${name}: `))
      ).toHaveTextContent(
        /Saved for later\. Vespiary does not run these yet\./
      );
    }
  },
};

/** The two settings of who approves a landing, under the section's name.
 *
 * @type {StoryObj<typeof SettingsPage>}
 */
export const LandingApprovals = {
  args: { section: 'landing', tab: '' },
  play: async ({ canvas }) => {
    const needed = await canvas.findByLabelText('Approvals needed');
    await expect(needed).toHaveValue(1);
    await expect(
      canvas.getByLabelText('Approvals of people who had a part count')
    ).not.toBeChecked();
    await expect(
      canvas.getByRole('heading', { name: 'Landing approvals' })
    ).toBeVisible();
    await expect(
      canvas.getByText(/Only an owner can loosen this/)
    ).toBeVisible();
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const AutoMergeInactive = {
  args: { section: 'gitPolicy', tab: 'pullRequest' },
  play: async ({ canvas }) => {
    const merging = await canvas.findByRole('checkbox', {
      name: 'Merge automatically',
    });
    await expect(merging).toHaveAccessibleDescription(
      /does not merge by itself yet/
    );
  },
};
export const MergeQueueSpacing = sectionSpacing('mergeQueue', 2);
export const SecuritySpacing = sectionSpacing('security', 1);
export const JanitorSpacing = sectionSpacing('janitor', 1);
export const RunnersSpacing = sectionSpacing('runners', 1);

/** @type {StoryObj<typeof SettingsPage>} */
export const Notifications = {
  args: { section: 'messaging', tab: 'notifications' },
  parameters: {
    stored: {
      channels: [
        {
          id: 'wa',
          label: 'WhatsApp',
          platform: 'whatsapp',
          group: 'example',
          groupMessages: ['alerts'],
        },
      ],
      progress: { level: 'attention', dailyBrief: null },
      notifications: {
        quietStart: '22:00',
        quietEnd: '07:00',
      },
    },
  },
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    const reminders = await canvas.findByRole('spinbutton', {
      name: 'Decision reminders (minutes)',
    });
    await expect(reminders).toHaveValue(0);
    await userEvent.clear(reminders);
    await userEvent.type(reminders, '60');
    const target = await canvas.findByLabelText('Send to');
    await expect(
      canvas.getAllByRole('option', { name: 'Default · Never' }).length
    ).toBeGreaterThan(0);
    for (const name of ['Given-up jobs at once', 'Landed work daily']) {
      await expect(
        canvas.getByRole('option', { name: `Default · ${name}` })
      ).toBeInTheDocument();
    }
    await expect(canvas.getByLabelText('Daily brief at')).toHaveValue('');
    await expect(
      canvas.getByLabelText('Daily brief at')
    ).toHaveAccessibleDescription(/11:00/);
    await expect(reminders).toHaveValue(60);
    await expect(reminders).toHaveAccessibleDescription(/doubles/);
    await userEvent.selectOptions(target, 'wa:dm');
    await userEvent.selectOptions(
      canvas.getByLabelText('Finished jobs'),
      'daily'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        notifications: {
          channels: { wa: { dm: { finished: 'daily' } } },
          reminderMinutes: 60,
        },
      })
    );
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const DirectMessageKinds = {
  args: { section: 'messaging', tab: 'approvals' },
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    const kinds = await canvas.findByRole('group', {
      name: 'Direct messages may approve',
    });
    const boxes = within(kinds).getAllByRole('checkbox');
    await expect(boxes).toHaveLength(5);
    for (const box of boxes) {
      await expect(box).toBeChecked();
    }
    await userEvent.click(
      within(kinds).getByRole('checkbox', { name: 'Tool calls' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        approvals: {
          inDmKinds: ['commands', 'edits', 'requests', 'other'],
        },
      })
    );
  },
};
