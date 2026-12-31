import { useState } from 'preact/hooks';
import { expect, fn, spyOn, userEvent, waitFor, within } from 'storybook/test';

import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { location as route, navigate } from '../../lib/router.mjs';
import { authState } from '../../lib/session.mjs';
import { QueuePage } from '../../pages/queue.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { CpuFields, NodeFields } from '../forms/cpu-fields.mjs';
import { EnqueueForm } from '../forms/enqueue-form.mjs';

/** @import { Meta, StoryObj } from '@storybook/preact-vite' */

const enqueue = fn();

/** @type {Meta<typeof EnqueueForm>} */
export default {
  title: 'Forms/EnqueueDraft',
  component: EnqueueForm,
  subcomponents: { CpuFields, NodeFields },
  beforeEach: () => {
    const fetch = globalThis.fetch;
    const session = authState.peek();
    enqueue.mockClear();
    authState.value = {
      authenticated: true,
      setup: { completed: true, codeActive: false },
      instance: { name: 'story', rpName: 'Story' },
      session: null,
      user: {
        actor: 'owner',
        role: 'admin',
        via: 'web',
        credentialId: null,
        person: null,
        rights: { admin: true, actions: [], projects: null },
      },
    };
    globalThis.fetch = async (input, config) => {
      const url = new URL(String(input), window.location.href);
      if (url.pathname.endsWith('/accounts')) {
        return Response.json({
          accounts: [
            { id: 'ac_team', provider: 'codex', label: 'Team', enabled: true },
          ],
        });
      }
      if (url.pathname.endsWith('/settings/swarm')) {
        return Response.json({ value: { provider: 'codex' } });
      }
      if (url.pathname.endsWith('/references/search')) {
        return Response.json({
          items: [
            {
              kind: 'issue',
              host: 'github',
              path: 'acme/demo',
              key: '7',
              title: 'Fix login',
              url: 'https://github.com/acme/demo/issues/7',
            },
          ],
        });
      }
      if (url.pathname.endsWith('/nodes')) {
        return Response.json({
          nodes: [
            { id: 'n1', name: 'Pinned node', labels: ['gpu', 'large'] },
            { id: 'n2', name: 'Other node' },
          ],
        });
      }
      if (url.pathname.endsWith('/queue') && config?.method === 'POST') {
        enqueue(JSON.parse(String(config.body)));
        return Response.json({ id: 'j1' });
      }
      return fetch(input, config);
    };
    return () => {
      globalThis.fetch = fetch;
      authState.value = session;
    };
  },
  render: () =>
    html`<${DraftProvider} scope="enqueue-draft-story"
      ><${EnqueueForm} projects=${[{ name: 'demo' }]} onDone=${() => {}}
    /><//>`,
};

/** @type {StoryObj<typeof EnqueueForm>} */
export const GpuKeepsPin = {
  play: async ({ canvas }) => {
    const team = await canvas.findByRole('option', { name: 'Team' });
    await userEvent.selectOptions(canvas.getByLabelText('Account'), team);
    await userEvent.click(canvas.getByLabelText(/Allow failover/));
    const node = await canvas.findByLabelText('Node');
    await userEvent.selectOptions(node, 'n1');
    await userEvent.click(canvas.getByLabelText('GPU'));
    await expect(node).toHaveValue('n1');
    await userEvent.type(canvas.getByLabelText(/Prompt/), 'Do the work');
    await userEvent.type(canvas.getByLabelText('Labels'), 'large');
    const save = canvas.getByRole('button', { name: 'Queue job' });
    await userEvent.click(save);
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'You have an unfinished entry'
    );
    await expect(enqueue).not.toHaveBeenCalled();
    await userEvent.click(canvas.getByRole('button', { name: 'Add' }));
    await userEvent.click(save);
    await waitFor(() =>
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'ac_team',
          accountFailover: true,
          nodeAffinity: 'n1',
          gpu: true,
          labels: ['large'],
        })
      )
    );
  },
};

/**
 * A project added elsewhere sorts first while the form is open: the job still
 * goes to the one the form showed.
 *
 * @type {StoryObj<typeof EnqueueForm>}
 */
export const ProjectAddedWhileOpen = {
  render: () => {
    const [names, change] = useState(['beta']);
    return html`<${DraftProvider} scope="project-added">
      <button type="button" onClick=${() => change(['alpha', 'beta'])}>
        Add alpha
      </button>
      <${EnqueueForm}
        projects=${names.map(name => ({ name }))}
        onDone=${() => {}}
      />
    <//>`;
  },
  play: async ({ canvas }) => {
    await userEvent.click(canvas.getByText('Add alpha'));
    await canvas.findByRole('option', { name: 'alpha' });
    await expect(canvas.getByLabelText(/Project/)).toHaveValue('beta');
  },
};

/** @type {StoryObj<typeof EnqueueForm>} */
export const RestoredProject = {
  render: () => {
    const [names, change] = useState(['beta']);
    return html`<${DraftProvider} scope="restore-project">
      <button onClick=${() => change(['alpha', 'beta'])}>Add alpha</button>
      <button onClick=${() => change(['alpha'])}>Remove beta</button>
      <${EnqueueForm}
        key=${names.join()}
        projects=${names.map(name => ({ name }))}
        onDone=${() => {}}
      />
    <//>`;
  },
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByLabelText(/Prompt/), 'Original prompt');
    await userEvent.type(canvas.getByLabelText('Linked issues'), 'login');
    const issue = await canvas.findByRole('button', { name: /Fix login/ });
    await userEvent.click(issue);
    for (const [action, expected] of [
      ['Add alpha', 'beta'],
      ['Remove beta', ''],
    ]) {
      await userEvent.click(canvas.getByText(action));
      await expect(
        canvas.getByRole('button', { name: 'Remove demo#7' })
      ).toBeVisible();
      await expect(canvas.getByLabelText(/Project/)).toHaveValue(expected);
      await expect(canvas.getByLabelText(/Prompt/)).toHaveValue(
        'Original prompt'
      );
    }
    const save = canvas.getByRole('button', { name: 'Queue job' });
    await userEvent.click(save);
    await expect(enqueue).not.toHaveBeenCalled();
    await userEvent.selectOptions(canvas.getByLabelText(/Project/), 'alpha');
    await userEvent.click(save);
    await waitFor(() =>
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          project: 'alpha',
          prompt: 'Original prompt',
          links: { issues: ['https://github.com/acme/demo/issues/7'] },
        })
      )
    );
  },
};

/**
 * Another page can link to the form: the address opens and closes it.
 *
 * @type {StoryObj<typeof EnqueueForm>}
 */
export const OpenedByALink = {
  beforeEach: () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, config) => {
      const { pathname } = new URL(String(input), window.location.href);
      if (pathname.endsWith('/projects')) {
        return Response.json({ projects: [{ id: 'p_demo', name: 'demo' }] });
      }
      if (pathname.endsWith('/queue') && config?.method !== 'POST') {
        return Response.json({ jobs: [], total: 0, waiting: 0, next: null });
      }
      return fetch(input, config);
    };
    navigate('/queue?enqueue=1', { replace: true });
    return () => {
      globalThis.fetch = fetch;
      navigate('/', { replace: true });
    };
  },
  render: () =>
    html`<${DraftProvider} scope="enqueue-link-story"><${QueuePage} /><//>`,
  play: async ({ canvas }) => {
    const form = await canvas.findByRole('dialog', { name: 'Queue a job' });
    await expect(within(form).getByLabelText('Linked issues')).toBeVisible();
    await userEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(form).not.toBeVisible());
    await expect(route.value.query.has('enqueue')).toBe(false);
    await userEvent.click(canvas.getByRole('button', { name: 'Queue job' }));
    await waitFor(() => expect(form).toBeVisible());
    await userEvent.type(within(form).getByLabelText(/Prompt/), 'Do the work');
    await userEvent.click(
      within(form).getByRole('button', { name: 'Queue job' })
    );
    await waitFor(() => expect(form).not.toBeVisible());
    await expect(enqueue).toHaveBeenCalled();
    await expect(route.value.query.has('enqueue')).toBe(false);
  },
};

/** @type {StoryObj<typeof EnqueueForm>} */
export const ProjectCpu = {
  render: () =>
    html`<${CpuFields}
      draft=${{ cpuCores: '1.5', checkCores: '4', cpuAffinity: '0-3,6' }}
      set=${() => fn()}
      project
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('spinbutton', { name: 'CPU cores per job' })
    ).toHaveValue(1.5);
    await expect(
      canvas.getByRole('spinbutton', { name: 'CPU cores for check jobs' })
    ).toHaveValue(4);
    await expect(
      canvas.getByRole('textbox', { name: 'CPU affinity' })
    ).toHaveValue('0-3,6');
  },
};

/** @type {StoryObj<typeof EnqueueForm>} */
export const AutomaticAccount = {
  beforeEach: () => {
    const get = spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/settings/swarm') {
        return { value: { provider: 'claude' } };
      }
      if (path === '/accounts') {
        return {
          accounts: [
            { id: 'ac_team', provider: 'claude', label: 'Team', enabled: true },
          ],
        };
      }
      if (path === '/providers/claude/models') {
        return {
          provider: 'claude',
          efforts: [],
          defaults: { cliModel: 'claude-sonnet-4-6' },
          models: [
            { name: 'sonnet', resolvedModel: 'claude-sonnet-4-6' },
            { name: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
          ],
        };
      }
      return { nodes: [], providers: [], models: [] };
    });
    return () => get.mockRestore();
  },
  play: async ({ canvas }) => {
    const team = await canvas.findByRole('option', { name: 'Team' });
    const account = canvas.getByLabelText('Account');
    await userEvent.selectOptions(account, team);
    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith(
        '/providers/claude/models?account=ac_team'
      )
    );
    await userEvent.selectOptions(
      account,
      canvas.getByRole('option', { name: 'Automatic (failover)' })
    );
    const trigger = await canvas.findByRole('button', {
      name: /Job model and effort.*Sonnet 4.6/,
    });
    await userEvent.click(trigger);
    const panel = within(
      canvas.getByRole('dialog', { name: 'Job model and effort' })
    );
    const control = await panel.findByRole('button', {
      name: /default .*Sonnet 4.6/,
    });
    await userEvent.click(control);
    await panel.findByRole('option', { name: /^Claude Sonnet 4.6/ });
    await expect(api.get).not.toHaveBeenCalledWith(
      '/providers/claude/models?account=auto'
    );
  },
};
