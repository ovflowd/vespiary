import { independentOfWriters } from '#git/queue/fix-lineage.mjs';

import { get as getJob } from '../job-read.mjs';
import { accountTarget } from '../queue/account.mjs';
import { reviewer } from './reviewer.mjs';

/** @import {Context} from './autopilot.mjs' */
/** @import {Round} from './prompts.mjs' */

/** Prefer a non-writer for queue fixes. Disputes, triage and refusals need
 * another reviewer.
 * @param {Context} ctx - Review series
 * @param {string|null} node - Child job affinity
 * @param {{triage:boolean,independent:boolean,prior?:Round,refusal?:Round,declined:Set<string|undefined>}} evidence - Why another reviewer may be needed
 * @returns {Promise<Context['policy']['reviewer'] | Awaited<ReturnType<typeof reviewer>> | null>} Null if a required independent review is unavailable */
export async function reviewChoice(ctx, node, evidence) {
  const { triage, independent, prior, refusal, declined } = evidence;
  const { data, policy, refused } = ctx;
  const disputed = independent ? prior : undefined;
  // A second unusable report asks for another model.
  const repeated =
    data.contractFailures === 2 && !policy.account ? refusal : undefined;
  if (!triage) {
    const own = await nonWriter(ctx, node, disputed ?? repeated, declined);
    if (own) {
      return own;
    }
  }
  if ([independent, refused, declined.size].some(Boolean)) {
    const other = await reviewer(ctx, disputed, node, { declined });
    return other ?? null;
  }
  if (repeated && !policy.reviewer?.accountId) {
    const alternative = await reviewer(ctx, repeated, node, {
      offered: true,
      declined,
    });
    return alternative ?? policy.reviewer;
  }
  return policy.reviewer;
}

/** Only queue fixes look for a non-writer, and a pinned account leaves no choice.
 * @param {Context} ctx - Review series of a queue fix
 * @param {string|null} node - Child job affinity
 * @param {Round|undefined} prior - Review to stay independent of
 * @param {Set<string|undefined>} declined - Providers that declined this commit
 * @returns {Promise<Awaited<ReturnType<typeof reviewer>>>} A reviewer whose model wrote none of the work */
async function nonWriter(ctx, node, prior, declined) {
  const { work, deps, policy } = ctx;
  if (!work.metadata.mergeFix) {
    return;
  }
  const swarm = await deps.settings.get('swarm');
  const preferred = accountTarget(swarm, {
    kind: 'review',
    ...policy.reviewer,
  });
  if (preferred.accountId) {
    return;
  }
  const eligible = await independentOfWriters(getJob.bind(null, deps), work);
  const first = policy.reviewer?.model
    ? `${preferred.provider}:${policy.reviewer.model}`
    : preferred.provider;
  const independent = await reviewer(ctx, prior, node, {
    choice: { eligible, first, preference: !prior },
    declined,
  });
  return (
    independent && { accountId: policy.reviewer?.accountId, ...independent }
  );
}
