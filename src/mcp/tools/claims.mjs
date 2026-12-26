import { z } from 'zod';

import { conflict, invalid } from '#core/errors.mjs';
import {
  MAX_WORK_CLAIM_TTL_MIN,
  WORK_CLAIM_PREFIX,
  WORK_CLAIM_TTL_MIN,
} from '#orchestrator/constants.mjs';
import { orchestratorOfScope } from '#orchestrator/instances.mjs';

import { IDEMPOTENT_WRITE } from '../constants.mjs';
import { audit } from './audit.mjs';
import { defineTool } from './definition.mjs';
import { isoTime, result } from './result.mjs';

/** @import { ToolCall, ToolResult } from '../types.d.ts' */

const workKey = z
  .string()
  .trim()
  .regex(
    /^[\w.:/-]{1,120}$/,
    'letters, digits and . _ : / - only, at most 120 characters'
  )
  .describe(
    'What is claimed, the same for every orchestrator: project/feature or project/issue-123'
  );

/**
 * The orchestrator a call comes from; an admin acts as `admin`.
 *
 * @param {ToolCall} call - The caller
 * @returns {string} The holder name
 */
const holderOf = call => {
  const self = orchestratorOfScope(call.auth.scope);
  if (self) {
    return self;
  }

  if (call.auth.role === 'admin') {
    return 'admin';
  }

  throw invalid('only an orchestrator token claims work');
};

export const claimTools = [
  defineTool({
    name: 'claim_work',
    title: 'Claim a piece of work',
    description:
      'Before planning a piece of work (a project, a feature, an issue), claim it so the other orchestrators leave it ' +
      'to you. Fails when another orchestrator holds the claim. Claiming again renews it. Release it with ' +
      'release_work when the work is done.',
    access: 'orchestrator',
    input: z.strictObject({
      key: workKey,
      ttl_min: z
        .number()
        .int()
        .min(1)
        .max(MAX_WORK_CLAIM_TTL_MIN)
        .default(WORK_CLAIM_TTL_MIN)
        .describe('How long the claim lasts unless claimed again'),
    }),
    annotations: { destructiveHint: false, openWorldHint: false },
    /**
     * Runs `claim_work`.
     *
     * @param {{ key: string; ttl_min: number }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const holder = holderOf(call);
      const taken = await call.services.leases.acquire(
        `${WORK_CLAIM_PREFIX}${args.key}`,
        holder,
        args.ttl_min * 60_000
      );
      if (!taken.acquired) {
        throw conflict(
          `${args.key} is claimed by orchestrator ${taken.lease?.holder} until ${isoTime(taken.lease?.expiresAt)}`
        );
      }

      await audit(call, 'work.claim', args.key, { ttlMin: args.ttl_min });

      return result(
        `Claimed ${args.key} until ${isoTime(taken.lease?.expiresAt)}.`,
        { key: args.key, holder, expiresAt: taken.lease?.expiresAt ?? null }
      );
    },
  }),

  defineTool({
    name: 'release_work',
    title: 'Release a claim',
    description:
      'Release a piece of work you claimed with claim_work, so another orchestrator may take it.',
    access: 'orchestrator',
    input: z.strictObject({ key: workKey }),
    annotations: IDEMPOTENT_WRITE,
    /**
     * Runs `release_work`.
     *
     * @param {{ key: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const holder = holderOf(call);
      const name = `${WORK_CLAIM_PREFIX}${args.key}`;
      const lease = await call.services.leases.get(name);
      if (!lease || lease.holder !== holder) {
        throw conflict(`${args.key} is not claimed by ${holder}`);
      }

      // Fenced by the epoch: the claim may have run out and been taken by
      // another orchestrator since it was read.
      const released = await call.services.leases.release(
        name,
        holder,
        lease.epoch
      );
      if (!released) {
        throw conflict(`${args.key} is not claimed by ${holder} any more`);
      }

      await audit(call, 'work.release', args.key);

      return result(`Released ${args.key}.`, { key: args.key });
    },
  }),

  defineTool({
    name: 'list_claims',
    title: 'Claimed work',
    description:
      'List the pieces of work the orchestrators claimed and hold now, with who holds each and until when.',
    access: 'orchestrator',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `list_claims`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const leases = await call.services.leases.list(WORK_CLAIM_PREFIX);
      const now = call.ctx.clock.now();
      const claims = leases
        .filter(lease => lease.expiresAt > now)
        .map(lease => ({
          key: lease.name.slice(WORK_CLAIM_PREFIX.length),
          holder: lease.holder,
          expiresAt: lease.expiresAt,
        }));
      const lines = claims.map(
        claim =>
          `- ${claim.key}: ${claim.holder} until ${isoTime(claim.expiresAt)}`
      );

      return result(lines.join('\n') || 'No work is claimed.', { claims });
    },
  }),
];
