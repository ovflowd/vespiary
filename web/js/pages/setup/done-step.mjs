import { useState } from 'preact/hooks';

import { Modal } from '../../components/dialog.mjs';
import { FormActions } from '../../components/fields/form-actions.mjs';
import { EnqueueForm } from '../../components/forms/enqueue-form.mjs';
import { Icon } from '../../components/icons.mjs';
import { SkeletonCard } from '../../components/skeleton.mjs';
import { ErrorNotice } from '../../components/ui/error-notice.mjs';
import { api } from '../../lib/api.mjs';
import { DOCS_URL } from '../../lib/constants.mjs';
import { html } from '../../lib/html.mjs';
import { href, navigate } from '../../lib/router.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { WizardAction } from './action.mjs';
import { STEPS } from './steps.mjs';

/** @import { Markup, Resource } from '../../types.d.ts' */

/** What each step made, as the summary says it once it is done. */
const MADE = /** @type {Record<string, string>} */ ({
  providers: 'Agents chosen',
  accounts: 'Provider account added',
  project: 'Project registered',
  messaging: 'Chat channel connected',
  people: 'Chat account linked',
});

/** What a step still lacks, where its name alone does not say it. */
const OPEN = /** @type {Record<string, string>} */ ({
  people: 'no chat account linked yet',
});

/**
 * One line per step: what it set up, or that it is still open, with a link
 * back to it.
 *
 * @param {{ checks: Record<string, boolean>, skipped: Set<string> }} props - Which
 * steps are done, and which were skipped
 * @returns {Markup} The list
 */
const SetupSummary = ({ checks, skipped }) =>
  html`<ul class="setup-summary">
    ${STEPS.filter(item => Object.hasOwn(MADE, item.id)).map(item => {
      const done = Boolean(checks[item.id]);

      return html`<li data-state=${done ? 'done' : 'open'}>
        <${Icon} name=${done ? 'check' : 'minus'} />
        <span>
          ${done ? MADE[item.id] : item.label}
          ${done ? null : html`<span class="muted"> · ${skipped.has(item.id) ? 'skipped' : (OPEN[item.id] ?? 'not done yet')}</span>`}
        </span>
        ${done ? null : html`<a href=${href(`/setup/${item.id}`)}>Set up<span class="sr-only"> ${item.label}</span></a>`}
      </li>`;
    })}
  </ul>`;

/**
 * A next step as a tile: an icon, a name and one line.
 *
 * @param {{ icon: string, title: string, children: Markup }} props - Its icon,
 * name and description
 * @returns {Markup} The tile's content
 */
const Tile = ({ icon, title, children }) =>
  html`<${Icon} name=${icon} />
    <strong>${title}</strong>
    <span class="muted small">${children}</span>`;

/**
 * Where to go next, as tiles: queue a job when there is a project to run it
 * in, which leads, then the Queue, People while no one is left to link, and
 * the docs.
 *
 * @param
 * {{ project: boolean, people: boolean, onQueue: () => void }}
 * props - Whether a project exists and someone is linked, and what opens the
 * queue form
 * @returns {Markup} The tiles
 */
const NextSteps = ({ project, people, onQueue }) =>
  html`<ul class="setup-next">
    ${
      project
        ? html`<li data-lead="true">
            <button type="button" onClick=${onQueue}>
              <${Tile} icon="play" title="Queue a first job"
                >Give the swarm a task in one of your projects.<//
              >
            </button>
          </li>`
        : null
    }
    <li>
      <a href=${href('/queue')}>
        <${Tile} icon="queue" title="Open the Queue"
          >Follow jobs as they run, and their results.<//
        >
      </a>
    </li>
    ${
      people
        ? html`<li>
            <a href=${href('/people')}>
              <${Tile} icon="people" title="Invite people"
                >Add a passkey on another device, or invite someone.<//
              >
            </a>
          </li>`
        : null
    }
    <li>
      <a href=${`${DOCS_URL}/dashboard.md`} target="_blank" rel="noreferrer">
        <${Tile} icon="external" title="Read the docs"
          >What each page does, and the CLI that matches it.<//
        >
      </a>
    </li>
  </ul>`;

/**
 * The queue form for the first job, once the projects are loaded.
 *
 * @param
 * {{ projects: Resource<any>, onClose: () => void }}
 * props - The projects being loaded, and what closes the dialog
 * @returns {Markup} The form, or the load's state
 */
const FirstJob = ({ projects, onClose }) => {
  if (projects.error) {
    return html`<${ErrorNotice}
      error=${projects.error}
      retry=${projects.reload}
    />`;
  }

  if (!projects.data) {
    return html`<${SkeletonCard} shape="form" />`;
  }

  return html`<${EnqueueForm}
    projects=${projects.data.projects}
    onDone=${() => navigate('/queue')}
    onCancel=${onClose}
  />`;
};

/**
 * The end of setup: what is set up, what is still open, and where to go next.
 *
 * @param {{ checks: Record<string, boolean>, skipped: Set<string> }} props - Which
 * steps are done, and which were skipped
 * @returns {Markup} The step
 */
export const DoneStep = ({ checks, skipped }) => {
  const [queueing, setQueueing] = useState(false);
  const projects = useResource(
    signal =>
      queueing ? api.get('/projects', { signal }) : Promise.resolve(null),
    [queueing]
  );

  return html`<div class="stack">
    <${SetupSummary} checks=${checks} skipped=${skipped} />
    <h2 class="setup-subhead">Next</h2>
    <${NextSteps}
      project=${Boolean(checks.project)}
      people=${Boolean(checks.people)}
      onQueue=${() => setQueueing(true)}
    />
    <p class="muted small">
      You can script all of this: <code>vespiary init --non-interactive …</code>
      does the same setup in one command, and every page has a matching
      <code>vespiary</code> subcommand.
    </p>
    <div class="setup-footer">
      <${FormActions}><${WizardAction} action="finish" /><//>
    </div>
    <${Modal}
      open=${queueing}
      title="Queue a job"
      wide=${true}
      onClose=${() => setQueueing(false)}
    >
      ${
        queueing
          ? html`<${FirstJob}
              projects=${projects}
              onClose=${() => setQueueing(false)}
            />`
          : null
      }
    <//>
  </div>`;
};
