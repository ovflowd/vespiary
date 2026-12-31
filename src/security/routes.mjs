import { join } from 'node:path';

import { z } from 'zod';

import { authOf } from '#api/auth/caller.mjs';
import {
  jobFor,
  requireEverywhere,
  requireRead,
  requireRole,
} from '#api/auth/guard.mjs';
import { validate } from '#api/validation.mjs';
import { readTail } from '#core/file-tail.mjs';

import { appendAuditLine, auditEntrySchema } from './audit.mjs';
import {
  AUDIT_TAIL_DEFAULT,
  AUDIT_TAIL_MAX,
  GATE_AUDIT_FILE,
} from './constants.mjs';
import { rulesFromConfig } from './gate-config.mjs';
import { classifyTool, describeRules } from './gate-rules.mjs';
import { buildGateConfig } from './gate-settings.mjs';
import { signerStatus } from './signer.mjs';

/** @import { FastifyInstance, FastifyRequest } from 'fastify' */
/** @import { ModuleContext } from '#src/types.d.ts' */

export const checkBody = z.union([
  z.strictObject({
    tool: z.literal('Bash').default('Bash'),
    command: z.string().min(1).max(20_000),
  }),
  z.strictObject({
    tool: z.string().min(1).max(64),
    path: z.string().min(1).max(4096),
  }),
]);

export const auditQuery = z.object({
  tail: z.coerce
    .number()
    .int()
    .min(1)
    .max(AUDIT_TAIL_MAX)
    .default(AUDIT_TAIL_DEFAULT),
});

/**
 * Parses JSON lines, skipping the ones that do not parse (a line cut by a
 * crash).
 *
 * @param {string} text - JSON lines
 * @returns {unknown[]} The parsed entries
 */
const parseLines = text =>
  text
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });

/**
 * A dry run of the hook's classifier, so owners can test their extra patterns
 * from the dashboard or CLI.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The check request
 * @returns {Promise<{ decision: string | null, why: string | null }>} The
 * verdict
 */
const checkCall = async (ctx, request) => {
  const body = validate(checkBody, request.body, 'body');
  const config = await buildGateConfig(ctx);
  const input =
    'command' in body ? { command: body.command } : { file_path: body.path };
  const verdict = classifyTool(body.tool, input, rulesFromConfig(config));

  return { decision: verdict?.decision ?? null, why: verdict?.why ?? null };
};

/**
 * The last lines of the gate's audit log.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The audit request
 * @returns {Promise<{ entries: unknown[] }>} The audit entries, oldest first
 */
const readAudit = async (ctx, request) => {
  const { tail } = validate(auditQuery, request.query, 'query');
  const { text } = await readTail(join(ctx.paths.logs, GATE_AUDIT_FILE), tail);

  return { entries: parseLines(text) };
};

/**
 * Appends an entry a gate hook reported, stamped with the daemon's time and,
 * for a job's token, its job: the hook of an isolated job cannot see the logs
 * directory.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {FastifyRequest} request - The report
 * @returns {Promise<{ recorded: true }>} The acknowledgement
 */
const recordAudit = async (ctx, request) => {
  const entry = validate(auditEntrySchema, request.body, 'body');
  const job = jobFor(authOf(request), null);

  await appendAuditLine(join(ctx.paths.logs, GATE_AUDIT_FILE), {
    t: new Date(ctx.clock.now()).toISOString(),
    ...entry,
    ...(job ? { job } : {}),
  });

  return { recorded: true };
};

/**
 * The gate's config and rules, a dry-run checker, its audit log (read, and
 * appended to by hooks) and the signer's status.
 *
 * @param {FastifyInstance} app - The API's Fastify instance
 * @param {ModuleContext} ctx - The module context
 * @returns {Promise<void>}
 */
export const registerSecurityRoutes = async (app, ctx) => {
  app.get('/security/gate', { preHandler: requireRead() }, async () => {
    const config = await buildGateConfig(ctx);

    return { config, rules: describeRules() };
  });
  app.post('/security/gate/check', { preHandler: requireRead() }, request =>
    checkCall(ctx, request)
  );
  app.get(
    '/security/gate/audit',
    { preHandler: requireEverywhere('manage') },
    request => readAudit(ctx, request)
  );
  app.post(
    '/security/gate/audit',
    { preHandler: requireRole('orchestrator', 'agent') },
    request => recordAudit(ctx, request)
  );
  app.get('/security/signer', { preHandler: requireRead() }, async () => {
    const executor = await ctx.services.settings.get('executor');
    const status = await signerStatus({ socket: executor.signing.socket });

    return { enabled: executor.signing.enabled, ...status };
  });
};
