import { useEffect } from 'preact/hooks';

import { CliCommands } from '../components/cli-commands.mjs';
import { Icon } from '../components/icons.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { Loading, PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { AuditPanel } from './security/audit-panel.mjs';
import { GatePanel } from './security/gate-panel.mjs';
import { SessionsPanel } from './security/sessions-panel.mjs';
import { TokensPanel } from './security/tokens-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

const TABS = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'tokens', label: 'API tokens' },
  { id: 'gate', label: 'Command gate' },
  { id: 'audit', label: 'Audit log' },
];

/** The panel of each tab. */
const PANELS = /** @type {Record<string, () => Markup>} */ ({
  sessions: SessionsPanel,
  tokens: TokensPanel,
  gate: GatePanel,
  audit: AuditPanel,
});

/**
 * Where the tabs that left this page went: passkeys and invites to People,
 * where each person has theirs, and commit signing to Integrations → Git,
 * beside the commit profiles that use the signer.
 */
const MOVED = /** @type {Record<string, string>} */ ({
  passkeys: '/people',
  invites: '/people',
  signer: '/integrations/git?tab=signing',
});

/**
 * Where an old tab of this page is now.
 *
 * @param {string} tab - The `?tab=` of a Security link
 * @returns {string | null} The path it opens now, or null when the tab is
 * still here or never was
 */
export const movedTab = tab => (Object.hasOwn(MOVED, tab) ? MOVED[tab] : null);

/**
 * Who is signed in and what agents may do, one tab per concern. Links to the
 * tabs that moved elsewhere go there.
 *
 * @returns {Markup} The page
 */
export const SecurityPage = () => {
  const requested = location.value.query.get('tab') ?? 'sessions';
  const moved = movedTab(requested);
  const tab = Object.hasOwn(PANELS, requested) ? requested : 'sessions';
  const Panel = PANELS[tab] ?? SessionsPanel;

  useEffect(() => {
    if (moved) {
      navigate(moved, { replace: true });
    }
  }, [moved]);

  if (moved) {
    return html`<${Loading} />`;
  }

  return html`<${PageHeader}
      title="Security"
      description="Sessions, API tokens, the command gate and the audit log. Passkeys and invites are on the People page, and commit signing is under Integrations → Git."
    >
      <${CliCommands} commands=${['vespiary audit --limit 200']} />
      <a class="button" href=${href('/people')}
        ><${Icon} name="key" />Passkeys and invites</a
      >
    <//>
    <${Tabs}
      label="Security"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === 'sessions' ? null : next })}
    />
    <${TabPanel} id=${tab}><${Panel} /><//>`;
};
