import { WriteChanges } from '../../components/changes-dialog.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import {
  PagingFooter,
  useIdList,
  useWindowedList,
} from '../../components/paging.mjs';
import { ProjectLink } from '../../components/project-link.mjs';
import { RowCards } from '../../components/row-cards.mjs';
import { JobTitle } from '../../components/truncated-text.mjs';
import { Badge } from '../../components/ui/badge.mjs';
import { Card } from '../../components/ui/card.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { Loaded } from '../../components/ui/loaded.mjs';
import { SectionHeader } from '../../components/ui/section-header.mjs';
import { StateBadge } from '../../components/ui/state-badge.mjs';
import { Time } from '../../components/ui/time.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { useJobTitles } from '../../lib/job-titles.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';

/** @import { Markup } from '../../types.d.ts' */

const COLUMNS = ['State', 'Project', 'Job', 'Files', 'Outcome', 'Updated'];
const SHOWN_CONFLICTS = 5;

/**
 * What a write found or why it stopped: its conflicting paths, error or omitted files.
 *
 * @param {{ write: any }} props - The write
 * @returns {Markup} The cell
 */
const OutcomeCell = ({ write }) => {
  const { items, paging } = useWindowedList(
    /** @type {string[]} */ (write.conflicts),
    write.id,
    SHOWN_CONFLICTS
  );
  if (items.length) {
    return html`<${Disclosure} label=${`${write.conflicts.length} conflicts`}
      ><ul>
        ${items.map(path => html`<li><code>${path}</code></li>`)}
      </ul>
      ${paging ? html`<${PagingFooter} paging=${paging} />` : null}<//
    >`;
  }
  if (write.error) {
    return html`<${Badge} tone="danger" detail=${write.error}>Error<//>`;
  }

  return write.skipped.length > 0
    ? html`<span class="muted small">${write.skipped.length} not written</span>`
    : html`<span class="muted">—</span>`;
};

/**
 * One write back in the table.
 *
 * @param {{ write: any, projects: Map<string, any>, titles?: Map<string, string> }}
 * props - The write, the projects by id and the jobs' titles by id
 * @returns {Markup} The row
 */
export const WriteRow = ({ write, projects, titles }) =>
  html`<tr>
    <td class="row-state"><${StateBadge} state=${write.state} /></td>
    <th scope="row">
      <${ProjectLink}
        fallback=${write.projectId}
        project=${projects.get(write.projectId)}
      />
    </th>
    <td data-label="Job">
      <${JobTitle}
        job=${{ id: write.jobId, title: titles?.get(write.jobId) ?? 'Job' }}
        href=${href(jobPath(write.jobId))}
      />
    </td>
    <td data-label="Files">
      <${WriteChanges}
        write=${write}
        title=${`Changes to ${projects.get(write.projectId)?.name ?? write.projectId}`}
      />
    </td>
    <td data-label="Outcome"><${OutcomeCell} write=${write} /></td>
    <td class="nowrap" data-label="Updated">
      <${Time} at=${write.updatedAt} />
    </td>
  </tr>`;

/**
 * Writes back to file remotes: waiting for their approval, applied, or
 * stopped by a conflict or a failure, so an approver sees how theirs ended.
 *
 * @returns {Markup} The panel
 */
export const WritesPanel = () => {
  const writes = useIdList(
    'writes',
    (params, signal) => api.get(`/sources/writes?${params}`, { signal }),
    'writes',
    ['source.updated']
  );
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const list = writes.items;
  const titles = useJobTitles(list.map(write => write.jobId));
  const byId = new Map(
    (projects.data?.projects ?? []).map(
      (/** @type {any} */ project) =>
        /** @type {[string, any]} */ ([project.id, project])
    )
  );

  return html`<div class="stack">
    <${SectionHeader}
      description="Changes jobs make to file projects, waiting for approval or written back."
    >
      <${CliCommands} commands=${['vespiary projects writes']} />
    <//>
    <${ErrorNotice} error=${writes.error} retry=${writes.reload} />
    <${Loaded}
      empty=${!writes.loading && list.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No writes back yet"
          >Changes that jobs make to file projects wait here for approval, then
          show whether they were written back.<//
        ><//
      >`}
    >
      <${RowCards}
        busy=${writes.loading}
        card=${true}
        paging=${writes.paging}
        caption="Writes back to file remotes"
        columns=${COLUMNS}
      >
        ${list.map(write => html`<${WriteRow} write=${write} projects=${byId} titles=${titles} />`)}
      <//>
    <//>
  </div>`;
};
