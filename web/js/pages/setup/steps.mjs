import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { Icon } from '../../components/icons.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { html } from '../../lib/html.mjs';
import { href, navigate } from '../../lib/router.mjs';
import { authState } from '../../lib/session.mjs';
import { usePrefixedId } from '../../lib/use-prefixed-id.mjs';
import { WizardAction } from './action.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @typedef {object} StepInfo
 * @property {string} id - Its path segment under `/setup`
 * @property {string} label - Its name in the step list
 * @property {string} title - Its heading
 * @property {string} why - One line on what it is for
 * @property {string} [later] - Where to do it after skipping it
 */

/** @typedef {'done' | 'skipped' | 'current' | 'todo'} StepState */

/** The wizard's steps, in order. */
export const STEPS = /** @type {StepInfo[]} */ ([
  {
    id: 'passkey',
    label: 'Passkey',
    title: 'Create your passkey',
    why: 'It is how you sign in to this dashboard.',
  },
  {
    id: 'providers',
    label: 'Agents',
    title: 'Choose your agents',
    why: 'One agent coordinates the work. The swarm runs jobs.',
    later: 'Settings → Orchestrator and Swarm',
  },
  {
    id: 'accounts',
    label: 'Accounts',
    title: 'Add provider accounts',
    why: 'Agents use these accounts to sign in to their providers.',
    later: 'Integrations → Agents',
  },
  {
    id: 'project',
    label: 'Project',
    title: 'Register a project',
    why: 'Choose a Git repository or a local folder for your jobs.',
    later: 'the Projects page',
  },
  {
    id: 'messaging',
    label: 'Chat',
    title: 'Connect a chat channel',
    why: 'Follow progress and answer questions from your chat app.',
    later: 'Integrations → Chat',
  },
  {
    id: 'people',
    label: 'People',
    title: 'Add people',
    why: 'Choose who may talk to Vespiary, and what they may do.',
    later: 'the People page',
  },
  {
    id: 'done',
    label: 'Done',
    title: 'Your hive is ready',
    why: 'What is set up, and where to go next.',
  },
]);

/** The instance's skipped steps for this run.
 * @returns {Set<string>} The IDs of setup steps that were skipped
 */
export const skippedSteps = () =>
  new Set(authState.value?.wizard?.skipped ?? []);

/**
 * Remembers that a step was skipped, or forgets it once it is done.
 *
 * @param {string} id - The step
 * @param {boolean} skipped - Whether it is skipped now
 * @returns {void}
 */
export const markSkipped = (id, skipped) => {
  const steps = skippedSteps();
  if (skipped) {
    steps.add(id);
  } else {
    steps.delete(id);
  }

  const state = authState.peek();
  if (state?.wizard) {
    authState.value = {
      ...state,
      wizard: { ...state.wizard, skipped: [...steps] },
    };
  }
};

/**
 * The state of each step: done when its check passes, whatever its place in
 * the list, then current, skipped when it was skipped, or still to do.
 *
 * @param {Record<string, boolean>} checks - Which steps' checks pass
 * @param {Set<string>} skipped - The steps skipped
 * @param {string} current - The step open now
 * @returns {Record<string, StepState>} Each step's state
 */
export const stepStates = (checks, skipped, current) =>
  Object.fromEntries(
    STEPS.map(({ id }) => {
      if (checks[id]) {
        return [id, 'done'];
      }

      if (id === current) {
        return [id, 'current'];
      }

      return [id, skipped.has(id) ? 'skipped' : 'todo'];
    })
  );

/**
 * Where `/setup` resumes: the first step neither done nor skipped, or the
 * last one when every step is.
 *
 * @param {Record<string, boolean>} checks - Which steps' checks pass
 * @param {Set<string>} skipped - The steps skipped
 * @returns {string} The step's id
 */
export const resumeStep = (checks, skipped) =>
  STEPS.find(
    ({ id }) =>
      id !== 'passkey' && id !== 'done' && !checks[id] && !skipped.has(id)
  )?.id ?? 'done';

/**
 * The step after another.
 *
 * @param {string} id - A step
 * @returns {StepInfo | undefined} The next one
 */
const nextOf = id => STEPS[STEPS.findIndex(item => item.id === id) + 1];

/**
 * The link back to the step before, if there is one to go back to: the
 * passkey is never one.
 *
 * @param {{ step: string }} props - The step
 * @returns {Markup} The link, or nothing
 */
const BackLink = ({ step }) => {
  const previous = STEPS[STEPS.findIndex(item => item.id === step) - 1];
  if (!previous || previous.id === 'passkey') {
    return null;
  }

  return html`<a
    class="button ghost setup-back"
    href=${href(`/setup/${previous.id}`)}
    ><${Icon} name="back" />Back</a
  >`;
};

/**
 * Where a skipped step can be done later, and the link that skips it.
 *
 * @param {string} step - The step
 * @returns {{ note: Markup, link: Markup }} The note and the link
 */
const skipParts = step => {
  const info = STEPS.find(item => item.id === step);
  const next = nextOf(step);

  return {
    note: info?.later
      ? html`<p class="muted small">
          You can do this later under ${info.later}.
        </p>`
      : null,
    link: next
      ? html`<a
          class="button"
          href=${href(`/setup/${next.id}`)}
          onClick=${() => markSkipped(step, true)}
          >Skip for now</a
        >`
      : null,
  };
};

/**
 * Back, skip and continue at the bottom of a step. Continue inside a form
 * submits it; otherwise it moves on, or says what is missing when the step
 * needs something first, in place of the note on where to do it later.
 *
 * @param
 * {{ step: string, missing?: string | null, nextLabel?: string, skippable?: boolean, submit?: boolean, busy?: boolean }}
 * props - The step, what it still needs before it can continue, the continue
 * label, whether it can be skipped, whether continue submits a form, and
 * whether that form is saving
 * @returns {Markup} The action row
 */
export const StepFooter = ({
  step,
  missing = null,
  nextLabel = 'Continue',
  skippable = false,
  submit = false,
  busy = false,
}) => {
  const [error, setError] = useState(/** @type {string | null} */ (null));
  const next = nextOf(step);
  const skip = skippable ? skipParts(step) : { note: null, link: null };

  /** Moves on, or says what the step still needs. */
  const proceed = () => {
    if (missing) {
      setError(missing);

      return;
    }

    markSkipped(step, false);
    navigate(`/setup/${next?.id}`);
  };

  return html`<div class="setup-footer">
    ${error && missing ? html`<${FormError} message=${error} />` : skip.note}
    <${FormActions}>
      <${WizardAction} action="skip" /><span class="spacer"></span>
      <div class="row control-row">
        <${BackLink} step=${step} />
        ${skip.link}
        ${next && (submit ? html`<${SubmitButton} busy=${busy}>${nextLabel}<//>` : html`<${ActionButton} class="primary" disabled=${busy} onClick=${proceed}>${nextLabel}<//>`)}
      </div>
    <//>
  </div>`;
};

/**
 * A titled part of a step, flat on the step's panel rather than a card in it.
 *
 * @param {{ title: Markup, children: Markup }} props - Its heading and content
 * @returns {Markup} The section
 */
export const StepSection = ({ title, children }) => {
  const id = usePrefixedId('setup-section');

  return html`<section class="setup-section" aria-labelledby=${id}>
    <h2 id=${id}>${title}</h2>
    ${children}
  </section>`;
};
