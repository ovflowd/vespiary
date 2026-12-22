import { useState } from 'preact/hooks';
import { expect, fn, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { authState } from '../../lib/session.mjs';
import { DraftProvider } from '../draft-status.mjs';
import { EnqueueForm } from '../forms/enqueue-form.mjs';

const enqueue = fn();

/** @type {import('@storybook/preact-vite').Meta<typeof EnqueueForm>} */
export default {
  title: 'Forms/EnqueueDraft',
  component: EnqueueForm,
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

/** @type {import('@storybook/preact-vite').StoryObj<typeof EnqueueForm>} */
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

/** @type {import('@storybook/preact-vite').StoryObj<typeof EnqueueForm>} */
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
