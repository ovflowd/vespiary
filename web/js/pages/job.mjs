import { useState } from 'preact/hooks';

import { JobActions } from '../components/job-actions.mjs';
import { Markdown } from '../components/markdown.mjs';
import { Notice } from '../components/notice.mjs';
import { Tabs } from '../components/tabs.mjs';
import {
  Card,
  ErrorNotice,
  Loading,
  PageHeader,
  StateBadge,
} from '../components/ui.mjs';
import { api, ApiError } from '../lib/api.mjs';
import { ACTIVE_STATES, FINISHED_STATES } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href, jobPath, navigate } from '../lib/router.mjs';
import { JobApprovals } from './job/approval-notice.mjs';
import { JobDetails, JobTimeline } from './job/job-details.mjs';
import { LogView } from './job/log-view.mjs';
import { PushNotice } from './job/push-notice.mjs';
import { UsageAndLoad } from './job/usage-and-load.mjs';

/** @import { Markup } from '../types.d.ts' */

const FILE_TABS = [
  { id: 'output', label: 'Output' },
  { id: 'log', label: 'Stderr' },
  { id: 'result', label: 'Result' },
];

/**
 * The result a job's agent wrote, or null before it wrote one.
 *
 * @param {string} jobId - The job
 * @param {AbortSignal} signal - Cancels the request
 * @returns {Promise<string | null>} The result text
 */
const fetchResult = async (jobId, signal) => {
  try {
    return await api.get(`/jobs/${encodeURIComponent(jobId)}/result`, {
      signal,
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }

    throw error;
  }
};

/**
 * The result file of a job, reloaded when the job finishes.
 *
 * @param {{ jobId: string, finished: boolean }} props - The job, and whether it
 * finished
 * @returns {Markup} The result, or why there is none
 */
const ResultView = ({ jobId, finished }) => {
  const result = useResource(
    signal => fetchResult(jobId, signal),
    [jobId, finished]
  );
  if (result.loading) {
    return html`<${Loading} />`;
  }

  if (result.error) {
    return html`<${ErrorNotice}
      error=${result.error}
      retry=${result.reload}
    />`;
  }

  if (!result.data) {
    return html`<p class="muted">
      No result yet: the agent writes it when it finishes.
    </p>`;
  }

  return html`<${Markdown} class="card" text=${String(result.data)} />`;
};

/**
 * Output, stderr and result of a job, one tab each.
 *
 * @param {{ job: any, tab: string, setTab: (tab: string) => void }} props - The
 * job, the open tab and its setter
 * @returns {Markup} The section
 */
const JobFiles = ({ job, tab, setTab }) => {
  const active = ACTIVE_STATES.includes(job.state);
  const finished = FINISHED_STATES.includes(job.state);

  return html`<${Card} label="Logs and result">
    <${Tabs}
      label="Job files"
      value=${tab}
      onChange=${setTab}
      tabs=${FILE_TABS}
    />
    <div role="tabpanel" id=${`panel-${tab}`} aria-labelledby=${`tab-${tab}`}>
      ${
        tab === 'result'
          ? html`<${ResultView} jobId=${job.id} finished=${finished} />`
          : html`<${LogView} jobId=${job.id} kind=${tab} active=${active} />`
      }
    </div>
  <//>`;
};

/**
 * One job: details, timeline, prompt, usage and load, and its files.
 *
 * @param
 * {{ job: any, reload: () => void, tab: string, setTab: (tab: string) => void }}
 * props - The job, a reload, and the open file tab with its setter
 * @returns {Markup} The page content
 */
const JobView = ({ job, reload, tab, setTab }) =>
  html`<${PageHeader}
      title=${job.title}
      description=${html`<a href=${href('/queue')}>Queue</a> › <code>${job.id}</code>`}
    >
      <${StateBadge} state=${job.state} />
      <${JobActions}
        job=${job}
        reload=${reload}
        onRerun=${(/** @type {any} */ next) => navigate(jobPath(next.id))}
        onDeleted=${() => navigate('/queue?view=history')}
      />
    <//>
    <div class="stack">
      ${
        job.error
          ? html`<${Notice} tone="danger" role="status" title="Last error">
              <p>${job.error}</p>
            <//>`
          : null
      }
      <${JobApprovals} jobId=${job.id} />
      <${PushNotice} reason=${job.pushError} />
      <div class="grid wide">
        <${JobDetails} job=${job} />
        <${JobTimeline} job=${job} />
      </div>
      <details class="card">
        <summary>Prompt</summary>
        <pre class="prose small">${job.prompt}</pre>
      </details>
      <${UsageAndLoad}
        jobId=${job.id}
        active=${ACTIVE_STATES.includes(job.state)}
      />
      <${JobFiles} job=${job} tab=${tab} setTab=${setTab} />
    </div>`;

/**
 * The job page, at `/jobs/:id`.
 *
 * @param {{ id: string }} props - The job id
 * @returns {Markup} The page
 */
export const JobPage = ({ id }) => {
  const job = useResource(
    signal => api.get(`/jobs/${encodeURIComponent(id)}`, { signal }),
    [id],
    { events: ['job.*'] }
  );
  const [tab, setTab] = useState('output');
  if (job.loading) {
    return html`<${PageHeader} title="Job" /><${Loading} />`;
  }

  if (!job.data) {
    return html`<${PageHeader} title="Job" /><${ErrorNotice}
        error=${job.error}
        retry=${job.reload}
      />`;
  }

  return html`<${JobView}
    job=${job.data}
    reload=${job.reload}
    tab=${tab}
    setTab=${setTab}
  />`;
};
