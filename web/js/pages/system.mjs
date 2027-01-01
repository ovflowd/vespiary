import { useEffect } from 'preact/hooks';

import { Icon } from '../components/icons.mjs';
import { SkeletonCard } from '../components/skeleton.mjs';
import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui/page-header.mjs';
import { html } from '../lib/html.mjs';
import { isAdmin } from '../lib/rights.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { AuditPanel } from './system/audit-panel.mjs';
import { BackupsPanel } from './system/backups-panel.mjs';
import { GatePanel } from './system/gate-panel.mjs';
import { SessionsPanel } from './system/sessions-panel.mjs';
import { TokensPanel } from './system/tokens-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

const TABS = [
  { id: 'sessions', label: 'Sessions', ownersOnly: true },
  { id: 'tokens', label: 'API tokens' },
  { id: 'gate', label: 'Command gate' },
  { id: 'audit', label: 'Audit log' },
  { id: 'backups', label: 'Backups', ownersOnly: true },
];

/** The panel of each tab. */
const PANELS = /** @type {Record<string, () => Markup>} */ ({
  sessions: SessionsPanel,
  tokens: TokensPanel,
  gate: GatePanel,
  audit: AuditPanel,
  backups: BackupsPanel,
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
 * @param {string} tab - The `?tab=` of an old Security link
 * @returns {string | null} The path it opens now, or null when the tab is
 * still here or never was
 */
export const movedTab = tab => (Object.hasOwn(MOVED, tab) ? MOVED[tab] : null);

/**
 * Who is signed in, what agents may do and the backups, one tab per concern.
 * Links to the tabs that moved elsewhere go there.
 *
 * @returns {Markup} The page
 */
export const SystemPage = () => {
  const admin = isAdmin();
  // Sessions and backups are an owner's; anyone else starts at the log.
  const tabs = TABS.filter(item => admin || !item.ownersOnly);
  const first = admin ? 'sessions' : 'audit';
  const requested = location.value.query.get('tab') ?? first;
  const moved = movedTab(requested);
  const tab = tabs.some(item => item.id === requested) ? requested : first;
  const Panel = PANELS[tab] ?? AuditPanel;

  useEffect(() => {
    if (moved) {
      navigate(moved, { replace: true });
    }
  }, [moved]);

  if (moved) {
    return html`<${SkeletonCard} />`;
  }

  return html`<${PageHeader} title="System">
      ${
        admin &&
        html`<a class="button" href=${href('/people')}
          ><${Icon} name="key" />Passkeys and invites</a
        >`
      }
    <//>
    <${Tabs}
      label="System"
      value=${tab}
      tabs=${tabs}
      onChange=${(/** @type {string} */ next) => setQuery({ page: null, rows: null, size: null, tab: next === first ? null : next })}
    />
    <${TabPanel} id=${tab}><${Panel} /><//>`;
};
