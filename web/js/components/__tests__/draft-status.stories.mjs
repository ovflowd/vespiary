import { useState } from 'preact/hooks';
import { expect, userEvent, waitFor } from 'storybook/test';

import { html } from '../../lib/html.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { ChipsField } from '../chips-field.mjs';
import {
  DraftConflict,
  DraftFieldScope,
  DraftProvider,
  DraftStatus,
} from '../draft-status.mjs';
import { TextField } from '../fields/text-field.mjs';
import { FormError } from '../ui/form-error.mjs';

/** @import { VNode } from 'preact' */
/** @import { StoryObj } from '@storybook/preact-vite' */

const initial = { name: 'Original', branch: 'main', labels: [], secret: '' };

/**
 * @param {{state: string, remote: typeof initial}} props - Scenario and live state
 * @returns {VNode} Markup for “Name”.
 */
function Editor({ state, remote }) {
  const draft = useDraftForm({
    key: 'story-form',
    entityId: state,
    serverValue: remote,
    fields: draftFields(initial, ['secret']),
  });
  const [results, setResults] = useState('');
  const [release, setRelease] = useState(
    /** @type {{send: () => void} | null} */ (null)
  );
  /** Simulates an independent settings section failing after the first saves. */
  const save = async () => {
    const saved = await draft.save(
      async () => {
        if (state === 'late') {
          await new Promise(resolve =>
            setRelease({ send: () => resolve(undefined) })
          );
        }
      },
      { only: ['name', 'labels', 'secret'] }
    );
    if (state === 'partial' && saved) {
      setResults('Details saved. Branch failed.');
    }
  };
  return html`<div class="form">
    <${TextField}
      label="Name"
      value=${draft.values.name}
      onInput=${draft.set('name')}
    />
    <${TextField}
      label="Branch"
      value=${draft.values.branch}
      onInput=${draft.set('branch')}
    />
    <${TextField}
      label="Secret"
      type="password"
      value=${draft.values.secret}
      onInput=${draft.set('secret')}
    />
    <${ChipsField}
      label="Labels"
      values=${draft.values.labels}
      onChange=${draft.set('labels')}
      draftEntry=${{ form: draft, path: 'labels' }}
    />
    <${DraftStatus} form=${draft} />
    <${FormError} message=${results} />
    ${
      results &&
      html`<button
        onClick=${async () => {
          await draft.save(() => Promise.resolve(), { only: ['branch'] });
          setResults('');
        }}
      >
        Retry branch
      </button>`
    }
    <button disabled=${!draft.dirty || draft.busy} onClick=${save}>Save</button>
    ${release && html`<button onClick=${release.send}>Deliver response</button>`}
  </div>`;
}

/**
 * @param {{state: string}} props - Scenario
 * @returns {VNode} Markup for the draft provider.
 */
function Demo({ state }) {
  const [show, toggle] = useState(true);
  const [modified, setModified] = useState(false);
  return html`<div class="stack">
    <button onClick=${() => toggle(current => !current)}>
      ${show ? 'Switch section' : 'Return to form'}
    </button>
    <button onClick=${() => setModified(true)}>Server refresh</button>
    ${
      show &&
      html`<${DraftProvider} scope=${`draft-story-${state}`}>
        <${Editor}
          state=${state}
          remote=${modified ? { ...initial, name: 'Refreshed', branch: 'trunk' } : initial}
        />
      <//>`
    }
  </div>`;
}

/**
 * @param {string} state - Scenario name
 * @returns {() => VNode} A renderer configured for the named scenario.
 */
const render = state => () => html`<${Demo} state=${state} />`;

export default {
  title: 'Forms/DraftStatus',
  component: DraftStatus,
  subcomponents: { DraftConflict, DraftFieldScope, DraftProvider },
};

/** @type {StoryObj<typeof DraftStatus>} */
export const Dirty = {
  render: render('dirty'),
  play: async ({ canvas }) => {
    const input = canvas.getByLabelText('Name');
    await userEvent.type(input, ' draft');
    await expect(input).toHaveValue('Original draft');
    await expect(canvas.getByRole('button', { name: 'Save' })).toBeEnabled();
    await userEvent.type(canvas.getByLabelText('Secret'), 'temporary password');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Switch section' })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Return to form' })
    );
    await expect(canvas.getByLabelText('Name')).toHaveValue('Original draft');
    await expect(canvas.getByLabelText('Secret')).toHaveValue('');
  },
};

/** @type {StoryObj<typeof DraftStatus>} */
export const Conflict = {
  render: render('conflict'),
  play: async ({ canvas }) => {
    const name = canvas.getByLabelText('Name');
    await userEvent.type(name, ' draft');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Server refresh' })
    );
    await expect(name).toHaveValue('Original draft');
    await expect(canvas.getByLabelText('Branch')).toHaveValue('trunk');
    await expect(canvas.getByRole('status')).toHaveTextContent(
      'changed elsewhere'
    );
    await userEvent.click(canvas.getByRole('button', { name: 'Keep mine' }));
    await expect(canvas.queryByRole('status')).toBeNull();
  },
};

/** @type {StoryObj<typeof DraftStatus>} */
export const Unfinished = {
  render: render('unfinished'),
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByLabelText('Labels'), 'pending label');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(canvas.getByRole('alert')).toHaveTextContent(
      'You have an unfinished entry'
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Switch section' })
    );
    await userEvent.click(
      canvas.getByRole('button', { name: 'Return to form' })
    );
    await expect(canvas.getByLabelText('Labels')).toHaveValue('pending label');
  },
};

/** @type {StoryObj<typeof DraftStatus>} */
export const FailedSection = {
  render: render('partial'),
  play: async ({ canvas }) => {
    await userEvent.type(canvas.getByLabelText('Name'), ' draft');
    await userEvent.type(canvas.getByLabelText('Branch'), '-candidate');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await expect(
      canvas.getByText('Details saved. Branch failed.')
    ).toBeVisible();
    await expect(canvas.getByLabelText('Branch')).toHaveValue('main-candidate');
    await userEvent.click(canvas.getByRole('button', { name: 'Retry branch' }));
    await expect(canvas.getByRole('button', { name: 'Save' })).toBeDisabled();
  },
};

/** @type {StoryObj<typeof DraftStatus>} */
export const LateSave = {
  render: render('late'),
  play: async ({ canvas }) => {
    const input = canvas.getByLabelText('Name');
    await userEvent.type(input, ' first');
    await userEvent.click(canvas.getByRole('button', { name: 'Save' }));
    await userEvent.type(input, ' second');
    await userEvent.click(
      canvas.getByRole('button', { name: 'Deliver response' })
    );
    await expect(input).toHaveValue('Original first second');
    await waitFor(() =>
      expect(canvas.getByRole('button', { name: 'Save' })).toBeEnabled()
    );
  },
};
