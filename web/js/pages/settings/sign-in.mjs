import { useState } from 'preact/hooks';

import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { patchSection } from '../../lib/settings.mjs';
import { toast } from '../../lib/toast.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { SettingsEntry, Markup } from '../../types.d.ts' */

/**
 * The two timers of a browser session. The rest of the daemon's `dashboard`
 * section, which can lock everybody out, stays with the command line.
 *
 * @param {{ entry: SettingsEntry, reload: () => unknown }} props - The stored
 * section, and what reads it again
 * @returns {Markup} The form
 */
const SignInForm = ({ entry, reload }) => {
  const [confirmation, setConfirmation] = useState(
    String(entry.value.confirmationMinutes)
  );
  const [session, setSession] = useState(String(entry.value.sessionTtlHours));
  const submission = useSubmit(async () => {
    const patch = {
      confirmationMinutes: Number(confirmation),
      sessionTtlHours: Number(session),
    };
    await patchSection('dashboard', patch, entry.version);
    await reload();
    toast('Sign-in settings saved.', 'ok');
  });

  return html`<${SubmitForm} submission=${submission}>
    <div class="form-grid">
      <${TextField}
        label="Ask for the passkey again after (min)"
        hint="1 to 60. Longer lets whoever uses a signed-in browser act without the passkey for longer. Changing it takes a passkey used in the last 10 minutes."
        type="number"
        min=${1}
        max=${60}
        required
        value=${confirmation}
        onInput=${setConfirmation}
      />
      <${TextField}
        label="Sign out when unused for (hours)"
        hint="1 to 8760."
        type="number"
        min=${1}
        max=${8760}
        required
        value=${session}
        onInput=${setSession}
      />
    </div>
    <${FormFooter}
      busy=${submission.busy}
      error=${submission.error}
      label="Save"
    />
  <//>`;
};

/** How long a passkey confirmation and an unused session last, for everybody.
 * @returns {Markup} The card an owner changes them in */
export const SignInSettings = () => {
  const settings = useResource(
    signal => api.get('/settings/dashboard', { signal }),
    [],
    { events: ['settings.*'] }
  );

  if (settings.loading) {
    return html`<${SkeletonCard} shape="form" label="Loading sign-in" />`;
  }

  return html`<${Card} title="Sign-in">
    <${ErrorNotice} error=${settings.error} retry=${settings.reload} />
    ${
      settings.data &&
      html`<${SignInForm}
        key=${settings.data.version}
        entry=${settings.data}
        reload=${settings.reload}
      />`
    }
  <//>`;
};
