export const id = '051_legacy_decision_answers';

/**
 * Between 035_decisions and the reserved kind, approving a row of kind
 * "decision" required an owner or admin to choose an option. Recover those
 * terminal answers from the approval row itself, even after log retention.
 * Keep generic approvals before and after that window out of the wake queue.
 * @param {string} choice - Dialect-specific extraction of the saved choice
 * @returns {string}
 * The SQL that reclassifies the retained legacy decision rows.
 */
const recover = choice => `
UPDATE approvals SET kind = 'orchestrator.decision'
 WHERE kind = 'decision' AND state = 'approved'
   AND decided_by IS NOT NULL AND decided_via IS NOT NULL
   AND ${choice} IS NOT NULL
   AND created_at >= (SELECT applied_at FROM schema_migrations WHERE id = '035_decisions')
   AND decided_at >= created_at
   AND decided_at < COALESCE(
     (SELECT applied_at FROM schema_migrations WHERE id = '036_typed_decisions'),
     (SELECT applied_at FROM schema_migrations WHERE id = '050_typed_decisions')
   );
`;

export const sqlite = recover("json_extract(detail, '$.choice')");
export const postgres = recover("detail->>'choice'");
