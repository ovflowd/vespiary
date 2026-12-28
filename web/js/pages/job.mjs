import { useEffect, useState } from 'preact/hooks';

import { ReviewActions, ReviewHistory } from '../components/autopilot.mjs';
import { ActionButton } from '../components/buttons/action-button.mjs';
import { ChildList } from '../components/child-list.mjs';
import { Disclosure } from '../components/disclosure.mjs';
import { SelectField } from '../components/fields/select-field.mjs';
import { JobActions } from '../components/job-actions.mjs';
import { Markdown } from '../components/markdown.mjs';
import { headingTarget } from '../components/markdown/heading-links.mjs';
import { Notice } from '../components/notice.mjs';
import { IssueLinks } from '../components/reference-chip.mjs';
import { Relations } from '../components/relations.mjs';
import { SkeletonCard, SkeletonText } from '../components/skeleton.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { StartFailure } from '../components/terms.mjs';
import { Card } from '../components/ui/card.mjs';
import { ErrorNotice } from '../components/ui/error-notice.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { api, ApiError } from '../lib/api.mjs';
import { ACTIVE_STATES, FINISHED_STATES } from '../lib/constants.mjs';
import { plural } from '../lib/format.mjs';
import { gateFailureSummary } from '../lib/gate-failure.mjs';
import { html } from '../lib/html.mjs';
import { mergeEntries } from '../lib/merge-queue.mjs';
import { dropReason } from '../lib/merge-reasons.mjs';
import { useMergeQueue } from '../lib/queue-resource.mjs';
import { may, QUEUE_OPERATORS } from '../lib/rights.mjs';
import { jobPath, location, navigate, setQuery } from '../lib/router.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { usePending } from './approvals/use-pending.mjs';
import { JobApprovals } from './job/approval-notice.mjs';
import { JobChanges, showsChanges } from './job/changes.mjs';
import { JobComments } from './job/comments.mjs';
import { JobDetails, JobTimeline } from './job/job-details.mjs';
import { JobHeader, PromptCard } from './job/job-header.mjs';
import { fencedDiff, readJobReport } from './job/job-report.mjs';
import { LogView } from './job/log-view.mjs';
import { PushNotice } from './job/push-notice.mjs';
import { UsageAndLoad } from './job/usage-and-load.mjs';
import { MemoryLinks } from './memory/links.mjs';

/** @import { Markup } from '../types.d.ts' */

const FILE_TABS = [
  { id: 'output', label: 'Output' },
  { id: 'log', label: 'Stderr' },
  { id: 'setup', label: 'Setup' },
  { id: 'result', label: 'Result' },
];
const RESULT_ANCHOR = 'result';

/**
 * The result a job's agent wrote, or null before it wrote one.
 *
 * @param {string} jobId - The job
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<string | null>} The result text
 */
const fetchResult = async (jobId, signal) => {
  try {
    const result = await readJobReport(jobId, signal);
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }

    throw error;
  }
};

/**
 * A job's result, set straight in its tab panel like the logs.
 *
 * @param {{ text: string | null }} props - The result, or null before there
 * is one
 * @returns {Markup} The result, or why there is none
 */
export const ResultBody = ({ text }) =>
  text
    ? html`<${Markdown}
        anchorPrefix=${RESULT_ANCHOR}
        copyHeadingLinks
        source=${fencedDiff(text) ?? text}
      />`
    : html`<p class="muted log-empty">
        No result yet. The agent writes it when it finishes.
      </p>`;

/**
 * The result file of a job, reloaded when the job finishes.
 *
 * @param {{ jobId: string, finished: boolean, progress?: number }} props - The
 * job, whether it finished, and how many of its sub-jobs are done
 * @returns {Markup} The result, or why there is none
 */
export const ResultView = ({ jobId, finished, progress }) => {
  const result = useResource(
    signal => fetchResult(jobId, signal),
    [jobId, finished, progress]
  );
  if (result.loading) {
    return html`<${SkeletonText} />`;
  }

  if (result.error) {
    return html`<${ErrorNotice}
      error=${result.error}
      retry=${result.reload}
    />`;
  }

  return html`<${ResultBody}
    text=${result.data ? String(result.data) : null}
  />`;
};

/**
 * The card of a job's files: one tab each, and the open tab's panel.
 *
 * @param
 * {{ tab: string, setTab: (tab: string) => void, children: Markup }}
 * props - The open tab, its setter, and the panel's content
 * @returns {Markup} The card
 */
export const JobFileTabs = ({ tab, setTab, children }) =>
  html`<${Card} label="Logs and result" class="job-files">
    <${Tabs}
      label="Job files"
      value=${tab}
      onChange=${setTab}
      tabs=${FILE_TABS}
    />
    <div role="tabpanel" id=${`panel-${tab}`} aria-labelledby=${`tab-${tab}`}>
      ${children}
    </div>
  <//>`;

/**
 * Output, stderr, setup log and result of a job, one tab each.
 *
 * @param {{ job: any, tab: string, setTab: (tab: string) => void }} props - The
 * job, the open tab and its setter
 * @returns {Markup} The section
 */
const JobFiles = ({ job, tab, setTab }) => {
  const active = ACTIVE_STATES.includes(job.state);
  const finished = FINISHED_STATES.includes(job.state);
  const kind = /** @type {'output' | 'log' | 'setup'} */ (tab);

  return html`<${JobFileTabs} tab=${tab} setTab=${setTab}>
    ${
      tab === 'result'
        ? html`<${ResultView}
            jobId=${job.id}
            finished=${finished}
            progress=${job.aggregate?.done}
          />`
        : html`<${LogView}
            provider=${job.provider}
            jobId=${job.id}
            kind=${kind}
            active=${active}
          />`
    }
  <//>`;
};

/**
 * @param {{job: any}} props - The job with a failed attempt
 * @returns {Markup} The job's last error and details, or null when there is no
 * error
 */
export const JobError = ({ job }) => {
  const [open, setOpen] = useState(false);
  if (!job.error) {
    return null;
  }
  const gate = gateFailureSummary(job);
  return html`<${Notice} tone="danger" role="status" title="Last error">
    <p>${gate ?? html`<${StartFailure} source=${job} />`}</p>
    ${
      gate &&
      html`<${Disclosure}
        label="Show output"
        onToggle=${(/** @type {Event & {currentTarget: HTMLDetailsElement}} */ event) => setOpen(event.currentTarget.open)}
      >
        ${open && html`<${LogView} jobId=${job.id} kind="output" active=${false} gateEvidence=${job.error} />`}
      <//>`
    }
  <//>`;
};

/**
 * @param {{job:any,reload:()=>void,tab:string,setTab:(tab:string)=>void}} props - Job and tab state
 * @returns {Markup} The overview section
 */
const Overview = ({ job, reload, tab, setTab }) => {
  const pending = usePending(job.id);
  const approval = pending.items.find(
    item => item.kind === 'approval' && item.id === job.autopilot?.approvalId
  );
  return html`<div class="relations-layout">
    <div class="stack">
      <${JobError} job=${job} />
      <${CheckShadow} shadow=${job.metadata?.checkShadow} />
      ${!job.autopilot?.reason?.includes(job.pushError) && html`<${PushNotice} reason=${job.pushError} commit=${job.metadata?.commits > 0 && job.metadata.pushed === false ? job.metadata.commit : null} />`}
      <${ReviewHistory} job=${job} reload=${reload} approval=${approval} />
      <${JobApprovals} pending=${pending} />
      <${RefusalNotice} reason=${job.refused} />
      ${job.catalog ? html`<${JobCatalog} catalog=${job.catalog} />` : null}
      <div class="job-details-layout">
        <div class="grid pair">
          ${job.links?.issues.length || job.links?.board || job.links?.milestone ? html`<${Card} title="Linked issues"><${IssueLinks} links=${job.links} grouping=${true} /><//>` : null}
          <${JobDetails} job=${job} reload=${reload} />
          <${JobTimeline} job=${job} />
        </div>
      </div>
      <${PromptCard} prompt=${job.prompt} />
      <${MemoryLinks} job=${job} />
      <${UsageAndLoad}
        jobId=${job.id}
        active=${ACTIVE_STATES.includes(job.state)}
        running=${job.state === 'running'}
      />
      <${JobFiles} job=${job} tab=${tab} setTab=${setTab} />
      <${JobComments} key=${job.id} job=${job} />
    </div>
    <aside>
      <${Relations} job=${job} />
    </aside>
  </div>`;
};

/**
 * One job: details, timeline, prompt, usage and load, and its files.
 *
 * @param
 * {{ job: any, reload: () => void, tab: string, setTab: (tab: string) => void }}
 * props - The job, a reload, and the open file tab with its setter
 * @returns {Markup} The page content
 */
const JobView = ({ job, reload, tab, setTab }) => {
  const sections = sectionsOf(job);
  const asked = location.value.query.get('section');
  const section = sections.find(({ id }) => id === asked)?.id ?? 'overview';
  return html`<${JobHeader} job=${job} reload=${reload}>
      <${ReviewActions} key=${`review-${job.id}`} job=${job} reload=${reload} />
      <${MergeAction} key=${job.id} job=${job} />
      <${JobActions}
        labelled
        job=${job}
        reload=${reload}
        onRerun=${(/** @type {any} */ next) => navigate(jobPath(next.id))}
        onDeleted=${() => navigate('/queue?view=history')}
      />
    <//>
    <${JobTabs} sections=${sections} section=${section} />
    <${TabPanel} id=${section}
      >${section === 'changes' && html`<${JobChanges} job=${job} />`}
      ${section === 'related' && html`<${ChildList} job=${job} reload=${reload} />`}
      ${
        section === 'overview' &&
        html`<${Overview}
          job=${job}
          reload=${reload}
          tab=${tab}
          setTab=${setTab}
        />`
      }<//
    > `;
};

/**
 * The job page, at `/jobs/:id`.
 *
 * @param {{ id: string }} props - The job id
 * @returns {Markup} The page
 */
export const JobPage = ({ id }) => {
  const merges = useMergeQueue();
  const job = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['ci.updated', 'job.*'], intervalMs: 15_000 }
  );
  const { query } = location.value;
  const [tab, setTab] = useState(() =>
    headingTarget(query, RESULT_ANCHOR) ? 'result' : 'output'
  );
  useEffect(() => {
    if (headingTarget(query, RESULT_ANCHOR)) {
      setTab('result');
    }
  }, [query]);
  if (job.loading) {
    return html`<${PageHeader} title="Job" /><${SkeletonCard}
        grid="grid pair"
        count=${2}
        label="Loading job"
      />`;
  }

  if (!job.data) {
    return html`<${PageHeader} title="Job" /><${ErrorNotice}
        error=${job.error}
        retry=${job.reload}
      />`;
  }

  const lanes = (merges.data ?? []).filter(
    (/** @type {any} */ lane) => lane.project === job.data.projectId
  );
  return html`<${JobView}
    key=${id}
    job=${{ ...job.data, commitRoot: lanes[0]?.commitRoot, bases: lanes.map((/** @type {any} */ lane) => lane.base), merge: mergeEntries(merges.data).find(e => e.id === id), refused: lanes.flatMap((/** @type {any} */ lane) => lane.refused ?? []).find(r => r.id === id)?.reason }}
    reload=${job.reload}
    tab=${tab}
    setTab=${setTab}
  />`;
};

/**
 * @param {{reason?:string}} props - Why the merge queue did not take approved work
 * @returns {any} Markup for the notice, or nothing.
 */
const RefusalNotice = ({ reason }) =>
  reason
    ? html`<${Notice} tone="warn" role="status">
        <p>Approved, but not queued: ${dropReason(reason)}.</p>
      <//>`
    : null;

/**
 * @param {{job:any}} props - Reviewed work and eligible branches
 * @returns {Markup} The merge request control, or null when it is unavailable
 */
function MergeAction({ job }) {
  const [target, setTarget] = useState('');
  if (
    !may(QUEUE_OPERATORS, { id: job.projectId }) ||
    job.kind !== 'agent' ||
    job.state !== 'succeeded' ||
    !job.metadata?.pushed ||
    !job.bases.length ||
    ['landing', 'landed', 'landed-equivalent'].includes(job.merge?.state)
  ) {
    return null;
  }
  const base =
    job.merge?.target ?? (job.bases.includes(target) ? target : job.bases[0]);
  /** Apply the action to the displayed branch. */
  const change = async () => {
    await api.post('/merge-queue', {
      action: job.merge ? 'remove' : 'add',
      id: job.id,
      base,
    });
    navigate('/queue?view=merge');
  };
  return html`${!job.merge && job.bases.length > 1 && html`<${SelectField} label="Base branch" value=${base} options=${job.bases} onChange=${setTarget} />`}<${ActionButton}
      onClick=${change}
      >${job.merge ? 'Remove from merge queue' : 'Add to merge queue'}<//
    >`;
}

/**
 * @param {{catalog:{warnings?:string[],servers:{name:string,tools:string[],used?:string[]}[],skills:{name:string,version:string}[]}}} props - Attempt snapshot
 * @returns {Markup} The job's catalog warnings and assigned tools and skills
 */
export const JobCatalog = ({ catalog }) =>
  html`<${Card} title="Tools & skills">
    ${catalog.warnings?.map(warning => html`<strong>${warning}</strong>`)}
    ${catalog.servers.map(
      server =>
        html`<h3>${server.name}</h3>
          <p>Available · ${server.tools.join(', ')}</p>
          <p>Reported calls · ${server.used?.join(', ') || 'None recorded'}</p>`
    )}
    ${
      catalog.skills.length
        ? html`<h3>Installed skills</h3>
            <ul>
              ${catalog.skills.map(skill => html`<li>${skill.name} · ${skill.version}</li>`)}
            </ul>`
        : null
    }
  <//>`;

/**
 * @param {string} value - Selected job section
 * @returns {void} No value
 */
const selectSection = value =>
  setQuery({ section: value === 'overview' ? null : value });

/** @param {any} job - Job with its related jobs
 * @returns {{id:string,label:string}[]} The sections its page has */
const sectionsOf = job => [
  { id: 'overview', label: 'Overview' },
  ...(showsChanges(job) ? [{ id: 'changes', label: 'Changes' }] : []),
  {
    id: 'related',
    label: `Sub-jobs & follow-ups (${job.relatedJobs?.length ?? 0})`,
  },
];

/** @param {{sections:{id:string,label:string}[],section:string}} props - Sections and the current one
 * @returns {Markup} Tabs for switching among job sections
 */
function JobTabs({ sections, section }) {
  return html`
    <${Tabs}
      label="Job sections"
      value=${section}
      onChange=${selectSection}
      tabs=${sections}
    />
  `;
}

/** @param {{shadow:any}} props - Shadow results
 * @returns {Markup} What a proposed rule would have missed */
export function CheckShadow({ shadow }) {
  if (!shadow) {
    return null;
  }
  const proposal = shadow.proposal;
  return html`<${Card} title="Check rules">
    <div class="stack break-anywhere">
      <div>
        Rules skipped no
        checks.${shadow.reason && ` Full list (${shadow.reason}).`}
      </div>
      ${proposal?.mode === 'selected' ? html`<div>Would run ${proposal.selected.map((/** @type {any} */ c) => c.name + (c.files ? ` (${plural(c.files.length, 'file')})` : '')).join(', ')}. Estimated saving from omitted checks · ${(shadow.savedMs / 1000).toFixed(1)} s.</div>` : null}
      ${proposal?.leftOut?.map((/** @type {any} */ c) => html`<div>Would omit ${c.name} under ${c.rules.join(', ')}</div>`)}
      ${shadow.inputs?.guards?.map((/** @type {string} */ g) => html`<div>Guard failed · ${g}</div>`)}
      ${shadow.misses?.map((/** @type {any} */ miss) => html`<strong>${miss.rule} missed ${miss.check}</strong>`)}
    </div><//
  >`;
}
