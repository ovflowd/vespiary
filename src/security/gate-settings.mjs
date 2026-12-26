import { join } from 'node:path';

import { settingsInForce } from '#cluster/primary-rules.mjs';
import { writeJsonAtomic } from '#core/atomic-write.mjs';
import { createKeyedLocks } from '#core/schedule.mjs';

import {
  GATE_AUDIT_FILE,
  GATE_CONFIG_FILE,
  MIN_APPROVAL_TIMEOUT_SEC,
} from './constants.mjs';
import { gateProtection } from './gate-config.mjs';
import { compilePatterns } from './gate-rules.mjs';

/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { GateConfig } from './types.d.ts' */

/** Two writes at once could leave the older rules on disk. */
const writes = createKeyedLocks();

/**
 * The gate config the current settings call for, on a satellite with its
 * primary's rules.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<GateConfig>} The config hook processes should read
 */
export const buildGateConfig = async ctx => {
  const { security, messaging } = await settingsInForce(ctx);
  const { paths } = ctx;

  return {
    enabled: security.gate.enabled,
    extraAsk: security.gate.extraAsk,
    extraDeny: security.gate.extraDeny,
    approvalTimeoutSec: Math.max(
      MIN_APPROVAL_TIMEOUT_SEC,
      messaging.approvals.timeoutSec
    ),
    ...gateProtection(paths),
    auditLog: join(paths.logs, GATE_AUDIT_FILE),
  };
};

/**
 * Writes `$VESPIARY_HOME/gate.json` from the current settings.
 *
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const writeGateConfig = ctx =>
  writes.run(ctx.paths.home, async () => {
    const config = await buildGateConfig(ctx);
    await writeJsonAtomic(join(ctx.paths.home, GATE_CONFIG_FILE), config, {
      // The hooks of a job that runs as the agent user read it too, and
      // without it they know only the built-in rules.
      mode: ctx.config.executor.agentUser ? 0o640 : 0o600,
    });
  });

/**
 * Rejects settings whose extra gate patterns are not valid regular expressions
 * (they would be silently skipped).
 *
 * @param {string} section - The settings section being saved
 * @param {any} value - Its new value
 * @returns {string | undefined} The problem, or undefined when the value is
 * fine
 */
export const validateGateSettings = (section, value) => {
  if (section !== 'security') {
    return undefined;
  }

  const { invalid } = compilePatterns([
    ...value.gate.extraAsk,
    ...value.gate.extraDeny,
  ]);
  if (invalid.length === 0) {
    return undefined;
  }

  const listed = invalid
    .map(entry => `${JSON.stringify(entry.source)} (${entry.error})`)
    .join(', ');

  return `security.gate: invalid pattern ${listed}`;
};
