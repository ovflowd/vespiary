import { useEffect, useRef } from 'preact/hooks';

import { SkeletonCard } from '../components/skeleton.mjs';
import { api } from '../lib/api.mjs';
import { DraftScope } from '../lib/draft-scope.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { navigate } from '../lib/router.mjs';
import { authState } from '../lib/session.mjs';
import { toastError } from '../lib/toast.mjs';
import { WizardAction } from './setup/action.mjs';
import { AgentsStep } from './setup/agents-step.mjs';
import { loadWizardChecks } from './setup/checks.mjs';
import { DoneStep } from './setup/done-step.mjs';
import { SetupFrame } from './setup/frame.mjs';
import { MessagingStep } from './setup/messaging-step.mjs';
import {
  AccountsStep,
  PeopleStep,
  ProjectStep,
} from './setup/simple-steps.mjs';
import { resumeStep, skippedSteps, STEPS, stepStates } from './setup/steps.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { StepInfo } from './setup/steps.mjs' */

/**
 * @typedef {object} StepProps
 * @property {() => void} onChange - Rechecks the steps after a change
 * @property {Record<string, boolean>} checks - Which steps are done
 * @property {Set<string>} skipped - The steps skipped
 */

/** The component of each step the signed-in wizard shows. */
const STEP_VIEWS =
  /** @type {Record<string, (props: StepProps) => Markup>} */ ({
    providers: AgentsStep,
    accounts: AccountsStep,
    project: ProjectStep,
    messaging: MessagingStep,
    people: PeopleStep,
    done: DoneStep,
  });

/** The last step's heading and drawing while jobs cannot run yet. */
const ALMOST = {
  title: 'Almost there',
  why: 'Jobs need a provider account and a project before they can run.',
  scene: 'almost',
};

/**
 * Which steps are done, kept from the last check while a new one runs, so the
 * step markers do not empty and refill on every step.
 *
 * @param {string} step - The step open now: opening another rechecks
 * @returns {{ checks: Record<string, boolean>, loaded: boolean, reload: () => Promise<void> }}
 * The checks, whether one has finished, and a recheck
 */
const useChecks = step => {
  const resource = useResource(loadWizardChecks, [step]);
  const last = useRef(/** @type {Record<string, boolean> | null} */ (null));
  if (resource.data) {
    last.current = resource.data;
  }

  const checks = last.current ?? {};
  const others = STEPS.filter(item => item.id !== 'done');

  return {
    checks: { ...checks, done: others.every(item => checks[item.id]) },
    loaded: last.current !== null || resource.error !== null,
    reload: resource.reload,
  };
};

/** @param {string} step - A known, signed-in setup page */
async function saveProgress(step) {
  const state = authState.peek();
  if (state?.wizard?.completedAt !== null || state.wizard.step === step) {
    return;
  }
  const wizard = { ...state.wizard, step };
  authState.value = { ...state, wizard };
  try {
    await api.post('/auth/wizard', {
      action: 'progress',
      step,
      skipped: wizard.skipped,
    });
  } catch (error) {
    toastError(error);
  }
}

/**
 * The setup wizard after the first passkey, one step per page. `/setup` and
 * an unknown step resume at the last page visited.
 *
 * @param {{ step?: string }} props - The step, from `/setup/:step`
 * @returns {Markup} The page
 */
export const SetupPage = ({ step = '' }) => {
  const known = Object.hasOwn(STEP_VIEWS, step);
  const { checks, loaded, reload } = useChecks(step);
  const skipped = skippedSteps();

  useEffect(() => {
    if (known) {
      void saveProgress(step);
    }
  }, [step]);
  useEffect(() => {
    if (!known && loaded) {
      navigate(
        `/setup/${authState.peek()?.wizard?.step ?? resumeStep(checks, skippedSteps())}`,
        {
          replace: true,
        }
      );
    }
  }, [known, loaded]);

  if (!known) {
    return html`<${SkeletonCard}
      shape="form"
      label="Finding where you left off…"
    />`;
  }

  if (step === 'done' && !loaded) {
    return html`<${SkeletonCard} shape="form" />`;
  }

  const info = /** @type {StepInfo} */ (STEPS.find(item => item.id === step));
  const View = /** @type {(props: StepProps) => Markup} */ (STEP_VIEWS[step]);
  const states = stepStates(checks, skipped, step);
  const head =
    step === 'done' && !(checks.accounts && checks.project)
      ? ALMOST
      : { title: info.title, why: info.why, scene: step };

  return html`<${SetupFrame}
    current=${step}
    states=${states}
    scene=${head.scene}
    title=${head.title}
    why=${head.why}
  >
    <${DraftScope} key=${step} name=${`setup:${step}`}>
      <${View} onChange=${reload} checks=${checks} skipped=${skipped} />
    <//>
    ${step !== 'done' && html`<${WizardAction} action="skip" />`}
  <//>`;
};
