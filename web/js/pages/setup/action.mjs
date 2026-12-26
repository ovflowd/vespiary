import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin } from '../../lib/rights.mjs';
import { navigate } from '../../lib/router.mjs';
import { authState } from '../../lib/session.mjs';

/** @import { Markup } from '../../types.d.ts' */

const labels = {
  skip: 'Skip setup',
  finish: 'Finish setup',
  restart: 'Run setup again',
};

/**
 * @param {{action:keyof typeof labels}} props - Owner action
 * @returns {Markup} The finish, skip, or restart control for setup
 */
export const WizardAction = ({ action }) => {
  const label = labels[action];
  const restart = action === 'restart';
  /** Reopening changes only the wizard, never the existing settings. */
  const run = async () => {
    if (action !== 'finish') {
      const confirmed = await confirmAction({
        title: `${label}?`,
        body: restart
          ? 'Reopen the wizard for owners and keep all current settings.'
          : 'Close setup for this instance. You can run it again under Settings → Instance → Advanced.',
        confirmLabel: label,
      });
      if (!confirmed) {
        return;
      }
    }
    const wizard = await api.post('/auth/wizard', {
      action: restart ? 'restart' : 'finish',
    });
    const state = authState.peek();
    if (state) {
      authState.value = { ...state, wizard };
      navigate(restart ? '/setup/providers' : '/', { replace: true });
    }
  };
  return html`<${ActionButton}
    class=${{ finish: 'primary', skip: 'ghost flush-start', restart: 'small' }[action]}
    opensDialog=${action !== 'finish'}
    onClick=${run}
    >${label}<//
  >`;
};

/** Show the restart action only to owners of a completed instance.
 * @returns {Markup} The setup restart option for an owner after setup is
 * complete
 */
export const SetupAdvanced = () =>
  isAdmin() && typeof authState.value?.wizard?.completedAt === 'number'
    ? html`<${Disclosure} card label="Advanced"
        ><${WizardAction} action="restart"
      /><//>`
    : null;
