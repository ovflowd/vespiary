import {
  Card,
  Empty,
  ErrorNotice,
  Loading,
  PageHeader,
} from '../components/ui.mjs';
import { api } from '../lib/api.mjs';
import { useResource } from '../lib/hooks.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { humanize } from '../lib/settings-labels.mjs';
import { SectionEditor } from './settings/section-editor.mjs';

/** @import { Markup } from '../types.d.ts' */

const DESCRIPTIONS = /** @type {Record<string, string>} */ ({
  instance: 'Name, public address and time zone.',
  orchestrator:
    'Which agent coordinates, how it runs, and when it is nudged or restarted.',
  swarm: 'Worker agents: provider, concurrency, retries and review.',
  providers: 'Per-CLI command, extra arguments and environment.',
  messaging:
    'Chat-wide behaviour: progress, approvals, attachments, voice notes, rate limits.',
  dashboard: 'Passkey relying party, allowed origins and session length.',
  executor: 'How jobs are launched and how their commits are authored.',
  security: 'The command gate for agents.',
  janitor: 'Cleanup of worktrees, logs, events and samples.',
  runners:
    'Remote runners: health polling, alerts and approval of jobs queued while a runner request is open.',
});

/**
 * The list of settings sections.
 *
 * @param {{ names: string[], current: string }} props - Section names and the
 * open one
 * @returns {Markup} The navigation
 */
const SectionNav = ({ names, current }) =>
  html`<nav aria-label="Settings sections">
    <ul class="nav">
      ${names.map(
        name =>
          html`<li>
            <a
              href=${href(`/settings/${name}`)}
              aria-current=${name === current ? 'page' : undefined}
              >${humanize(name)}</a
            >
          </li>`
      )}
    </ul>
  </nav>`;

/**
 * The editor of the open section, or a note when there is no such section.
 *
 * @param {{ sections: Record<string, any>, current: string }} props - Schemas
 * by section, and the open one
 * @returns {Markup} The card
 */
const SectionCard = ({ sections, current }) => {
  if (!Object.hasOwn(sections, current)) {
    return html`<${Card}>
      <${Empty} title=${`There is no settings section named “${current}”`}>
        <p>Pick a section from the list.</p>
      <//>
    <//>`;
  }

  return html`<${Card} title=${humanize(current)}>
    <p class="muted">${DESCRIPTIONS[current] ?? ''}</p>
    <${SectionEditor} section=${current} schema=${sections[current]} />
  <//>`;
};

/**
 * Every runtime setting, per section.
 *
 * @param {{ section?: string }} props - The open section, from
 * `/settings/:section`
 * @returns {Markup} The page
 */
export const SettingsPage = ({ section }) => {
  const schema = useResource(
    signal => api.get('/settings/schema', { signal }),
    []
  );
  /** @type {Record<string, any>} */
  const sections = schema.data?.sections ?? {};
  const names = Object.keys(sections);
  const current = section ?? names[0];

  /** @type {Markup} */
  let body = schema.error ? null : html`<${Loading} />`;
  if (schema.data && current) {
    body = html`<div class="wizard">
      <${SectionNav} names=${names} current=${current} />
      <${SectionCard} sections=${sections} current=${current} />
    </div>`;
  }

  return html`<${PageHeader}
      title="Settings"
      description="Every runtime setting, per section. Changes apply cluster-wide."
    />
    <${ErrorNotice} error=${schema.error} retry=${schema.reload} />
    ${body}`;
};
