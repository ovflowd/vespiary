/** @import { Route } from './types.d.ts' */

/**
 * The routes of jobs, the queue, approvals and landing.
 *
 * @type {Record<string, Route>}
 */
export const WORK_ROUTES = {
  'GET /api/v1/approvals': 'read',
  'POST /api/v1/approvals': 'owner',
  'GET /api/v1/approvals/:ref': 'read@P',
  'POST /api/v1/approvals/:ref/approve': 'approve@P',
  'POST /api/v1/approvals/:ref/cancel': 'manage@P',
  'POST /api/v1/approvals/:ref/choose': {
    needs: 'steer@P',
    body: () => ({ option: 'Ship it' }),
  },
  'POST /api/v1/approvals/:ref/deny': 'approve@P',
  // As denying it: whoever may only steer dismisses decisions, not this one.
  'POST /api/v1/approvals/:ref/dismiss': 'approve@P',
  'POST /api/v1/approvals/bulk-approve': 'owner',
  'POST /api/v1/approvals/bulk-decide': {
    // Whoever may only steer is let in and has the approval skipped.
    needs: 'approve|steer',
    body: (_place, { approval }) => ({
      action: 'deny',
      ids: [approval],
    }),
  },
  'GET /api/v1/capacity': 'read',
  'POST /api/v1/capacity/reset': 'operate@S',
  'GET /api/v1/events': {
    needs: 'read',
    refusedOnly: true,
  },
  'GET /api/v1/events/recent': 'read',
  'GET /api/v1/followups': 'read',
  'GET /api/v1/followups/:id': 'read',
  'POST /api/v1/followups/:id/dismiss': 'steer',
  'POST /api/v1/followups/:id/export': 'manage',
  'POST /api/v1/followups/clean-up': 'manage@S',
  'POST /api/v1/followups/job': 'steer',
  'POST /api/v1/git/cleanup': {
    needs: 'manage@P',
    body: place => ({ project: place }),
  },
  'GET /api/v1/jobs': 'read',
  'DELETE /api/v1/jobs/:id': 'manage@P',
  'GET /api/v1/jobs/:id': 'read@P',
  'POST /api/v1/jobs/:id/cancel': 'queue|operate@P',
  'GET /api/v1/jobs/:id/changes': {
    needs: 'read@P',
    // The job of the test has none, so only whom it refuses is asked.
    refusedOnly: true,
  },
  'GET /api/v1/jobs/:id/comments': 'read@P',
  'POST /api/v1/jobs/:id/comments': {
    needs: 'request@P',
    body: () => ({ text: 'fine' }),
  },
  'GET /api/v1/jobs/:id/diff': 'read@P',
  'GET /api/v1/jobs/:id/log': 'read@P',
  'PATCH /api/v1/jobs/:id/model': {
    needs: 'queue@P',
    body: () => ({ provider: 'codex' }),
  },
  'POST /api/v1/jobs/:id/model': {
    needs: 'queue@P',
    body: () => ({ provider: 'codex' }),
  },
  'POST /api/v1/jobs/:id/move': {
    needs: 'queue|operate@P',
    body: () => ({ to: 'top' }),
  },
  'POST /api/v1/jobs/:id/node': 'operate@S',
  'GET /api/v1/jobs/:id/output': 'read@P',
  'POST /api/v1/jobs/:id/park': 'queue|operate@P',
  'POST /api/v1/jobs/:id/priority': {
    needs: 'queue|operate@P',
    body: () => ({ priority: 3 }),
  },
  'POST /api/v1/jobs/:id/push': 'steer@P',
  'POST /api/v1/jobs/:id/recover-push': 'owner',
  'POST /api/v1/jobs/:id/rerun': 'queue@P',
  'GET /api/v1/jobs/:id/result': {
    needs: 'read@P',
    // The job of the test has none, so only whom it refuses is asked.
    refusedOnly: true,
  },
  'POST /api/v1/jobs/:id/resume': 'queue|operate@P',
  'POST /api/v1/jobs/:id/retry': 'queue|operate@P',
  'POST /api/v1/jobs/:id/review-loop': {
    needs: 'steer@P',
    body: () => ({ action: 'pause' }),
  },
  'POST /api/v1/jobs/:id/run-again': 'queue@P',
  'GET /api/v1/jobs/:id/samples': 'read@P',
  'GET /api/v1/jobs/:id/setup': 'read@P',
  'POST /api/v1/jobs/:id/stack': {
    needs: 'steer@P',
    body: () => ({ detached: true }),
  },
  'POST /api/v1/jobs/:id/stop-autopilot': 'steer@P',
  'GET /api/v1/jobs/:id/usage': 'read@P',
  'POST /api/v1/jobs/delete': 'manage',
  'GET /api/v1/merge-queue': 'steer|operate|manage',
  'POST /api/v1/merge-queue': 'steer|operate|manage',
  'POST /api/v1/projects/:id/ci/fix': 'queue@P',
  'POST /api/v1/projects/:id/ci/leave': 'steer@P',
  'POST /api/v1/projects/:id/ci/refresh': 'steer@P',
  'POST /api/v1/projects/:id/pull': 'steer@P',
  'GET /api/v1/queue': 'read',
  'POST /api/v1/queue': {
    needs: 'queue@P',
    body: place => ({ project: place, title: 'New', prompt: 'p' }),
  },
  'POST /api/v1/queue/clear': 'operate@S',
  'POST /api/v1/review/loops/dismiss': 'steer',
  'GET /api/v1/review/metrics': 'read',
  'GET /api/v1/standing-approvals': 'owner',
  'POST /api/v1/standing-approvals': 'owner',
  'DELETE /api/v1/standing-approvals/:ref': 'owner',
  'POST /api/v1/standing-approvals/:ref': 'owner',
};
