import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

export const JOB_STATES = /** @type {const} */ ([
  'queued',
  'leased',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'parked',
]);
export const ACTIVE_STATES = /** @type {const} */ (['leased', 'running']);
/** Tries of the same work after it failed, before a person decides. */
export const WORK_TRIES = 2;
/**
 * What ended a failed job besides its own work, kept in `failure_kind`:
 * `connection` the node went away or restarted, `process` the job's process
 * ended without a result, `pressure` the node stayed short of memory, `disk`
 * its disk was full, `sandbox` Git cannot run in its sandbox there, `git` a Git
 * command got no answer or the node's clone is damaged, `git-credentials` its grant needs a login,
 * `start` the job could not be prepared and `refused` it
 * never can.
 * `memory`, `tasks` and `timeout` are limits of the job, and `setup` is the
 * project's setup command. `stalled` is a job that was stopped because it
 * neither wrote output nor used the processor.
 */
export const FAILURE_KINDS = /** @type {const} */ ([
  'memory',
  'connection',
  'process',
  'pressure',
  'disk',
  'sandbox',
  'git',
  'git-credentials',
  'start',
  'refused',
  'tasks',
  'timeout',
  'setup',
  'stalled',
]);
/** ACTIVE_STATES as an SQL list, for `state IN ${ACTIVE_STATES_SQL}`. */
export const ACTIVE_STATES_SQL = `(${ACTIVE_STATES.map(state => `'${state}'`).join(', ')})`;

/** Condition on `jobs`: nobody else has to answer before the job may run. */
export const NO_OPEN_WAIT =
  'NOT EXISTS (SELECT 1 FROM job_waits w WHERE w.job_id=jobs.id AND w.done_at IS NULL)';

export const FINISHED_STATES = /** @type {const} */ ([
  'succeeded',
  'failed',
  'cancelled',
  'parked',
]);
/**
 * States of a job that is done and out of the queue: the history, which a
 * human may delete from or rerun. Parked jobs still wait in the queue.
 */
export const HISTORY_STATES = /** @type {const} */ ([
  'succeeded',
  'failed',
  'cancelled',
]);
/** How far the work on an issue got. */
export const TASK_STATES = /** @type {const} */ ([
  'in-progress',
  'needs-attention',
  'finished',
]);
/** What the list of written tasks can be narrowed to, by how far they are. */
export const TASKS_SHOWN = /** @type {const} */ ([
  'open',
  'todo',
  'active',
  'needs-you',
  'done',
  'left-out',
]);
export const TASK_SORTS = /** @type {const} */ (['order', 'updated', 'title']);
/**
 * The states a column of a board can hold. `todo` is none of them: what nobody
 * started is not moved by work.
 */
export const BOARD_STATES = /** @type {const} */ ([
  'queued',
  'running',
  'review',
  'landing',
  'needs-you',
  'done',
  'left-out',
]);
export const BOARD_MEMBERSHIPS = /** @type {const} */ (['matching', 'added']);
export const BOARD_LAYOUTS = /** @type {const} */ (['board', 'table']);
export const BOARD_COLUMNS_MAX = 12;
export const BOARD_PROJECTS_MAX = 100;
/** The boards one person, or the command on the server, can have. */
export const BOARDS_MAX = 50;
/** The longest text a job search looks for. */
export const MAX_JOB_SEARCH = 200;
export const COMMIT_SUBJECT_MAX = 100;
/**
 * The branch the executor names a job's work after when the job asks for none,
 * and the one it falls back to when that name is taken. Reruns need them too,
 * to tell a generated branch from one the job asked for.
 */
export const DEFAULT_BRANCH_PREFIX = 'vespiary/';
export const FALLBACK_BRANCH_PREFIX = 'vespiary-';

/** What a result and a reviewer are told about work whose gate was short. */
export const SHORTER_CHECKS =
  'Vespiary ran only the shorter list of checks for jobs (mergeQueue.jobChecks) on this work, not all checks of the merge queue (mergeQueue.checks). Only the merge queue runs all of them. If this lands another way, run them first.';
/** States a job shows in the queue view by default. */
export const QUEUE_STATES = /** @type {const} */ ([
  'queued',
  'leased',
  'running',
  'parked',
]);
export const QUEUE_MOVES = /** @type {const} */ ([
  'up',
  'down',
  'top',
  'bottom',
]);

export const PERSON_ROLES = /** @type {const} */ ([
  'owner',
  'approver',
  'member',
  'observer',
]);
/** Roles trusted to decide approvals and steer the queue from chat. */
export const TRUSTED_ROLES = /** @type {const} */ (['owner', 'approver']);

/**
 * What a person may do from chat: `ask` talks to the orchestrator, `request`
 * asks for jobs, `approve` decides approvals, `queue` steers the queue.
 */
export const PERSON_ACTIONS = /** @type {const} */ ([
  'ask',
  'request',
  'approve',
  'queue',
]);
/**
 * Every permission. Those after the person actions only built-in groups hold:
 * `steer` answers jobs, `operate` runs machines and queues, `manage`
 * administers, `own` chooses a project's admins and `land` approves landings.
 */
export const PERMISSIONS = /** @type {const} */ ([
  ...PERSON_ACTIONS,
  'steer',
  'operate',
  'manage',
  'own',
  'land',
]);
export const CHAT_KINDS = /** @type {const} */ (['dm', 'group']);
export const MAX_PERSON_ALIASES = 8;
export const PERSON_DESCRIPTION_MAX = 1000;

/**
 * What a person's token may be allowed: their permissions, or with `owner`
 * everything an owner can do. Not `land`: landing needs a passkey, which no
 * token has.
 */
export const TOKEN_PERMISSIONS = /** @type {const} */ ([
  ...PERSON_ACTIONS,
  'steer',
  'operate',
  'manage',
  'own',
  'owner',
]);
/** How long a person's token lives unless they say otherwise. */
export const PERSON_TOKEN_TTL_MS = 90 * DAY_MS;

export const TOKEN_ROLES = /** @type {const} */ ([
  'admin',
  'orchestrator',
  'agent',
  'observer',
  'node',
  'runner',
  'operator',
]);
/** The roles a token can still be made with by hand: a machine's. */
export const HAND_TOKEN_ROLES = /** @type {const} */ (['node']);

export const AUTH_KINDS = /** @type {const} */ ([
  'api_key',
  'oauth_token',
  'cli_login',
]);

/** No run comes near these: a record that says more is broken or made up. */
export const USAGE_TOKENS_MAX = 1e12;
export const USAGE_COST_MAX_USD = 1e6;

/** The last moment a `Date` holds. */
export const USAGE_AT_MAX = 8.64e15;

export const USAGE_GROUPS = /** @type {const} */ ([
  'provider',
  'account',
  'model',
  'effort',
  'job',
  'day',
  'fix',
  'node',
  'role',
]);

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 1000;

/** The longest JSON of one detail an approval in a summary list carries. */
export const MAX_SUMMARY_DETAIL = 300;

/** Details a list needs whole: the choices, and what approving changes. */
export const APPROVAL_SUMMARY_KEYS = new Set([
  'choices',
  'landing',
  'name',
  'options',
  'packages',
  'path',
  'project',
  'remote',
  'root',
  'tool',
]);
export const MIN_PRIORITY = -1000;
export const MAX_PRIORITY = 1000;

/** The heaviest share of Automatic runs. An account at 0 only runs pins. */
export const MAX_ACCOUNT_WEIGHT = 1000;
export const ACCOUNT_LABEL_MAX = 100;

/**
 * Arbitrary constant, shared by every schema in the database. Holding it from
 * an event's INSERT until COMMIT makes postgres hand out event ids in commit
 * order, so a reader paging with `id > cursor` never passes a row that
 * commits later with a lower id.
 */
export const PG_EVENTS_LOCK = 770_002;

/** The pause between two looks for a change whose COMMIT got no answer. */
export const COMMIT_RETRY_MS = 500;

/**
 * kv namespace mapping a node token id to the node id it joined as; pruned
 * along with its token.
 */
export const TOKEN_BINDINGS = 'cluster-tokens';

/** kv namespace of the accounts a node got from its primary, by account id. */
export const PRIMARY_ACCOUNTS = 'primary-accounts';
/**
 * kv namespace of the ids of deleted accounts. A node deletes a login only for
 * one of these: an id that is merely unknown may come from before a restored
 * backup.
 */
export const DELETED_ACCOUNTS = 'deleted-accounts';
/**
 * kv namespace mapping a node token id to the platform its first join
 * reported, which the primary leases by; pruned along with its token.
 */
export const TOKEN_PLATFORMS = 'cluster-token-platforms';
/**
 * kv namespace mapping an unused join code, and each token it was swapped for,
 * to the code's id and how long its node may work; pruned along with its token.
 */
export const JOIN_CODES = 'cluster-join-codes';
/**
 * kv namespace of the SSH connections this primary holds to nodes that cannot
 * open it, sealed, by the token each belongs to; pruned along with its token.
 */
export const FORWARDS = 'cluster-forwards';
/** How long a machine has to join with a code. */
export const JOIN_CODE_TTL_MS = DAY_MS;
export const TOKEN_PREFIX = 'vsp';
export const TOKEN_SECRET_BYTES = 32;
/**
 * Revoked and expired tokens are kept this long before `prune` deletes them.
 */
export const TOKEN_RETENTION_MS = 7 * DAY_MS;
/**
 * `lastUsedAt` is only rewritten once it is this stale, so busy tokens do not
 * write on every request.
 */
export const LAST_USED_RESOLUTION_MS = MINUTE_MS;

/**
 * How many approvals one job's agent or one person's token may have open: a
 * flood would only be allowed by mistake.
 */
export const MAX_OPEN_ASKS = 10;

export const SECRET_MAX_BYTES = 64 * 1024;

export const LINK_CODE_TTL_MS = 15 * MINUTE_MS;
export const LINK_CODE_LENGTH = 8;

/**
 * How often `waitFor` re-reads an approval, to see decisions taken on other
 * nodes.
 */
export const APPROVAL_POLL_MS = 2000;
/** Short refs are tried this many times before longer ones. */
export const APPROVAL_SHORT_REF_ATTEMPTS = 8;
export const APPROVAL_REF_ATTEMPTS = 12;
export const APPROVAL_SHORT_REF_LENGTH = 4;
export const APPROVAL_LONG_REF_LENGTH = 6;
/** An approval `queue_clear` files for itself and then acts on. */
export const QUEUE_CLEAR_KIND = 'queue.clear';
/**
 * An approval Vespiary files for a job the orchestrator queued after reading
 * a remote runner's request; deciding it releases or cancels the job.
 */
export const RUNNER_JOB_KIND = 'runner.job';

/** Approvals the node file tools file for a fetch from a `read` root and a drop. */
export const NODE_FILES_FETCH_KIND = 'node.files.fetch';
export const NODE_FILES_PUT_KIND = 'node.files.put';
/**
 * An approval Vespiary files for a write back to a file project's remote;
 * every such write needs one, whoever queued the job.
 */
export const SOURCE_WRITE_KIND = 'source.write';
/**
 * An approval an MCP client's destructive tool call files when the client
 * cannot ask its user (no elicitation); the call is repeated once approved.
 */
export const MCP_CONFIRM_KIND = 'mcp.confirm';

/** Jobs deleted from the history, by id. Their entries are kept for good. */
export const DELETED_JOBS_NAMESPACE = 'jobs.deleted';

/**
 * Files of deleted dashboard chat uploads, by name, and removed people, by id.
 * Kept for good too.
 */
export const DELETED_UPLOADS_NAMESPACE = 'web-chat.deleted-uploads';

/** Internal request attribution keyed by job id. */
export const ISSUE_REQUESTS_NAMESPACE = 'issue.requests';

/**
 * Requests under which the orchestrator read issue text that may be by somebody
 * who is not on Vespiary, keyed by request id.
 */
export const OUTSIDE_REQUESTS_NAMESPACE = 'issue.outside-requests';

/** When each orchestrator last read such text, keyed by orchestrator id. */
export const OUTSIDE_READS_NAMESPACE = 'issue.outside-reads';

/** When the conversation each orchestrator has now began, keyed by its id. */
export const ORCHESTRATOR_CONVERSATIONS_NAMESPACE =
  'orchestrator.conversations';

/** What each source of a job was for when the job was queued. */
export const JOB_SOURCE_BASES_NAMESPACE = 'job.source-bases';

export const ISSUE_WRITE_KIND = 'issue.write';
/**
 * An approval Vespiary files for every upgrade of a node's system packages
 * through the root helper; the node runs it only once approved.
 */
export const SYSTEM_UPDATE_KIND = 'updates.system';

export const CATALOG_APPROVAL_KINDS = Object.freeze([
  'mcp-server',
  'unsigned-skill',
]);
export const DECISION_KIND = 'orchestrator.decision';

/** The start of the key of a pending proposal of checks, one per project. */
export const CHECKS_KEY = 'checks:';

/**
 * A question of the gate (`src/security/gate.mjs`) about Vespiary itself. Its
 * others are of the kind `gate`, which whoever approves answers.
 */
export const GATE_OWNER_KIND = 'gate.owner';

/** Approval kinds that mean something only while the job that needs them runs. */
export const JOB_BOUND_KINDS = Object.freeze([
  'gate',
  GATE_OWNER_KIND,
  'mcp-server',
  MCP_CONFIRM_KIND,
  ISSUE_WRITE_KIND,
  RUNNER_JOB_KIND,
]);

/** Every approval kind only Vespiary itself may file (see approvals.mjs). */
export const SYSTEM_APPROVAL_KINDS = Object.freeze([
  ...CATALOG_APPROVAL_KINDS,
  'land',
  'review-cap',
  'approval',
  DECISION_KIND,
  QUEUE_CLEAR_KIND,
  RUNNER_JOB_KIND,
  NODE_FILES_FETCH_KIND,
  NODE_FILES_PUT_KIND,
  SOURCE_WRITE_KIND,
  MCP_CONFIRM_KIND,
  ISSUE_WRITE_KIND,
  SYSTEM_UPDATE_KIND,
]);

/** How long an account that failed stays behind its healthy peers. */
export const ACCOUNT_COOLDOWN_MS = 15 * MINUTE_MS;
/**
 * Usage-limit failures a job may have without using up attempts: past this, a
 * job whose own output only mentions a usage limit cannot requeue forever.
 */
export const MAX_USAGE_LIMIT_REQUEUES = 20;
/** How often a job goes back to its agent because the target moved. */
export const MAX_BASE_REQUEUES = 3;
/**
 * How often a job starts again without using up an attempt because its node
 * went away. One that brings its nodes down ends all the same.
 */
export const MAX_CONNECTION_REQUEUES = 3;
/** Free retries of a job whose node's disk was full; then they count. */
export const MAX_DISK_REQUEUES = 3;
/** After this many losses on one node, a job prefers another one. */
export const NODE_LOSSES = 2;
/** How long it waits for the other node before it goes back. */
export const OTHER_NODE_WAIT_MS = 5 * MINUTE_MS;
/**
 * Where the leader keeps the orchestrator's usage-limit pause, for the status,
 * the dashboard and the chat auto-reply on any node.
 */
export const USAGE_LIMITED_KV = Object.freeze({
  namespace: 'orchestrator',
  key: 'usageLimited',
});
export const ACCOUNT_ERROR_MAX = 2000;

/**
 * kv namespace of the usage windows last seen per account (`account:<id>`), or
 * per provider for runs with no account (`default:<provider>`).
 */
export const USAGE_WINDOWS_KV = 'usage-windows';
/** Most windows kept per account. */
export const USAGE_WINDOWS_MAX = 16;
/**
 * An account with a window at or above this percentage, until that window
 * resets, is skipped while another account of its provider is free.
 */
export const USAGE_WINDOW_FULL_PERCENT = 100;
/**
 * Claude Code's per-model weekly windows: they bind only runs on that model,
 * so they are shown but do not take the whole account out of scheduling.
 */
export const MODEL_WINDOW_KINDS = Object.freeze([
  'weekly_opus',
  'weekly_sonnet',
]);

/**
 * From here an account is close to its limit: it alerts, and Automatic runs go
 * to the accounts below it first.
 */
export const USAGE_WINDOW_HIGH_PERCENT = 90;
/** How long a window that gave no reset counts, when it gave no length. */
export const USAGE_WINDOW_DEFAULT_MINUTES = 300;
/**
 * The longest a reported window may last or reset after it was seen: a week
 * and a day, so a forged or skewed reset cannot hold an account for longer.
 */
export const USAGE_WINDOW_MAX_MINUTES = 8 * 24 * 60;

export const SETUP_CODE_TTL_MS = 30 * MINUTE_MS;
export const INVITE_TTL_MS = 24 * HOUR_MS;
export const SESSION_ID_BYTES = 32;
export const INVITE_CODE_BYTES = 24;
/**
 * However often it is used, a session ends this long after its passkey was
 * last used, so a stolen cookie does not last.
 */
export const SESSION_MAX_AGE_MS = 30 * DAY_MS;

/** Dashboard chat conversations one person may keep. */
export const MAX_CONVERSATIONS = 100;

/** The longest name a conversation takes from its first message. */
export const CONVERSATION_NAME_CHARS = 60;

/**
 * Open requests one caller (`accountRef`) may have at a time, so a looping
 * agent cannot flood the orchestrator.
 */
export const MAX_OPEN_PER_ACCOUNT = 100;
export const REQUEST_TITLE_MAX = 80;
/**
 * The hand-off reason of a private chat whose question only a person may
 * decide. The request keeps it, and the orchestrator may not answer it.
 */
export const PRIVATE_DECISION =
  'Only a person may decide this. The orchestrator asks an owner without your private chat.';

/** Why a request left the orchestrator's queue when it was too slow. */
export const LATE_NOTE = 'The orchestrator did not answer.';

/** Why something waits after a restore, where a person reads it. A request
 * with it is not handed back to the orchestrator. */
export const RESTORED = 'Restored from a backup: check what happened since';

/** What a plain column holds when its text is in the sealed one beside it. */
export const SEALED_MARKER = '[Encrypted. Update Vespiary to read this.]';
/** What sealed text reads as under another master key. */
export const UNREADABLE =
  '[Cannot be read: encrypted with another master key.]';
/** A private chat's request title: never the first line of its text. */
export const PRIVATE_TITLE = 'Private chat';
/** How long the rewrite of the database file waits for running jobs to end. */
export const WIPE_WAIT_MS = 24 * 60 * 60_000;
/** The old rows of private chats sealed in one transaction. */
export const SEAL_BATCH = 200;
/** The kv namespace and key that hold the id of the key chats are sealed with. */
export const CHAT_KEY = /** @type {const} */ ({
  namespace: 'private-text',
  key: 'key-id',
});

export const PROGRESS_TEXT_MAX = 2000;
export const OUTPUT_TAIL_LINES = 200;
/** Finished jobs `unacked` scans, newest first. */
export const UNACKED_SCAN_LIMIT = 1000;

export const EVENT_TAIL_INTERVAL_MS = 1000;
export const EVENT_TAIL_BATCH = 1000;

/**
 * Gap between neighbouring ranks, so a job can move between two without
 * renumbering.
 */
export const RANK_STEP = 1024;
/** Ranks closer than this get renumbered before a job moves between them. */
export const MIN_RANK_GAP = 1e-6;
/** Queued jobs one lease tries to claim, in scheduling order. */
export const LEASE_CANDIDATES = 50;
/** How long a node leases other jobs past one whose memory or CPU cores do not
 * fit. */
export const MEMORY_PASS_MS = 15 * MINUTE_MS;
export const LEASE_TTL_MS = 5 * MINUTE_MS;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * MINUTE_MS;
/**
 * kv namespace, per node: the last lease request
 * `{ requestId, jobId, agentTokenId? }`.
 */
export const LEASE_REQUESTS = 'cluster-lease-requests';
/** kv namespace, per node: what its last lease request could run. */
export const LEASE_OFFERS = 'cluster-lease-offers';
/** kv namespace, per node: what its next lease order depends on. */
export const LEASE_TURNS = 'cluster-lease-turns';
/** The most of a job's result.md the store keeps (characters). */
export const RESULT_TEXT_MAX = 64 * 1024;
export const JOB_PROMPT_MAX = 200_000;
export const JOB_ERROR_MAX = 4000;
export const RESULT_SUMMARY_MAX = 4000;
export const QUEUE_LIST_LIMIT = 5000;

export const RELATION_FILTERS = /** @type {const} */ ([
  'parent',
  'followUpOf',
  'reviewOf',
  'fixOf',
  'retryOf',
  'rerunOf',
]);
/** Job ids a `queue.cleared` event lists at most. */
export const CLEAR_EVENT_IDS = 500;
/** Job ids one DELETE statement names at most, well under every driver's
 * limit on parameters. */
export const DELETE_CHUNK = 500;
/** Job ids one delete request may name, and a delete's reply lists. */
export const MAX_DELETE_IDS = 1000;

/**
 * Samples one statement writes, well below what either database takes in
 * parameters.
 */
export const SAMPLES_PER_WRITE = 500;

/** Job ids one query names. */
export const JOB_IDS_PER_QUERY = 10_000;

export const SAMPLE_LIMIT = 360;
export const MAX_SAMPLE_LIMIT = 10_000;

export const MINE_LIMIT = 50;
export const MAX_MINE_LIMIT = 500;

export const SETUP_CODE_GROUP = 4;

export const SESSION_ID_MAX_LENGTH = 200;
export const USER_AGENT_MAX = 500;

export const EVENT_LIST_LIMIT = 500;
export const MAX_EVENT_LIST_LIMIT = 5000;
export const RECENT_LIMIT = 50;
/** Rows per page when looking for one orchestrator's newest state. */
export const ORCHESTRATOR_STATE_PAGE = 200;
/** State rows looked at before an orchestrator counts as never seen. */
export const ORCHESTRATOR_STATE_SCAN = 5000;

export const LEASE_TOKEN_BYTES = 24;

/**
 * A backup's copy is made in its own folder under `run/` with this prefix, and
 * deleted once open: a folder left with it is from a daemon that stopped
 * before it sent the copy.
 */
export const BACKUP_DIR_PREFIX = 'backup-';
export const BACKUP_FILE_NAME = 'vespiary.db';
/** Left free on the disk of the data directory by an upload or a restore. */
export const DISK_RESERVE_BYTES = 256 * 1024 ** 2;
/** An uploaded backup is verified in a folder under `run/` named so. */
export const UPLOAD_DIR_PREFIX = 'upload-';
/** The plain copy a list of a backup's credentials is read from, in `run/`. */
export const OFFER_DIR_PREFIX = 'offer-';
/** A backup holds every secret, encrypted, and every token's hash. */
export const BACKUP_FILE_MODE = 0o600;

/** Transaction options for read-modify-write operations on PostgreSQL. */
export const SERIALIZABLE = Object.freeze({ serializable: true });

/** The kv namespace of when each node was added, by node id. */
export const NODE_JOINED = 'node-joined';

/** kv namespace of what is installed from the catalog. */
export const CATALOG_NAMESPACE = 'agent-catalog';

/** kv namespace of the answers kept for tools that are asked about once a job. */
export const CATALOG_DECISIONS = 'catalog-decisions';
/** kv namespace, per project: its last clean-up of follow-ups. */
export const FOLLOWUP_CLEAN_UPS = 'followups.clean-up';

/**
 * A node seen this recently still runs: two heartbeats of the cluster.
 */
export const LIVE_NODE_MS = 30_000;

/** Where the kv table keeps when the last backup was made, for doctor. */
export const LAST_BACKUP = Object.freeze({
  namespace: 'store',
  key: 'last-backup',
});

/** Where the kv table keeps how the last restore from the dashboard ended. */
export const LAST_RESTORE = Object.freeze({
  namespace: 'store',
  key: 'last-restore',
});
