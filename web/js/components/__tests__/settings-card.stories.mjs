import { useState } from 'preact/hooks';
import { expect, userEvent, within } from 'storybook/test';
import { z } from 'zod';

import { mergeQueueSchema } from '../../../../src/config/sections/merge-queue.mjs';
import { html } from '../../lib/html.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { ProjectPolicy } from '../../pages/settings/merge-project.mjs';
import {
  DraftFieldScope,
  DraftProvider,
  DraftStatus,
} from '../draft-status.mjs';
import { PolicyField, PolicyGroups } from '../policy-fields.mjs';
import { PolicyList } from '../policy-list.mjs';
import { InheritedField, SettingRow, SettingsCard } from '../settings-card.mjs';

/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const defaults = mergeQueueSchema.parse({ enabled: true });
const schema = z.toJSONSchema(mergeQueueSchema, { io: 'input' });

/** @param {{initial?:Record<string,any>}} props - Interactive sparse draft */
const Queue = ({ initial = {} }) => {
  const [patch, edit] = useState(initial);
  return html`<${ProjectPolicy}
    project=${{ name: 'vespiary' }}
    patch=${patch}
    edit=${edit}
    defaults=${defaults}
    schema=${schema}
    onInvalid=${() => {}}
  />`;
};

/** @type {Meta<typeof SettingsCard>} */
export default {
  title: 'Settings/SettingsCard',
  component: SettingsCard,
  subcomponents: {
    SettingRow,
    InheritedField,
    PolicyField,
    PolicyGroups,
    PolicyList,
    ProjectPolicy,
  },
  render: () => html`<${Queue} />`,
};

const overrides = {
  baseBranches: ['main', 'release/next'],
  approvalHours: 24,
  approvalMode: 'standing',
  queueReviewedWork: true,
  mergeMethod: 'rebase',
  speculativeGroupSize: 1,
  checks: [
    ['npm', 'test'],
    ['node', 'tools/build.mjs', 'two words'],
  ],
};

/** @type {StoryObj<typeof SettingsCard>} */
export const Inherited = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const count = Object.keys(defaults).length;
    await expect(
      canvas.getAllByRole('button', { name: /^Override / })
    ).toHaveLength(count);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Override Approval mode' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Standing' }));
    await expect(canvas.getByText('1 override')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset Approval mode to inherited' })
    );
    await expect(canvas.getByText('Using inherited settings')).toBeVisible();
  },
};

/** @type {StoryObj<typeof SettingsCard>} */
export const Overridden = {
  render: () => html`<${Queue} initial=${overrides} />`,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Move check 2 up' })
    );
    await expect(canvas.getByRole('textbox', { name: 'check 1' })).toHaveValue(
      'node tools/build.mjs "two words"'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Remove check 2' })
    );
    await userEvent.click(canvas.getByRole('button', { name: 'npm run lint' }));
    await expect(canvas.getByRole('textbox', { name: 'check 2' })).toHaveValue(
      'npm run lint'
    );
  },
};
export const Disabled = {
  render: () => html`<${Queue} initial=${{ enabled: false }} />`,
};
export const ValidationError = {
  render: () =>
    html`<${Queue} initial=${{ approvalHours: 0, checks: [[]] }} />`,
};
export const ManyChecks = {
  render: () =>
    html`<${Queue}
      initial=${{ checks: Array.from({ length: 18 }, (_, index) => ['npm', 'run', 'test', '--', `--shard=${index + 1}/18`]) }}
    />`,
};
/** @type {StoryObj<typeof SettingsCard>} */
export const NarrowWidth = {
  globals: { viewport: { value: 'small', isRotated: false } },
  render: () => html`<${Queue} initial=${overrides} />`,
  play: async ({ canvasElement }) => {
    const card = within(canvasElement).getByRole('region', {
      name: 'Merge queue',
    });
    await expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  },
};

const rowCases = {
  checks: {
    kind: 'check',
    schema: { items: { type: 'array' } },
    items: [['first'], ['second']],
    pending: 'first "unfinished',
  },
  prePush: {
    kind: 'hook',
    schema: {
      items: { type: 'object', properties: { command: { type: 'array' } } },
    },
    items: [{ command: ['first'] }, { command: ['second'] }],
    pending: 'first "unfinished',
  },
  requiredReviewers: {
    kind: 'reviewer group',
    schema: {
      items: { type: 'object', properties: { reviewers: { type: 'array' } } },
    },
    items: [{ reviewers: [] }, { reviewers: [] }],
    pending: 'unfinished reviewer',
  },
};

/** @param {{name:keyof typeof rowCases}} props - Policy list under test */
function DraftList({ name }) {
  const { schema: listSchema, items } = rowCases[name];
  const initial = { policy: { [name]: items } };
  const draft = useDraftForm({
    key: name,
    serverValue: initial,
    fields: draftFields(initial, ['policy']),
  });
  return html`<${DraftFieldScope.Provider}
    value=${{ form: draft, path: `policy.${name}` }}
  >
    <${PolicyList}
      name=${name}
      schema=${listSchema}
      label=${name}
      value=${draft.values.policy[name]}
      onChange=${(/** @type {any[]} */ value) => draft.set('policy')({ [name]: value })}
    />
    <${DraftStatus} form=${draft} />
    <button
      type="button"
      disabled=${!draft.dirty}
      onClick=${() => draft.save(() => Promise.resolve())}
    >
      Save policy
    </button>
  <//>`;
}

/** @param {keyof typeof rowCases} name - Policy list under test
 * @returns {StoryObj<typeof SettingsCard>} Row reorder and deletion regression */
function unfinishedRow(name) {
  const { kind, pending } = rowCases[name];
  return {
    render: () =>
      html`<${DraftProvider} scope=${`policy-rows-${name}`}
        ><${DraftList} name=${name}
      /><//>`,
    play: async ({ canvas }) => {
      /** @param {number} index - Row position */
      const input = index =>
        name === 'checks'
          ? canvas.getByRole('textbox', { name: `check ${index}` })
          : within(
              canvas.getByRole('group', { name: `${kind} ${index}` })
            ).getByRole('textbox');
      await userEvent.clear(input(1));
      await userEvent.type(input(1), pending);
      await userEvent.click(
        canvas.getByRole('button', { name: `Move ${kind} 1 down` })
      );
      await expect(input(2)).toHaveValue(pending);
      await expect(input(1)).toHaveValue(
        name === 'requiredReviewers' ? '' : 'second'
      );
      await userEvent.click(
        canvas.getByRole('button', { name: `Remove ${kind} 2` })
      );
      const save = canvas.getByRole('button', { name: 'Save policy' });
      await userEvent.click(save);
      await expect(save).toBeDisabled();
    },
  };
}

export const CheckDraftMoves = unfinishedRow('checks');
export const HookDraftMoves = unfinishedRow('prePush');
export const ReviewerDraftMoves = unfinishedRow('requiredReviewers');
