import { z } from 'zod';

import { ago } from '#core/time.mjs';
import { signInExpiry } from '#git/credentials.mjs';
import { resolveProject } from '#git/grant.mjs';
import { effectivePolicy } from '#git/policy.mjs';
import { CLAIM_PREFIX } from '#orchestrator/constants.mjs';
import { orchestratorSpecs } from '#orchestrator/instances.mjs';
import { auditEntryWithoutChatIdentities } from '#services/chat-identities.mjs';
import { publicView } from '#services/git.mjs';
import { idCursor } from '#services/input-schemas.mjs';
import { securitySummary } from '#updates/advisories/view.mjs';
import { getReport, getRequest } from '#updates/state.mjs';

import { defineTool } from './definition.mjs';
import { gitPolicyTools } from './git-policy.mjs';
import { clip, isoTime, result } from './result.mjs';

/** @import { OrchestratorSpec } from '#orchestrator/types.d.ts' */
/** @import { ToolCall, ToolResult } from '../types.d.ts' */

/** How many audit entries one call returns at most. */
const MAX_AUDIT = 500;

/**
 * How many claims each orchestrator holds now.
 *
 * @param {ToolCall} call - The caller and the services
 * @returns {Promise<Map<string, number>>} Claims by orchestrator id
 */
const claimCounts = async call => {
  const leases = await call.services.leases.list(CLAIM_PREFIX);
  const now = call.ctx.clock.now();
  /** @type {Map<string, number>} */
  const counts = new Map();

  for (const lease of leases.filter(item => item.expiresAt > now)) {
    counts.set(lease.holder, (counts.get(lease.holder) ?? 0) + 1);
  }

  return counts;
};

/**
 * What an orchestrator runs. During an outage that is another provider than
 * the configured one, with a model of its own.
 *
 * @param {OrchestratorSpec} spec - Its settings
 * @param {Partial<OrchestratorSpec>} [last] - Its last state event
 * @returns {Pick<OrchestratorSpec, 'provider' | 'model' | 'effort' | 'mode'> & { insteadOf?: string }}
 * The target, and the configured provider when it is not the one that runs
 */
const targetOf = (spec, last = {}) => {
  const moved = Boolean(last.provider) && last.provider !== spec.provider;
  const { provider, model, effort, mode } = moved ? { ...spec, ...last } : spec;

  return {
    provider,
    model: model ?? null,
    effort: effort ?? null,
    mode,
    ...(moved && { insteadOf: spec.provider }),
  };
};

const auditListInput = z.strictObject({
  action: z.string().min(1).max(100).optional(),
  actor: z.string().min(1).max(200).optional(),
  before: idCursor.optional(),
  search: z.string().trim().min(1).max(200).optional(),
  since: z.iso.date().optional(),
  until: z.iso.date().optional(),
  limit: z.number().int().min(1).max(MAX_AUDIT).default(50),
});

export const fleetTools = [
  ...gitPolicyTools,
  defineTool({
    name: 'orchestrators_list',
    title: 'Orchestrators',
    description:
      'Every orchestrator: whether it is on, its provider, model and mode (insteadOf names the configured provider ' +
      'while it runs on another one), its last known state and where it runs, the requests and finished jobs it holds, and its usage windows.',
    access: 'observe',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `orchestrators_list`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const section = await call.services.settings.get('orchestrator');
      const claims = await claimCounts(call);
      const now = call.ctx.clock.now();
      const orchestrators = [];

      for (const spec of orchestratorSpecs(section)) {
        const event = await call.services.eventsLog.orchestratorState(spec.id);
        const windows = await call.services.usageWindows.ofOrchestrator(
          event?.data
        );

        orchestrators.push({
          id: spec.id,
          enabled: spec.enabled,
          ...targetOf(spec, event?.data),
          state:
            /** @type {string | undefined} */ (event?.data.state) ?? 'unknown',
          since: event?.at ?? null,
          nodeId: event?.nodeId ?? null,
          holds: claims.get(spec.id) ?? 0,
          usageWindows: windows?.windows ?? [],
        });
      }

      const lines = orchestrators.map(item => {
        const name = item.enabled ? item.id : `${item.id} (disabled)`;
        const since = item.since ? ` since ${ago(item.since, now)}` : '';
        const model = item.model ? `/${item.model}` : '';
        const fallback = item.insteadOf ? ` in place of ${item.insteadOf}` : '';
        const effort = item.effort ? `${item.effort} ` : '';
        const node = item.nodeId ? ` on ${item.nodeId}` : '';

        return `- ${name}: ${item.state}${since}, ${item.provider}${model}${fallback} ${effort}${item.mode}${node}, holds ${item.holds}`;
      });

      return result(lines.join('\n'), {
        routing: section.routing,
        orchestrators,
      });
    },
  }),

  defineTool({
    name: 'accounts_status',
    title: 'Provider accounts',
    description:
      'Provider accounts (never their secrets): provider, label, kind, whether enabled, weight (0 runs pinned ' +
      'jobs only), share of the next automatic runs in percent, last use, last error, a usage-limit cooldown, ' +
      'and the 5-hour and weekly usage windows last seen.',
    access: 'observe',
    input: z.strictObject({
      provider: z.string().min(1).max(40).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `accounts_status`.
     *
     * @param {{ provider?: string }} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const accounts = await call.services.accounts.shares({
        provider: args.provider,
      });
      const windows = await call.services.usageWindows.list();
      const now = call.ctx.clock.now();
      const view = accounts.map(account => ({
        ...account,
        usageWindows:
          windows.find(item => item.accountId === account.id)?.windows ?? [],
      }));
      const lines = view.map(
        account =>
          `- ${account.label} (${account.id}, ${account.provider}, ${account.authKind}): ` +
          `${account.enabled ? 'enabled' : 'disabled'}, ` +
          `${account.weight ? `${Math.round(account.share)}% of automatic runs` : 'pinned runs only'}` +
          `${account.cooldownUntil && account.cooldownUntil > now ? `, cooling down until ${isoTime(account.cooldownUntil)}` : ''}` +
          `${account.lastError ? `, last error: ${clip(account.lastError, 200, { where: 'the Accounts page has the whole text' })}` : ''}`
      );

      return result(lines.join('\n') || 'No accounts.', { accounts: view });
    },
  }),

  defineTool({
    name: 'usage_limits',
    title: 'Usage windows',
    description:
      "The 5-hour and weekly usage windows each account's CLI last reported: how full they are and when they reset.",
    access: 'observe',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `usage_limits`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const limits = await call.services.usageWindows.list();
      const lines = limits.map(item => {
        const windows = item.windows
          .map(
            window =>
              `${window.kind} ${Math.round(window.usedPercent ?? 0)}%${window.resetsAt ? ` until ${isoTime(window.resetsAt)}` : ''}`
          )
          .join(', ');

        return `- ${item.label ?? item.accountId ?? `${item.provider} (no account)`}: ${windows || 'no windows seen'}`;
      });

      return result(lines.join('\n') || 'No usage windows seen yet.', {
        now: call.ctx.clock.now(),
        limits,
      });
    },
  }),

  defineTool({
    name: 'git_overview',
    title: 'Git accounts, profiles and projects',
    description:
      'Git accounts (how Vespiary reaches each host) and commit profiles (who commits, how commits are signed), ' +
      'never their secrets, and the account and profile each project resolves to, and why.',
    access: 'observe',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `git_overview`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const accounts = await call.services.git.listAccounts();
      const profiles = await call.services.git.listProfiles();
      const projects = await call.services.projects.list();
      const defaults = await call.services.settings.get('gitPolicy');
      const now = call.ctx.clock.now();
      const rows = [];

      for (const project of projects) {
        const resolution = await resolveProject(call.services, project);

        rows.push({
          project: project.name,
          repo: resolution.repo,
          gitPolicy: effectivePolicy(defaults, project.providerOverrides),
          accountId: resolution.account?.id ?? null,
          accountFrom: resolution.accountFrom,
          profileId: resolution.profile?.id ?? null,
          profileFrom: resolution.profileFrom,
        });
      }

      const lines = [
        `${accounts.length} git account(s): ${accounts.map(item => `${item.label} (${item.host}, ${item.method})`).join(', ') || 'none'}`,
        `${profiles.length} profile(s): ${profiles.map(item => item.name).join(', ') || 'none'}`,
        ...rows.map(
          row =>
            `- ${row.project}: account ${row.accountId ?? 'none'} (${row.accountFrom}), profile ${row.profileId ?? 'none'} (${row.profileFrom})`
        ),
      ];

      return result(lines.join('\n'), {
        accounts: accounts.map(account => ({
          ...publicView(account),
          expiresAt: signInExpiry(account, now),
        })),
        profiles: profiles.map(publicView),
        projects: rows,
      });
    },
  }),

  defineTool({
    name: 'updates_status',
    title: 'Versions and updates',
    description:
      'Per node: the agent CLIs, system tools and Vespiary versions it last reported, what is newer, the known ' +
      'security advisories of the installed versions (items[].advisories), and an update pending or running on it.',
    access: 'observe',
    input: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `updates_status`.
     *
     * @param {Record<string, never>} _args - The validated input (unused)
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(_args, call) {
      const nodes = await call.services.nodes.list();
      const rows = [];

      for (const node of nodes) {
        const report = await getReport(call.services, node.id);
        const request = await getRequest(call.services, node.id);

        rows.push({
          id: node.id,
          name: node.name,
          version: node.version,
          draining: node.draining,
          report,
          request,
        });
      }

      const lines = rows.map(
        row =>
          `- ${row.name} (${row.id}): Vespiary ${row.version}${row.report ? `, checked ${isoTime(row.report.checkedAt)}` : ', never checked'}` +
          `${securitySummary(row.report)}` +
          `${row.request ? `, update of ${row.request.target} pending` : ''}`
      );

      return result(lines.join('\n') || 'No nodes.', { nodes: rows });
    },
  }),

  defineTool({
    name: 'audit_list',
    title: 'Audit log',
    description:
      'The audit log, newest first: who did what, through which surface (mcp, token, web, socket) and from which MCP ' +
      'client. Search actor, action, target or token id, filter by actor, action or inclusive UTC dates (since, until), and pass next as before.',
    access: 'admin',
    input: auditListInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    /**
     * Runs `audit_list`.
     *
     * @param {z.output<typeof auditListInput>} args - The validated input
     * @param {ToolCall} call - The caller, its context and the services
     * @returns {Promise<ToolResult>} The text and structured result
     */
    async run(args, call) {
      const page = await call.services.audit.page(args);
      const { next } = page;
      const entries =
        call.auth.role === 'admin'
          ? page.entries
          : page.entries.map(auditEntryWithoutChatIdentities);
      const lines = entries.map(
        entry =>
          `- ${isoTime(entry.at)} ${entry.actor} via ${entry.via}: ${entry.action}${entry.target ? ` ${entry.target}` : ''}`
      );

      return result(lines.join('\n') || 'No audit entries.', { entries, next });
    },
  }),
];
