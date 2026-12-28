import { useState } from 'preact/hooks';

import { ActionButton } from '../../components/buttons/action-button.mjs';
import { CheckField } from '../../components/fields/check-field.mjs';
import { SelectField } from '../../components/fields/select-field.mjs';
import { Icon } from '../../components/icons.mjs';
import { changeFilter } from '../../components/marketplace.mjs';
import { Notice } from '../../components/notice.mjs';
import { SkillBrowser } from '../../components/skill-browser.mjs';
import { SkillFiles } from '../../components/skill-files.mjs';
import { Card } from '../../components/ui/card.mjs';
import { html } from '../../lib/html.mjs';
import { useProjects } from '../../lib/resources.mjs';
import { visibleText } from '../../lib/visible-text.mjs';
import { ReviewLock } from './catalog-review.mjs';
import { Editor, unsignedWarning } from './hubs.mjs';
import { removalFor, starters } from './listings.mjs';
import { Policies } from './policies.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * What starts a server: as installed, as its update publishes it, or as the
 * directory lists it.
 * @param {any} item - Selected publication
 * @param {any} initial - Proposed action
 * @returns {Record<string, unknown> | undefined} The registry reference or
 * saved server declaration
 */
export const declaration = (item, initial) =>
  item.registry
    ? { packages: item.packages, remotes: item.remotes }
    : (item.entry?.server ??
      item.update?.server ??
      item.server ??
      initial.server);

/**
 * Moves to the top of the card, to go on with another declaration there.
 *
 * @returns {void | undefined} Nothing; the field takes focus if it is on the page.
 */
export const review = () => document.getElementById('review-pin')?.focus();

/**
 * Where an item is installed, turned on or off, and removed. What it contains
 * is in the tabs below.
 * @param {{item:any,initial:any,apply:(input:any)=>void,changed:boolean,onShow:()=>void}} props - Selected item and its settings, whether another version was saved since, and how to show that one
 * @returns {Markup} The install or installed-state card with trust and scope
 * controls
 */
export const InstallCard = ({ item, initial, apply, changed, onShow }) =>
  html`<${Card}
    class="stack"
    title=${html`<span id="review-pin" tabindex="-1"
      >${item.entry ? 'Installed' : 'Install'}</span
    >`}
    actions=${
      item.entry &&
      html`<${ActionButton}
        class="small danger"
        disabled=${changed}
        onClick=${() => apply(removalFor(item))}
        ><${Icon} name="trash" />Remove<//
      >`
    }
  >
    <${TrustNote} item=${item} />
    <${ReviewLock} changed=${changed} onShow=${onShow}>
      <${PinApproval} item=${item} initial=${initial} apply=${apply} />
      <${InstallControls} item=${item} initial=${initial} apply=${apply} />
    <//>
  <//>`;

/**
 * Opens one of the tabs below and moves there, since they can be off screen.
 * @param {string} tab - Its id
 */
const goToTab = tab => {
  changeFilter('tab')(tab);
  requestAnimationFrame(() => {
    const panel = document.querySelector(`#panel-${tab}`);
    /** @type {HTMLElement | null} */ (panel)?.focus({ preventScroll: true });
    panel?.closest('.card')?.scrollIntoView();
  });
};

/**
 * @param {any} item - Selected item
 * @returns {boolean} Whether the installed entry is waiting for approval
 */
const awaitsApproval = ({ entry }) =>
  Boolean(entry?.approvalId && !entry.approved);

/**
 * Says so where nobody vouches for an item, and leads to what to read first,
 * unless an approval shows it in this card.
 * @param {{item:any}} props - Selected item
 * @returns {Markup} The trust notice when the publisher or source needs review
 */
const TrustNote = ({ item }) => {
  if (item.status === 'verified') {
    return null;
  }
  const server = item.category === 'servers';
  return html`<${Notice} tone="warn">
    ${server ? 'No publisher vouches for this server. Read how it starts and what it may do.' : unsignedWarning}
    ${!server && item.hub && !item.entry?.approved && ' Owner approval is required for this pin.'}
    ${
      !awaitsApproval(item) &&
      html`${' '}<button
          type="button"
          class="small"
          onClick=${() => goToTab(server ? 'requirements' : 'files')}
        >
          ${server ? 'Show the launch command' : 'Show its files'}
        </button>`
    }
  <//>`;
};

/**
 * Approving happens at once, so what is approved stands open above the button.
 * @param {{item:any,initial:any,apply:(input:any)=>void}} props - Owner review
 * @returns {Markup} The review of untrusted instructions and scope, when
 * required
 */
const PinApproval = ({ item, initial, apply }) => {
  if (!awaitsApproval(item)) {
    return null;
  }
  const server = item.category === 'servers';
  const files = item.files ?? {};
  // The browser opens on SKILL.md; without one, no file may stay unseen.
  const Files = Object.hasOwn(files, 'SKILL.md') ? SkillBrowser : SkillFiles;
  return html`<strong
      >Untrusted content. Review instructions, access and scope before
      approval.</strong
    >
    ${server ? html`<pre>${visibleText(JSON.stringify(declaration(item, initial), null, 2))}</pre>` : html`<${Files} files=${files} />`}
    <div class="row control-row">
      <${ActionButton}
        class="primary"
        onClick=${() => apply({ action: 'approve', ref: item.entry.approvalId })}
        >Approve ${server ? 'server and listed tools' : 'unsigned skill pin'}<//
      >
    </div>`;
};

/**
 * @param {{project:string,moves:boolean}} props - Chosen project, and whether a change replaces the installed version
 * @returns {Markup} The scope explanation or the warning about scope changes
 */
const ScopeNote = ({ project, moves }) => {
  const warning =
    moves &&
    html`<p class="muted">
      A project cannot stay on the installed version: any change here moves
      every project that uses it to this one.
    </p>`;
  if (project) {
    return (
      warning || html`<p>This setting applies only to the selected project.</p>`
    );
  }
  return html`<p>
      This default applies to all projects unless you choose a different setting
      for a project.
    </p>
    ${warning}`;
};

/**
 * What the button for a scope does.
 * @param {any} initial - Proposed action
 * @param {boolean} active - Whether the item is on there
 * @param {boolean} moves - Whether it replaces the installed version
 * @returns {string} The action label appropriate to the install and approval
 * state
 */
const toggleLabel = (initial, active, moves) => {
  if (initial.server) {
    return `${active ? 'Disable' : 'Enable'} and request approval`;
  }
  if (moves) {
    return `Install version and turn it ${active ? 'off' : 'on'}`;
  }
  if (initial.action === 'install') {
    return 'Install';
  }
  return active ? 'Turn off' : 'Turn on';
};

/**
 * @param {{scope?:any,initial:any,pending:boolean,apply:(input:any)=>void}} props - Reviewed pin or server, and whether its approval comes first
 * @returns {Markup} Scope information and the project selector
 */
const Scope = ({ scope, initial, pending, apply }) => {
  const { data } = useProjects();
  const [project, set] = useState('');
  const target = initial.server ?? scope ?? initial;
  const active = project
    ? (target.projects?.[project] ?? target.global)
    : target.global;
  const moves = Boolean(scope) && initial.action === 'install';
  const options = (data?.projects ?? []).map((/** @type {any} */ row) => ({
    value: row.id,
    label: row.name,
  }));
  /** Preserve overrides at every other scope. */
  const toggle = () => {
    const next = structuredClone(initial);
    const patch = next.server ?? next;
    if (project) {
      patch.projects = { ...patch.projects, [project]: !active };
    } else {
      patch.global = !active;
    }
    apply(next);
  };
  return html`<${ScopeNote} project=${project} moves=${moves} />
    <form class="row control-row">
      <${SelectField}
        label="Scope"
        value=${project}
        onChange=${set}
        options=${[{ value: '', label: 'All projects (default)' }, ...options]}
      />
      ${moves ? html`<button type="button" onClick=${() => apply(initial)}>Install version with current settings</button>` : null}
      <button
        type="button"
        class=${active || pending ? undefined : 'primary'}
        onClick=${toggle}
      >
        ${toggleLabel(initial, active, moves)}
      </button>
    </form>`;
};

/**
 * @param {{item:any,initial:any,apply:(input:any)=>void}} props - Reviewed settings
 * @returns {Markup} The installation form or saved configuration changes to
 * review
 */
function InstallControls({ item, initial, apply }) {
  const { hub } = item;
  const server = item.category === 'servers';
  const [reviewed, setReviewed] = useState('');
  if (item.update?.changes.length && reviewed !== item.update.revision) {
    return html`<strong>Review changes to the saved configuration</strong>
      <ul>
        ${item.update.changes.map((/** @type {string} */ change) => html`<li>${change}</li>`)}
      </ul>
      <details>
        <summary>Current configuration</summary>
        <pre>${JSON.stringify(item.scope, null, 2)}</pre>
      </details>
      <${CheckField}
        label="I reviewed these changes"
        checked=${false}
        onChange=${() => setReviewed(item.update.revision)}
      />`;
  }
  if (item.registry) {
    return html`<p>
        Supply a local name, reviewed command and tools from the publisher. This
        directory does not verify launch settings.
      </p>
      <${Editor}
        initial=${{ action: 'save', server: { ...starters[0], name: '', command: '', args: [], tools: [], publisher: item.publisher, description: item.description, version: item.version } }}
        apply=${apply}
      />`;
  }
  return html`
    ${initial.server ? html`<${Policies} initial=${initial} apply=${apply} />` : null}
    ${server || hub ? html`<${Scope} scope=${item.scope} pending=${awaitsApproval(item)} initial=${initial} apply=${apply} />` : null}
    ${
      initial.server
        ? html`<details>
            <summary>Edit declaration</summary>
            <${Editor} entityId=${item.id} initial=${initial} apply=${apply} />
          </details>`
        : null
    }
  `;
}
