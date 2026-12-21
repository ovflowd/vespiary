export const id = '050_typed_decisions';
export const replaces = '036_typed_decisions';

// The old API accepted arbitrary kinds. Only a daemon audit entry or a
// daemon-assigned decision key identifies a structured decision from 035.
export const sqlite = `
UPDATE approvals SET kind = 'decision' WHERE kind = 'orchestrator.decision';
UPDATE approvals SET kind = 'orchestrator.decision'
 WHERE kind = 'decision' AND (
   decision_key IS NOT NULL OR EXISTS (
     SELECT 1 FROM audit WHERE via = 'daemon' AND action = 'decision.request'
       AND target = approvals.ref AND at >= approvals.created_at
   )
 );
UPDATE approvals SET decision_key = NULL
 WHERE decision_key IS NOT NULL AND state <> 'pending';
`;

export const postgres = sqlite;
