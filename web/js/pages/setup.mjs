import { Badge, Card, PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { href } from '../lib/router.mjs';
import { AgentsStep } from './setup/agents-step.mjs';
import { MessagingStep } from './setup/messaging-step.mjs';
import {
  AccountsStep,
  DoneStep,
  PeopleStep,
  ProjectStep,
} from './setup/simple-steps.mjs';
import { STEPS } from './setup/steps.mjs';

/** @import { Markup } from '../types.d.ts' */

/** Title and component of each step the wizard shows. */
const STEP_VIEWS =
  /** @type {Record<string, { title: string, View: () => Markup }>} */ ({
    providers: { title: 'Choose your agents', View: AgentsStep },
    accounts: { title: 'Add provider accounts', View: AccountsStep },
    project: { title: 'Register a project', View: ProjectStep },
    messaging: { title: 'Connect a chat channel', View: MessagingStep },
    people: { title: 'Add people', View: PeopleStep },
    done: { title: 'All set', View: DoneStep },
  });

/**
 * The list of steps, the done ones marked.
 *
 * @param {{ current: string, index: number }} props - The open step and its
 * position
 * @returns {Markup} The navigation
 */
const StepNav = ({ current, index }) =>
  html`<nav aria-label="Setup steps">
    <ol class="steps">
      ${STEPS.map((item, position) => {
        const done = position < index;
        const body = html`${item.label}${done ? html`<span class="sr-only"> (done)</span>` : null}`;

        return html`<li>
          ${
            item.id === 'passkey'
              ? html`<span data-done="true">${body}</span>`
              : html`<a
                  href=${href(`/setup/${item.id}`)}
                  data-done=${done ? 'true' : undefined}
                  aria-current=${item.id === current ? 'step' : undefined}
                  >${body}</a
                >`
          }
        </li>`;
      })}
    </ol>
  </nav>`;

/**
 * The setup wizard, one step per page.
 *
 * @param {{ step?: string }} props - The step, from `/setup/:step`
 * @returns {Markup} The page
 */
export const SetupPage = ({ step = '' }) => {
  const current = Object.hasOwn(STEP_VIEWS, step) ? step : 'providers';
  const index = STEPS.findIndex(item => item.id === current);
  const { title, View } = STEP_VIEWS[current] ?? STEP_VIEWS.providers;

  return html`<${PageHeader}
      title="Setup"
      description="A few steps to a working hive. You can come back here at any time."
    />
    <div class="wizard">
      <${StepNav} current=${current} index=${index} />
      <${Card}
        title=${title}
        actions=${html`<${Badge} plain=${true}>Step ${index + 1} of ${STEPS.length}<//>`}
      >
        <${View} />
      <//>
    </div>`;
};
