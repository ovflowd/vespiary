/**
 * Every table a copy of the store carries, in an order that puts a row after
 * the rows it refers to. A test compares this list with the migrated schema of
 * both databases, so a new table or column cannot be left behind unnoticed.
 */

/** @import { CopyTable } from './types.d.ts' */

/**
 * @param {string} name - The table
 * @param {string} columns - Its columns, separated by spaces
 * @param {Partial<CopyTable>} [more] - What is special about some of them
 * @returns {CopyTable} The table
 */
const table = (name, columns, more = {}) => ({
  name,
  columns: columns.split(' '),
  json: [],
  strict: [],
  ...more,
});

/**
 * `json` columns hold JSON text, also in a TEXT column that a query casts. NUL and half characters are cleaned out of
 * text for PostgreSQL, but stop the copy in `strict` columns: hashes, tokens,
 * encrypted values and the audit log. `later` names a reference of a table to
 * itself, set once all rows are there. `serial` numbers new rows.
 *
 * @type {CopyTable[]}
 */
export const TABLES = [
  table('access_groups', 'id name permissions created_at updated_at', {
    json: ['permissions'],
  }),
  table('secrets', 'id kind label nonce ciphertext tag created_at updated_at', {
    strict: true,
  }),
  table(
    'accounts',
    'id provider label auth_kind secret_id enabled weight limits created_at last_used_at last_error last_error_at cooldown_until last_verified_at last_error_class credential_revision',
    { json: ['limits'], strict: ['secret_id'] }
  ),
  table(
    'api_tokens',
    'id label role token_hash scope created_at last_used_at expires_at revoked owner_id memory_access person_id permissions retired plain_digest converted_at areas',
    {
      json: ['permissions', 'areas'],
      strict: ['token_hash', 'scope', 'permissions', 'areas'],
    }
  ),
  table(
    'token_sources',
    'token_id address client relayed first_seen last_seen requests allowed_by allowed_at'
  ),
  table('token_activity', 'token_id hour kind requests'),
  table('token_holds', 'token_id address line rule client tried at'),
  table('token_marks', 'token_id reason at'),
  table(
    'approvals',
    'id ref kind summary detail requested_by session_id job_id state decided_by decided_via created_at expires_at decided_at requester_id decider_person_id escalated_by decision_key reminded_at decision_woken_at review_series_id decision_recipient project_id answered server_filed',
    { json: ['detail', 'answered'] }
  ),
  table('approval_messages', 'approval_id channel_id message_id'),
  table(
    'audit',
    'id at actor via action target data publication actor_person_id token_id',
    { json: ['data'], strict: true }
  ),
  table('audit_counter', 'published'),
  table('board', 'id text updated_at updated_by'),
  table(
    'projects',
    'id name source_kind source default_branch setup_command push_branches labels provider_overrides created_at remote_id sync review_install memory_suggested_at revision',
    { json: ['labels', 'provider_overrides', 'sync'] }
  ),
  table(
    'task_goals',
    'id project_id title body stage reason writers task_count started_by started_token started_at created_by revision created_at updated_at',
    { json: ['writers'] }
  ),
  table(
    'tasks',
    'id project_id title body stage rank person_id issue issue_url job_id writers created_by done_by revision created_at updated_at from_issue state state_reason work_id startable state_at goal_id needs tries vouched issue_seen',
    { json: ['issue', 'writers', 'needs'] }
  ),
  table(
    'boards',
    'id name owner_id shared membership projects filter columns layout revision created_at updated_at',
    { json: ['projects', 'filter', 'columns'] }
  ),
  table('board_cards', 'board_id task_id column_id added'),
  table(
    'check_history',
    'project_id item run test kind name folder job_id node sha branch event landed at duration_ms result failures'
  ),
  table(
    'ci_repair_steps',
    'id repair project_id branch workflow_id job opened_at closed_at run_id attempt verdict judged_at cause_job repaired_at told notice waits_since looked_again'
  ),
  table('ci_results', 'project_id sha source result'),
  table(
    'ci_steps',
    'id project_id branch workflow_id workflow job config notice cause sha url run_id attempt job_id opened_at left_at'
  ),
  table('ci_watch', 'project_id target revision due snapshot'),
  table(
    'events',
    'id at type node_id subject_kind subject_id data level alert_reason alert_closed_at',
    { json: ['data'], serial: 'id' }
  ),
  table(
    'file_remotes',
    'id kind name host port username share domain root protection auth secret_ref host_key labels created_at updated_at',
    { json: ['host_key', 'labels'], strict: ['secret_ref', 'host_key'] }
  ),
  table(
    'git_accounts',
    'id label host host_type api_url method username secret_ref app_id client_id public_key is_default expires_at last_check created_at updated_at connection connection_revision person_id person_default emails project_id',
    {
      json: ['last_check', 'connection', 'emails'],
      strict: ['secret_ref', 'public_key'],
    }
  ),
  table(
    'git_links',
    'id person_id host host_type host_account_id server login linked_at'
  ),
  table(
    'git_mappings',
    'project_id account_id profile_id tools updated_at projects_account_id'
  ),
  table(
    'git_profiles',
    'id name user_name user_email signing public_key key_id secret_ref signer_socket account_id hosts is_default last_check created_at updated_at github_user person_id person_default',
    { json: ['hosts', 'last_check'], strict: ['secret_ref', 'public_key'] }
  ),
  table(
    'installation_history',
    'id at actor via action target data actor_person_id publication',
    { json: ['data'], strict: true }
  ),
  table('integration_cache', 'integration_id cache_key body fetched_at', {
    json: ['body'],
  }),
  table('issue_deliveries', 'key created_at pending', { strict: ['key'] }),
  table(
    'people',
    'id name roles identities prefer_dm created_at aliases description permissions identity_names member_of identity_proofs',
    {
      json: [
        'roles',
        'identities',
        'aliases',
        'permissions',
        'identity_names',
        'member_of',
        'identity_proofs',
      ],
    }
  ),
  table(
    'jobs',
    'id project_id title prompt kind parent_id provider model account_id mode base_ref branch labels node_affinity priority rank state attempts max_attempts created_by created_at updated_at started_at finished_at available_at lease_node lease_token lease_expires_at exit_code error result_summary pid metadata requester_id effort node_targets memory_estimate memory_ceiling memory_retry memory_peak failure_kind review_root review_status review_data review_attempt review_cutoff_at review_series_id stack_detached issue_links enqueue_default checked_out_base followup_fix followup_wait_for review_counts task_id task_linked',
    {
      json: [
        'labels',
        'metadata',
        'issue_links',
        'review_data',
        'review_counts',
      ],
      strict: ['lease_token'],
    }
  ),
  table('job_comments', 'id job_id author text created_at'),
  table('job_memory_history', 'sample_id profile at peak'),
  table('job_personal_context', 'job_id person_id first_seen'),
  table(
    'job_relations',
    'job_id related_id relation created_by reason created_at'
  ),
  table('job_results', 'job_id text at'),
  table('job_waits', 'job_id kind ref created_at done_at done_by'),
  table('kv', 'namespace key value updated_at', { strict: true }),
  table('leases', 'name holder epoch expires_at'),
  table('legacy_review_series', 'series_id project_id missing_id'),
  table('link_codes', 'code person_id expires_at own', { strict: ['code'] }),
  table(
    'memories',
    'id scope project_id person_id nonce ciphertext tag source author status pinned expires_at created_at updated_at last_used source_job_id reviewer_id'
  ),
  table('memory_jobs', 'job_id memory_id'),
  table(
    'memory_versions',
    'id memory_id nonce ciphertext tag actor replaced_at',
    { serial: 'id' }
  ),
  table(
    'nodes',
    'id name address role labels capacity draining version started_at last_seen_at stats capabilities platform tunnel_seen',
    { json: ['labels', 'stats', 'capabilities'] }
  ),
  table(
    'webauthn_credentials',
    'id user_label public_key counter transports aaguid created_at last_used_at person_id',
    { json: ['transports'], strict: ['id'] }
  ),
  table(
    'push_devices',
    'id person_id credential_id session_hash label endpoint_digest sealed sent created_at last_sent_at retry_at failures broken',
    { json: ['sent'], strict: ['session_hash', 'endpoint_digest', 'sealed'] }
  ),
  table(
    'registration_invites',
    'code_hash label expires_at person_id created_by',
    { strict: ['code_hash'] }
  ),
  table(
    'requests',
    'id title text source channel_id chat_kind chat_id person_id from_label session_id account_ref status priority replies_seen created_at updated_at closed_at closed_by parent_request_id revision answered_revision kind job_id approval_ref close_reason stale_at requester_id waiting_on escalation_reason wake_at text_sealed',
    { strict: ['text_sealed'], later: 'parent_request_id' }
  ),
  table(
    'replies',
    'id request_id text by at delivered_at platform_message_id project_id text_sealed',
    { strict: ['text_sealed'] }
  ),
  table('review_extensions', 'job_id rounds cancelled_at'),
  table(
    'review_followups',
    'id project_id work_id review_id head source_digest fingerprint finding reason dismissed_at dismissed_by dismissal_reason job_id issue_url export_started_at private_context created_at seen_at reports works duplicate landed unlanded question evidence tries checked_at review_outcomes filed_by',
    { json: ['finding', 'review_outcomes'] }
  ),
  table(
    'review_followup_aliases',
    'project_id source_digest fingerprint followup_id'
  ),
  table('runner_messages', 'id pool_id from_ref to_ref text created_at'),
  table(
    'runner_pools',
    'id node_id kind name desired instances label mcp_enabled options secret_ref secret_version restart_generation status observed_at created_at updated_at',
    { json: ['options', 'status'], strict: ['secret_ref'] }
  ),
  table('runner_slots', 'pool_id n desired status token_id observed_at', {
    json: ['status'],
    strict: ['token_id'],
  }),
  table(
    'samples',
    'id subject_kind subject_id node_id at cpu_pct rss_bytes disk_bytes data',
    { json: ['data'] }
  ),
  table('schema_migrations', 'id applied_at'),
  table('settings', 'key value version updated_at updated_by', {
    json: ['value'],
  }),
  table(
    'setup_state',
    'id completed setup_code_hash setup_code_expires_at wizard_step wizard_skipped wizard_completed_at wizard_completed_by',
    { strict: ['setup_code_hash'] }
  ),
  table(
    'source_writes',
    'id project_id remote_id job_id node_id approval_id state base_commit head_commit target changes skipped conflicts error created_at updated_at',
    { json: ['target', 'changes', 'skipped', 'conflicts'] }
  ),
  table(
    'standing_approvals',
    'id owner_id kind projects max_rounds expires_at revoked_at'
  ),
  table(
    'tunnel_sessions',
    'seq id hub_id node_id node_name connected_at disconnected_at duration_ms close_code reason first_connection remote_kind version min_ms max_ms',
    { serial: 'seq' }
  ),
  table(
    'usage',
    'id job_id node_id provider account_id model role input_tokens output_tokens cache_read_tokens cache_write_tokens reasoning_tokens cost_usd at effort fix_target fix_passed fix_ms task_id'
  ),
  table('web_chat_conversations', 'person_id id title read_id title_sealed', {
    strict: ['title_sealed'],
  }),
  table(
    'web_chat_messages',
    'id person_id direction kind text parts request_id received_at created_at approval_id project_id owner_only required_roles required_projects notification_kind notification_read legacy_aggregate required_permission conversation_id cleared text_sealed',
    {
      json: ['parts', 'required_projects'],
      strict: ['text_sealed'],
      serial: 'id',
    }
  ),
  table('web_chat_reads', 'person_id read_id updated_at'),
  table(
    'web_chat_uploads',
    'id person_id message_id kind path mime size original created_at attached_at original_sealed',
    { strict: ['original_sealed'] }
  ),
  table(
    'web_sessions',
    'id_hash credential_id created_at expires_at last_seen_at ip user_agent confirmed_with confirmed_until',
    { strict: ['id_hash'] }
  ),
];

/** Built by triggers from other tables, so a copy builds them anew. */
export const DERIVED_TABLES = [
  'job_search',
  'job_prompts',
  'job_prompts_config',
  'job_prompts_data',
  'job_prompts_docsize',
  'job_prompts_idx',
];

/** The tables that the migrations of an empty database put rows into. */
export const SEEDED_TABLES = ['audit_counter', 'schema_migrations', 'settings'];
