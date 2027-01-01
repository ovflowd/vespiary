import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { BACKUP_KEY_FILE, RESTORE_PENDING_FILE } from '#core/constants.mjs';
import { createPaths, resolveHome } from '#core/paths.mjs';

import {
  DEFAULT_APPROVAL_TIMEOUT_SEC,
  GATE_AUDIT_FILE,
  GATE_CONFIG_FILE,
  MIN_APPROVAL_TIMEOUT_SEC,
} from './constants.mjs';
import { compilePatterns } from './gate-rules.mjs';

/** @import { Paths } from '#core/types.d.ts' */
/** @import { GateConfig, GateRules } from './types.d.ts' */

/**
 * What the security module writes to `$VESPIARY_HOME/gate.json` for hook
 * processes to read.
 */
export const gateConfigSchema = z.object({
  enabled: z.boolean().default(true),
  extraAsk: z.array(z.string()).default([]),
  extraDeny: z.array(z.string()).default([]),
  approvalTimeoutSec: z
    .number()
    .int()
    .min(MIN_APPROVAL_TIMEOUT_SEC)
    .max(86_400)
    .default(DEFAULT_APPROVAL_TIMEOUT_SEC),
  protectedPaths: z.array(z.string()).default([]),
  protectedEditPaths: z.array(z.string()).default([]),
  auditLog: z.string().nullable().default(null),
});

/**
 * The JSON Claude Code passes a PreToolUse hook, as far as the gate reads it.
 */
export const hookInputSchema = z.looseObject({
  tool_name: z.string().default(''),
  tool_input: z.record(z.string(), z.unknown()).nullable().default({}),
  session_id: z.string().optional(),
  cwd: z.string().optional(),
});

/**
 * Compiles a gate config into the rules the classifier runs, dropping patterns
 * that do not compile.
 *
 * @param {GateConfig} config - The gate config
 * @returns {GateRules} The compiled rules
 */
export const rulesFromConfig = config => ({
  enabled: config.enabled,
  extraAsk: compilePatterns(config.extraAsk).patterns,
  extraDeny: compilePatterns(config.extraDeny).patterns,
  protectedPaths: config.protectedPaths,
  protectedEditPaths: config.protectedEditPaths,
});

/**
 * The Vespiary files every gate protects: its secrets and the gate's own
 * config, which agents may not touch at all (not even with a human's approval),
 * and the orchestrator's instructions, whose edits need approval.
 *
 * @param {Paths} paths - The Vespiary home's paths
 * @returns {{ protectedPaths: string[], protectedEditPaths: string[] }} The
 * protected files
 */
export const gateProtection = paths => ({
  protectedPaths: [
    paths.masterKey,
    join(paths.home, BACKUP_KEY_FILE),
    join(paths.home, RESTORE_PENDING_FILE),
    paths.db,
    paths.config,
    paths.socket,
    join(paths.home, GATE_CONFIG_FILE),
  ],
  protectedEditPaths: [
    join(paths.orchestrator, 'CLAUDE.md'),
    join(paths.orchestrator, 'AGENTS.md'),
  ],
});

/**
 * The parsed config file, or an empty object when it is missing, unreadable or
 * not JSON.
 *
 * @param {string} file - The config file
 * @returns {Promise<unknown>} Its JSON value
 */
const readConfigFile = async file => {
  try {
    const text = await readFile(file, 'utf8');

    return JSON.parse(text);
  } catch {
    return {};
  }
};

/**
 * Reads the gate config for a hook process. Agents run as the user that owns
 * the file, so it can only tighten the gate: the hook is installed only while
 * the gate is enabled and ignores `enabled` here, and the built-in protected
 * paths of the home the file sits in always apply. A missing or unreadable file
 * means the built-in rules.
 *
 * @param {{ file?: string, env?: NodeJS.ProcessEnv }} [options] - The file
 * (default: from the environment) and the environment
 * @returns {Promise<GateConfig>} The effective config
 */
export const loadGateConfig = async (options = {}) => {
  const env = options.env ?? process.env;
  const file =
    options.file ??
    env.VESPIARY_GATE_CONFIG ??
    join(resolveHome(env), GATE_CONFIG_FILE);
  const raw = await readConfigFile(file);
  const parsed = gateConfigSchema.safeParse(raw);
  const config = parsed.success ? parsed.data : gateConfigSchema.parse({});
  const builtin = gateProtection(createPaths(dirname(file)));

  return {
    ...config,
    enabled: true,
    protectedPaths: [
      ...new Set([...builtin.protectedPaths, ...config.protectedPaths]),
    ],
    protectedEditPaths: [
      ...new Set([...builtin.protectedEditPaths, ...config.protectedEditPaths]),
    ],
    auditLog:
      config.auditLog ?? join(resolveHome(env), 'logs', GATE_AUDIT_FILE),
  };
};
