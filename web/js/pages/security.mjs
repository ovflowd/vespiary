import { TabPanel, Tabs } from '../components/tabs.mjs';
import { PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { location, setQuery } from '../lib/router.mjs';
import { AuditPanel } from './security/audit-panel.mjs';
import { GatePanel } from './security/gate-panel.mjs';
import { InvitesPanel } from './security/invites-panel.mjs';
import { PasskeysPanel } from './security/passkeys-panel.mjs';
import { SessionsPanel } from './security/sessions-panel.mjs';
import { SignerPanel } from './security/signer-panel.mjs';
import { TokensPanel } from './security/tokens-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

const TABS = [
  { id: 'passkeys', label: 'Passkeys' },
  { id: 'invites', label: 'Invites' },
  { id: 'sessions', label: 'Sessions' },
  { id: 'tokens', label: 'API tokens' },
  { id: 'gate', label: 'Command gate' },
  { id: 'signer', label: 'Commit signing' },
  { id: 'audit', label: 'Audit log' },
];

/** The panel of each tab. */
const PANELS = /** @type {Record<string, () => Markup>} */ ({
  passkeys: PasskeysPanel,
  invites: InvitesPanel,
  sessions: SessionsPanel,
  tokens: TokensPanel,
  gate: GatePanel,
  signer: SignerPanel,
  audit: AuditPanel,
});

/**
 * Who can get in and what agents may do, one tab per concern.
 *
 * @returns {Markup} The page
 */
export const SecurityPage = () => {
  const requested = location.value.query.get('tab') ?? 'passkeys';
  const tab = Object.hasOwn(PANELS, requested) ? requested : 'passkeys';
  const Panel = PANELS[tab] ?? PasskeysPanel;

  return html`<${PageHeader}
      title="Security"
      description="Who can get in and what agents may do: passkeys, invites, sessions, API tokens, the command gate, commit signing and the audit trail."
    />
    <${Tabs}
      label="Security"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === 'passkeys' ? null : next })}
    />
    <${TabPanel} id=${tab}><${Panel} /><//>`;
};
