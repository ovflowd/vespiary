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
  'POST /api/v1/approvals/:ref/cancel': 'owner',
  'POST /api/v1/approvals/:ref/choose': 'owner',
  'POST /api/v1/approvals/:ref/deny': 'approve@P',
  'POST /api/v1/approvals/bulk-approve': 'owner',
  'POST /api/v1/approvals/bulk-decide': {
    needs: 'approve',
    body: (_place, { approval }) => ({
      action: 'deny',
      ids: [approval],
    }),
  },
  'GET /api/v1/capacity': 'read',
  'POST /api/v1/capacity/reset': 'owner',
  'GET /api/v1/events': {
    needs: 'read',
    refusedOnly: true,
  },
  'GET /api/v1/events/recent': 'read',
  'GET /api/v1/followups': 'read',
  'GET /api/v1/followups/:id': 'read',
  'POST /api/v1/followups/:id/dismiss': 'owner',
  'POST /api/v1/followups/:id/export': 'owner',
  'POST /api/v1/followups/clean-up': 'owner',
  'POST /api/v1/followups/job': 'owner',
  'POST /api/v1/git/cleanup': 'owner',
  'GET /api/v1/jobs': 'read',
  'DELETE /api/v1/jobs/:id': 'owner',
  'GET /api/v1/jobs/:id': 'read@P',
  'POST /api/v1/jobs/:id/cancel': 'queue@P',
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
    needs: 'queue@P',
    body: () => ({ to: 'top' }),
  },
  'POST /api/v1/jobs/:id/node': 'owner',
  'GET /api/v1/jobs/:id/output': 'read@P',
  'POST /api/v1/jobs/:id/park': 'queue@P',
  'POST /api/v1/jobs/:id/priority': {
    needs: 'queue@P',
    body: () => ({ priority: 3 }),
  },
  'POST /api/v1/jobs/:id/push': 'owner',
  'POST /api/v1/jobs/:id/recover-push': 'owner',
  'POST /api/v1/jobs/:id/rerun': 'queue@P',
  'GET /api/v1/jobs/:id/result': {
    needs: 'read@P',
    // The job of the test has none, so only whom it refuses is asked.
    refusedOnly: true,
  },
  'POST /api/v1/jobs/:id/resume': 'queue@P',
  'POST /api/v1/jobs/:id/retry': 'queue@P',
  'POST /api/v1/jobs/:id/review-loop': 'owner',
  'POST /api/v1/jobs/:id/run-again': 'queue@P',
  'GET /api/v1/jobs/:id/samples': 'read@P',
  'GET /api/v1/jobs/:id/setup': 'read@P',
  'POST /api/v1/jobs/:id/stack': 'owner',
  'POST /api/v1/jobs/:id/stop-autopilot': 'owner',
  'GET /api/v1/jobs/:id/usage': 'read@P',
  'POST /api/v1/jobs/delete': 'owner',
  'GET /api/v1/merge-queue': 'owner',
  'POST /api/v1/merge-queue': 'owner',
  'POST /api/v1/projects/:id/ci/fix': 'queue@P',
  'POST /api/v1/projects/:id/ci/refresh': 'owner',
  'POST /api/v1/projects/:id/pull': 'owner',
  'GET /api/v1/queue': 'read',
  'POST /api/v1/queue': {
    needs: 'queue@P',
    body: place => ({ project: place, title: 'New', prompt: 'p' }),
  },
  'POST /api/v1/queue/clear': 'owner',
  'POST /api/v1/review/loops/dismiss': 'owner',
  'GET /api/v1/review/metrics': 'read',
  'GET /api/v1/standing-approvals': 'owner',
  'POST /api/v1/standing-approvals': 'owner',
  'DELETE /api/v1/standing-approvals/:ref': 'owner',
  'POST /api/v1/standing-approvals/:ref': 'owner',
};
