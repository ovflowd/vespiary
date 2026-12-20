import {
  CheckField,
  SelectField,
  TextField,
} from '../../components/fields.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { PROVIDERS } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';

/** @param {{label:string,value:any,change:(value:any)=>void}} props - Override one role */
const Target = ({ label, value = {}, change }) =>
  html`<fieldset class="form">
    <legend>${label}</legend>
    <${SelectField}
      label="Provider"
      value=${value.provider ?? ''}
      options=${[{ value: '', label: 'Use swarm settings' }, ...PROVIDERS.map(({ id, label: name }) => ({ value: id, label: name }))]}
      onChange=${(/** @type {string} */ provider) => change(provider ? { provider } : undefined)}
    />
    ${
      value.provider &&
      html`<${ModelPicker}
        key=${value.provider}
        provider=${value.provider}
        value=${value.model ?? ''}
        effort=${value.effort}
        onInput=${(/** @type {string} */ model, /** @type {string} */ effort) => change({ provider: value.provider, model: model || undefined, effort: effort || undefined })}
        onEffort=${(/** @type {string} */ effort) => change({ ...value, effort: effort || undefined })}
      />`
    }
  </fieldset>`;

/** @param {{values:any,onChange:(values:any)=>void}} props - Project overrides */
export function ReviewSettings({ values, onChange }) {
  const review = values.review ?? {};
  /** @param {string} key - Policy field */
  const set = key => (/** @type {unknown} */ value) =>
    onChange({ ...values, review: { ...review, [key]: value } });
  return html`<details>
    <summary>Review</summary>
    <div class="form">
      <${SelectField}
        label="Review autopilot"
        options=${[
          { value: '', label: 'Use swarm settings' },
          { value: 'true', label: 'On' },
          { value: 'false', label: 'Paused' },
        ]}
        value=${String(review.enabled ?? '')}
        onChange=${(/** @type {string} */ v) => set('enabled')(v ? v === 'true' : undefined)}
        hint="Pausing prevents new rounds. Jobs already queued can still run."
      />
      <${TextField}
        label="Maximum rounds"
        type="number"
        min=${1}
        max=${20}
        placeholder="Use swarm settings"
        value=${String(review.maxRounds ?? '')}
        onInput=${(/** @type {string} */ v) => set('maxRounds')(v ? Number(v) : undefined)}
      />
      <${CheckField}
        label="Automatically fix release blockers"
        checked=${review.autoFix ?? true}
        onChange=${set('autoFix')}
      />
      <${CheckField}
        label="Queue approved work when the merge queue allows automatic enrollment"
        checked=${review.autoQueue ?? true}
        onChange=${set('autoQueue')}
      />
      <${Target}
        label="Reviewer"
        value=${review.reviewer}
        change=${set('reviewer')}
      />
      <${Target}
        label="Fix provider and model"
        value=${review.fix}
        change=${set('fix')}
      />
      <${Guidance} review=${review} set=${set} />
    </div>
  </details>`;
}

/** @param {{review:any,set:(key:string)=>(value:unknown)=>void}} props - Project prompt overrides */
const Guidance = ({ review, set }) =>
  [
    ['template', 'Additional review guidance'],
    ['triage', 'Project triage guidance'],
    ['checks', 'Checks to run after fixes'],
  ].map(
    ([key, label]) =>
      html`<${MarkdownField}
        key=${key}
        label=${label}
        value=${review[key] ?? ''}
        onInput=${(/** @type {string} */ v) => set(key)(v || undefined)}
        placeholder="Use default"
      />`
  );
