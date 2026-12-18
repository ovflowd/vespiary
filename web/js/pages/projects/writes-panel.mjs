import { ChangeList, writeLines } from '../../components/change-list.mjs';
import { IntegrationIcon } from '../../components/integration-icon.mjs';
import {
  Card,
  CliHint,
  DataTable,
  Empty,
  ErrorNotice,
  Loaded,
  StateBadge,
  Time,
} from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { kindLabel, sourceIcon } from './sources.mjs';

/** @import { Markup } from '../../types.d.ts' */

const COLUMNS = ['State', 'Project', 'Job', 'Files', 'Outcome', 'Updated'];
const SHOWN_CONFLICTS = 5;

/**
 * What a write found or why it stopped: its conflicting paths, its error,
 * or the files it left out.
 *
 * @param {{ write: any }} props - The write
 * @returns {Markup} The cell
 */
const OutcomeCell = ({ write }) => {
  if (write.conflicts.length > 0) {
    const more = write.conflicts.length - SHOWN_CONFLICTS;
    /** @type {string[]} */
    const shown = write.conflicts.slice(0, SHOWN_CONFLICTS);

    return html`<div class="small">
      Changed on the remote: ${shown.map(path => html` <code>${path}</code>`)}
      ${more > 0 ? ` and ${more} more` : ''}
    </div>`;
  }

  if (write.error) {
    return html`<span class="small">${write.error}</span>`;
  }

  return write.skipped.length > 0
    ? html`<span class="muted small">${write.skipped.length} not written</span>`
    : html`<span class="muted">—</span>`;
};

/**
 * How many files a write changes, opening to every one of them and what it
 * leaves out: an approval lists only the first.
 *
 * @param {{ write: any }} props - The write
 * @returns {Markup} The cell
 */
const FilesCell = ({ write }) => {
  const lines = writeLines(write);

  return lines.length === 0
    ? html`<span class="muted">0</span>`
    : html`<details>
        <summary>${write.changes.length}</summary>
        <${ChangeList} lines=${lines} label=${`Files of write ${write.id}`} />
      </details>`;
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
const WriteRow = ({ write, projects }) =>
  html`<tr>
    <td><${StateBadge} state=${write.state} /></td>
    <th scope="row">
      <${ProjectName}
        id=${write.projectId}
        project=${projects.get(write.projectId)}
      />
    </th>
    <td>
      <a href=${href(`/jobs/${encodeURIComponent(write.jobId)}`)}
        ><code class="small">${write.jobId}</code></a
      >
    </td>
    <td><${FilesCell} write=${write} /></td>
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
  const writes = useResource(
    signal => api.get('/sources/writes?limit=100', { signal }),
    [],
    { events: ['source.updated'] }
  );
  const projects = useResource(signal => api.get('/projects', { signal }), []);
  /** @type {any[]} */
  const list = writes.data?.writes ?? [];
  const byId = new Map(
    (projects.data?.projects ?? []).map(
      (/** @type {any} */ project) =>
        /** @type {[string, any]} */ ([project.id, project])
    )
  );

  return html`<div class="stack">
    <${ErrorNotice} error=${writes.error} retry=${writes.reload} />
    <${Loaded}
      loading=${writes.loading}
      empty=${list.length === 0}
      fallback=${html`<${Card}
        ><${Empty} title="No writes back yet"
          >When a job on a file project changes files, its changes wait here for
          an approval, then show how they went.<//
        ><//
      >`}
    >
      <${DataTable}
        class="card flush table-wrap"
        caption="Writes back to file remotes"
        columns=${COLUMNS}
      >
        ${list.map(write => html`<${WriteRow} write=${write} projects=${byId} />`)}
      <//>
    <//>
    <${CliHint} cli="vespiary projects writes" />
  </div>`;
};
