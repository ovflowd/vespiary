import { useEffect } from 'preact/hooks';

import { useResource, useSubmit } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { forgetProviderModels } from '../lib/provider-models.mjs';
import { HINTS } from '../lib/settings-labels.mjs';
import { loadSection, patchSection } from '../lib/settings.mjs';
import { toast, toastError } from '../lib/toast.mjs';
import { useDraftForm } from '../lib/use-draft-form.mjs';
import { DialogActions, Modal } from './dialog.mjs';
import { DraftStatus } from './draft-status.mjs';
import { ChipsField } from './fields.mjs';
import { ModelPicker } from './model-popover.mjs';

/** @import {Markup} from '../types.d.ts' */

/** Ordered defaults shared by provider settings and the integration card.
 * @param {{provider:string,values:string[],onChange:(models:string[])=>void}} props - Provider preferences
 */
export const PreferenceList = ({ provider, values = [], onChange }) =>
  html`<fieldset class="form">
    <legend>Preferred models</legend>
    <small
      >The first is the default where no model is chosen. Remove and add again
      to move a model to the end.</small
    >
    ${values.map(
      (value, index) =>
        html`<div class="actions control-row">
          <${ModelPicker}
            summary
            provider=${provider}
            value=${value}
            label=${`Preference ${index + 1}`}
            onInput=${(/** @type {string} */ model) => onChange(model ? values.with(index, model) : values.toSpliced(index, 1))}
          />
          <button
            type="button"
            onClick=${() => onChange(values.toSpliced(index, 1))}
          >
            Remove ${index + 1}
          </button>
        </div>`
    )}
    <${ModelPicker}
      provider=${provider}
      value=""
      label="Add preferred model"
      triggerContent="Add preferred model"
      onInput=${(/** @type {string} */ model) => {
        if (model && !values.includes(model)) {
          onChange([...values, model]);
        }
      }}
    />
  </fieldset>`;

/**
 * Edit one provider list with a settings version check.
 * @param {{provider:string,setting:"preferredModels"|"allowRules",close:()=>void}} props - Provider id and dismissal
 * @returns {Markup} Preferences dialog
 */
export const ProviderListSetting = ({ provider, setting, close }) => {
  const commands = setting === 'allowRules';
  const label = commands ? 'Allowed commands' : 'Preferred models';
  const { data, error: loadError } = useResource(
    () => loadSection('providers'),
    [provider, setting]
  );
  const path = `${provider}.${setting}`;
  const draft = useDraftForm({
    key: 'provider-list',
    entityId: path,
    serverValue: data?.value ?? {},
    revision: data?.version,
    fields: { [path]: {} },
  });
  useEffect(() => {
    if (loadError) {
      toastError(loadError);
      close();
    }
  }, [loadError]);
  const form = useSubmit(async () => {
    if (!data) {
      return;
    }
    try {
      const saved = await draft.save(async ({ patch, revision }) => {
        const result = await patchSection('providers', patch, Number(revision));
        return { value: result.value, revision: result.version };
      });
      if (saved) {
        forgetProviderModels();
      }
      if (saved && !draft.isDirty()) {
        close();
        toast(`${label} saved.`, 'ok');
      }
    } catch (error) {
      toastError(error);
    }
  });
  return html`<${Modal}
    open=${Boolean(data)}
    title=${`${label} for ${provider}`}
    onClose=${close}
    onSubmit=${form.onSubmit}
    busy=${form.busy}
  >
    <${commands ? ChipsField : PreferenceList}
      provider=${provider}
      label=${label}
      hint=${HINTS[`providers.${provider}.${setting}`]}
      values=${draft.valueOf(path) ?? []}
      onChange=${draft.set(path)}
      draftEntry=${{ form: draft, path }}
    />
    <${DraftStatus} form=${draft} />
    <${DialogActions} label="Save" disabled=${!draft.dirty} onCancel=${close} />
  <//>`;
};
