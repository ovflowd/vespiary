import { CheckChoices } from '../../components/check-choices.mjs';
import { CheckHistory } from '../../components/check-history.mjs';
import { ProjectCi } from '../../components/ci.mjs';
import { Modal } from '../../components/dialog.mjs';
import { KnownChecks } from '../../components/known-problems.mjs';
import { TabPanel, Tabs } from '../../components/tabs.mjs';
import { html } from '../../lib/html.mjs';
import { location, setQuery } from '../../lib/router.mjs';

/** @import { Markup } from '../../types.d.ts' */

/** The branch of a project and how each check does, in one place. A project
 * without CI on GitHub has the checks of its merge queue.
 * @param {{project:any,checks:boolean}} props - Visible project and whether its checks are asked for
 * @returns {Markup} The content of the dialog */
function ProjectChecks({ project, checks }) {
  const { id, ci } = project;
  const all = html`<${CheckChoices} project=${project} />
    <${CheckHistory} project=${project} />`;
  if (!ci) {
    return all;
  }
  const value = checks ? 'checks' : 'runs';
  return html`<${Tabs}
      label="CI views"
      value=${value}
      onChange=${(/** @type {string} */ next) => setQuery(next === 'checks' ? { ci: null, checks: id } : { ci: id, checks: null })}
      tabs=${[
        { id: 'runs', label: 'Branch' },
        { id: 'checks', label: 'Checks' },
      ]}
    />
    <${TabPanel} id=${value}
      >${checks ? all : html`<${ProjectCi} project=${project} />`}<//
    >`;
}

/** The runs or the known problems of one project, by the page's address.
 * @param {{list:any[]}} props - Visible projects
 * @returns {Markup} The dialogs for CI runs and checks
 */
export function CiDialogs({ list }) {
  const { query } = location.value;
  const branch = list.find(p => p.ci && p.id === query.get('ci'));
  const checks = list.find(p => p.id === query.get('checks'));
  const shown = checks ?? branch;
  const failing = list.find(p => p.id === query.get('problems'));
  return html`
    <${Modal}
      open=${Boolean(shown)}
      title=${`${shown?.ci ? 'CI' : 'Checks'} · ${shown?.name ?? ''}`}
      wide=${true}
      onClose=${() => setQuery({ ci: null, checks: null })}
    >
      ${shown && html`<${ProjectChecks} project=${shown} checks=${Boolean(checks)} />`}
    <//>
    <${Modal}
      open=${Boolean(failing)}
      title=${`Known problems · ${failing?.name ?? ''}`}
      wide=${true}
      onClose=${() => setQuery({ problems: null })}
    >
      ${failing && html`<${KnownChecks} project=${failing} />`}
    <//>
  `;
}
