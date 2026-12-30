import { z } from 'zod';

import { isPerson } from '#api/auth/rights.mjs';
import { forbidden, invalid } from '#core/errors.mjs';
import { RUNNER_ACTIONS } from '#runners/constants.mjs';
import {
  endsLiveWork,
  requireKindEnabled,
  runnerKind,
} from '#runners/kinds.mjs';

import { audit } from './audit.mjs';
import { confirmIfPerson, confirmInput } from './confirm.mjs';
import { defineTool } from './definition.mjs';
import { result } from './result.mjs';

/** @import { RunnerPool, RunnerSlot } from '#runners/types.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/** @type {Record<string, 'running' | 'stopped' | 'drained'>} */
const ACTION_DESIRED = { start: 'running', stop: 'stopped', drain: 'drained' };

/** The actions that set a pool or slot running: an admin's alone. */
const STARTS = new Set(['start', 'restart']);

/**
 * Status fields that hold a vendor process's own text: admins see them, as
 * on the dashboard.
 */
const UNTRUSTED_STATUS = new Set(['lastError', 'serverName', 'loginError']);

const poolRef = z.string().min(1).max(200).describe('pool name or id');

/**
 * A status without the vendor's text, unless the caller is an admin.
 *
 * @param {Record<string, unknown>} status - A pool or slot status
 * @param {boolean} full - Whether the caller is an admin
 * @returns {Record<string, unknown>} The status to show
 */
const shownStatus = (status, full) =>
  full
    ? status
    : Object.fromEntries(
        Object.entries(status).filter(([key]) => !UNTRUSTED_STATUS.has(key))
      );

/**
 * A pool as MCP shows it: no options, secret or slot tokens.
 *
 * @param {RunnerPool} pool - The pool
 * @param {RunnerSlot[]} slots - Its slots
 * @param {boolean} full - Whether the caller is an admin
 * @returns {Record<string, unknown>} The view
 */
const poolView = (pool, slots, full) => ({
  id: pool.id,
  name: pool.name,
  kind: pool.kind,
  nodeId: pool.nodeId,
  desired: pool.desired,
  instances: pool.instances,
  label: pool.label,
  mcpEnabled: pool.mcpEnabled,
  status: shownStatus({ ...pool.status }, full),
  observedAt: pool.observedAt,
  slots: slots.map(slot => ({
    n: slot.n,
    desired: slot.desired,
    status: shownStatus({ ...slot.status }, full),
    observedAt: slot.observedAt,
  })),
});

/**
 * A pool with its slots, as the caller may see it.
 *
 * @param {ToolCall} call - The caller and the services
 * @param {RunnerPool} pool - The pool
 * @returns {Promise<Record<string, unknown>>} The view
 */
const viewOf = async (call, pool) => {
  const slots = await call.services.runners.listSlots(pool.id);

  return poolView(pool, slots, call.auth.role === 'admin');
};

/**
 * One line per pool: name, kind, node, wanted and actual state, busy slots.
 *
 * @param {RunnerPool} pool - The pool
 * @returns {string} The line
 */
const poolLine = pool =>
  `- ${pool.name} (${pool.kind} on ${pool.nodeId}): wants ${pool.desired}, is ${pool.status.state}, ` +
  `${pool.instances} slot(s)${pool.status.busy ? `, ${pool.status.busy} busy` : ''}`;

const runnerControlInput = z.strictObject({
  pool: poolRef,
  action: z.enum(RUNNER_ACTIONS),
  slot: z.number().int().min(1).optional(),
  ...confirmInput,
});

export const runnerPoolTools = [
  defineTool({
    name: 'runners_list',
    title: 'Runner pools',
    description:
      'Remote runner pools (Claude Code remote sessions, GitHub Actions, Codex): kind, node, wanted and actual ' +
      'state, slots and how many are busy.',
    access: 'operate',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `runners_list`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const pools = await call.services.runners.listPools();
      const views = [];

      for (const pool of pools) {
        const view = await viewOf(call, pool);

        views.push(view);
      }

      return result(pools.map(poolLine).join('\n') || 'No runner pools.', {
        pools: views,
      });
    },
  }),

  defineTool({
    name: 'runner_get',
    title: 'One runner pool',
    description:
      'One runner pool with the state of each slot. Vendor error text is shown to admins only.',
    access: 'operate',
    input: z.strictObject({ pool: poolRef }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `runner_get`.
     *
     * @param {{ pool: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const pool = await call.services.runners.getPool(args.pool);
      const view = await viewOf(call, pool);

      return result(poolLine(pool).slice(2), { pool: view });
    },
  }),

  defineTool({
    name: 'runner_control',
    title: 'Start, stop, restart or drain runners',
    description:
      'Start, stop, restart or drain a runner pool, or one slot (not restart). Starting and restarting are an ' +
      "admin's: an operator stops and drains. The pool node acts within a few seconds. An action that can end live " +
      'work (a stop; for Codex also a drain, a restart, or a start of a failed pool) is confirmed by the person first ' +
      '(or a human approves, then call again with the same arguments and approval_ref).',
    access: 'operate',
    input: runnerControlInput,
    annotations: { destructiveHint: true, openWorldHint: false },
    confirm: 'ask',
    /**
     * Runs `runner_control`, confirmed when it can end live work. Starting
     * widens what a node runs, so it stays an admin's, as on the REST API
     * and as turning a node's capability on does.
     *
     * @param {z.output<typeof runnerControlInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      if (
        STARTS.has(args.action) &&
        !isPerson(call.auth) &&
        call.auth.role !== 'admin'
      ) {
        throw forbidden(
          `only an admin starts or restarts runners: an ${call.auth.role} client may stop or drain them`
        );
      }

      const pool = await call.services.runners.getPool(args.pool);
      const restart =
        args.action === 'restart' ||
        (args.action === 'start' && pool.status.state === 'failed');

      if (args.action === 'restart' && args.slot) {
        throw invalid(
          'a slot runs one session and is never restarted: drain or stop it'
        );
      }

      if (STARTS.has(args.action)) {
        const settings = await call.ctx.services.settings.get('runners');
        requireKindEnabled(
          runnerKind(pool.kind),
          settings,
          `cannot ${args.action} ${pool.name}`
        );
      }

      const target = args.slot
        ? `slot ${args.slot} of ${pool.name}`
        : pool.name;
      /**
       * Sets what the pool's node should do, and audits it.
       *
       * @returns {Promise<ToolResult>} The text and structured result
       */
      const act = async () => {
        const change = restart
          ? { restart: true }
          : { desired: ACTION_DESIRED[args.action], slot: args.slot ?? null };
        const updated = await call.services.runners.setDesired(pool.id, change);
        await audit(call, `runner.${args.action}`, pool.id, {
          slot: args.slot ?? null,
        });
        const view = await viewOf(call, updated);

        return result(
          `${args.action} of ${target} asked; its node acts within a few seconds.`,
          { pool: view }
        );
      };

      if (!endsLiveWork(pool, args.action)) {
        return act();
      }

      return confirmIfPerson(call, {
        tool: 'runner_control',
        target: pool.id,
        summary: `${args.action[0]?.toUpperCase()}${args.action.slice(1)} ${target} (${pool.kind}): sessions or jobs running there end`,
        whole: true,
        args: { pool: pool.id, action: args.action, slot: args.slot ?? null },
        ref: args.approval_ref,
        waitSec: args.wait_sec,
        act,
      });
    },
  }),
];
