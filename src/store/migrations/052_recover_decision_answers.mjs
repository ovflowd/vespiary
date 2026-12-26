export const id = '052_recover_decision_answers';

const reservedFrom =
  "(SELECT applied_at FROM schema_migrations WHERE id = '035_decisions')";
const typedFrom = `COALESCE(
  (SELECT applied_at FROM schema_migrations WHERE id = '036_typed_decisions'),
  (SELECT applied_at FROM schema_migrations WHERE id = '050_typed_decisions')
)`;

/**
 * Recover log-pruned results, including on stores that ran migration 040.
 * The old daemon reserved "decision" only between 035 and the typed cutover.
 * Check when the row was filed as well as when it closed: older generic
 * approvals could still be approved, expire or be cancelled in that window.
 * @param {string} structured - Dialect-specific check for legacy decision detail
 * @returns {string}
 * The SQL that restores recoverable answer rows for the wake queue.
 */
const recover = structured => `
UPDATE approvals SET kind = 'decision'
 WHERE kind = 'orchestrator.decision' AND state = 'approved'
   AND created_at < ${reservedFrom}
   AND decided_at >= ${reservedFrom} AND decided_at < ${typedFrom}
   AND EXISTS (SELECT 1 FROM schema_migrations WHERE id = '051_legacy_decision_answers');

UPDATE approvals SET kind = 'orchestrator.decision'
 WHERE kind = 'decision' AND state IN ('approved', 'expired', 'cancelled')
   AND session_id IS NULL AND ${structured}
   AND created_at >= ${reservedFrom}
   AND decided_at >= created_at
   AND decided_at < ${typedFrom};
`;

export const sqlite = recover(`CASE WHEN json_valid(detail) THEN
     json_type(detail, '$.context') = 'text'
     AND json_type(detail, '$.options') = 'array'
     AND json_type(detail, '$.detected') IN ('true', 'false')
   END`);
export const postgres = recover(`jsonb_typeof(detail->'context') = 'string'
   AND jsonb_typeof(detail->'options') = 'array'
   AND jsonb_typeof(detail->'detected') = 'boolean'`);
