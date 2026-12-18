import { ActionButton } from '../../components/buttons.mjs';
import { ChecksList } from '../../components/checks-list.mjs';
import { CliCommands } from '../../components/cli-commands.mjs';
import { Icon } from '../../components/icons.mjs';
import { Card, ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { checkStatus, splitFix } from '../../lib/checks.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { CheckItem, Markup } from '../../types.d.ts' */

/**
 * A git check as a row of the checks list, with a command its detail names
 * offered to copy.
 *
 * @param {{ id: string, label: string, status: string, detail: string }}
 * check - The check
 * @returns {CheckItem} The row
 */
const gitCheck = check => ({
  key: check.id,
  name: check.label,
  status: checkStatus(check.status),
  ...splitFix(check.detail),
});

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
    <${Card}
      title="Git checks"
      actions=${html`<${CliCommands}
          commands=${['vespiary git doctor']}
        /><${ActionButton} class="small" onClick=${doctor.reload}
          ><${Icon} name="refresh" />Check again<//
        >`}
    >
      <${ErrorNotice} error=${doctor.error} retry=${doctor.reload} />
      ${
        doctor.data || doctor.loading
          ? html`<${ChecksList}
              checks=${checks.map(gitCheck)}
              label="Git checks"
              loading=${doctor.loading}
            />`
          : null
      }
    <//>
  </div>`;
};
