import { noteConversation } from '#services/issues/outside-session.mjs';

import { ADOPTED } from '../constants.mjs';
import { launchTarget } from '../instances.mjs';
import { isOpenSession, paneStart } from './launch.mjs';

/** @import { Session } from '../types.d.ts' */
/** @import { TmuxDriver } from './driver.mjs' */

/**
 * Takes over a session this node finds running after a daemon restart,
 * counting its usage where the last run stopped.
 * @param {TmuxDriver} driver - The driver that found it
 * @returns {Promise<Session>} The adopted session
 */
export const adoptSession = async ({ runtime, setup, usage }) => {
  const { settings, started } = await paneStart(runtime);
  const counted = await usage.adopt(settings.provider);
  const accountId = started?.accountId ?? counted;
  const stale = await setup.staleHooks(settings, started?.hookCommands);
  await runtime.signIn.begin({ adopted: true, accountId });
  await noteConversation(runtime.services.kv.set, runtime.id, started?.since);
  runtime.log.info('adopted the running orchestrator session');

  return {
    ...(started?.target ?? launchTarget(settings)),
    mode: 'tmux',
    accountId,
    credential: started?.credential,
    startedAt: runtime.clock.now(),
    since: started?.since,
    reason: ADOPTED,
    // Without a record of its start the session is not known to have the
    // gate: with the gate on, it is restarted.
    gated: started?.gated === true,
    staleHooks: stale || isOpenSession(runtime, started),
    ...(started?.unproven && { unproven: true }),
  };
};
