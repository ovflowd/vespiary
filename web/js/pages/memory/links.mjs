import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** Show only references visible to this viewer.
 * @param {{job:any}} props - Current job
 * @returns {Markup} Links to the memory context attached to the job
 */
export const MemoryLinks = ({ job }) => {
  const list = useResource(
    signal =>
      api.post(
        '/memories',
        { action: 'list', jobId: job.id, limit: 100 },
        { signal }
      ),
    [job.id, job.state],
    { events: ['changed.memory'], intervalMs: 60_000 }
  );
  return list.data?.items.length
    ? html`<div class="actions control-row">
        Context
        ${list.data.items.map((/** @type {any} */ m) => html`<a href=${href(`/memory?${new URLSearchParams({ scope: m.scope, status: m.status, id: m.id, project: m.projectId ?? '' })}`)}>${m.title}</a>`)}
      </div>`
    : null;
};
