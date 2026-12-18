import { useState } from 'preact/hooks';

import { ActionButton } from '../components/buttons.mjs';
import { JobActions } from '../components/job-actions.mjs';
import { Markdown } from '../components/markdown.mjs';
import { Notice } from '../components/notice.mjs';
import { Tabs } from '../components/tabs.mjs';
import { Card, ErrorNotice, Loading, PageHeader } from '../components/ui.mjs';
import { api, ApiError } from '../lib/api.mjs';
import { ACTIVE_STATES, FINISHED_STATES } from '../lib/constants.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { jobPath, navigate } from '../lib/router.mjs';
import { toast } from '../lib/toast.mjs';
import { JobApprovals } from './job/approval-notice.mjs';
import { JobDetails, JobTimeline } from './job/job-details.mjs';
import { JobHeader, PromptCard } from './job/job-header.mjs';
import { LogView } from './job/log-view.mjs';
import { PushNotice } from './job/push-notice.mjs';
import { UsageAndLoad } from './job/usage-and-load.mjs';

/** @import { Markup } from '../types.d.ts' */

export const FILE_TABS = [
  { id: 'output', label: 'Output' },
  { id: 'log', label: 'Stderr' },
  { id: 'setup', label: 'Setup' },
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
 * A job's result, set straight in its tab panel like the logs.
 *
 * @param {{ text: string | null }} props - The result, or null before there
 * is one
 * @returns {Markup} The result, or why there is none
 */
export const ResultBody = ({ text }) =>
  text
    ? html`<${Markdown} text=${text} />`
    : html`<p class="muted log-empty">
        No result yet. The agent writes it when it finishes.
      </p>`;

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
        ? html`<${ResultView} jobId=${job.id} finished=${finished} />`
        : html`<${LogView} jobId=${job.id} kind=${kind} active=${active} />`
    }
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
  html`<${JobHeader} job=${job}>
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
      ${job.metadata?.landStatus ? html`<p role="status">${job.metadata.landStatus}</p>` : null}
      ${
        isAdmin() &&
        job.state === 'succeeded' &&
        job.kind === 'agent' &&
        job.metadata?.pushed &&
        !job.metadata.landed &&
        !job.metadata.rebaseJob
          ? html`<div class="row">
              ${[false, true].map(
                rebase =>
                  html`<${ActionButton}
                    onClick=${async () => {
                      const body = await api.post(
                        `/jobs/${encodeURIComponent(job.id)}/land`,
                        { rebase }
                      );
                      toast(body.status);
                      reload();
                    }}
                    >${rebase ? 'Rebase and land' : 'Land'}<//
                  >`
              )}
            </div>`
          : null
      }
      <div class="grid pair top">
        <${JobDetails} job=${job} />
        <${JobTimeline} job=${job} />
      </div>
      <${PromptCard} prompt=${job.prompt} />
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
