import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Icon } from '../../components/icons.mjs';
import { pendingReviews, reviewExisting } from '../../components/terms.mjs';
import { Card } from '../../components/ui/card.mjs';
import { html } from '../../lib/html.mjs';
import { wizardOpen } from '../../lib/rights.mjs';
import { href } from '../../lib/router.mjs';
import { readPreference, writePreference } from '../../lib/storage.mjs';
import { useResource } from '../../lib/use-resource.mjs';
import { loadSetupChecks } from '../setup/checks.mjs';

/** @import { Markup } from '../../types.d.ts' */
/** @import { SetupChecks } from '../setup/checks.mjs' */

/** @typedef {{ step: string, label: string, done: boolean }} SetupCheck */

const CHECKLIST_KEY = 'vespiary.checklist.dismissed';

/** The checklist's entries, in the wizard's order. */
const ITEMS = /** @type {[keyof SetupChecks, string][]} */ ([
  ['accounts', 'Add a provider account'],
  ['project', 'Register a project'],
  ['messaging', 'Connect a chat channel'],
  ['people', 'Link people’s chat accounts'],
]);

/**
 * Which setup steps are done, judged from what exists.
 *
 * @param {AbortSignal} signal - Cancels the requests
 * @returns {Promise<SetupCheck[]>} One check per setup step
 */
const loadChecks = async signal => {
  const checks = await loadSetupChecks(signal);

  return ITEMS.map(([step, label]) => ({ step, label, done: checks[step] }));
};

/**
 * The setup steps still open, until all are done or the checklist is hidden.
 *
 * @returns {Markup} The checklist card, or nothing
 */
const Checklist = () => {
  const [dismissed, setDismissed] = useState(
    () => readPreference(CHECKLIST_KEY) === '1'
  );
  const checks = useResource(loadChecks, []);
  const reviews = pendingReviews.value;
  if (
    dismissed ||
    !checks.data ||
    (!reviews.length && checks.data.every(item => item.done))
  ) {
    return null;
  }

  const done =
    checks.data.filter(item => item.done).length + Number(!reviews.length);
  /** Hides the checklist for good. */
  const dismiss = () => {
    writePreference(CHECKLIST_KEY, '1');
    setDismissed(true);
  };

  return html`<${Card}
    title=${`Finish setting up (${done} of ${checks.data.length + 1})`}
    actions=${html`<button type="button" class="small ghost" onClick=${dismiss}>Hide</button>`}
  >
    <ul class="nav">
      <li>
        ${reviews.length ? html`<${ActionButton} opensDialog=${true} class="ghost" onClick=${() => reviewExisting(reviews)}><${Icon} name="alert" />Review integration terms (${reviews.length})<//>` : html`<a href=${href('/integrations/installed')}><${Icon} name="check" />Review integration terms<span class="sr-only">(done)</span></a>`}
      </li>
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

/** Keep the checklist and its requests inside the initial setup period.
 * @returns {Markup} The setup checklist while it is open, otherwise null
 */
export const GettingStarted = () =>
  wizardOpen() ? html`<${Checklist} />` : null;
