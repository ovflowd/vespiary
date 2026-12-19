import { SelectField } from '../../components/fields.mjs';
import { TargetFields } from '../../components/model-picker.mjs';
import { ErrorNotice } from '../../components/ui.mjs';
import { api } from '../../lib/api.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';

/** @import { Markup } from '../../types.d.ts' */

/**
 * Pins belong to one provider. Preserve a stored pin even when the account
 * list is unavailable and clear it when switching providers.
 *
 * @param {{target:any, onChange:(next:any)=>void}} props - Orchestrator draft
 * @returns {Markup} Launch settings
 */
export const OrchestratorTarget = ({ target, onChange }) => {
  const accounts = useResource(signal => api.get('/accounts', { signal }), []);
  /** @type {any[]} */
  const list = accounts.data?.accounts ?? [];
  const options = list
    .filter(account => account.provider === target.provider && account.enabled)
    .map(account => ({
      value: account.id,
      label: `Pinned · ${account.label}`,
    }));
  if (
    target.account &&
    !options.some(option => option.value === target.account)
  ) {
    options.push({
      value: target.account,
      label: `Pinned · ${target.account} (unavailable)`,
    });
  }
  return html`<${TargetFields}
      target=${target}
      onChange=${(/** @type {any} */ next) => onChange({ ...next, account: next.provider === target.provider ? target.account : '' })}
    />
    <${SelectField}
      label="Account"
      value=${target.account}
      options=${[{ value: '', label: 'Auto (by weight)' }, ...options]}
      onChange=${(/** @type {string} */ account) => onChange({ ...target, account })}
    />
    <${ErrorNotice} error=${accounts.error} retry=${accounts.reload} />`;
};
