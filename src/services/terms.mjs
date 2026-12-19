import { conflict, forbidden } from '#core/errors.mjs';
import { randomToken } from '#core/ids.mjs';

/** @import { ServiceDeps, Services } from './types.d.ts' */

const namespace = 'integration.challenges';
const lifetime = 10 * 60_000;

/** @typedef {{kind:string,version:string,session:string}} Binding */
/** @typedef {{challengeId:string,via:string,person:string,personId:string|null,termsAccepted:true,kind:string,version:string}} Receipt */

/** Share challenges across daemon replicas and commit each review with its audit.
 * @param {ServiceDeps} deps - Store dependencies
 * @param {Pick<Services,'kv'|'audit'>} services - Shared storage
 */
export const createTermsService = ({ clock, tx }, { kv, audit }) => ({
  /** @param {Binding} binding - Policy and authenticated session */
  async issue(binding) {
    const now = clock.now();
    const challengeId = randomToken();
    const expiresAt = now + lifetime;
    await kv.prune(namespace, now - lifetime);
    await kv.set(namespace, challengeId, { ...binding, expiresAt });
    return {
      challengeId,
      kind: binding.kind,
      termsVersion: binding.version,
      expiresAt,
    };
  },
  /** @param {string} session - Authenticated session
   * @param {Receipt[]} receipts - One per reviewed kind in the submission
   */
  consume(session, receipts) {
    return tx.run(async () => {
      for (const receipt of receipts) {
        const { challengeId, kind, version } = receipt;
        const challenge = await kv.get(namespace, challengeId);
        if (!challenge || challenge.expiresAt <= clock.now()) {
          throw conflict('Unknown or expired terms challenge');
        }
        if (challenge.session !== session) {
          throw forbidden('Terms challenge belongs to another session');
        }
        if (challenge.kind !== kind || challenge.version !== version) {
          throw conflict('Terms challenge does not match the reviewed terms');
        }
        if (challenge.used) {
          throw conflict('this acknowledgement was already used');
        }
        const claimed = await kv.compareAndSet(
          namespace,
          challengeId,
          challenge,
          { ...challenge, used: true }
        );
        if (!claimed) {
          throw conflict('this acknowledgement was already used');
        }
        await audit.record({
          actor: receipt.personId ?? receipt.person,
          via: receipt.via,
          action: 'integration.terms',
          target: kind,
          data: receipt,
        });
      }
    });
  },
});
