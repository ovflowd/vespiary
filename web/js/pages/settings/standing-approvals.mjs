import { useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { Fieldset } from '../../components/fields/fieldset.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { TextField } from '../../components/fields/text-field.mjs';
import { FormFooter } from '../../components/forms/form-footer.mjs';
import { SubmitForm } from '../../components/forms/submit-form.mjs';
import { Card } from '../../components/ui/card.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
import { html } from '../../lib/html.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { useSubmit } from '../../lib/use-submit.mjs';

/** @import { Markup, Submission } from '../../types.d.ts' */
/** @import { RefObject } from 'preact' */

const kinds = [
  {
    value: 'reviewer-failed',
    label: 'Reviewer failed twice: retry the review',
  },
  {
    value: 'structured-invalid',
    label: 'Structured review was invalid twice: retry the review',
  },
  {
    value: 'round-limit',
    label: 'Review round limit reached: one more round',
  },
];

/** @typedef {{id:string,kind:string,projectIds:string[],maxRounds:number,expiresAt:number,revokedAt:number|null}} Rule */
/** @typedef {{id:string,name:string}} Project */

/** Format a timestamp for the browser’s local date/time control.
 * @param {number} timestamp - Expiration in milliseconds
 * @returns {string} The local date and time in datetime-local field format
 */
const localDateTime = timestamp => {
  const offset = new Date(timestamp).getTimezoneOffset() * 60000;
  return new Date(timestamp - offset).toISOString().slice(0, 16);
};

/** The daemon refuses a rule for a deleted project, and the form has no
 * checkbox to take it out.
 * @param {Rule|null} rule - Rule to edit, or null for a new one
 * @param {Project[]} projects - Those that exist
 * @param {()=>void} onEdit - Called with every edit
 * @param {()=>Promise<void>} done - Called once it is saved
 * @returns {{
 * draft: { kind: string; projectIds: string[]; maxRounds: string; expiresAt:
 * string };
 * edit: (change: Partial<{ kind: string; projectIds: string[]; maxRounds:
 * string; expiresAt: string }>) => void;
 * submission: Submission
 * }} The editable rule fields, patch handler, and submission controls
 */
function useRuleDraft(rule, projects, onEdit, done) {
  const [draft, setDraft] = useState({
    kind: rule?.kind ?? kinds[0].value,
    projectIds: (rule?.projectIds ?? []).filter(id =>
      projects.some(project => project.id === id)
    ),
    maxRounds: rule ? String(rule.maxRounds) : '',
    expiresAt: rule ? localDateTime(rule.expiresAt) : '',
  });
  /** @param {Partial<typeof draft>} change - Edited fields */
  const edit = change => {
    setDraft(last => ({ ...last, ...change }));
    onEdit();
  };
  const submission = useSubmit(async () => {
    const input = {
      ...draft,
      maxRounds: Number(draft.maxRounds),
      expiresAt: new Date(draft.expiresAt).getTime(),
    };
    if (rule) {
      await api.post(
        `/standing-approvals/${encodeURIComponent(rule.id)}`,
        input
      );
    } else {
      await api.post('/standing-approvals', input);
    }
    await done();
  });
  return { draft, edit, submission };
}

/**
 * @param {{rule:Rule|null,projects:Project[],onEdit:()=>void,onCancel?:()=>void,done:()=>Promise<void>}} props - Draft source, what an edit and Cancel do, and the finish handler
 * @returns {Markup} The form for creating or updating a standing approval
 */
function RuleForm({ rule, projects, onEdit, onCancel, done }) {
  const { draft, edit, submission } = useRuleDraft(
    rule,
    projects,
    onEdit,
    done
  );

  return html`<${SubmitForm} submission=${submission} class="form setting-form">
    <h3>${rule ? 'Edit standing approval' : 'Add a standing approval'}</h3>
    <${SelectField}
      label="Review decision"
      options=${kinds}
      value=${draft.kind}
      onChange=${(/** @type {string} */ kind) => edit({ kind })}
    />
    <${ProjectChecks}
      projects=${projects}
      chosen=${draft.projectIds}
      onChange=${(/** @type {string[]} */ projectIds) => edit({ projectIds })}
    />
    <div class="form-grid">
      <${TextField}
        label="Most rounds per review series"
        type="number"
        min=${1}
        max=${1000}
        required
        value=${draft.maxRounds}
        onInput=${(/** @type {string} */ maxRounds) => edit({ maxRounds })}
      />
      <${TextField}
        label="Expires"
        hint="In your local time."
        type="datetime-local"
        required
        value=${draft.expiresAt}
        onInput=${(/** @type {string} */ expiresAt) => edit({ expiresAt })}
      />
    </div>
    <${FormFooter}
      busy=${submission.busy}
      disabled=${!draft.projectIds.length}
      error=${submission.error}
      label=${rule ? 'Save' : 'Add'}
      onCancel=${onCancel}
    />
  <//>`;
}

/**
 * @param {{projects:Project[],chosen:string[],onChange:(ids:string[])=>void}} props - Projects the rule covers
 * @returns {Markup} Project checkboxes with the rule's current selection
 */
const ProjectChecks = ({ projects, chosen, onChange }) =>
  html`<${Fieldset} legend="Projects" grid>
    ${projects.map(
      ({ id, name }) =>
        html`<${CheckField}
          key=${id}
          label=${name}
          checked=${chosen.includes(id)}
          onChange=${(/** @type {boolean} */ checked) => onChange(checked ? [...chosen, id] : chosen.filter(item => item !== id))}
        />`
    )}
  <//>`;

/** @param {Rule} rule - Rule state
 * @returns {string} What its date says */
function dateLabel(rule) {
  if (rule.revokedAt !== null) {
    return 'revoked';
  }
  return rule.expiresAt <= Date.now() ? 'expired' : 'expires';
}

/**
 * @param {{rule:Rule,projects:Project[],edit:()=>void,revoke:()=>Promise<void>}} props - Rule summary and actions
 * @returns {Markup} The rule's scope, conditions, and management actions
 */
const RuleRow = ({ rule, projects, edit, revoke }) => {
  const label = kinds.find(item => item.value === rule.kind)?.label;
  const names = rule.projectIds.map(
    id => projects.find(project => project.id === id)?.name ?? 'Deleted project'
  );
  return html`<li>
    <div>
      <strong>${label}</strong>
      <div class="muted small">
        ${names.join(', ')} · ${plural(rule.maxRounds, 'round')} ·
        ${dateLabel(rule)}${' '}<${Time}
          at=${rule.revokedAt ?? rule.expiresAt}
        />
      </div>
    </div>
    ${
      rule.revokedAt === null &&
      html`<div class="row control-row" data-size="small">
        <button
          type="button"
          class="small"
          aria-label=${`Edit ${label}`}
          onClick=${edit}
        >
          Edit
        </button>
        <${ActionButton}
          class="small danger"
          label=${`Revoke ${label}`}
          opensDialog
          onClick=${revoke}
          >Revoke<//
        >
      </div>`
    }
  </li>`;
};

/**
 * @param {AbortSignal} signal - Cancel the settings load
 * @returns {Promise<{ rules: Rule[]; projects: Project[] }>} Standing approval
 * rules and projects available for their scope
 */
async function loadRules(signal) {
  const [rules, projects] = await Promise.all([
    api.get('/standing-approvals', { signal }),
    api.get('/projects', { signal }),
  ]);
  return {
    rules: /** @type {Rule[]} */ (rules.rules),
    projects: /** @type {Project[]} */ (projects.projects),
  };
}

/** @param {Rule} rule - Authorization to revoke
 * @param {boolean} discard - Whether revocation discards changes
 * @param {()=>Promise<void>} done - Refresh the settings */
async function revokeRule(rule, discard, done) {
  const confirmed = await confirmAction({
    title: 'Revoke standing approval?',
    body: `${discard ? 'Unsaved changes to this rule will be discarded. ' : ''}Future matching decisions will need an owner unless another standing approval applies.`,
    confirmLabel: 'Revoke',
    danger: true,
  });
  if (confirmed) {
    await api.del(`/standing-approvals/${encodeURIComponent(rule.id)}`);
    await done();
  }
}

/**
 * @param {()=>Promise<void>} reload - Refresh the rule list independently of the editor
 * @returns {{
 * edit: Rule | null;
 * version: number;
 * dirty: RefObject<boolean>;
 * done: () => Promise<void>;
 * select: (rule: Rule | null) => Promise<void>;
 * revoke: (rule: Rule) => Promise<void>
 * }} The selected rule and controls for saving, switching, and revoking it
 */
function useRuleEditor(reload) {
  const [edit, setEdit] = useState(/** @type {Rule|null} */ (null));
  const dirty = useRef(false);
  const [version, bump] = useState(0);

  /** Refresh saved rules and reset the form. */
  async function done() {
    reset(null);
    await reload();
  }

  /** @param {Rule|null} rule - Rule to edit, or null to reset the form */
  async function select(rule) {
    if (rule && rule.id === edit?.id) {
      return;
    }
    if (dirty.current) {
      const confirmed = await confirmAction({
        title: 'Discard unsaved changes?',
        body: 'Your changes to this standing approval will be lost.',
        confirmLabel: 'Discard changes',
        danger: true,
      });
      if (!confirmed) {
        return;
      }
    }
    reset(rule);
  }

  /** @param {Rule|null} rule - New form source */
  function reset(rule) {
    dirty.current = false;
    setEdit(rule);
    bump(n => n + 1);
  }

  /**
   * @param {Rule} rule - The rule being revoked
   * @returns {Promise<void>} A promise that settles after the revocation flow
   * completes
   */
  function revoke(rule) {
    const current = rule.id === edit?.id;
    return revokeRule(rule, current && dirty.current, current ? done : reload);
  }

  return { edit, version, dirty, done, select, revoke };
}

/** Manage the owner’s standing review approvals.
 * @returns {Markup} The rule registry and editing form for standing approvals
 */
export function StandingApprovals() {
  const resource = useResource(loadRules, [], {
    events: [
      'changed.standing-approval',
      'changed.project',
      'ci.updated',
      'settings.changed',
    ],
    intervalMs: 60_000,
  });
  const { edit, version, dirty, done, select, revoke } = useRuleEditor(
    resource.reload
  );
  const projects = resource.data?.projects ?? [];
  return html`<${Card} title="Standing approvals">
    <p class="muted">
      Authorize future review retries or one more round for specific projects.
      Failed review attempts count toward the series limit.
    </p>
    <${ErrorNotice} error=${resource.error} retry=${resource.reload} />
    ${
      resource.data &&
      html`
        ${
          resource.data.rules.length
            ? html`<ul class="setting-list">
                ${resource.data.rules.map(
                  rule =>
                    html`<${RuleRow}
                      key=${rule.id}
                      rule=${rule}
                      projects=${projects}
                      edit=${() => select(rule)}
                      revoke=${() => revoke(rule)}
                    />`
                )}
              </ul>`
            : html`<p class="muted">No standing approvals yet.</p>`
        }
        <${RuleForm}
          key=${version}
          rule=${edit}
          projects=${projects}
          onEdit=${() => {
            dirty.current = true;
          }}
          onCancel=${edit ? () => select(null) : undefined}
          done=${done}
        />
      `
    }
  <//>`;
}
