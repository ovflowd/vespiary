import { useEffect, useState } from 'preact/hooks';

import { api } from '../lib/api.mjs';
import { html } from '../lib/html.mjs';
import { useProjects } from '../lib/resources.mjs';
import { href, jobPath } from '../lib/router.mjs';
import { jobRowTime } from '../lib/row-times.mjs';
import { useDebounced } from '../lib/use-poll.mjs';
import { useResource } from '../lib/use-resource.mjs';
import { Modal } from './dialog.mjs';
import { runAgainAction } from './job-actions.mjs';
import { PriorityBadge } from './job-priority.mjs';
import { RowActions } from './row-actions.mjs';
import { JobTitle } from './truncated-text.mjs';
import { ErrorNotice } from './ui/error-notice.mjs';
import { StateBadge } from './ui/state-badge.mjs';
import { Time } from './ui/time.mjs';

/** @import { Markup } from '../types.d.ts' */
/** @import { Dispatch, StateUpdater } from 'preact/hooks' */
/** Search only while the command palette is open.
 * @param {{close:()=>void}} props - Leaves the palette for a job's page
 * @returns {Markup} Markup for “Find a job”, or no content when hidden.
 */
const JobCommands = ({ close }) => {
  const [query, setQuery] = useState('');
  const term = useDebounced(query.trim(), 200);
  const projects = useProjects();
  /** @type {Map<string,string>} */
  const projectNames = new Map(
    projects.data?.projects.map((/** @type {any} */ p) => [
      p.id,
      `${p.name} · `,
    ])
  );
  const { data, error, reload } = useResource(
    signal =>
      api.get(`/jobs?view=summary&limit=8&q=${encodeURIComponent(term)}`, {
        signal,
      }),
    [term],
    { events: ['job.*', 'queue.*'] }
  );
  return html`<input
      type="search"
      aria-label="Find a job"
      placeholder="Find a job"
      maxlength="200"
      autofocus
      value=${query}
      onInput=${(/** @type {any} */ event) => setQuery(event.currentTarget.value)}
    />
    <${ErrorNotice} error=${error} retry=${reload} />
    ${data?.jobs.length === 0 ? html`<p>No matching jobs.</p>` : null}
    ${data?.jobs.map(
      (/** @type {any} */ job) =>
        html`<div class="job-result" key=${job.id}>
          <div>
            <${JobTitle}
              job=${job}
              href=${href(jobPath(job.id))}
              onClick=${close}
            />
            <div class="row small muted">
              <${StateBadge} state=${job.state} startedAt=${job.startedAt} />
              <${PriorityBadge} priority=${job.priority} />
              <span>
                ${projectNames.get(job.projectId)}
                <${Time} ...${jobRowTime(job)} />
              </span>
            </div>
          </div>
          <${RowActions}>${runAgainAction({ job, reload, labelled: true })}<//>
        </div>`
    )}`;
};

/**
 * Keep the shortcut out of existing modal dialogs.
 * @returns {readonly [boolean, Dispatch<StateUpdater<boolean>>]} Keep the shortcut out of existing modal dialogs.
 */
const useJobPalette = () => {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    /** @param {KeyboardEvent} event - Global shortcut */
    const shortcut = event => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === 'k' &&
        !event.defaultPrevented &&
        !document.querySelector('dialog[open]')
      ) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return /** @type {const} */ ([open, setOpen]);
};

/**
 * Opens the run-again palette from the global keyboard shortcut.
 * @returns {Markup} Markup for “Run again”, or no content when hidden.
 */
export const JobPalette = () => {
  const [open, setOpen] = useJobPalette();
  return open
    ? html`<${Modal} open title="Run again" onClose=${() => setOpen(false)}
        ><${JobCommands} close=${() => setOpen(false)}
      /><//>`
    : null;
};
