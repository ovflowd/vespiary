import { useRef, useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons.mjs';
import { confirmAction } from '../../components/dialog.mjs';
import { SelectField } from '../../components/fields.mjs';
import { Card, ErrorNotice, Time } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { toastError } from '../../lib/toast.mjs';

const kinds = [
  { value: 'reviewer-failed', label: 'Reviewer failed twice — retry review' },
  {
    value: 'structured-invalid',
    label: 'Structured review was invalid twice — retry review',
  },
  {
    value: 'round-limit',
    label: 'Review round limit reached — one more round',
  },
];

/** @typedef {{id:string,kind:string,projectIds:string[],maxRounds:number,expiresAt:number,revokedAt:number|null}} Rule */
/** @typedef {{id:string,name:string}} Project */

/** Format a timestamp for the browser’s local date/time control.
 * @param {number} timestamp - Expiration in milliseconds */
const localDateTime = timestamp => {
  const offset = new Date(timestamp).getTimezoneOffset() * 60000;
  return new Date(timestamp - offset).toISOString().slice(0, 16);
};

/** @param {{rule:Rule|null,projects:Project[],onEdit:()=>void,done:()=>Promise<void>}} props - Draft source and finish handler */
function RuleForm({ rule, projects, onEdit, done }) {
  const [kind, setKind] = useState(rule?.kind ?? kinds[0].value);
  const [busy, setBusy] = useState(false);

  /** @param {SubmitEvent} event - Submit the selected scope */
  async function submit(event) {
    event.preventDefault();
    const form = new FormData(
      /** @type {HTMLFormElement} */ (event.currentTarget)
    );
    setBusy(true);
    try {
      const input = {
        kind,
        projectIds: form.getAll('project'),
        maxRounds: Number(form.get('maxRounds')),
        expiresAt: new Date(String(form.get('expiresAt'))).getTime(),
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
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  }

  return html`<form class="form" onInput=${onEdit} onSubmit=${submit}>
    <${SelectField}
      label="Review decision"
      options=${kinds}
      value=${kind}
      onChange=${setKind}
    />
    <${RuleFields} rule=${rule} projects=${projects} />
    <button class="primary" type="submit" disabled=${busy || !projects.length}>
      ${rule ? 'Save standing approval' : 'Create standing approval'}
    </button>
  </form>`;
}

/** @param {{rule:Rule|null,projects:Project[]}} props - Fields for project scope and lifetime */
const RuleFields = ({ rule, projects }) => html`
  <fieldset>
    <legend>Projects</legend>
    ${projects.map(
      project =>
        html`<label key=${project.id}>
          <input
            type="checkbox"
            name="project"
            value=${project.id}
            defaultChecked=${rule?.projectIds.includes(project.id)}
          />
          ${project.name}
        </label>`
    )}
  </fieldset>
  <label
    >Maximum total rounds per series
    <input
      type="number"
      name="maxRounds"
      min="1"
      max="1000"
      required
      defaultValue=${rule?.maxRounds}
    />
  </label>
  <label
    >Expires (local time)
    <input
      type="datetime-local"
      name="expiresAt"
      required
      defaultValue=${rule && localDateTime(rule.expiresAt)}
    />
  </label>
`;

/** @param {Rule} rule - Rule state */
function expirationLabel(rule) {
  if (rule.revokedAt !== null) {
    return 'Revoked';
  }
  return rule.expiresAt <= Date.now() ? 'Expired' : 'Expires';
}

/** @param {{rule:Rule,projects:Project[],edit:()=>void,revoke:()=>Promise<void>}} props - Rule summary and actions */
const RuleRow = ({ rule, projects, edit, revoke }) =>
  html`<li>
    <strong>${kinds.find(item => item.value === rule.kind)?.label}</strong>
    <div>
      ${rule.projectIds.map(id => projects.find(project => project.id === id)?.name ?? id).join(', ')}
    </div>
    <div>
      ${rule.maxRounds} rounds · ${expirationLabel(rule)}
      <${Time} at=${rule.revokedAt ?? rule.expiresAt} />
    </div>
    ${
      rule.revokedAt === null &&
      html`
        <button type="button" onClick=${edit}>Edit</button>
        <${ActionButton} onClick=${revoke}>Revoke<//>
      `
    }
  </li>`;

/** @param {AbortSignal} signal - Cancel the settings load */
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

/** @param {()=>Promise<void>} reload - Refresh the rule list independently of the editor */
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

  /** @param {Rule} rule - The rule being revoked */
  function revoke(rule) {
    const current = rule.id === edit?.id;
    return revokeRule(rule, current && dirty.current, current ? done : reload);
  }

  return { edit, version, dirty, done, select, revoke };
}

/** Manage the owner’s standing review approvals. */
export function StandingApprovals() {
  const resource = useResource(loadRules, []);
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
            ? html`<ul class="bar-list">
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
            : html`<p>No standing approvals.</p>`
        }
        <${RuleForm}
          key=${version}
          rule=${edit}
          projects=${projects}
          onEdit=${() => {
            dirty.current = true;
          }}
          done=${done}
        />
        ${
          edit &&
          html`<button type="button" onClick=${() => select(null)}>
            Cancel edit
          </button>`
        }
      `
    }
  <//>`;
}
