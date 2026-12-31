import { NOTIFICATION_TEXT_LIMIT } from '#core/constants.mjs';
import { digestBatch } from '#services/notifications.mjs';

import { BODY_LIMITS } from './format.mjs';

/** @import {ChannelRuntime, HubDeps} from './types.d.ts' */

/**
 * Fit whole digest entries against the same formatter used at submission.
 * @param {HubDeps['hub']} hub - Channel formatting and settings
 * @param {ChannelRuntime} runtime - Digest destination
 * @param {string[]} lines - Eligible entries in delivery order
 * @returns {ReturnType<typeof digestBatch>} The body and number of carried entries
 */
export const formatDigestBatch = (hub, runtime, lines) =>
  digestBatch(
    lines,
    Math.min(BODY_LIMITS[runtime.config.platform], NOTIFICATION_TEXT_LIMIT),
    text => {
      let fits = true;
      hub.format(
        runtime,
        { kind: 'info', text, digest: true, inbox: true },
        () => {
          fits = false;
        }
      );
      return fits;
    }
  );
