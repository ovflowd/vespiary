import { useState } from 'preact/hooks';

import { Icon } from '../../components/icons.mjs';
import { Card } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{ step: string, label: string, done: boolean }} SetupCheck */

const CHECKLIST_KEY = 'vespiary.checklist.dismissed';

/**
 * Which setup steps are done, judged from what exists.
 *
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<SetupCheck[]>} One check per setup step
 */
const loadChecks = async signal => {
  const accounts = await api.get('/accounts', { signal });
  const projects = await api.get('/projects', { signal });
  const people = await api.get('/people', { signal });
  const messaging = await api.get('/settings/messaging', { signal });

  return [
    {
      step: 'accounts',
      label: 'Add a provider account',
      done: accounts.accounts.length > 0,
    },
    {
      step: 'project',
      label: 'Register a project',
      done: projects.projects.length > 0,
    },
    {
      step: 'messaging',
      label: 'Connect a chat channel',
      done: messaging.value.channels.length > 0,
    },
    {
      step: 'people',
      label: 'Link the chat accounts of the people who talk to Vespiary',
      done: people.people.some((/** @type {any} */ person) =>
        Object.values(person.identities).some(
          ids => /** @type {string[]} */ (ids).length > 0
        )
      ),
    },
  ];
};

/**
 * The setup steps still open, until all are done or the checklist is hidden.
 *
 * @returns {Markup} The checklist card, or nothing
 */
export const GettingStarted = () => {
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem(CHECKLIST_KEY) === '1'
  );
  const checks = useResource(loadChecks, []);
  if (dismissed || !checks.data || checks.data.every(item => item.done)) {
    return null;
  }

  const done = checks.data.filter(item => item.done).length;
  /** Hides the checklist for good. */
  const dismiss = () => {
    localStorage.setItem(CHECKLIST_KEY, '1');
    setDismissed(true);
  };

  return html`<${Card}
    title=${`Finish setting up (${done} of ${checks.data.length})`}
    actions=${html`<button type="button" class="small ghost" onClick=${dismiss}>Hide</button>`}
  >
    <ul class="nav">
      ${checks.data.map(
        item =>
          html`<li>
            <a href=${href(`/setup/${item.step}`)}>
              <${Icon} name=${item.done ? 'check' : 'plus'} />
              <span>${item.label}</span>
              ${item.done ? html`<span class="sr-only">(done)</span>` : null}
            </a>
          </li>`
      )}
    </ul>
  <//>`;
};
