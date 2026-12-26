import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { DraftStatus } from '../../components/draft-status.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { FormLock } from '../../components/fields/form-lock.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { ProviderFallback } from '../../components/provider-fallback.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { StartFailure } from '../../components/terms.mjs';
import { FormError } from '../../components/ui/form-error.mjs';
import { api, ApiError } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { MODE_OPTIONS, settingName } from '../../lib/setting-names.mjs';
import { toast } from '../../lib/toast.mjs';
import { draftFields, useDraftForm } from '../../lib/use-draft-form.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Submission, Markup } from '../../types.d.ts' */

/**
 * Offers to restart an orchestrator after its settings were saved.
 *
 * @param {string} id - The orchestrator
 * @returns {Promise<void>}
 */
export const offerRestart = async id => {
  const restart = await confirmAction({
    title: `Saved. Restart orchestrator ${id} now?`,
    body: 'The change takes effect on restart. Restarting interrupts the current turn. The same provider and account can resume the conversation.',
    confirmLabel: 'Restart now',
  });
  if (restart) {
    await api.post(`/orchestrators/${encodeURIComponent(id)}/restart`, {});
  }

  toast(
    restart
      ? 'Orchestrator restarting.'
      : 'Saved; it applies on the next restart.',
    'ok'
  );
};

/**
 * The provider, model, mode and enabled fields.
 *
 * @param {{ draft: any,setDraft:(draft:any)=>void, set: (key: string, value: unknown) => void }} props
 * - The edited section and its setter
 * @returns {Markup} The fields
 */
const SwitchFields = ({ draft, set, setDraft }) => {
  return html`<div class="form-grid">
      <${TargetFields}
        role="orchestrator"
        target=${draft}
        onChange=${setDraft}
      />
      <${SelectField}
        label="Mode"
        value=${draft.mode}
        onChange=${(/** @type {string} */ value) => set('mode', value)}
        options=${MODE_OPTIONS}
      />
    </div>
    <${ProviderFallback} target=${draft} onChange=${setDraft} />
    <${CheckField}
      label=${settingName('orchestrator.enabled')}
      hint="Off keeps it stopped; queued jobs still run."
      checked=${draft.enabled}
      onChange=${(/** @type {boolean} */ value) => set('enabled', value)}
    />`;
};

/**
 * Provider, model, mode and switch of one orchestrator; a change takes effect
 * on restart.
 *
 * @param {{ id: string, status: any, onSaved: () => void }} props - The
 * orchestrator, its status (for the current values) and a save handler
 * @returns {Markup} The form
 */
export const SwitchForm = ({ id, status, onSaved }) => {
  const initial = configured(status);
  const edits = useDraftForm({
    key: 'orchestrator-target',
    entityId: id,
    serverValue: initial,
    revision: status?.revision,
    fields: draftFields(initial),
  });
  const draft = edits.values;
  const form = useOrchestratorSave(id, edits, onSaved);

  if (!status) {
    return html`<${SkeletonCard} shape="form" />`;
  }

  /** @param {string} key - Field name
   * @param {unknown} value - Its new value
   * @returns {void} No value
   */
  const set = (key, value) => edits.set(key)(value);

  return html`<form class="form orchestrator-switch" onSubmit=${form.onSubmit}>
    <${FormLock} busy=${form.busy}>
      <p class="muted">
        Changes to the model, account and mode take effect on restart.
      </p>
      ${
        initial.account &&
        html`<${ActionButton}
          onClick=${async () => {
            await api.patch(`/orchestrators/${encodeURIComponent(id)}`, {
              account: null,
              accountFailover: false,
            });
            onSaved();
          }}
          >Switch to Automatic<//
        >`
      }
      <${SwitchFields} setDraft=${edits.replace} draft=${draft} set=${set} />
      <${DraftStatus} form=${edits} />
      <${FormError}
        message=${form.error && html`<${StartFailure} source=${{ error: form.error, provider: draft.provider }} />`}
      />
      <${FormActions}>
        <a class="button" href=${href('/settings/orchestrator')}
          ><${Icon} name="settings" />All orchestrator settings</a
        >
        <button
          type="submit"
          class="primary"
          disabled=${form.busy || !edits.dirty}
          aria-busy=${form.busy ? 'true' : undefined}
        >
          Save
        </button>
      <//>
    <//>
  </form>`;
};

/** @param {string} id - Edited orchestrator
 * @param {ReturnType<typeof useDraftForm>} edits - Target and mode
 * @param {() => void} onSaved - Refresh the live fleet
 * @returns {Submission} Submission state and handlers for saving the
 * orchestrator settings
 */
function useOrchestratorSave(id, edits, onSaved) {
  return useSubmit(async () => {
    let restart = false;
    let saved;
    try {
      saved = await edits.save(
        async ({ patch, values, revision }) => {
          if (revision === undefined) {
            for (const key of [
              'provider',
              'model',
              'effort',
              'mode',
              'enabled',
            ]) {
              patch[key] = values[key];
            }
          }
          for (const key of ['effort', 'model']) {
            if (key in patch) {
              patch[key] ||= null;
            }
          }
          const result = await api.patch(
            `/orchestrators/${encodeURIComponent(id)}`,
            patch,
            {
              headers:
                revision === undefined
                  ? undefined
                  : { 'if-match': String(revision) },
            }
          );
          // Where it may move is read at the next outage, not at its start.
          restart =
            values.enabled &&
            Object.keys(patch).some(key => key !== 'fallbacks');
          return { value: configured(result), revision: result.revision };
        },
        { reloadConflict: true }
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        onSaved();
      }
      throw error;
    }
    if (saved) {
      if (restart) {
        await offerRestart(id);
      }
      onSaved();
    }
  });
}

/**
 * @param {any} status - Live or stopped orchestrator
 * @returns {{
 * account: string | null;
 * accountFailover: boolean;
 * fallbacks: object | null;
 * provider: string;
 * effort: string | null;
 * model: string | null;
 * mode: string;
 * enabled: boolean
 * }} Editable values for the configured orchestrator target
 */
function configured(status) {
  const current = status?.configured ?? status ?? {};
  return {
    account: current.account ?? null,
    accountFailover: current.accountFailover ?? false,
    fallbacks: current.fallbacks ?? null,
    provider: current.provider,
    effort: current.effort ?? '',
    model: current.model ?? '',
    mode: current.mode,
    enabled: status?.enabled,
  };
}
