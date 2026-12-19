import { useState } from 'preact/hooks';

import { ChecksCard } from '../../components/checks-card.mjs';
import { api } from '../../lib/api.mjs';
import { checkStatus, splitFix } from '../../lib/checks.mjs';
import { useResource } from '../../lib/hooks.mjs';
import { html } from '../../lib/html.mjs';
import { href } from '../../lib/router.mjs';
import { toastError } from '../../lib/toast.mjs';
import { runAccountTest, runProfileCheck } from './shared.mjs';

/** @import { CheckItem, Markup } from '../../types.d.ts' */

/**
 * Doctor identifies records by name, while the host checks need their ids.
 *
 * @param {any} data - Git overview
 * @returns {Map<string,{href:string,run:()=>Promise<unknown>,at:number,hint:string}>} Targets by doctor id
 */
export const targetsFor = data => {
  const targets = new Map();
  for (const profile of data?.profiles ?? []) {
    const id = encodeURIComponent(profile.id);
    targets.set(`git-profile-${profile.name}`, {
      href: href(`/integrations/git?tab=profiles&row=${id}`),
      run: runProfileCheck.bind(null, profile.id),
      at: profile.lastCheck?.at ?? 0,
      hint: 'Check the signing key and email on the host.',
    });
  }
  for (const account of data?.accounts ?? []) {
    const id = encodeURIComponent(account.id);
    targets.set(`git-account-${account.label}`, {
      href: href(`/integrations/git?tab=accounts&row=${id}`),
      run: runAccountTest.bind(null, account.id),
      at: account.lastCheck?.at ?? 0,
      hint: 'Check the account credentials and repository access on the host.',
    });
  }
  return targets;
};

/**
 * Shows stored results on arrival. Only an explicit retry contacts hosts.
 *
 * @param {{data:any,reload:()=>Promise<void>}} props - Git overview and refresh
 * @returns {Markup} The card
 */
export const ChecksPanel = ({ data, reload }) => {
  const doctor = useResource(
    async signal => {
      const result = await api.get('/git/doctor', { signal });
      return { ...result, at: Date.now() };
    },
    [],
    { events: ['git.updated'] }
  );
  const [busy, setBusy] = useState(false);
  const targets = targetsFor(data);

  /**
   * Run serially to avoid bursting host requests and still refresh after a
   * failed request.
   * @param {Array<()=>Promise<unknown>>} actions - Individual host checks
   */
  const run = async actions => {
    setBusy(true);
    try {
      for (const action of actions) {
        try {
          await action();
        } catch (error) {
          toastError(error);
        }
      }
      await Promise.all([doctor.reload(), reload()]);
    } finally {
      setBusy(false);
    }
  };

  /** @type {any[]} */
  const results = doctor.data?.checks ?? [];
  /** @type {CheckItem[]} */
  const checks = results.map(check => {
    const target = targets.get(check.id);
    const status = checkStatus(check.status);
    const fix = splitFix(check.detail);
    return {
      key: check.id,
      name: check.label,
      status,
      ...fix,
      hint:
        !fix.action && (status === 'warn' || status === 'fail')
          ? target?.hint
          : undefined,
      href: target?.href ?? href('/integrations/git?tab=profiles'),
      recheck: target ? () => run([target.run]) : doctor.reload,
    };
  });
  const records = [...targets.values()];
  return html`<${ChecksCard}
    id="git-checks"
    label="Git checks"
    commands=${['vespiary git doctor']}
    checks=${checks}
    checkedAt=${records.length ? Math.max(...records.map(record => record.at)) : doctor.data?.at}
    error=${doctor.error}
    loading=${doctor.loading || busy}
    reload=${() => run(records.map(record => record.run))}
  />`;
};
