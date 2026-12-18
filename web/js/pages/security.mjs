import { useEffect } from 'preact/hooks';

import { TabPanel, Tabs } from '../components/tabs.mjs';
import { Loading, PageHeader } from '../components/ui.mjs';
import { html } from '../lib/html.mjs';
import { href, location, navigate, setQuery } from '../lib/router.mjs';
import { AuditPanel } from './security/audit-panel.mjs';
import { GatePanel } from './security/gate-panel.mjs';
import { SessionsPanel } from './security/sessions-panel.mjs';
import { SignerPanel } from './security/signer-panel.mjs';
import { TokensPanel } from './security/tokens-panel.mjs';

/** @import { Markup } from '../types.d.ts' */

const TABS = [
  { id: 'sessions', label: 'Sessions' },
  { id: 'tokens', label: 'API tokens' },
  { id: 'gate', label: 'Command gate' },
  { id: 'signer', label: 'Commit signing' },
  { id: 'audit', label: 'Audit log' },
];

/** The panel of each tab. */
const PANELS = /** @type {Record<string, () => Markup>} */ ({
  sessions: SessionsPanel,
  tokens: TokensPanel,
  gate: GatePanel,
  signer: SignerPanel,
  audit: AuditPanel,
});

/** Tabs that moved to the People page, where each person has theirs. */
const MOVED_TO_PEOPLE = new Set(['passkeys', 'invites']);

/**
 * Who is signed in and what agents may do, one tab per concern. Passkeys and
 * invites belong to people, so they are on the People page; links to their
 * old tabs go there.
 *
 * @returns {Markup} The page
 */
export const SecurityPage = () => {
  const requested = location.value.query.get('tab') ?? 'sessions';
  const moved = MOVED_TO_PEOPLE.has(requested);
  const tab = Object.hasOwn(PANELS, requested) ? requested : 'sessions';
  const Panel = PANELS[tab] ?? SessionsPanel;

  useEffect(() => {
    if (moved) {
      navigate('/people', { replace: true });
    }
  }, [moved]);

  if (moved) {
    return html`<${Loading} />`;
  }

  return html`<${PageHeader}
      title="Security"
      description="Who is signed in and what agents may do: sessions, API tokens, the command gate, commit signing and the audit trail. Passkeys and invites are on the People page, with the person each belongs to."
    >
      <a class="button" href=${href('/people')}>Passkeys and invites</a>
    <//>
    <${Tabs}
      label="Security"
      value=${tab}
      tabs=${TABS}
      onChange=${(/** @type {string} */ next) => setQuery({ tab: next === 'sessions' ? null : next })}
    />
    <${TabPanel} id=${tab}><${Panel} /><//>`;
};
