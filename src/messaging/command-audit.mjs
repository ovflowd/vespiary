/** @import { CommandContext } from './types.d.ts' */

/**
 * Records a chat command's change in the audit log.
 *
 * @param {CommandContext} ctx - Who ran it, where
 * @param {string} action - Audit action
 * @param {string | null} target - What it changed
 * @param {Record<string, unknown>} [data] - Extra details
 * @returns {Promise<void>}
 */
export const auditCommand = async (ctx, action, target, data = {}) => {
  await ctx.services.audit.record({
    actor: `chat:${ctx.person.name}`,
    actorPersonId: ctx.person.id,
    via: ctx.platform,
    action,
    target,
    data: { channelId: ctx.channelId, ...data },
  });
};

/**
 * The actor a queue change is attributed to.
 *
 * @param {CommandContext} ctx - Who ran the command
 * @returns {{ by: string, personId?:string|null }} The actor field
 */
export const actorOf = ctx => ({
  by: `chat:${ctx.person.name}`,
  personId: ctx.person.id,
});
