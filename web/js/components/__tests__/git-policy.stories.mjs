import { useState } from 'preact/hooks';
import { expect, spyOn, userEvent, within } from 'storybook/test';
import { z } from 'zod';

import { gitPolicySchema } from '../../../../src/config/sections/git-policy.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { GitPolicy } from '../git-policy.mjs';
import { SchemaForm } from '../schema-form.mjs';
import { Card } from '../ui.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const defaults = gitPolicySchema.parse({});
const inputSchema = z.toJSONSchema(gitPolicySchema, { io: 'input' });

/** @param {{initial?:Record<string,any>}} props - Project overrides */
const Policy = ({ initial = {} }) => {
  const [value, set] = useState(JSON.stringify(initial, null, 2));
  return html`<${GitPolicy}
    project="docs"
    value=${value}
    onInput=${set}
    schema=${inputSchema}
    defaults=${defaults}
    onInvalid=${() => {}}
  />`;
};

/** @type {Meta<typeof GitPolicy>} */
export default {
  title: 'Settings/GitPolicy',
  component: GitPolicy,
  render: () => html`<${Policy} />`,
};

/** @type {StoryObj<typeof GitPolicy>} */
export const Inherited = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const keys = Object.entries(inputSchema.properties ?? {}).flatMap(
      ([name, field]) =>
        typeof field === 'object' && field.properties
          ? Object.keys(field.properties).map(child => `${name}.${child}`)
          : [name]
    );
    const controls = canvas.getAllByRole('button', {
      name: /^Copy gitPolicy\./,
    });
    const names = controls.map(button => button.textContent?.trim());
    await expect(names.toSorted()).toEqual(
      keys.map(key => `Copy gitPolicy.${key}`).toSorted()
    );
    await expect(
      canvas.getAllByRole('button', { name: /^Override / })
    ).toHaveLength(keys.length);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Override Open as draft' })
    );
    await userEvent.click(
      canvas.getByRole('switch', { name: 'Open as draft' })
    );
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const text = canvas.getByLabelText('Git policy overrides');
    await expect(text).toHaveValue(
      JSON.stringify({ pullRequest: { draft: true } }, null, 2)
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Clear overrides' })
    );
    await expect(text).toHaveValue('{}');
  },
};
export const Overrides = {
  render: () =>
    html`<${Policy}
      initial=${{
        delivery: 'rules',
        rules: [{ path: 'web/', action: 'pull-request', approved: false }],
        deleteMerged: false,
        retentionDays: 30,
        pullRequest: {
          requiredReviewers: [{ path: 'docs/', reviewers: ['editors'] }],
        },
        landing: { mergeMethod: 'ff-only' },
        prePush: [{ command: ['npm', 'test'] }],
      }}
    />`,
};

/** @type {StoryObj<typeof GitPolicy>} */
export const ValidationError = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByText(/Edit as JSON/));
    const text = canvas.getByLabelText('Git policy overrides');
    await userEvent.clear(text);
    await expect(canvas.getByRole('alert')).toHaveTextContent('JSON');
    await userEvent.type(text, '{{"retentionDays":-1,"unknown":false}');
    await expect(canvas.getByRole('alert')).toHaveTextContent('retentionDays');
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'Unknown setting'
    );
  },
};

/** @type {StoryObj<typeof GitPolicy>} */
export const CleanupPreview = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const branches = [{ name: 'jobs/complete', commit: { sha: 'ab34de' } }];
    const post = spyOn(api, 'post')
      .mockResolvedValueOnce({
        remove: branches,
        keep: [],
        confirm: 'preview-digest',
      })
      .mockResolvedValueOnce({ deleted: branches, keep: [] });
    try {
      await userEvent.click(
        canvas.getByRole('button', { name: 'Preview cleanup' })
      );
      const dialog = await canvas.findByRole('dialog');
      await expect(dialog).toHaveTextContent('jobs/complete');
      await expect(post).toHaveBeenCalledTimes(1);
      await expect(post).toHaveBeenCalledWith('/git/cleanup', {
        project: 'docs',
        confirm: undefined,
      });
      await userEvent.click(
        within(dialog).getByRole('button', { name: 'Confirm deletion' })
      );
      await expect(post).toHaveBeenLastCalledWith('/git/cleanup', {
        project: 'docs',
        confirm: 'preview-digest',
      });
      await expect(dialog).toHaveTextContent('Deleted');
    } finally {
      post.mockRestore();
    }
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
