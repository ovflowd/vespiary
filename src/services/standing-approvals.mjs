import { z } from 'zod';

import { can } from '#access/index.mjs';
import { forbidden, invalid, notFound } from '#core/errors.mjs';
import { newId } from '#core/ids.mjs';
import { parseInput } from '#core/validation.mjs';
import { fromJson, toJson } from '#store/columns.mjs';

import { record } from './audit.mjs';

/** @import { ServiceDeps } from './types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

export const standingReasons = {
  'reviewer-failed': 'Reviewer failed twice.',
  'structured-invalid': 'Structured review was invalid twice.',
  'round-limit': 'Review round limit reached.',
};

export const ruleInput = z.strictObject({
  kind: z.enum(Object.keys(standingReasons)),
  projectIds: z.array(z.string().min(1).max(100)).min(1).max(200),
  maxRounds: z.number().int().min(1).max(1000),
  expiresAt: z.number().int().positive().max(253402300799999),
});

/**
 * @param {Row} row - Stored authorization
 * @returns {{ id: string, ownerId: string, kind: string, projectIds: string[],
 * maxRounds: number, expiresAt: number, revokedAt: number | null }} The row as
 * a rule.
 */
const ruleOf = row => ({
  id: String(row.id),
  ownerId: String(row.owner_id),
  kind: String(row.kind),
  projectIds: /** @type {string[]} */ (fromJson(row.projects, [])),
  maxRounds: Number(row.max_rounds),
  expiresAt: Number(row.expires_at),
  revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
});

/**
 * @param {ServiceDeps} deps - Rule store
 * @returns {Promise<{ rules: ReturnType<typeof ruleOf>[] }>} All rules, newest
 * first.
 */
export async function listRules({ store }) {
  const rows = await store.all(
    'SELECT * FROM standing_approvals ORDER BY id DESC'
  );
  return { rules: rows.map(ruleOf) };
}

/** @param {ServiceDeps} deps - Rule store
 * @param {{id:string,via:string}} owner - Owner authorizing the rule
 * @param {z.input<typeof ruleInput>} input - Rule scope and lifetime
 * @param {string} [id] - Existing rule to replace
 * @returns {Promise<z.infer<typeof ruleInput> & { id: string, ownerId: string,
 * revokedAt: null }>} The stored rule.
 */
export function saveRule(deps, owner, input, id) {
  const { store, clock, tx } = deps;
  const data = parseInput(ruleInput, input, 'standing approval');
  const rule = {
    ...data,
    id: id ?? newId('rule'),
    ownerId: owner.id,
    projectIds: [...new Set(data.projectIds)],
    revokedAt: null,
  };
  return tx.run(async () => {
    const person = await store.get('SELECT roles FROM people WHERE id = ?', [
      owner.id,
    ]);
    if (
      !person ||
      !can({ roles: fromJson(person.roles, []) }, 'instance.owner')
    ) {
      throw forbidden('Only owners can authorize standing approvals');
    }
    if (rule.expiresAt <= clock.now()) {
      throw invalid('Standing approval expiration must be in the future');
    }
    for (const project of rule.projectIds) {
      const row = await store.get('SELECT id FROM projects WHERE id = ?', [
        project,
      ]);
      if (!row) {
        throw notFound(`project ${project} not found`);
      }
    }
    await writeRule(deps, rule, Boolean(id));
    await record(deps, {
      actor: `person:${owner.id}`,
      actorPersonId: owner.id,
      via: owner.via,
      action: id ? 'standing-approval.edit' : 'standing-approval.create',
      target: rule.id,
      data: rule,
    });
    return rule;
  });
}

/** @param {ServiceDeps} deps - Rule store
 * @param {ReturnType<typeof ruleOf>} rule - Validated authorization
 * @param {boolean} edit - Replace an existing rule */
async function writeRule({ store }, rule, edit) {
  const values = [
    rule.ownerId,
    rule.kind,
    toJson(rule.projectIds),
    rule.maxRounds,
    rule.expiresAt,
    rule.id,
  ];
  const sql = edit
    ? 'UPDATE standing_approvals SET owner_id=?, kind=?, projects=?, max_rounds=?, expires_at=? WHERE id=? AND revoked_at IS NULL'
    : 'INSERT INTO standing_approvals (owner_id, kind, projects, max_rounds, expires_at, id) VALUES (?, ?, ?, ?, ?, ?)';
  const result = await store.run(sql, values);
  if (!result.changes) {
    throw notFound('Editable standing approval not found');
  }
}

/** @param {ServiceDeps} deps - Rule store
 * @param {string} id - Rule to revoke
 * @param {{actor:string,actorPersonId?:string,via:string}} who - Authorized owner
 * @returns {Promise<{ ok: boolean }>} Confirms the revocation.
 */
export const revokeRule = (deps, id, who) =>
  deps.tx.run(async () => {
    const result = await deps.store.run(
      'UPDATE standing_approvals SET revoked_at=? WHERE id=? AND revoked_at IS NULL',
      [deps.clock.now(), id]
    );
    if (!result.changes) {
      throw notFound('Active standing approval not found');
    }
    await record(deps, {
      ...who,
      action: 'standing-approval.revoke',
      target: id,
    });
    return { ok: true };
  });

/** @param {ServiceDeps} deps - Locked review series and rule store
 * @param {string} reason - Daemon escalation reason
 * @param {string} projectId - Exact project
 * @param {number} rounds - Completed attempts
 * @returns {Promise<ReturnType<typeof ruleOf> | undefined>} The rule that
 * covers this escalation, if any.
 */
export async function matchingRule(deps, reason, projectId, rounds) {
  const kind = Object.entries(standingReasons).find(
    ([, text]) => text === reason
  )?.[0];
  if (!kind) {
    return;
  }
  const rows = await deps.store.all(
    `SELECT r.*, p.roles FROM standing_approvals r JOIN people p ON p.id = r.owner_id
     WHERE r.kind = ? AND r.revoked_at IS NULL AND r.expires_at > ?
     AND r.max_rounds > ? ORDER BY r.max_rounds, r.id`,
    [kind, deps.clock.now(), rounds]
  );
  for (const row of rows) {
    const rule = ruleOf(row);
    if (
      rule.projectIds.includes(projectId) &&
      can({ roles: fromJson(row.roles, []) }, 'instance.owner')
    ) {
      return rule;
    }
  }
}
