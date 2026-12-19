import { useLayoutEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { policyIssues } from '../lib/policy-draft.mjs';
import { ActionButton } from './buttons.mjs';
import { Modal } from './dialog.mjs';
import { TextField } from './fields.mjs';
import { PolicyGroups } from './policy-fields.mjs';
import { SettingsCard } from './settings-card.mjs';

/** @import {Patch,Issue} from '../lib/policy-draft.mjs' */

const gitGroups = {
  Delivery: ['delivery', 'rules', 'fallback'],
  'Branch cleanup': ['deleteMerged', 'ownershipMaxAgeMinutes', 'retentionDays'],
  'Pull requests': [
    'base',
    'draft',
    'template',
    'labels',
    'reviewers',
    'assignees',
    'requiredReviewers',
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
  Hooks: ['repoPrePush', 'prePush', 'preMerge', 'postMerge'],
};

/** @param {Patch} patch - Lists override as a whole, nested objects by field */
function overrideCount(patch) {
  return Object.values(gitGroups)
    .flat()
    .filter(path => {
      const [parent, child] = path.split('.');
      return child
        ? Object.hasOwn(patch[parent] ?? {}, child)
        : Object.hasOwn(patch, parent);
    }).length;
}

/**
 * Confirm only the digest returned by the preview on screen.
 * @param {{project:string}} props - Saved project id
 */
const Cleanup = ({ project }) => {
  const [plan, setPlan] = useState(/** @type {any} */ (null));
  /** @param {string} [confirm] - Dry run unless a digest is supplied */
  const scan = async confirm => {
    const next = await api.post('/git/cleanup', { project, confirm });
    setPlan(next);
  };
  const branches = plan?.deleted ?? plan?.remove ?? [];
  return html`<div class="settings-foot settings-line">
    <span class="muted small"
      >Check merged GitHub branches using saved settings.</span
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
          <ul>
            ${branches.map((/** @type {any} */ branch) => html`<li>${branch.name} · <code>${branch.commit.sha}</code>${branch.reason && ` · ${branch.reason}`}</li>`)}
          </ul>
          <details>
            <summary>Kept (${plan.keep.length})</summary>
            <ul>
              ${plan.keep.map((/** @type {any} */ branch) => html`<li>${branch.name} · ${branch.reason}</li>`)}
            </ul>
          </details>
          <div class="actions">
            <button type="button" onClick=${() => setPlan(null)}>
              ${plan.deleted ? 'Done' : 'Cancel'}
            </button>
            ${plan.remove?.length > 0 && plan.confirm && html`<${ActionButton} class="danger" onClick=${() => scan(plan.confirm)}>Confirm deletion<//>`}
          </div>`
      }
    <//>
  </div>`;
};

/** @param {{value:string,issues:Issue[],discard?:()=>void,input:(text:string)=>void}} props - Advanced editor */
const Advanced = ({ value, issues, input, discard }) =>
  html` <details class="settings-foot">
    <summary>Advanced · Edit as JSON</summary>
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
    ${discard && html`<button type="button" class="small" onClick=${discard}>Discard invalid JSON</button>`}
  </details>`;

/**
 * Keep invalid JSON out of the structured controls without losing the text.
 * @param {string} text - Raw editor input
 * @param {any} schema - Git policy input schema
 * @returns {Issue[]} Syntax or schema failures
 */
function jsonIssues(text, schema) {
  try {
    return policyIssues(schema, JSON.parse(text));
  } catch (error) {
    return [{ path: 'JSON', message: /** @type {Error} */ (error).message }];
  }
}

/**
 * Edit the sparse JSON draft saved with the rest of the project.
 * @param {{project:string,value:string,onInput:(text:string)=>void,schema:any,defaults:Patch,onInvalid:(invalid:boolean)=>void}} props - Project, draft and global settings
 */
export const GitPolicy = ({
  project,
  value,
  onInput,
  schema,
  defaults,
  onInvalid,
}) => {
  const [raw, setRaw] = useState(/** @type {string|null} */ (null));
  const patch = JSON.parse(value);
  const issues =
    raw === null ? policyIssues(schema, patch) : jsonIssues(raw, schema);
  const invalid = issues.length > 0;
  useLayoutEffect(() => onInvalid(invalid), [invalid]);
  /** @param {string} text - Accept only valid JSON changes in the form */
  const input = text => {
    if (jsonIssues(text, schema).length) {
      setRaw(text);
    } else {
      setRaw(null);
      onInput(text);
    }
  };
  /** @param {Patch} next - Updated project fields */
  const edit = next => {
    setRaw(null);
    onInput(JSON.stringify(next, null, 2));
  };
  return html`<${SettingsCard}
    title="Git policy"
    count=${overrideCount(patch)}
    locked=${raw !== null}
    clear=${() => edit({})}
    description=${html`Choose how to deliver work and clean up branches. Unchanged fields follow <a href="#/settings/gitPolicy">global defaults</a>.`}
    footer=${html`<${Advanced} value=${raw ?? value} discard=${raw === null ? undefined : () => setRaw(null)} input=${input} issues=${issues} /><${Cleanup} project=${project} />`}
  >
    <${PolicyGroups}
      groups=${gitGroups}
      section="gitPolicy"
      schema=${schema}
      defaults=${defaults}
      patch=${patch}
      edit=${edit}
      issues=${raw === null ? issues : []}
    />
  <//>`;
};
