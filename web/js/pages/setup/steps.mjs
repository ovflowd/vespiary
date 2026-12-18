import { FormActions } from '../../components/fields.mjs';
import { Icon } from '../../components/icons.mjs';
import { html } from '../../lib/html.mjs';
import { href, navigate } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The wizard's steps, in order. */
export const STEPS = [
  { id: 'passkey', label: 'Passkey' },
  { id: 'providers', label: 'Agents' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'project', label: 'First project' },
  { id: 'messaging', label: 'Chat channel' },
  { id: 'people', label: 'People' },
  { id: 'done', label: 'Done' },
];

/**
 * Back, skip and continue links at the bottom of a step.
 *
 * @param
 * {{ step: string, canContinue?: boolean, nextLabel?: string, skippable?: boolean }}
 * props - The step, whether it may continue, the continue label, and whether it
 * can be skipped
 * @returns {Markup} The action row
 */
export const StepFooter = ({
  step,
  canContinue = true,
  nextLabel = 'Continue',
  skippable,
}) => {
  const index = STEPS.findIndex(item => item.id === step);
  const previous = STEPS[index - 1];
  const next = STEPS[index + 1];

  return html`<${FormActions}>
    ${previous && previous.id !== 'passkey' ? html`<a class="button" href=${href(`/setup/${previous.id}`)}><${Icon} name="back" />Back</a>` : null}
    ${skippable && next ? html`<a class="button ghost" href=${href(`/setup/${next.id}`)}>Skip for now</a>` : null}
    ${
      next
        ? html`<button
            type="button"
            class="primary"
            disabled=${!canContinue}
            onClick=${() => navigate(`/setup/${next.id}`)}
          >
            ${nextLabel}
          </button>`
        : null
    }
  <//>`;
};
