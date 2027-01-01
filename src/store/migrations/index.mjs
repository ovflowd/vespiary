import * as initial from './001_initial.mjs';
import * as accountCooldown from './002_account_cooldown.mjs';
import * as trustedPeople from './003_trusted_people.mjs';
import * as runners from './004_runners.mjs';
import * as nodeCapabilities from './005_node_capabilities.mjs';
import * as gitProfiles from './006_git_profiles.mjs';
import * as projectSources from './007_project_sources.mjs';
import * as operatorRole from './008_operator_role.mjs';
import * as personPasskeys from './009_person_passkeys.mjs';
import * as gitProfileGithubUser from './010_git_profile_github_user.mjs';
import * as eventLevels from './011_event_levels.mjs';
import * as requestClosed from './012_request_closed.mjs';
import * as identityNames from './013_identity_names.mjs';
import * as gitCliAccounts from './014_git_cli_accounts.mjs';
import * as webChat from './015_web_chat.mjs';
import * as reviewInstall from './016_review_install.mjs';
import * as paging from './017_paging.mjs';
import * as serialQueue from './018_serial_queue.mjs';
import * as accountVerification from './019_account_verification.mjs';
import * as accountFailure from './020_account_failure.mjs';
import * as credentialRevision from './021_credential_revision.mjs';
import * as requestFollowups from './022_request_followups.mjs';
import * as access from './023_notification_access.mjs';
import * as notificationRoles from './024_notification_roles.mjs';
import * as requestRevision from './025_request_revision.mjs';
import * as memories from './026_memories.mjs';
import * as suggestions from './027_memory_suggestions.mjs';
import * as personalContext from './028_job_personal_context.mjs';
import * as effort from './029_effort.mjs';
import * as auditPublication from './030_audit_publication.mjs';
import * as chatProjects from './031_chat_projects.mjs';
import * as actorPeople from './032_actor_people.mjs';
import * as typedRequests from './033_typed_requests.mjs';
import * as requestPrincipal from './034_request_principal.mjs';
import * as requestWaiting from './035_request_waiting.mjs';
import * as legacyRequestApprovals from './036_legacy_request_approvals.mjs';
import * as reviewReportPrivacy from './037_review_report_privacy.mjs';
import * as jobMemory from './038_job_memory.mjs';
import * as reviewAutopilot from './039_review_autopilot.mjs';
import * as reviewAttempt from './040_review_attempt.mjs';
import * as reviewCutoff from './041_review_cutoff.mjs';
import * as personalContextOwners from './042_personal_context_owners.mjs';
import * as replyProject from './043_reply_project.mjs';
import * as installationHistory from './044_installation_history.mjs';
import * as reviewFollowups from './045_review_followups.mjs';
import * as activity from './046_notification_activity.mjs';
import * as legacyChatAggregates from './047_legacy_chat_aggregates.mjs';
import * as chatReplyPermissions from './048_chat_reply_permissions.mjs';
import * as decisions from './049_decisions.mjs';
import * as typedDecisions from './050_typed_decisions.mjs';
import * as legacyDecisionAnswers from './051_legacy_decision_answers.mjs';
import * as recoveredDecisionAnswers from './052_recover_decision_answers.mjs';
import * as reviewSeries from './053_review_series.mjs';
import * as durableReviewSeries from './054_durable_review_series.mjs';
import * as decisionRecipient from './055_decision_recipient.mjs';
import * as reconcileReviewGrants from './056_reconcile_review_grants.mjs';
import * as projectRevision from './057_project_revision.mjs';
import * as tunnelSessions from './058_tunnel_sessions.mjs';
import * as ci from './059_ci.mjs';
import * as reviewConvergenceMode from './060_review_convergence_mode.mjs';
import * as followupActions from './061_followup_actions.mjs';
import * as installReceipts from './062_install_receipts.mjs';
import * as mergeQueue from './063_merge_queue.mjs';
import * as standingApprovals from './064_standing_approvals.mjs';
import * as setupWizard from './065_setup_wizard.mjs';
import * as followupExport from './066_followup_export.mjs';
import * as relations from './067_job_relations.mjs';
import * as issueLinks from './068_issue_links.mjs';
import * as pendingDeliveries from './069_pending_deliveries.mjs';
import * as gitHostGrants from './070_git_host_grants.mjs';
import * as issueEndpoints from './071_issue_endpoints.mjs';
import * as hotReads from './072_hot_reads.mjs';
import * as grokPermissions from './073_grok_permissions.mjs';
import * as memoryVersions from './074_memory_versions.mjs';
import * as alertLifecycle from './077_alert_lifecycle.mjs';
import * as followupTriage from './078_followup_triage.mjs';
import * as approvalsInDm from './079_approvals_in_dm_notice.mjs';
import * as perplexityOptIn from './080_perplexity_opt_in.mjs';
import * as enqueueDefault from './081_enqueue_default.mjs';
import * as checkedOutBase from './082_checked_out_base.mjs';
import * as followupIdentity from './083_followup_identity.mjs';
import * as followupAliasSources from './084_followup_alias_sources.mjs';
import * as accessGroups from './085_access_groups.mjs';
import * as personTokens from './086_person_tokens.mjs';
import * as personGit from './087_person_git.mjs';
import * as landingRules from './088_landing_rules.mjs';
import * as confirmingPasskey from './089_confirming_passkey.mjs';
import * as approvalProject from './090_approval_project.mjs';
import * as chatConversations from './091_chat_conversations.mjs';
import * as pushDevices from './092_push_devices.mjs';
import * as firstFix from './093_first_fix.mjs';
import * as approvalJobIndex from './094_approval_job_index.mjs';
import * as ciSteps from './095_ci_steps.mjs';
import * as ciRepairs from './097_ci_repairs.mjs';
import * as checkHistory from './100_check_history.mjs';
import * as followupFilers from './101_followup_filers.mjs';
import * as jobWaits from './102_job_waits.mjs';
import * as textSearch from './103_text_search.mjs';
import * as pageSums from './104_page_sums.mjs';
import * as checkHistoryStopped from './105_check_history_stopped.mjs';
import * as encryptedChats from './106_encrypted_chats.mjs';
import * as retiredRoleTokens from './107_retired_role_tokens.mjs';
import * as newInstallGateRepair from './108_new_install_gate_repair.mjs';
import * as storedTasks from './109_stored_tasks.mjs';
import * as taskLinks from './110_task_links.mjs';
import * as confirmationWindow from './111_confirmation_window.mjs';
import * as convertedTokens from './112_converted_tokens.mjs';
import * as identityProofs from './113_identity_proofs.mjs';
import * as linkedJobStatistics from './114_linked_job_statistics.mjs';
import * as taskStates from './115_task_states.mjs';
import * as tokenGuard from './116_token_guard.mjs';
import * as gitLinks from './117_git_links.mjs';
import * as taskBoards from './119_task_boards.mjs';
import * as projectGitAccounts from './121_project_git_accounts.mjs';
import * as boardCardAdded from './122_board_card_added.mjs';
import * as taskGoals from './123_task_goals.mjs';
import * as tokenHolds from './124_token_holds.mjs';
import * as tokenBoxes from './127_token_boxes.mjs';
import * as jobCommitIndex from './138_job_commit_index.mjs';

/** @import { Migration } from '../types.d.ts' */

/** @type {Migration[]} */
export const MIGRATIONS = [
  initial,
  accountCooldown,
  trustedPeople,
  runners,
  nodeCapabilities,
  gitProfiles,
  projectSources,
  operatorRole,
  personPasskeys,
  gitProfileGithubUser,
  eventLevels,
  requestClosed,
  identityNames,
  gitCliAccounts,
  webChat,
  reviewInstall,
  paging,
  serialQueue,
  accountVerification,
  accountFailure,
  credentialRevision,
  requestFollowups,
  access,
  notificationRoles,
  requestRevision,
  memories,
  suggestions,
  personalContext,
  effort,
  auditPublication,
  chatProjects,
  actorPeople,
  typedRequests,
  requestPrincipal,
  requestWaiting,
  legacyRequestApprovals,
  reviewReportPrivacy,
  jobMemory,
  reviewAutopilot,
  reviewAttempt,
  reviewCutoff,
  personalContextOwners,
  replyProject,
  installationHistory,
  reviewFollowups,
  activity,
  legacyChatAggregates,
  chatReplyPermissions,
  decisions,
  typedDecisions,
  legacyDecisionAnswers,
  recoveredDecisionAnswers,
  reviewSeries,
  durableReviewSeries,
  decisionRecipient,
  reconcileReviewGrants,
  projectRevision,
  tunnelSessions,
  ci,
  reviewConvergenceMode,
  followupActions,
  installReceipts,
  mergeQueue,
  standingApprovals,
  setupWizard,
  followupExport,
  relations,
  issueLinks,
  pendingDeliveries,
  gitHostGrants,
  issueEndpoints,
  hotReads,
  grokPermissions,
  memoryVersions,
  alertLifecycle,
  followupTriage,
  approvalsInDm,
  perplexityOptIn,
  enqueueDefault,
  checkedOutBase,
  followupIdentity,
  followupAliasSources,
  accessGroups,
  personTokens,
  personGit,
  landingRules,
  confirmingPasskey,
  approvalProject,
  chatConversations,
  pushDevices,
  firstFix,
  approvalJobIndex,
  ciSteps,
  ciRepairs,
  checkHistory,
  followupFilers,
  jobWaits,
  textSearch,
  pageSums,
  checkHistoryStopped,
  encryptedChats,
  retiredRoleTokens,
  newInstallGateRepair,
  storedTasks,
  taskLinks,
  confirmationWindow,
  convertedTokens,
  identityProofs,
  linkedJobStatistics,
  taskStates,
  tokenGuard,
  gitLinks,
  taskBoards,
  projectGitAccounts,
  boardCardAdded,
  taskGoals,
  tokenHolds,
  tokenBoxes,
  jobCommitIndex,
];
