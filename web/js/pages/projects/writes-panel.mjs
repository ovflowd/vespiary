import { WriteChanges } from '../../components/changes-dialog.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Disclosure } from '../../components/disclosure.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import {
  PagingFooter,
  useIdList,
  useWindowedList,
} from '../../components/paging.mjs';
import { Skeleton } from '../../components/skeleton.mjs';
import {
  Badge,
  Card,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  SectionHeader,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href, jobPath } from '../../lib/router.mjs';
import { kindLabel, sourceIcon } from './sources.mjs';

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
    return html`<${Badge} tone="danger" detail=${write.error}>error<//>`;
  }

  return write.skipped.length > 0
    ? html`<span class="muted small">${write.skipped.length} not written</span>`
    : html`<span class="muted">—</span>`;
};

/**
 * The project of a write back, its source's icon before its name.
 *
 * @param {{ id: string, project: any }} props - The project's id, and the
 * project unless it is gone
 * @returns {Markup} The name
 */
const ProjectName = ({ id, project }) =>
  project
    ? html`<span class="with-icon" title=${kindLabel(project.sourceKind)}>
        <${IntegrationIcon} kind=${sourceIcon(project)} size="small" />
        ${project.name}
      </span>`
    : id;

/**
 * One write back in the table.
 *
 * @param {{ write: any, projects: Map<string, any> }} props - The write, and
 * the projects by id
 * @returns {Markup} The row
 */
export const WriteRow = ({ write, projects }) =>
  html`<tr>
    <td><${StateBadge} state=${write.state} /></td>
    <th scope="row">
      <${ProjectName}
        id=${write.projectId}
        project=${projects.get(write.projectId)}
      />
    </th>
    <td>
      <a href=${href(jobPath(write.jobId))}
        ><code class="small">${write.jobId}</code></a
      >
    </td>
    <td>
      <${WriteChanges}
        write=${write}
        title=${`Changes to ${projects.get(write.projectId)?.name ?? write.projectId}`}
      />
    </td>
    <td><${OutcomeCell} write=${write} /></td>
    <td><${Time} at=${write.updatedAt} /></td>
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
      loading=${writes.loading}
      skeleton=${html`<${Skeleton} />`}
      empty=${list.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No writes back yet"
          >Changes that jobs make to file projects wait here for approval, then
          show whether they were written back.<//
        ><//
      >`}
    >
      <${DataTable}
        class="card flush table-wrap"
        busy=${writes.paging.busy}
        caption="Writes back to file remotes"
        columns=${COLUMNS}
      >
        ${list.map(write => html`<${WriteRow} write=${write} projects=${byId} />`)} <//
      ><${PagingFooter} paging=${writes.paging} />
    <//>
  </div>`;
};
