import { html } from '../../lib/html.mjs';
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
