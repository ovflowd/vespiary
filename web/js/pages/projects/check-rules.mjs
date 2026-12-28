import { ActionButton } from '../../components/buttons/action-button.mjs';
import { confirmAction, Modal } from '../../components/dialog.mjs';
import { SkeletonText } from '../../components/skeleton.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { plural } from '../../lib/format.mjs';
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
   * @param {string} action - Trust or retire */
  async function decide(rule, action) {
    const ok = await confirmAction({
      title: `${action} ${rule.kind}?`,
      body: `Change this rule for ${
        project.name
      }. All configured checks will still run.`,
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
        These estimates use the last observed target rules. Jobs still run their
        configured checks. Trust requires probes, which are not available yet.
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
  return html` <section key=${rule.digest} class="stack">
    <div><strong>${rule.kind}</strong> <${Badge}>${rule.status}<//></div>
    <div>${rule.why} · ${rule.by}</div>
    <div class="small">
      Matches
      ${rule.match.join(', ')}${rule.except ? ` except ${rule.except.join(', ')}` : ''}.
      Selects ${rule.selects.join(', ')}.
      ${rule.narrow?.adapter && ` Uses ${rule.narrow.adapter}.`}
      ${rule.narrow?.files && ` Files · ${[rule.narrow.files].flat().join(', ')}`}
    </div>
    <div class="small">
      ${plural(rule.count, 'file')} · ${plural(rule.omitted, 'check')} omitted
      (${Math.round(rule.share * 100)}%) ·
      ${rule.omittedTests ? `${plural(rule.omittedTests, 'test file')} omitted · ` : ''}
      ${rule.guards?.join(', ') || 'No guards'} ·
      ${plural(rule.misses.length, 'miss', 'misses')}
    </div>
    <div>
      Still needed — ${plural(rule.missing.probes, 'probe')},
      ${plural(rule.missing.jobs, 'job')} and
      ${plural(rule.missing.failures, 'job')} with new failures.
    </div>
    ${rule.misses.length > 0 && html`<div>A miss requires a revised rule.</div>`}
    ${rule.misses.map((/** @type {any} */ miss) => html`<a href=${href(jobPath(miss.job))}>Missed ${miss.check}</a>`)}
    ${
      canDecide &&
      rule.status !== 'retired' &&
      html`<div class="row">
        <${ActionButton}
          disabled=${!rule.proven || rule.status === 'trusted'}
          onClick=${() => decide(rule, 'Trust')}
          >Trust<//
        >
        <${ActionButton} onClick=${() => decide(rule, 'Retire')}>Retire<//>
      </div>`
    }
  </section>`;
}
