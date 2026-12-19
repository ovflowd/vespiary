import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { toasts } from '../../lib/toast.mjs';
import { MergeProjects } from '../../pages/settings/merge-project.mjs';
import { GitPolicy } from '../git-policy.mjs';
import { SchemaForm } from '../schema-form.mjs';
import { Card } from '../ui.mjs';

/** @type {import('@storybook/preact-vite').Meta<typeof GitPolicy>} */
export default {
  title: 'Settings/GitPolicy',
  component: GitPolicy,
  args: { project: 'docs', value: '{}', onInput: () => {} },
};
export const Inherited = {};
export const Overrides = {
  args: {
    value: JSON.stringify({ deleteMerged: false, retentionDays: 30 }, null, 2),
  },
};

const schema = {
  type: 'object',
  properties: {
    delivery: {
      type: 'string',
      enum: ['branch', 'pull-request', 'merge-queue', 'rules'],
    },
    deleteMerged: { type: 'boolean' },
    retentionDays: { type: 'integer' },
    repoPrePush: { type: 'boolean' },
  },
};
export const GlobalDefaults = {
  render: () =>
    html`<${Card} title="Git policy"
      ><${SchemaForm}
        section="gitPolicy"
        schema=${schema}
        value=${{ delivery: 'branch', deleteMerged: true, retentionDays: 14, repoPrePush: false }}
        onChange=${() => {}}
    /><//>`,
};

/** @type {import('@storybook/preact-vite').StoryObj<typeof GitPolicy>} */
export const StaleMergeQueueDraft = {
  render: () => {
    const [open, show] = useState(false);
    return open
      ? html`<${MergeProjects} />`
      : html`<button onClick=${() => show(true)}>Open overrides</button>`;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const real = globalThis.fetch;
    const project = {
      id: 'demo',
      name: 'Demo',
      sourceKind: 'git',
      version: 'a'.repeat(64),
      providerOverrides: { mergeQueue: { baseBranches: ['main'] } },
    };
    const mergeQueue = {
      type: 'object',
      properties: { pauseOnRedBase: { type: 'boolean' } },
    };
    const conflict = 'Project changed. Reload the page and retry your edit.';
    let sent;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input), location.href).pathname;
      if (path.endsWith('/projects')) {
        return Response.json({ projects: [project] });
      }
      if (path.endsWith('/settings/schema')) {
        return Response.json({ sections: { mergeQueue } });
      }
      if (path.endsWith('/settings/mergeQueue')) {
        return Response.json({ value: { pauseOnRedBase: false } });
      }
      if (init?.body) {
        sent = JSON.parse(String(init.body));
        if (sent.expectedVersion !== project.version) {
          return Response.json(
            { error: { code: 'E_CONFLICT', message: conflict } },
            { status: 409 }
          );
        }
        project.providerOverrides = sent.providerOverrides;
      }
      return Response.json(project);
    };
    try {
      await userEvent.click(canvas.getByRole('button'));
      const option = await canvas.findByRole('option', { name: 'Demo' });
      await userEvent.selectOptions(
        canvas.getByLabelText('Git project'),
        option
      );
      const toggle = await canvas.findByRole('checkbox');
      project.version = 'b'.repeat(64);
      project.providerOverrides.mergeQueue.baseBranches.push('stable');
      await userEvent.click(toggle);
      await userEvent.click(
        canvas.getByRole('button', { name: 'Save project overrides' })
      );
      await expect(sent).toEqual({
        expectedVersion: 'a'.repeat(64),
        providerOverrides: {
          mergeQueue: { baseBranches: ['main'], pauseOnRedBase: true },
        },
      });
      await expect(toasts.value.at(-1)?.text).toBe(conflict);
      await expect(project.providerOverrides.mergeQueue.baseBranches).toContain(
        'stable'
      );
    } finally {
      globalThis.fetch = real;
    }
  },
};
