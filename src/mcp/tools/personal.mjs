import { hasAction, holdsEverywhere, isPerson } from '#api/auth/rights.mjs';
import { isProjectLimited } from '#api/auth/scope/visibility.mjs';
import { callerOfTool } from '#api/auth/token-boxes.mjs';
import { QUEUE_RUNNERS } from '#api/routes/queue-again.mjs';
import { OPERATORS } from '#git/queue/constants.mjs';

import { canUse } from './access.mjs';

/** @import { Auth } from '#api/types.d.ts' */
/** @import { ToolDefinition } from '../types.d.ts' */

/* Only the outer guard belongs here. The handler checks the project and
 * the particular action, including owner-only fields of a write. */
const permissions = /** @type {const} */ ({
  get_status: 'whole',
  git_overview: 'whole',
  orchestrators_list: 'whole',
  list_people: 'whole',
  list_integrations: 'whole',
  list_notifications: 'read',
  get_live_status: 'read',
  usage_summary: 'read',
  queue_list: 'read',
  jobs_unacked: 'read',
  jobs_list: 'read',
  job_get: 'read',
  job_output: 'read',
  job_result: 'read',
  review_context: 'read',
  review_allowance: 'read',
  followups_list: 'read',
  list_requests: 'read',
  my_requests: 'read',
  get_replies: 'read',
  memory_search: 'read',
  issue_lookup: 'read',
  approvals_pending: 'read',
  list_projects: 'read',
  search_models: 'read',
  accounts_status: 'read',
  usage_limits: 'read',
  updates_status: 'read',
  nodes_list: 'read',
  node_get: 'read',
  git_policy: 'read',
  merge_queue_settings: 'read',
  post_request: 'request',
  queue_enqueue: 'queue',
  job_rerun: 'queue',
  job_run_again: 'queue',
  queue_park: 'control',
  queue_move: 'control',
  queue_set_priority: 'control',
  queue_resume: 'control',
  job_retry: 'control',
  queue_cancel: 'control',
  queue_clear: 'operate',
  merge_queue_list: 'merge',
  merge_queue_add: 'merge',
  approval_deny: 'approve',
  job_delete: 'manage',
  approval_cancel: 'manage',
  git_cleanup: 'manage',
  audit_list: 'administration',
  followups_clean_up: 'administration',
  request_reply: 'administration',
  reply: 'administration',
  request_close: 'administration',
  notify_humans: 'administration',
  node_drain: 'operations',
  node_undrain: 'operations',
  runners_list: 'operations',
  runner_get: 'operations',
  runner_control: 'operations',
  memory_add: 'owner',
  memory_update: 'owner',
  memory_forget: 'owner',
  set_status: 'owner',
  job_create_followup: 'owner',
  job_split: 'owner',
  report_progress: 'owner',
  followups_add: 'owner',
  ack_jobs: 'owner',
  claim_work: 'owner',
  release_work: 'owner',
  list_claims: 'owner',
  job_link_issue: 'owner',
  issue_comment: 'owner',
  issue_update: 'owner',
  request_approval: 'owner',
  decision_request: 'owner',
  request_escalate: 'owner',
  propose_checks: 'owner',
  propose_channel: 'owner',
  request_permission: 'owner',
  merge_queue_manage: 'owner',
  notification_settings: 'owner',
  node_set_capabilities: 'owner',
  nodes_files_list: 'owner',
  node_ls: 'owner',
  node_stat: 'owner',
  node_fetch: 'owner',
  node_put: 'owner',
});

/**
 * @param {(typeof permissions)[keyof typeof permissions]} permission - Route guard
 * @param {Auth} auth - Current caller
 * @returns {boolean} Whether the caller meets the guard
 */
function passes(permission, auth) {
  switch (permission) {
    case 'whole':
      return !isProjectLimited(auth);
    case 'read':
      return true;
    case 'control':
      return QUEUE_RUNNERS.some(action => hasAction(auth, action));
    case 'merge':
      return OPERATORS.some(action => hasAction(auth, action));
    case 'administration':
      return holdsEverywhere(auth, 'manage');
    case 'operations':
      return holdsEverywhere(auth, 'operate');
    case 'owner':
      return auth.role === 'admin';
    default:
      return hasAction(auth, permission);
  }
}

/**
 * The route's outer guard, before the project or command is known.
 * Tools with no personal mapping stay unavailable even to owner tokens, and a
 * narrowed token needs one of the tool's switches.
 * @param {ToolDefinition} tool - Registered tool
 * @param {Auth} auth - Current caller
 * @returns {boolean} Whether the caller can use the tool at all
 */
export const mayUse = (tool, auth) => {
  if (!isPerson(auth)) {
    return canUse(tool.access, auth.role);
  }

  const name = /** @type {keyof typeof permissions} */ (tool.name);
  const caller = callerOfTool(auth, tool.name);

  return (
    caller !== null &&
    Object.hasOwn(permissions, name) &&
    passes(permissions[name], caller)
  );
};
