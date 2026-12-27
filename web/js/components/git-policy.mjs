import { useLayoutEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { fieldValue, sameValue } from '../lib/draft-store.mjs';
import { html } from '../lib/html.mjs';
import { policyIssues } from '../lib/policy-draft.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { Modal } from './dialog.mjs';
import { DraftFieldScope } from './draft-status.mjs';
import { Locked } from './fields/form-lock.mjs';
import { TextField } from './fields/text-field.mjs';
import { PolicyGroups, replacePolicyLists } from './policy-fields.mjs';
import { SettingsCard } from './settings-card.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import {DraftForm} from './draft-status.mjs' */
/** @import {Patch,Issue} from '../lib/policy-draft.mjs' */
/** @typedef {{value:string,onInput:(text:string)=>void,schema:any,draftForm?:DraftForm}} PolicyEditor */

const gitGroups = {
  Delivery: ['delivery', 'fallback'],
  'Branch cleanup': ['deleteMerged', 'ownershipMaxAgeMinutes', 'retentionDays'],
  'Pull requests': [
    'base',
    'draft',
    'template',
    'labels',
    'reviewers',
    'assignees',
    'autoMerge',
  ].map(name => `pullRequest.${name}`),
  Landing: [
    'baseBranches',
    'mergeMethod',
    'message',
    'approvalMode',
    'approvalHours',
    'requireSignature',
    'checks',
    'requeueOnMovedBase',
    'maxRetries',
  ].map(name => `landing.${name}`),
  'Special cases': ['rules', 'pullRequest.requiredReviewers'],
  Hooks: ['repoPrePush', 'prePush', 'preMerge', 'postMerge'],
};
const gitColumns = [
  ['Delivery', 'Landing'],
  ['Pull requests', 'Branch cleanup'],
];
const policyPaths = Object.values(gitGroups).flat();
const applyPrefix = 'apply:';

/**
 * @param {Patch} patch - Lists override as a whole, nested objects by field
 * @returns {number} The number of matching items.
 */
function overrideCount(patch) {
  return policyPaths.filter(path => {
    const [parent, child] = path.split('.');
    return child
      ? Object.hasOwn(patch[parent] ?? {}, child)
      : Object.hasOwn(patch, parent);
  }).length;
}

/** @param {Patch} before - Current structured policy overrides
 * @param {Patch} after - Valid replacement overrides
 * @returns {string[]} Draft paths of the replaced lists */
function replacedLists(before, after) {
  return policyPaths
    .filter(path => {
      const previous = fieldValue(before, path);
      const next = fieldValue(after, path);
      return (
        (Array.isArray(previous) || Array.isArray(next)) &&
        !sameValue(previous, next)
      );
    })
    .map(path => `policy.${path}`);
}

/**
 * @param {{name:string,reason:string,commit?:{sha:string}}[]} branches - Preview decisions
 * @returns {Markup[]} Branch lists grouped by the reason each branch appears in the preview.
 */
function decisions(branches) {
  return Object.entries(Object.groupBy(branches, b => b.reason)).map(
    ([reason, rows]) =>
      html` <p>${reason} (${rows?.length})</p>
        <ul>
          ${rows?.map(row => html`<li>${row.name} ${row.commit && html`<code>${row.commit.sha}</code>`}</li>`)}
        </ul>`
  );
}

/** @param {{remove:{length:number},paused:boolean}} plan - Preview
 * @param {()=>Promise<void>} confirm - Apply the displayed digest
 * @returns {Markup} Markup for the action button.
 */
function cleanupAction(plan, confirm) {
  if (plan.remove.length) {
    return html`<${ActionButton} class="danger" onClick=${confirm}
      >Confirm deletion<//
    >`;
  }
  return (
    plan.paused &&
    html`<${ActionButton} onClick=${confirm}>Resume automatic cleanup<//>`
  );
}

/**
 * Confirm only the digest returned by the preview on screen.
 * @param {{project:string}} props - Saved project id
 * @returns {Markup} Markup for the action button, or no content when hidden.
 */
const Cleanup = ({ project }) => {
  const [plan, setPlan] = useState(/** @type {any} */ (null));
  /** @param {string} [confirm] - Dry run unless a digest is supplied */
  const scan = async confirm => {
    const next = await api.post('/git/cleanup', { project, confirm });
    setPlan(next);
  };
  /** @param {string} name - Saved branch */
  const restore = async name => {
    await api.post('/git/cleanup', { project, restore: name });
    await scan();
  };
  const branches = plan?.deleted ?? plan?.remove ?? [];
  return html`<div class="settings-foot settings-line">
    <span class="muted small"
      >Check for landed job branches using saved settings.</span
    >
    <${ActionButton} class="small" onClick=${() => scan()}>Preview cleanup<//>
    <${Modal}
      open=${Boolean(plan)}
      title=${plan?.deleted ? 'Cleanup complete' : 'Preview cleanup'}
      focusClose
      onClose=${() => setPlan(null)}
    >
      ${
        plan &&
        html`<strong
            >${plan.deleted ? 'Deleted' : 'Would delete'} ${branches.length}
            branches</strong
          >
          ${decisions(branches)}
          <details>
            <summary>Kept (${plan.keep.length})</summary>
            ${decisions(plan.keep)}
          </details>
          ${
            plan.backups?.length > 0 &&
            html`<details>
              <summary>Restore branches (${plan.backups.length})</summary>
              <ul>
                ${plan.backups.map((/** @type {any} */ row) => html`<li><code>${row.sha}</code> <${ActionButton} onClick=${() => restore(row.name)}>Restore ${row.name}<//></li>`)}
              </ul>
            </details>`
          }
          <div class="actions control-row">
            <button type="button" onClick=${() => setPlan(null)}>
              ${plan.deleted ? 'Done' : 'Cancel'}
            </button>
            ${plan.confirm && cleanupAction(plan, () => scan(plan.confirm))}
          </div>`
      }
    <//>
  </div>`;
};

/**
 * @param {{value:string,issues:Issue[],discard?:()=>void,apply?:()=>void,input:(text:string)=>void}} props - Advanced editor
 * @returns {Markup} Markup for “Git policy overrides”, or no content when hidden.
 */
const Advanced = ({ value, issues, input, discard, apply }) =>
  html` <details class="settings-foot">
    <summary>Edit as JSON</summary>
    <${TextField}
      label="Git policy overrides"
      multiline
      mono
      rows=${10}
      spellcheck=${false}
      value=${value}
      onInput=${input}
    />
    ${
      issues.length
        ? html`<div class="setting-errors" role="alert">
            <ul>
              ${issues.map(issue => html`<li>${issue.path || 'Git policy'} · ${issue.message}</li>`)}
            </ul>
          </div>`
        : null
    }
    ${apply && html`<p class="hint" role="status">Applying this JSON draft replaces the current Git policy overrides.</p>`}
    ${apply && html`<button type="button" class="small" onClick=${apply}>Apply JSON draft</button>`}
    ${discard && html`<button type="button" class="small" onClick=${discard}>${issues.length ? 'Discard invalid JSON' : 'Discard JSON draft'}</button>`}
  </details>`;

/**
 * Keep invalid JSON out of the structured controls without losing the text.
 * @param {string} text - Raw editor input
 * @param {any} schema - Git policy input schema
 * @returns {{patch?:Patch,issues:Issue[]}} Parsed policy and validation issues
 */
function readPolicy(text, schema) {
  try {
    const patch = JSON.parse(text);
    return { patch, issues: policyIssues(schema, patch) };
  } catch (error) {
    return {
      issues: [{ path: 'JSON', message: /** @type {Error} */ (error).message }],
    };
  }
}

/**
 * @param {DraftForm} [draftForm] - Project draft shared with the structured editor
 * @returns {{ raw: string | null; setRaw: (text: string | null, requireApply?: boolean) => void; manual: boolean }} The raw, set raw and manual.
 */
function usePolicyText(draftForm) {
  const [local, setLocal] = useState(/** @type {string|null} */ (null));
  const stored = draftForm ? draftForm.pending['policy.json']?.text : local;
  const manual = stored?.startsWith(applyPrefix) ?? false;
  const raw = stored?.slice(manual ? applyPrefix.length : 1) ?? null;
  /** @param {string | null} text - Unapplied JSON input
   * @param {boolean} [requireApply] - Keep staging after a structured edit */
  const setRaw = (text, requireApply = manual) => {
    const prefix = requireApply ? applyPrefix : '\0';
    const pending = text === null ? null : prefix + text;
    if (draftForm) {
      draftForm.setPending('policy.json', pending ?? '', true);
    } else {
      setLocal(pending);
    }
  };
  return { raw, setRaw, manual };
}

/**
 * @param {PolicyEditor} props - Structured overrides and their raw draft
 * @returns {{ raw: string | null; setRaw: (text: string | null, requireApply?: boolean) => void; patch: any; issues: Issue[]; jsonIssues: Issue[]; replacePolicy: (next: Patch, text: string) => Promise<boolean>; input: (text: string, explicit?: boolean) => Promise<void>; edit: (next: Patch) => void }} The raw, set raw, patch and issues.
 */
function usePolicyEditor({ value, onInput, schema, draftForm }) {
  const { raw, setRaw, manual } = usePolicyText(draftForm);
  const patch = JSON.parse(value);
  const issues = policyIssues(schema, patch);
  const jsonIssues = raw === null ? issues : readPolicy(raw, schema).issues;
  /** @param {Patch} next - Valid replacement overrides
   * @param {string} text - Full replacement for the policy section
   * @returns {Promise<boolean>} Whether the check passes for full replacement for the policy section.
   */
  const replacePolicy = (next, text) =>
    replacePolicyLists(draftForm, replacedLists(patch, next), () => {
      setRaw(null);
      onInput(text);
    });
  /** @param {string} text - JSON input
   * @param {boolean} [explicit] - Whether the user chose to replace structured edits */
  const input = async (text, explicit = false) => {
    const candidate = readPolicy(text, schema);
    if ((manual && !explicit) || !candidate.patch || candidate.issues.length) {
      setRaw(text);
      return;
    }
    const replaced = await replacePolicy(candidate.patch, text);
    if (!replaced) {
      setRaw(text);
    }
  };
  /** @param {Patch} next - Updated project fields */
  const edit = next => {
    if (raw !== null && !manual && !sameValue(patch, next)) {
      setRaw(raw, true);
    }
    onInput(JSON.stringify(next, null, 2));
  };
  return { raw, setRaw, patch, issues, jsonIssues, replacePolicy, input, edit };
}

/**
 * Edit the sparse JSON draft saved with the rest of the project.
 * @param {PolicyEditor & {project:string,locked?:boolean,defaults:Patch,onInvalid:(invalid:boolean)=>void}} props - Project, draft and global settings, and whether the viewer may only clean up
 * @returns {Markup} Markup for “Git policy”, or no content when hidden.
 */
export const GitPolicy = ({
  project,
  defaults,
  onInvalid,
  locked = false,
  ...editor
}) => {
  const { value, schema, draftForm } = editor;
  const { raw, setRaw, patch, issues, jsonIssues, replacePolicy, input, edit } =
    usePolicyEditor(editor);
  const invalid = raw !== null || issues.length > 0;
  useLayoutEffect(() => onInvalid(invalid), [invalid]);
  return html`<${DraftFieldScope.Provider}
    value=${draftForm ? { form: draftForm, path: 'policy', secret: true } : null}
    ><${SettingsCard}
      title="Git policy"
      count=${locked ? 0 : overrideCount(patch)}
      clearDisabled=${raw !== null}
      clear=${() => replacePolicy({}, '{}')}
      commands=${[`vespiary projects policy ${project}`, `vespiary projects policy ${project} --set '{"deleteMerged":false}'`]}
      description=${html`How to deliver work and clean up branches. What you don’t change follows the <a href="#/settings/gitPolicy">global defaults</a>.`}
      footer=${html`<${Locked} locked=${locked}
          ><${Advanced}
            value=${raw ?? value}
            discard=${raw === null ? undefined : () => setRaw(null)}
            apply=${raw !== null && !jsonIssues.length ? () => input(raw, true) : undefined}
            input=${input}
            issues=${jsonIssues} /><//
        ><${Cleanup} project=${project} />`}
    >
      <${Locked} locked=${locked}
        ><${PolicyGroups}
          groups=${gitGroups}
          columns=${gitColumns}
          section="gitPolicy"
          schema=${schema}
          defaults=${defaults}
          patch=${patch}
          edit=${edit}
          issues=${issues}
      /><//> <//
  ><//>`;
};
