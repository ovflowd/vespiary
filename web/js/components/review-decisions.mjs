import { api, ApiError } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { ActionButton } from './buttons/action-button.mjs';
import { decideApproval } from './decide-approval.mjs';

/** @import { Markup } from '../types.d.ts' */
/**
 * @param {{approval:any,reload:()=>void}} props - Allowed owner decisions
 * @returns {Markup} Markup for the action button.
 */
export function OwnerActions({ approval, reload }) {
  const choices = approval?.detail?.choices ?? [];
  /** @param {'approve'|'land'|'dismiss'} decision - Owner choice */
  const decide = async decision => {
    const changed = await decideApproval(approval, decision);
    if (changed) {
      reload();
    }
  };
  return html` ${choices.includes('another') && html`<${ActionButton} class="small primary" opensDialog onClick=${() => decide('approve')}>Run another round<//>`}
  ${choices.includes('land') && html`<${ActionButton} class="small" opensDialog onClick=${() => decide('land')}>Accept findings<//>`}
  ${approval && html`<${ActionButton} class="small ghost" opensDialog title="Close it without answering. Nothing is approved" onClick=${() => decide('dismiss')}>Dismiss<//>`}`;
}

/**
 * @param {any} work - Current work whose last review was deleted
 * @param {any[]|undefined} history - Earlier attempts
 */
async function queueFreshReview(work, history) {
  const head = work.metadata.commit;
  const prior = history?.findLast(
    round => round.workId === work.id && round.head === head && round.provider
  );
  await api.post('/queue', {
    project: work.projectId,
    parentId: work.id,
    kind: 'review',
    mode: 'ro',
    labels: work.labels,
    nodeAffinity: work.nodeAffinity,
    provider: prior?.provider ?? work.provider,
    model: prior ? prior.model : work.model,
    title: `Review ${work.title}`.slice(0, 200),
    prompt: [
      'Review the complete pinned change from the supplied review base. Keep the checkout read-only. Inspect every changed file and run the relevant project checks.',
      'Report each finding with a file, line, reproduction, and suggested fix. Include "Release blocker: yes" or "Release blocker: no" for each finding.',
      `End with exactly one line: "VERDICT: APPROVED ${head}" if there are no release blockers, or "VERDICT: CHANGES REQUESTED ${head}" otherwise. Omit the verdict if you cannot complete the review.`,
    ].join('\n\n'),
  });
}

/**
 * @param {{id:string,pilot?:any,reviewId?:string,reload:()=>void}} props - Review series and any known details
 * @returns {Markup} Markup for the action button.
 */
export function FreshReview({ id, pilot, reviewId = pilot?.reviewId, reload }) {
  const rootId = pilot?.root ?? id;
  const source = useResource(
    async signal => {
      if (reviewId) {
        try {
          await api.get(`/jobs/${encodeURIComponent(reviewId)}`, { signal });
          return { reviewId };
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) {
            throw error;
          }
        }
      }
      let series = pilot;
      let root;
      if (!series) {
        root = await api.get(`/jobs/${encodeURIComponent(rootId)}`, { signal });
        series = root.autopilot;
      }
      const workId = series?.workId ?? rootId;
      if (root && workId === rootId) {
        return { work: root, history: series?.history };
      }
      const work = await api.get(`/jobs/${encodeURIComponent(workId)}`, {
        signal,
      });
      return { work, history: series?.history };
    },
    [reviewId, rootId, pilot?.workId],
    { events: ['job.updated'] }
  );
  if (source.error) {
    return html`<${ActionButton} class="small" onClick=${source.reload}
      >Retry loading review details<//
    >`;
  }
  if (!source.data) {
    return null;
  }
  const { work, history, reviewId: existing } = source.data;
  if (!existing && (work.state !== 'succeeded' || !work.metadata?.commit)) {
    return null;
  }

  return html`<${ActionButton}
    class="small primary"
    onClick=${async () => {
      if (existing) {
        await api.post(`/jobs/${encodeURIComponent(existing)}/run-again`, {});
      } else {
        await queueFreshReview(work, history);
      }
      reload();
    }}
    >Request a fresh review<//
  >`;
}
