import { ActionButton } from '../../components/buttons/action-button.mjs';
import { Card } from '../../components/ui/card.mjs';
import { api } from '../../lib/api.mjs';
import { html } from '../../lib/html.mjs';
import { mayEverywhere } from '../../lib/rights.mjs';
import { href, jobPath } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** @typedef {{projectId:string,project:string,open:number,jobId:string|null}} CleanUp */

/** Agents clear the list one project at a time.
 * @param {{items:CleanUp[],automatic:boolean,refresh:()=>void}} props - Projects with open follow-ups
 * @returns {Markup} The agent cleanup card when there are cleanup candidates
 */
export function CleanUps({ items, automatic, refresh }) {
  // One clean-up takes a role that manages every project.
  const manages = mayEverywhere('manage');
  /** @param {string} project - Where to clean up */
  const start = async project => {
    await api.post('/followups/clean-up', { project });
    refresh();
  };
  return (
    items.length > 0 &&
    html`<${Card} title="Clean up with an agent">
      <p class="muted">
        One job checks up to 20 related follow-ups against the code, closes what
        is fixed already and fixes the rest on one branch.
      </p>
      <ul class="clean-ups">
        ${items.map(
          ({ projectId, project, open, jobId }) =>
            html`<li
              key=${projectId}
              class="row control-row between"
              data-size="small"
            >
              <span
                ><strong>${project}</strong
                >${open > 0 && ` · ${open} open`}</span
              >
              ${
                jobId
                  ? html`<a href=${href(jobPath(jobId))}>Clean-up running</a>`
                  : manages &&
                    html`<${ActionButton}
                      class="small"
                      label=${`Clean up ${project} with an agent`}
                      onClick=${() => start(projectId)}
                      >Clean up<//
                    >`
              }
            </li>`
        )}
      </ul>
      <p class="small muted">
        ${automatic ? 'This also runs by itself, once a day per project.' : 'This can also run by itself, once a day per project.'}
        ${manages && html` <a href=${href('/settings/swarm/review')}>${automatic ? 'Change this' : 'Turn it on'}</a>`}
      </p>
    <//>`
  );
}
