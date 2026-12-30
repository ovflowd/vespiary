import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import {
  authorOf,
  describe,
  missText,
  needsOf,
  proofOf,
  unclearText,
} from '../../lib/check-rules.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath, setQuery, location } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import {Markup} from '../../types.d.ts' */

/** @param {{project:any}} props - Project chosen on the projects page
 * @returns {Markup} Shadow evidence and decisions for the last observed rules */
function RuleDialog({ project }) {
  const rules = useResource(
    signal =>
      api.get(`/projects/${encodeURIComponent(project.id)}/check-rules`, {
        signal,
      }),
    [project.id],
    {
      events: ['changed.project', 'job.succeeded', 'job.failed'],
      intervalMs: 60000,
    }
  );
  /** @param {any} rule - The digest the user saw
   * @param {string} action - Probe, trust or retire */
  async function decide(rule, action) {
    const ok = await confirmAction({
      title: `${action} ${rule.kind}?`,
      body:
        action === 'Probe'
          ? `A job changes one line at a time in a copy of ${project.name} and runs all checks for each. This can take hours, and it only starts on a node with nothing else to do, so it may wait for long. Nothing it changes is kept.`
          : `Change this rule for ${project.name}. All configured checks will still run. ${unclearText(rule)}`,
      confirmLabel: action,
    });
    if (ok) {
      await api.post(
        `/projects/${encodeURIComponent(project.id)}/check-rules`,
        { action: action.toLowerCase(), digest: rule.digest }
      );
      await rules.reload();
    }
  }
  return html`<${Modal}
    open
    title=${`Check rules · ${project.name}`}
    onClose=${() => setQuery({ checks: null })}
  >
    <div class="stack break-anywhere">
      <p>
        A rule says which checks a change needs. For now every job still runs
        all of them, which shows whether the rule would have been right.
      </p>
      <${ErrorNotice} error=${rules.error} retry=${rules.reload} />
      ${rules.loading && !rules.data && html`<${SkeletonText} label="Loading rules" />`}
      ${rules.data?.rules?.length === 0 && html`<p>No rules recorded yet.</p>`}
      ${rules.data?.rules?.map(
        (/** @type {any} */ rule) =>
          html`<${Rule}
            key=${rule.digest}
            rule=${rule}
            canDecide=${rules.data?.canDecide}
            decide=${decide}
          />`
      )}
    </div><//
  >`;
}

/** @param {{list:any[]}} props - Visible projects
 * @returns {Markup} Linked project dialog */
export function CheckRules({ list }) {
  const project = list.find(
    item => item.id === location.value.query.get('checks')
  );
  return project && html`<${RuleDialog} project=${project} />`;
}
/** @param {{rule:any,canDecide:boolean,decide:(rule:any,action:string)=>Promise<void>}} props - Rule proof
 * @returns {Markup} Rule details and actions */
function Rule({ rule, canDecide, decide }) {
  const needs = needsOf(rule);
  const proof = proofOf(rule);
  return html`<section class="access">
    <div class="row">
      <strong>${rule.kind}</strong><${Badge}>${rule.status}<//>
    </div>
    <div>${rule.why} <span class="muted">${authorOf(rule.by)}</span></div>
    ${describe(rule).map(text => html`<div class="small">${text}</div>`)}
    ${
      needs.length > 0 &&
      html`<div class="small">
        Before it can be trusted, it needs
        <ul>
          ${needs.map(text => html`<li>${text}</li>`)}
        </ul>
      </div>`
    }
    ${
      proof &&
      html`<div class="small">
        ${proof} <a href=${href(jobPath(rule.lastProof.job))}>Open job</a>
      </div>`
    }
    ${rule.misses.map(
      (/** @type {any} */ miss) =>
        html`<a class="small" href=${href(jobPath(miss.job))}
          >${missText(miss)}</a
        >`
    )}
    ${rule.misses.length > 0 && html`<div class="small">Change the rule to start again.</div>`}
    ${canDecide && rule.status !== 'retired' && html`<${Decisions} rule=${rule} decide=${decide} />`}
  </section>`;
}

/** @param {{rule:any,decide:(rule:any,action:string)=>Promise<void>}} props - Rule that can still change
 * @returns {Markup} What a project admin can do with it */
function Decisions({ rule, decide }) {
  const { missing, misses, lastProof } = rule;
  const running = lastProof?.state === 'running';
  return html`<div class="row">
    <${ActionButton}
      disabled=${!missing.probes || misses.length > 0 || running}
      onClick=${() => decide(rule, 'Probe')}
      >Probe<//
    >
    <${ActionButton}
      disabled=${!rule.proven || rule.status === 'trusted'}
      onClick=${() => decide(rule, 'Trust')}
      >Trust<//
    >
    <${ActionButton} onClick=${() => decide(rule, 'Retire')}>Retire<//>
  </div>`;
}
