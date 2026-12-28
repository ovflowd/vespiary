import { expect, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { connectLive, disconnectLive } from '../../lib/live.mjs';
import { SettingsPage } from '../../pages/settings.mjs';
import { DraftProvider } from '../draft-status.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const initial = {
  maxAttempts: 3,
  maxConcurrentJobs: 4,
  memory: {
    maxTotal: '75%',
    reserveForHost: '10%',
    auto: true,
    pressureAvg10: 5,
    loadPerCpu: 1,
  },
};

const memory = {
  type: 'object',
  properties: { maxTotal: { type: 'string' } },
};

const schema = {
  type: 'object',
  properties: {
    maxAttempts: { type: 'integer' },
    maxConcurrentJobs: { type: 'integer' },
    memory,
  },
};

/**
 * Serves versioned settings and dispatches the same live events as a save.
 * @returns {{ restore(): void; store: (patch: any) => void; saved: () => { value: { maxAttempts: number; maxConcurrentJobs: number; memory: { maxTotal: string; reserveForHost: string; auto: boolean; pressureAvg10: number; loadPerCpu: number } }; version: number; swarmRead: number } }} Serves versioned settings and dispatches the same live events as a save.
 */
const mockSettings = () => {
  const realFetch = globalThis.fetch;
  const { stream } = api;
  const events = Object.assign(new EventTarget(), { close() {} });
  let value = structuredClone(initial);
  let version = 1;
  let swarmRead = 0;
  api.stream = () => /** @type {EventSource} */ (events);
  connectLive();
  /** @param {any} patch - Changes that any tab saves */
  const store = patch => {
    value = {
      ...value,
      ...patch,
      memory: { ...value.memory, ...patch.memory },
    };
    version += 1;
    events.dispatchEvent(
      new MessageEvent('settings.changed', {
        data: '{"type":"settings.changed"}',
      })
    );
  };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/settings/schema')) {
      return Response.json({ sections: { swarm: schema } });
    }
    if (url.endsWith('/settings/executor')) {
      return Response.json({
        value: { limits: { memoryMax: null } },
        version: 1,
      });
    }
    if (!url.endsWith('/settings/swarm')) {
      return realFetch(input, init);
    }
    if (init?.method !== 'PATCH') {
      swarmRead = version;
      return Response.json({
        value,
        version,
        updatedBy: `Operator ${version}`,
        updatedAt: Date.now(),
      });
    }
    if (new Headers(init.headers).get('if-match') !== `"${version}"`) {
      return Response.json(
        { error: { message: 'Stale settings' } },
        { status: 409 }
      );
    }
    store(JSON.parse(String(init.body)));
    return Response.json({ value, version });
  };
  return {
    store,
    /** Stop the mocks once the story unmounts. */
    restore() {
      disconnectLive();
      globalThis.fetch = realFetch;
      api.stream = stream;
    },
    /**
     * Read current saved settings and the version loaded by the UI.
     * @returns {{ value: { maxAttempts: number; maxConcurrentJobs: number; memory: { maxTotal: string; reserveForHost: string; auto: boolean; pressureAvg10: number; loadPerCpu: number } }; version: number; swarmRead: number }} The value, version and swarm read.
     */
    saved: () => ({ value, version, swarmRead }),
  };
};

let settings = /** @type {ReturnType<typeof mockSettings>} */ (
  /** @type {unknown} */ (null)
);

/** @type {Meta<typeof SettingsPage>} */
export default {
  title: 'Settings/Capacity',
  component: SettingsPage,
  render: () =>
    html`<${DraftProvider} scope="capacity-story"
      ><${SettingsPage} section="swarm"
    /><//>`,
  beforeEach: () => {
    settings = mockSettings();
    return settings.restore;
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const InterleavedSaves = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const attempts = await canvas.findByRole('spinbutton', {
      name: 'Attempts per job',
    });
    const maximum = await canvas.findByRole('textbox', {
      name: 'Memory for all jobs',
    });
    const [saveSwarm, saveCapacity] = canvas.getAllByRole('button', {
      name: 'Save',
    });
    await expect(saveCapacity).toBeDisabled();

    await userEvent.clear(attempts);
    await userEvent.type(attempts, '4');
    await userEvent.clear(maximum);
    await userEvent.type(maximum, '50%');
    await userEvent.click(saveCapacity);
    await canvas.findByText('Operator 2');
    await waitFor(() => expect(saveCapacity).toBeDisabled());
    await userEvent.click(saveSwarm);
    await waitFor(() => expect(settings.saved().swarmRead).toBe(3));
    await expect(settings.saved().value).toMatchObject({
      maxAttempts: 4,
      memory: { maxTotal: '50%' },
    });

    await userEvent.clear(maximum);
    await userEvent.type(maximum, '60%');
    await userEvent.clear(attempts);
    await userEvent.type(attempts, '5');
    await userEvent.click(saveSwarm);
    await waitFor(() => expect(settings.saved().swarmRead).toBe(4));
    await waitFor(() => expect(saveSwarm).toBeDisabled());
    await expect(maximum).toHaveValue('60%');
    await userEvent.click(saveCapacity);
    await waitFor(() => expect(settings.saved().swarmRead).toBe(5));
    await expect(settings.saved().value).toMatchObject({
      maxAttempts: 5,
      memory: { maxTotal: '60%' },
    });
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const ChangedElsewhere = {
  play: async ({ canvas }) => {
    const maximum = await canvas.findByRole('textbox', {
      name: 'Memory for all jobs',
    });
    const [, save] = canvas.getAllByRole('button', { name: 'Save' });
    await userEvent.clear(maximum);
    await userEvent.type(maximum, '50%');
    settings.store({ memory: { maxTotal: '80%' } });
    await canvas.findByText('Operator 2');
    await expect(maximum).toHaveValue('50%');
    await userEvent.click(save);
    await expect(settings.saved().value.memory.maxTotal).toBe('80%');
    await canvas.findByText(/^Memory for all jobs changed elsewhere/);
  },
};

/** @type {StoryObj<typeof SettingsPage>} */
export const KeepMine = {
  play: async context => {
    await ChangedElsewhere.play?.(context);
    const { canvas } = context;
    const [, save] = canvas.getAllByRole('button', { name: 'Save' });
    await userEvent.click(canvas.getByRole('button', { name: 'Keep mine' }));
    await userEvent.click(save);
    await waitFor(() =>
      expect(settings.saved().value.memory.maxTotal).toBe('50%')
    );
    await waitFor(() => expect(save).toBeDisabled());
  },
};
