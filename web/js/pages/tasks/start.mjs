/** Start shows what a task says first: whoever starts it vouches for that. */

import { confirmAction } from '../../components/dialog.mjs';
import { Notice } from '../../components/notice.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { IssueLink } from './task-meta.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * @param {{ preview: any }} props - What Start would queue, of a task added
 * from an issue
 * @returns {Markup} The issue's words, which nobody here wrote
 */
const IssueWords = ({ preview: { issue, written } }) =>
  html`<div class="task-issue">
    <${Notice}
      tone="warn"
      title="Written on the Git host by anybody, and untrusted. "
    >
      This task came from issue #${issue.key}. The agent gets the title and text
      below marked as data, not as your instruction. They are read again when
      the job runs.
    <//>
    ${
      written?.outside &&
      html`<p>
        Somebody who is not on Vespiary may have written or changed it. The work
        will wait for a person's approval before it lands.
      </p>`
    }
    ${
      written
        ? html`<p class="task-start-title">${written.title}</p>
            <p class="task-text">
              ${written.body || 'This issue has no text.'}
            </p>`
        : html`<p>The issue could not be read, so it is not shown.</p>`
    }
  </div>`;

/**
 * @param {{ preview: any, changed: boolean }} props - What Start would queue,
 * and whether the task was rewritten while somebody read it
 * @returns {Markup} What starting it asks to agree to
 */
const Words = ({ preview, changed }) =>
  html`${
      changed &&
      html`<${Notice} tone="warn" role="alert">
        This task changed while you read it, so nothing was started. This is
        what it says now.
      <//>`
    }
    <p class="task-start-title">${preview.title}</p>
    <p class="task-text">${preview.body || 'This task has no text.'}</p>
    ${preview.issue && html`<${IssueWords} preview=${preview} />`}
    ${
      preview.linked &&
      html`<p class="small">
        <${IssueLink} issue=${preview.linked} /> is linked. Where you are an
        owner, the job may comment on it and close it, as the project is set up.
      </p>`
    }
    <p class="muted small">
      Start it only if you agree with what it says: you vouch for this text.
    </p>`;

/**
 * @param {string} id - A task
 * @returns {Promise<any>} What Start would queue, as it is now
 */
const read = async id => {
  const answer = await api.get(`/tasks/planned/${id}/start`);

  return answer.preview;
};

/**
 * @param {string} id - The task
 * @param {number} revision - The one that was shown
 * @returns {Promise<any>} Nothing once queued, else what it says now,
 * when it was rewritten meanwhile
 */
const queue = async (id, revision) => {
  try {
    await api.post(`/tasks/planned/${id}/start`, { revision });
  } catch (error) {
    if (/** @type {any} */ (error).status !== 409) {
      throw error;
    }

    const now = await read(id);

    if (now.revision === revision || !now.startable) {
      throw error;
    }

    return now;
  }

  return null;
};

/**
 * Queues a task's job once the person agreed to its title and text, and only
 * what they were shown.
 *
 * @param {string} id - The task
 * @returns {Promise<boolean>} Whether it was started
 */
export const startShown = async id => {
  let preview = await read(id);
  let changed = false;

  while (preview.startable) {
    const agreed = await confirmAction({
      title: 'Start this task?',
      body: html`<${Words} preview=${preview} changed=${changed} />`,
      confirmLabel: 'Start',
    });

    if (!agreed) {
      return false;
    }

    const rewritten = await queue(id, preview.revision);

    if (!rewritten) {
      return true;
    }

    preview = rewritten;
    changed = true;
  }

  throw new Error('This task cannot be started as it is now.');
};
