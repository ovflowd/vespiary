import { useContext } from 'preact/hooks';

import { html } from '../lib/html.mjs';
import { changeSetting, commandText } from '../lib/policy-draft.mjs';
import { HINTS, humanize } from '../lib/settings-labels.mjs';
import { withinField } from '../lib/use-draft-form.mjs';
import { IconButton } from './buttons.mjs';
import { confirmAction } from './dialog.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { MarkdownField } from './markdown-field.mjs';
import { PolicyList } from './policy-list.mjs';
import { InheritedField, SettingRow } from './settings-card.mjs';

/** @import {Markup} from '../types.d.ts' */
/** @import {Issue,Patch} from '../lib/policy-draft.mjs' */
/** @import {DraftForm} from './draft-status.mjs' */
/** @typedef {{section:string, schema:any, defaults:Patch, patch:Patch, edit:(patch:Patch)=>void, issues:Issue[], legacy?:Patch}} Policy */
/** @typedef {{name:string,label:string,value:any,schema:any,onChange:(value:any)=>void}} Control */

/** @type {Record<string,string>} */
const labels = {
  checks: 'Check commands',
  baseBranches: 'Base branches',
  approvalMode: 'Approval mode',
  approvalHours: 'Approval window',
  requireSignature: 'Require signature',
  allowBaselineFailures: 'Allow baseline failures',
  conflicts: 'Automatic conflict repair',
  regenerate: 'Generated files',
  repairModels: 'Repair models in order',
  maxRepairAttempts: 'Maximum repair attempts',
  requireLightweightReview: 'Require lightweight review',
  autoLandAfterRepair: 'Allow standing approval after repair',
  mergeMethod: 'Merge method',
  speculativeGroupSize: 'Speculative group size',
  pauseOnRedBase: 'Pause on a failing base',
  requeueOnMovedBase: 'Requeue when the base moves',
  maxRetries: 'Maximum retries',
  preparationConcurrency: 'Concurrent merge candidates',
  batchSize: 'Batch size',
  batchWaitSeconds: 'Wait to fill a batch',
  gateRepairAttempts: 'Repair attempts for failed checks',
  staleDays: 'Retire approvals after (days)',
  queueFixOnFailure: 'Queue a fix on failure',
  delivery: 'Delivery method',
  rules: 'Delivery rules',
  fallback: 'If no rule matches',
  deleteMerged: 'Delete landed branches',
  ownershipMaxAgeMinutes: 'Ownership freshness',
  retentionDays: 'Keep landed branches for',
  base: 'Base branch',
  draft: 'Open as draft',
  template: 'Body template',
  requiredReviewers: 'Required reviewers by path',
  autoMerge: 'Auto-merge',
  message: 'Commit message source',
  prePush: 'Before push',
  preMerge: 'Before merge',
  postMerge: 'After merge',
  repoPrePush: 'Run repository pre-push hook',
};
/** @type {Record<string,string>} */
const help = {
  queueReviewedWork: 'Manual enrollment settings take precedence.',
  requireSignature: 'Require a signed commit before landing.',
  allowBaselineFailures: 'Allow checks that already fail on the base branch.',
  checks:
    'One program per line. Quote arguments containing spaces. Commands run without a shell.',
  rules:
    'The first matching rule wins. Human review always opens a pull request.',
  autoMerge: 'Stored preference. Automatic merging is inactive.',
  preMerge: 'Stored preference. Landing hooks are inactive.',
  postMerge: 'Stored preference. Landing hooks are inactive.',
  template: 'Use {why}, {job}, {reviews} and {trailers} in the description.',
  'mergeQueue.mergeMethod':
    'Squash combines commits. Rebase replays them. Keep preserves them.',
  'gitPolicy.landing.baseBranches': 'Add branch names to protect.',
};
/** @type {Record<string,string>} */
const units = {
  approvalHours: 'hours',
  batchWaitSeconds: 'seconds',
  retentionDays: 'days',
  ownershipMaxAgeMinutes: 'minutes',
};

/** @param {string} value - Enum option */
const option = value =>
  value === 'pr' ? 'Pull request' : humanize(value.replaceAll('-', ' '));

/** @param {Control} props - Enumerated setting */
const Choice = ({ label, value, schema, name, onChange }) => {
  const choices = /** @type {string[]} */ (schema.enum);
  if (
    name === 'approvalMode' ||
    (name === 'mergeMethod' && choices.length === 3)
  ) {
    return html`<div class="policy-segments" role="group" aria-label=${label}>
      ${choices.map(
        choice =>
          html`<button
            type="button"
            class="small"
            aria-pressed=${value === choice}
            onClick=${() => onChange(choice)}
          >
            ${option(choice)}
          </button>`
      )}
    </div>`;
  }
  return html`<select
    aria-label=${label}
    value=${value}
    onChange=${(/** @type {Event} */ event) => onChange(/** @type {HTMLSelectElement} */ (event.currentTarget).value)}
  >
    ${choices.map(choice => html`<option value=${choice}>${option(choice)}</option>`)}
  </select>`;
};

/** @param {Control} props - Numeric limit or duration */
const Quantity = ({ name, label, value, schema, onChange }) => {
  const { minimum, maximum } = schema;
  const stepper = name === 'speculativeGroupSize';
  /** @param {Event} event - A blank input stays invalid, even when zero is allowed */
  const input = event => {
    const target = /** @type {HTMLInputElement} */ (event.currentTarget);
    onChange(target.value ? target.valueAsNumber : null);
  };
  return html`<div class="settings-line policy-quantity">
    ${stepper && html`<${IconButton} bordered icon="minus" label=${`Decrease ${label}`} disabled=${value <= minimum} onClick=${() => onChange(value - 1)} />`}
    <input
      type="number"
      aria-label=${label}
      min=${minimum}
      max=${maximum}
      value=${value ?? ''}
      onInput=${input}
    />
    ${stepper && html`<${IconButton} bordered icon="plus" label=${`Increase ${label}`} disabled=${value >= maximum} onClick=${() => onChange(value + 1)} />`}
    ${units[name]}
  </div>`;
};

/** @param {Control} props - Non-boolean setting */
const Editor = props => {
  const { schema, name, label, value, onChange } = props;
  if (schema.enum) {
    return html`<${Choice} ...${props} />`;
  }
  if (schema.type === 'array') {
    return html`<${PolicyList} ...${props} />`;
  }
  if (schema.type === 'integer') {
    return html`<${Quantity} ...${props} />`;
  }
  if (name === 'template') {
    return html`<${MarkdownField}
      label=${html`<span class="sr-only">${label}</span>`}
      value=${value}
      limit=${schema.maxLength}
      onInput=${onChange}
    />`;
  }
  return html`<input
    aria-label=${label}
    value=${value}
    onInput=${(/** @type {Event} */ event) => onChange(/** @type {HTMLInputElement} */ (event.currentTarget).value)}
  />`;
};

/**
 * Show inherited arrays in full on request, including command boundaries.
 * @param {string} path - Setting
 * @param {any} value - Default
 * @param {any} schema - Input shape
 * @returns {Markup} Summary
 */
function summary(path, value, schema) {
  const name = path.split('.').at(-1) ?? path;
  if (typeof value === 'boolean') {
    return value ? 'On' : 'Off';
  }
  if (Array.isArray(value)) {
    if (!value.length) {
      return path === 'baseBranches' ? 'Project default' : 'None';
    }
    if (typeof value[0] === 'string') {
      return value.join(', ');
    }
    return html`<details>
      <summary>${value.length} configured</summary>
      ${value.map(item => html`<div class="mono">${Array.isArray(item) ? commandText(item) : JSON.stringify(item)}</div>`)}
    </details>`;
  }
  if (schema.enum) {
    return option(value);
  }
  const unit = units[name];
  if (unit) {
    return `${value} ${value === 1 ? unit.slice(0, -1) : unit}`;
  }
  return value ?? 'Project default';
}

/**
 * Count from one in row messages and keep exact array paths in Advanced.
 * @param {Issue[]} issues - Schema errors
 * @param {string} path - Field within the section
 * @returns {string[]} Messages for this control
 */
function rowErrors(issues, path) {
  return issues
    .filter(issue => issue.path === path || issue.path.startsWith(`${path}[`))
    .map(issue => {
      if (issue.path === path) {
        return issue.message;
      }
      const [item, member, arg] = issue.path
        .slice(path.length)
        .split(/[.[\]]/)
        .filter(Boolean);
      const position = `Item ${Number(item) + 1}`;
      const field =
        member &&
        (/^\d+$/.test(member)
          ? `Argument ${Number(member) + 1}`
          : humanize(member));
      const location = [position, field, arg && `Entry ${Number(arg) + 1}`];
      return [...location.filter(Boolean), issue.message].join(' · ');
    });
}

/** @param {import('preact').ContextType<typeof DraftFieldScope>} parent - Project draft scope
 * @param {string} path - Leaf path */
function fieldScope(parent, path) {
  return parent && { ...parent, path: `${parent.path}.${path}` };
}

/**
 * Apply the replacement after clearing any affected pending inputs and row keys.
 * @param {DraftForm | undefined} form - Shared project draft
 * @param {string[]} paths - Replaced list paths or their parent scope
 * @param {() => void} replace - Change to apply after confirmation
 * @returns {Promise<boolean>} Whether the replacement was applied
 */
export async function replacePolicyLists(form, paths, replace) {
  const pending = Object.keys(form?.pending ?? {});
  if (paths.some(root => pending.some(path => withinField(path, root)))) {
    const confirmed = await confirmAction({
      title: 'Replace lists with unfinished entries?',
      body: 'Replacing these lists will discard their unfinished entries.',
      confirmLabel: 'Replace lists',
      danger: true,
    });
    if (!confirmed) {
      return false;
    }
  }
  for (const path of paths) {
    form?.clearPending(path);
  }
  replace();
  return true;
}

/**
 * Resolve a sparse override and its reset source, including legacy queue values.
 * @param {Policy & {path:string}} props - Section and leaf
 */
export const PolicyField = ({
  section,
  path,
  schema,
  defaults,
  patch,
  edit,
  issues,
  legacy,
}) => {
  const draft = useContext(DraftFieldScope);
  const scope = fieldScope(draft, path);
  const [parent, child] = path.split('.');
  const name = child ?? parent;
  const field = child
    ? schema.properties[parent].properties[name]
    : schema.properties[name];
  const base = child ? defaults[parent][name] : defaults[name];
  const current = child ? patch[parent]?.[name] : patch[name];
  const local = current !== undefined;
  const label = labels[name] ?? humanize(name);
  const key = `${section}.${path}`;
  /** @param {any} next - Undefined restores inheritance */
  const change = next => edit(changeSetting(patch, path, next));
  const toggle = field.type === 'boolean';
  const checked = local ? current : base;
  const action =
    toggle &&
    html`<button
      type="button"
      role="switch"
      class="policy-toggle"
      aria-label=${label}
      aria-checked=${checked}
      disabled=${!local && name !== 'enabled'}
      onClick=${() => change(!checked)}
    ></button>`;
  return html`<${SettingRow}
    label=${label}
    path=${key}
    help=${help[key] ?? help[name] ?? HINTS[key]}
    action=${action}
    errors=${rowErrors(issues, path)}
  >
    <${InheritedField}
      label=${label}
      local=${local}
      summary=${summary(path, base, field)}
      source=${legacy && Object.hasOwn(legacy, name) ? 'legacy policy' : 'global'}
      onOverride=${() => change(base ?? '')}
      onReset=${() =>
        replacePolicyLists(scope?.form, scope ? [scope.path] : [], () =>
          change(undefined)
        )}
    >
      ${!toggle && html`<${DraftFieldScope.Provider} value=${scope}><${Editor} name=${name} label=${label} value=${current} schema=${field} onChange=${change} /><//>`}
    <//>
  <//>`;
};

/** @param {Policy & {groups:Record<string,string[]>}} props - Ordered sections and their relative keys */
export const PolicyGroups = ({ groups, ...policy }) =>
  Object.entries(groups).map(
    ([title, paths]) =>
      html` <section
        class="settings-group"
        aria-label=${`${humanize(policy.section)} · ${title}`}
      >
        <h4>${title}</h4>
        ${paths.map(path => html`<${PolicyField} key=${path} ...${policy} path=${path} />`)}
      </section>`
  );
