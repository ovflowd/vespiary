import { ActionButton } from '../../components/buttons.mjs';
import { KeyValues } from '../../components/key-values.mjs';
import { Card, CliHint, ErrorNotice, Loading } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { CheckBadge } from './shared.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What `vespiary doctor` says about git: the fallback identity, keys not
 * registered, tokens that failed or expire soon.
 *
 * @returns {Markup} The panel
 */
export const ChecksPanel = () => {
  const doctor = useResource(signal => api.get('/git/doctor', { signal }), [], {
    events: ['git.updated'],
  });
  /** @type {any[]} */
  const checks = doctor.data?.checks ?? [];

  return html`<div class="stack">
    <${Card} title="Git checks">
      <${ErrorNotice} error=${doctor.error} retry=${doctor.reload} />
      ${doctor.loading ? html`<${Loading} />` : null}
      <${KeyValues}>
        ${checks.map(
          check =>
            html`<dt>${check.label}</dt>
              <dd><${CheckBadge} check=${check} inline=${true} /></dd>`
        )}
      <//>
      <div class="row end">
        <${ActionButton} class="small" onClick=${doctor.reload}>Check again<//>
      </div>
    <//>
    <${CliHint} cli="vespiary git doctor" />
  </div>`;
};
