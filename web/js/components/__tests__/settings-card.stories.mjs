import { useState } from 'preact/hooks';
import { expect, fn, userEvent, within } from 'storybook/test';
import { z } from 'zod';

import { mergeQueueSchema } from '../../../../src/config/sections/merge-queue.mjs';
import { html } from '../../lib/html.mjs';
import { MergeContext } from '../../lib/queue-resource.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { ProjectPolicy } from '../../pages/settings/merge-project.mjs';
import {
  DraftFieldScope,
  DraftProvider,
  DraftStatus,
} from '../draft-status.mjs';
import { PolicyField, PolicyGroups, Toggle } from '../policy-fields.mjs';
import { PolicyList } from '../policy-list.mjs';
import { InheritedField, SettingRow, SettingsCard } from '../settings-card.mjs';

/** @import { VNode } from 'preact' */
/** @import {Meta,StoryObj} from '@storybook/preact-vite' */

const defaults = mergeQueueSchema.parse({ enabled: true });
const schema = z.toJSONSchema(mergeQueueSchema, { io: 'input' });

const saved = fn();

/**
 * @param {{initial?:Record<string,any>,off?:boolean,onPatch?:(patch:any)=>void}} props - Interactive sparse draft, and whether the global queue is off
 * @returns {VNode} Markup for the project policy.
 */
const Queue = ({ initial = {}, off, onPatch }) => {
  const [patch, setPatch] = useState(initial);
  /** @param {any} next - Edited overrides */
  const edit = next => {
    setPatch(next);
    onPatch?.(next);
  };
  return html`<${ProjectPolicy}
    project=${{ id: 'demo', name: 'vespiary' }}
    patch=${patch}
    edit=${edit}
    defaults=${off ? { ...defaults, enabled: false } : defaults}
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
    Toggle,
  },
  render: () => html`<${Queue} />`,
};

const overrides = {
  baseBranches: ['main', 'release/next'],
  approvalHours: 24,
  approvalMode: 'standing',
  queueReviewedWork: true,
  mergeMethod: 'rebase',
  checks: [
    ['npm', 'test'],
    ['node', 'tools/build.mjs', 'two words'],
  ],
};

/** @type {StoryObj<typeof SettingsCard>} */
export const Inherited = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const card = /** @type {HTMLElement} */ (
      canvasElement.querySelector('.settings-card')
    );
    // The card's own surface shows wherever no setting is.
    const grid = card.querySelector('.settings-grid');
    await expect(
      getComputedStyle(/** @type {Element} */ (grid)).backgroundColor
    ).toBe('rgba(0, 0, 0, 0)');
    await expect(card.innerText).not.toMatch(/inherit|override/i);
    await userEvent.click(
      canvas.getByRole('button', { name: 'Change Approval needed' })
    );
    await expect(
      canvas.getByRole('button', { name: 'For each change' })
    ).toHaveFocus();
    await userEvent.click(canvas.getByRole('button', { name: 'Standing' }));
    await expect(canvas.getByText('1 changed')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset Approval needed' })
    );
    await expect(canvas.queryByText('1 changed')).toBeNull();
    await expect(
      canvas.queryByRole('button', { name: 'Reset all' })
    ).toBeNull();
  },
};

/**
 * A switch stores what it shows, also when that is the global value, so a
 * later change of the default does not reach the project.
 *
 * @type {StoryObj<typeof SettingsCard>}
 */
export const PinnedSwitch = {
  render: () => html`<${Queue} off onPatch=${saved} />`,
  play: async ({ canvas }) => {
    const enabled = canvas.getByRole('switch', { name: 'Enabled' });
    await userEvent.click(enabled);
    await expect(saved).toHaveBeenLastCalledWith({ enabled: true });
    await userEvent.click(enabled);
    await expect(saved).toHaveBeenLastCalledWith({ enabled: false });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Reset Enabled' })
    );
    await expect(saved).toHaveBeenLastCalledWith({});
    await userEvent.click(canvas.getByRole('button', { name: 'Pin Enabled' }));
    await expect(saved).toHaveBeenLastCalledWith({ enabled: false });
    await expect(enabled).toHaveFocus();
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
export const JobChecks = {
  render: () => html`<${Queue} onPatch=${saved} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Same as the queue')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Change Shorter checks for jobs' })
    );
    await expect(saved).toHaveBeenLastCalledWith({ jobChecks: [] });
    await userEvent.click(
      canvas.getByRole('button', { name: 'Add job check' })
    );
    await userEvent.type(
      canvas.getByRole('textbox', { name: 'job check 1' }),
      'npm run test:changed'
    );
    await expect(saved).toHaveBeenLastCalledWith({
      jobChecks: [['npm', 'run', 'test:changed']],
    });
  },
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

/**
 * @param {{name:keyof typeof rowCases}} props - Policy list under test
 * @returns {VNode} Markup for the policy list.
 */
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
      /**
       * @param {number} index - Row position
       * @returns {HTMLElement} The row element at the requested position.
       */
      const input = index =>
        name === 'checks'
          ? canvas.getByRole('textbox', { name: `check ${index}` })
          : within(
              canvas.getByRole('group', {
                name: new RegExp(`^${kind} ${index}$`, 'i'),
              })
            ).getByRole('textbox', {
              name: name === 'prePush' ? 'Command' : 'Reviewers',
            });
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

/** @type {StoryObj<typeof SettingsCard>} */
export const LandingCadence = {
  render: () =>
    html`<${Queue}
      initial=${{ approvalMode: 'automatic', requiredChecks: ['build', 'test'] }}
    />`,
  play: async ({ canvas }) => {
    await expect(
      canvas.getByRole('button', { name: 'Automatic' })
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      canvas.getByRole('button', { name: 'Remove build' })
    ).toBeVisible();
  },
};

/** @param {'automatic'|'standing'} approvalMode - Saved grant mode
 * @param {string} action - Owner action shown for that mode
 * @returns {StoryObj<typeof SettingsCard>} Saved grant is off and can be activated */
const grantOff = (approvalMode, action) => ({
  render: () => {
    const initial = {
      approvalMode,
      approvalHours: 8,
      requiredChecks: ['build', 'test'],
    };
    const lane = {
      ...initial,
      project: 'demo',
      key: 'main',
      name: 'vespiary',
      base: 'main',
      checks: [['npm', 'test']],
      entries: [],
    };
    const value = {
      data: [lane],
      loading: false,
      error: null,
      reload: fn(),
      replace: fn(),
    };
    return html`<${MergeContext.Provider} value=${value}
      ><${Queue} initial=${initial}
    /><//>`;
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Landing grant is off')).toBeVisible();
    await expect(canvas.getByRole('button', { name: action })).toBeVisible();
  },
});
export const GrantOff = grantOff('automatic', 'Enable automatic landing');
export const StandingGrantOff = grantOff('standing', 'Approve for 8 h');

/** Who manages the project reads the state here, and revokes on the queue.
 * @type {StoryObj<typeof SettingsCard>} */
export const GrantForManager = {
  ...GrantOff,
  parameters: {
    rights: { admin: false, actions: ['operate', 'manage'], projects: null },
  },
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Automatic landing · Off')).toBeVisible();
    await expect(
      canvas.queryByRole('button', { name: 'Enable automatic landing' })
    ).toBeNull();
  },
};

/** @type {StoryObj<typeof SettingsCard>} */
export const FirstFixModel = {
  render: () => html`<${Queue} onPatch=${saved} />`,
  play: async ({ canvas }) => {
    await expect(canvas.getByText('Job model')).toBeVisible();
    await userEvent.click(
      canvas.getByRole('button', { name: 'Change First fix model' })
    );
    const input = canvas.getByRole('textbox', { name: 'First fix model' });
    await userEvent.type(input, 'claude:other');
    await expect(saved).toHaveBeenLastCalledWith({
      firstFixModel: 'claude:other',
    });
    await userEvent.clear(input);
    await expect(saved).toHaveBeenLastCalledWith({ firstFixModel: '' });
  },
};

/** @type {StoryObj<typeof SettingsCard>} */
export const LocalRepairModel = {
  render: () => html`<${Queue} onPatch=${saved} />`,
  play: async ({ canvas }) => {
    const name = 'Local model for simple conflicts';
    await userEvent.click(
      canvas.getByRole('button', { name: `Change ${name}` })
    );
    await userEvent.type(
      canvas.getByRole('textbox', { name }),
      'ollama:qwen3:8b'
    );
    await expect(saved).toHaveBeenLastCalledWith({
      localRepairModel: 'ollama:qwen3:8b',
    });
  },
};
