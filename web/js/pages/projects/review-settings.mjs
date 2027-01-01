import { AccountChoice } from '../../components/account-status.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Locked } from '../../components/fields/form-lock.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { MarkdownField } from '../../components/markdown-field.mjs';
import { ModelPicker } from '../../components/model-picker.mjs';
import { queueDefaults } from '../../lib/default-model.mjs';
import { html } from '../../lib/html.mjs';
import { isAdmin, mayEverywhere } from '../../lib/rights.mjs';
import { settingName } from '../../lib/setting-names.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @import { Selection } from '../../components/model-popover.mjs' */

/**
 * @param {{label:string,value:any,change:(value:any)=>void}} props - Override one role
 * @returns {Markup} The model and effort fields for a review target
 */
const Target = ({ label, value = {}, change }) => {
  // An account is the server's, so only a role in every project picks one.
  const everywhere = mayEverywhere('manage');
  const locked =
    !everywhere && Boolean(value.accountId || value.accountFailover);

  return html`<fieldset class="form" disabled=${locked}>
    <legend>${label}</legend>
    <${ModelPicker}
      label=${`${label} · Model and effort`}
      inherit
      providerOnly=${!value.provider}
      provider=${value.provider ?? ''}
      onProvider=${(/** @type {string} */ provider) => change(provider ? { provider } : undefined)}
      value=${value.model ?? ''}
      effort=${value.effort}
      defaults=${queueDefaults}
      accountId=${value.accountId}
      summary
      apply=${(/** @type {Selection} */ { model, effort }) => change({ ...value, provider: value.provider, model: model || undefined, effort: effort || undefined })}
    />
    ${value.provider && html`<${Locked} locked=${!everywhere}><${AccountChoice} inherit target=${{ provider: value.provider, account: value.accountId, accountFailover: value.accountFailover }} onChange=${(/** @type {any} */ next) => change({ ...value, accountId: next.account, accountFailover: next.accountFailover })} /><//>`}
  </fieldset>`;
};

/**
 * @param {{values:any,onChange:(values:any)=>void}} props - Project overrides
 * @returns {Markup} Project-level review policy and guidance fields
 */
export function ReviewSettings({ values, onChange }) {
  const review = values.review ?? {};
  const locked = !isAdmin();
  /**
   * @param {string} key - Policy field
   * @returns {(value: unknown) => void} A setter that changes one review
   * setting
   */
  const set = key => (/** @type {unknown} */ value) =>
    onChange({ ...values, review: { ...review, [key]: value } });
  return html`<details>
    <summary>Review</summary>
    <div class="form">
      <${Locked} locked=${locked}>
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
      <//>
      <${TextField}
        label="Maximum rounds"
        type="number"
        min=${1}
        max=${20}
        placeholder="Use swarm settings"
        value=${String(review.maxRounds ?? '')}
        onInput=${(/** @type {string} */ v) => set('maxRounds')(v ? Number(v) : undefined)}
      />
      <${RoundLimits} review=${review} set=${set} />
      <${ConvergenceSettings} review=${review} set=${set} />
      <${Locked} locked=${locked}>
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
      <//>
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
      <${Locked} locked=${locked}>
        <${Guidance} review=${review} set=${set} />
      <//>
    </div>
  </details>`;
}

/** The two limits of the rounds Vespiary adds by itself, by setting. */
const ROUND_LIMITS = /** @type {[string, number][]} */ ([
  ['autoExtendRounds', 8],
  ['maxTotalRounds', 20],
]);

/**
 * @param {{review:any,set:(key:string)=>(value:unknown)=>void}} props - Project round limits
 * @returns {Markup} Whether rounds come without asking, and how many
 */
const RoundLimits = ({ review, set }) => html`
  <${SelectField}
    label="Give more rounds without asking"
    value=${String(review.autoExtend ?? '')}
    options=${[
      { value: '', label: 'Use swarm settings' },
      { value: 'true', label: 'Until the fixes get nowhere' },
      { value: 'false', label: 'Ask at every limit' },
    ]}
    onChange=${(/** @type {string} */ v) => set('autoExtend')(v ? v === 'true' : undefined)}
  />
  ${ROUND_LIMITS.map(
    ([key, max]) =>
      html`<${TextField}
        key=${key}
        label=${settingName(`swarm.review.${key}`)}
        type="number"
        min=${1}
        max=${max}
        placeholder="Use swarm settings"
        value=${String(review[key] ?? '')}
        onInput=${(/** @type {string} */ v) => set(key)(v ? Number(v) : undefined)}
      />`
  )}
`;

/**
 * @param {{review:any,set:(key:string)=>(value:unknown)=>void}} props - Project prompt overrides
 * @returns {Markup[]} The fields for review, triage, and fix-check guidance
 */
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

/**
 * @param {{review:any,set:(key:string)=>(value:unknown)=>void}} props - Project convergence policy
 * @returns {Markup} Fields for the project's review convergence policy
 */
const ConvergenceSettings = ({ review, set }) => html`
  <${Locked} locked=${!isAdmin()}>
    <${SelectField}
      label="Convergence policy"
      value=${review.convergence ?? ''}
      options=${[
        { value: '', label: 'Use swarm settings' },
        { value: 'converge', label: 'Converge' },
        { value: 'strict', label: 'Strict' },
      ]}
      onChange=${(/** @type {string} */ v) => set('convergence')(v || undefined)}
    />
  <//>
  <${TextField}
    label="Triage round limit"
    type="number"
    min=${1}
    max=${7}
    placeholder="Use swarm settings"
    value=${String(review.softLimit ?? '')}
    onInput=${(/** @type {string} */ v) => set('softLimit')(v ? Number(v) : undefined)}
  />
  <${Locked} locked=${!isAdmin()}>
    <${SelectField}
      label="Approve when triage recommends shipping"
      value=${String(review.autoShipWhenTriaged ?? '')}
      options=${[
        { value: '', label: 'Use swarm settings' },
        { value: 'true', label: 'Approve automatically' },
        { value: 'false', label: 'Ask the owner' },
      ]}
      onChange=${(/** @type {string} */ v) => set('autoShipWhenTriaged')(v ? v === 'true' : undefined)}
    />
  <//>
`;
