import { SubmitButton } from '../../components/buttons/submit-button.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SetupCheck } from './first-passkey.mjs' */

/**
 * Asks for the setup code and checks it.
 *
 * @param
 * {{ code: string, setCode: (code: string) => void, onChecked: (check: SetupCheck) => void, onBack: () => void }}
 * props - The code typed, its setter, what to do with a right code's answer,
 * and the way back
 * @returns {Markup} The form
 */
export const CodeStep = ({ code, setCode, onChecked, onBack }) => {
  const form = useSubmit(async () => {
    const check = await api.post('/auth/setup/check', { code });
    onChecked(check);
  });

  return html`<form class="form" onSubmit=${form.onSubmit}>
    <${TextField}
      label="Setup code"
      value=${code}
      onInput=${setCode}
      required=${true}
      autocomplete="one-time-code"
      placeholder="ABCD-EFGH"
      mono=${true}
      hint=${html`Printed once in the daemon log at startup. Get a fresh one with <code>vespiary setup-code</code>. It is valid for 30 minutes.`}
    />
    <${FormError} message=${form.error} />
    <div class="setup-footer">
      <${FormActions}>
        <button type="button" class="ghost setup-back" onClick=${onBack}>
          <${Icon} name="back" />Back
        </button>
        <${SubmitButton} busy=${form.busy}>Continue<//>
      <//>
    </div>
  </form>`;
};
