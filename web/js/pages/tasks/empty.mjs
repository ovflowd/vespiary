import { Snippet } from '../../components/snippet.mjs';
import { Empty } from '../../components/ui/empty.mjs';
import { DOCS_URL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { href, setQuery } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { TaskFilters } from './use-tasks.mjs' */

/** What the empty tabs say. */
const NONE = /** @type {Record<string, string>} */ ({
  'in-progress': 'Nothing is in progress',
  'needs-attention': 'Nothing needs attention',
  finished: 'No finished tasks',
});

/** Gives a job an issue, in lines that fit a phone. */
const LINK_COMMAND = String.raw`vespiary queue add -p web \
  --issue '#12' 'Fix it'`;

/**
 * How an issue becomes a task, when there is none.
 *
 * @param {{ noProjects: boolean }} props - Whether a project has to come first
 * @returns {Markup} The empty state
 */
const FirstTask = ({ noProjects }) => {
  if (noProjects) {
    return html`<${Empty} title="No tasks yet">
      <p>A task is an issue that a job works on.</p>
      <p>
        Import a project on the <a href=${href('/projects')}>Projects</a> page
        first, then queue a job for one of its issues.
      </p>
    <//>`;
  }

  return html`<${Empty} title="No tasks yet">
    <p>A task is an issue that a job works on.</p>
    <p>
      Choose Queue job and find the issue under Linked issues, or name it on the
      command line:
    </p>
    <${Snippet}
      compact
      caption="Queue a job for an issue"
      text=${LINK_COMMAND}
    />
    <p><a href=${`${DOCS_URL}/issues.md`}>How issues and jobs are linked</a></p>
  <//>`;
};

/**
 * Why a tab is empty.
 *
 * @param {{ filters: TaskFilters, data: any, noProjects: boolean }} props - The
 * tab, the filters, the answer, and whether there is no project yet
 * @returns {Markup} The empty state
 */
export const NoTasks = ({
  filters: { state, project, q },
  data,
  noProjects,
}) => {
  if (data.total > 0) {
    return html`<${Empty} title="The Git host shows none of these issues"
      ><p>The project's Git account cannot read them.</p><//
    >`;
  }

  if (project || q) {
    return html`<${Empty} title="No matching tasks">
      ${
        q &&
        html`<p>
          The search looks in the issue's number and address and in the titles
          of its jobs, not in the issue's own title.
        </p>`
      }
      <button
        type="button"
        class="small"
        onClick=${() => setQuery({ project: null, q: null, page: null })}
      >
        Reset filters
      </button>
    <//>`;
  }

  if (Object.values(data.counts).some(Boolean)) {
    return html`<${Empty} title=${NONE[state]} />`;
  }

  return html`<${FirstTask} noProjects=${noProjects} />`;
};

/**
 * What the table does not show, under it.
 *
 * @param {{ data: any }} props - The answer, once there is one
 * @returns {Markup} A note, if anything is left out
 */
export const LeftOut = ({ data }) => {
  const refused = data?.tasks.length > 0 ? data.refused : 0;
  const notes = [
    refused === 1 &&
      "1 issue is left out: the project's Git account cannot read it.",
    refused > 1 &&
      `${refused} issues are left out: the project's Git account cannot read them.`,
    data?.truncated &&
      'This covers the newest 1,000 jobs with issues. Older jobs are not included.',
  ].filter(Boolean);

  return notes.length > 0
    ? html`<p class="muted small">${notes.join(' ')}</p>`
    : null;
};
