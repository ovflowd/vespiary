import { isDeepStrictEqual } from 'node:util';

import { invalid } from '#core/errors.mjs';
import {
  validateGateSettings,
  writeGateConfig,
} from '#security/gate-settings.mjs';

import { KV_NAMESPACE, KV_RULES_KEY, PROBLEM_CHARS } from './constants.mjs';
import {
  gitRules,
  noteRules,
  primaryRules,
  rulesSchema,
  rulesState,
} from './primary-rules.mjs';

/** @import { Logger } from 'pino' */
/** @import { ModuleContext } from '#src/types.d.ts' */
/** @import { NodeRules, PrimaryRules } from './rules-types.d.ts' */

/**
 * Reads the rules in a primary's answer.
 *
 * @param {unknown} answer - The rules, undefined from an older primary
 * @returns {PrimaryRules | null} The rules, null when it sends none
 */
const readRules = answer => {
  if (answer === undefined) {
    return null;
  }

  const { data, error } = rulesSchema.safeParse(answer);

  if (!data) {
    throw invalid(
      'This version cannot read them. Update the node.',
      undefined,
      error
    );
  }

  const problem = validateGateSettings('security', data.security);

  if (problem) {
    throw invalid(problem);
  }

  return data;
};

/**
 * Puts the primary's rules in force on this node, beside its own settings, or
 * ends those of a primary that sends none anymore. The gate's file is written
 * before the rules count as current, since the hooks of the next job read it.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {unknown} answer - The rules in the primary's answer
 * @returns {Promise<void>}
 */
const applyRules = async (ctx, answer) => {
  const rules = readRules(answer);
  const known = await primaryRules(ctx);
  const { current, problem } = rulesState(ctx);

  if (
    isDeepStrictEqual(known, rules) &&
    (rules === null ? problem === null : current)
  ) {
    return;
  }

  if (rules) {
    await ctx.services.kv.set(KV_NAMESPACE, KV_RULES_KEY, rules);
  } else {
    await ctx.services.kv.delete(KV_NAMESPACE, KV_RULES_KEY);
  }

  await writeGateConfig(ctx);
};

/**
 * Follows the primary's rules. A node that cannot apply them leases nothing
 * and tells the primary why with its next heartbeat.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {unknown} answer - The rules in the primary's answer, if any
 * @param {Logger} log - Where a problem goes, once until it changes
 * @returns {Promise<string | null>} Why it could not apply them, or null
 */
export const followRules = async (ctx, answer, log) => {
  try {
    await applyRules(ctx, answer);
    noteRules(ctx, answer !== undefined);

    return null;
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    const problem = message.slice(0, PROBLEM_CHARS);
    const known = rulesState(ctx).problem === problem;

    noteRules(ctx, false, problem);
    log[known ? 'debug' : 'warn'](
      { err: error },
      "could not apply the primary's rules: no jobs are leased until it works"
    );

    return problem;
  }
};

/**
 * What a satellite brings to a lease: whether it may ask for one, how it takes
 * the rules that come with a job, and its own Git rules.
 *
 * @param {ModuleContext} ctx - The satellite
 * @returns {Promise<NodeRules>} Its rules
 */
export const nodeRules = async ctx => {
  const git = await gitRules(ctx.services.settings);

  return {
    /**
     * @returns {boolean} Whether it has the primary's rules now
     */
    current: () => rulesState(ctx).current,

    /**
     * @param {unknown} answer - The rules in a lease's answer
     * @returns {Promise<string | null>} Why they do not apply here, or null
     */
    follow: answer => followRules(ctx, answer, ctx.log),
    git,
  };
};
