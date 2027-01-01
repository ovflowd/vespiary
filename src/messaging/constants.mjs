import { DAY_MS, HOUR_MS, MINUTE_MS } from '#core/constants.mjs';

/** How often the hub's background loops run. */
export const DEFAULT_INTERVALS = Object.freeze({
  outboxMs: 2000,
  repliesMs: 5000,
  briefMs: 30_000,
  batchMs: 5000,
  superviseMs: 15_000,
  pruneMs: 6 * HOUR_MS,
});

export const OUTBOX_NAMESPACE = 'messaging-outbox';
export const REQUEST_MESSAGE_NAMESPACE = 'messaging-request-message';
export const APPROVAL_MESSAGES_NAMESPACE = 'messaging-approval-messages';
/** What each approval's chat message said, until the approval ends. */
export const APPROVAL_SHOWN_NAMESPACE = 'messaging-approval-shown';
export const DM_CONTEXT_NAMESPACE = 'messaging-dm-last';
export const BRIEF_NAMESPACE = 'messaging-brief';
/** Per person, the usage-limit pause they were last told about. */
export const USAGE_LIMIT_REPLY_NAMESPACE = 'messaging-usage-limit-reply';

/** Prefix of the kv namespace each channel's adapter gets for itself. */
export const CHANNEL_KV_PREFIX = 'messaging:';

/**
 * Which chat message started a request (replies thread under it): kept this
 * long after it was written.
 */
export const MESSAGE_MAP_TTL_MS = 30 * DAY_MS;
export const OUTBOX_TTL_MS = DAY_MS;
export const OUTBOX_RETRY_MS = MINUTE_MS;
export const DELIVERY_RETRY_MS = MINUTE_MS;
export const PLATFORM_STOP_MS = 8000;
/**
 * Time for a submitted HTTP message to return its receipt during shutdown, and
 * for a Telegram bot's server to answer when the channel connects.
 */
export const SUBMISSION_TIMEOUT_MS = 10_000;
/**
 * A channel in error is restarted after 30 s, then twice as long each time, up
 * to 15 min.
 */
export const RESTART_BASE_MS = 30_000;
export const RESTART_MAX_MS = 15 * MINUTE_MS;
export const RESTART_MAX_DOUBLINGS = 5;

/**
 * Why a channel is in its status, for programs (`detail` says it for people):
 * `logged_out` when a linked session ended, by the platform or an admin, and
 * has to be paired again; `pairing` while a pairing window is open, so a QR
 * or phone code is shown or on its way; `credentials` when the platform
 * refused the channel's token, or one is missing, which only a new token
 * fixes.
 */
export const STATUS_REASONS = /** @type {const} */ ([
  'logged_out',
  'pairing',
  'credentials',
]);

export const TEST_TEXT =
  'This group works: mention me here to ask something, or send /status. What I send on my own goes by private message.';

/**
 * An owner's chat message is the owner talking in the session: it jumps the
 * request queue.
 */
export const OWNER_PRIORITY = 100;
/**
 * How long the last private message we sent someone is shown as context for
 * their answer.
 */
export const DM_CONTEXT_MS = 2 * DAY_MS;
export const DM_CONTEXT_STORED_CHARS = 600;
export const LINK_ATTEMPTS_PER_HOUR = 5;
export const REQUEST_TEXT_LIMIT = 50_000;

/**
 * Replies older than this are not sent any more (a channel that was down for
 * days would otherwise flood).
 */
export const REPLY_MAX_AGE_MS = 2 * DAY_MS;
export const REPLY_BATCH = 1000;

/**
 * A brief missed by more than this (daemon down at the time) is skipped for the
 * day instead of sent late.
 */
export const BRIEF_LATE_LIMIT_MS = 2 * HOUR_MS;

/** The orchestrator states the brief warns about, as it words them. */
export const BRIEF_ORCHESTRATOR_WARNINGS = Object.freeze({
  stale: 'stale',
  failed: 'failed',
  needs_login: 'waiting on a sign-in',
  needs_setup: 'waiting on first-run setup',
});

export const PROGRESS_LEVELS = Object.freeze({
  attention: 0,
  quiet: 0,
  normal: 1,
  verbose: 2,
});

/** Presets that send routine notices, which `attention` leaves out. */
export const ROUTINE_PRESETS = Object.freeze(
  /** @type {const} */ (['quiet', 'normal', 'verbose'])
);

/**
 * Alert levels map onto progress levels: errors even when quiet, warnings at
 * normal, info only when verbose.
 */
export const ALERT_LEVELS = Object.freeze({
  error: 0,
  critical: 0,
  warn: 1,
  warning: 1,
  info: 2,
});

export const UNANSWERED_CHECK_MS = MINUTE_MS;
export const CHAT_WAIT_MS = 30 * MINUTE_MS;
export const REQUEST_WAIT_MS = HOUR_MS;
export const UNANSWERED_GAP_MS = 15 * MINUTE_MS;
export const UNANSWERED_SHOWN = 6;
export const ANNOUNCED_KEPT = 500;
/** How much of an approval its chat message quotes. */
export const APPROVAL_BRIEF_CHARS = 200;
export const APPROVAL_KIND_CHARS = 40;

/** Bus events the progress reporter listens to. */
export const PROGRESS_EVENT_PATTERNS = Object.freeze([
  'job.*',
  'queue.*',
  'orchestrator.*',
  'node.*',
  'approval.*',
  'request.posted',
  'request.escalated',
  'request.reopened',
  'alert',
]);

/**
 * Orchestrator chatter is rate limited; approvals, alerts and Vespiary's own
 * notices are not. Progress batches have a budget of their own, so a busy hour
 * of job updates never holds back a question.
 */
export const LIMITED_KINDS = new Set([
  'info',
  'reply',
  'question',
  'blocked',
  'progress',
  'request',
]);

export const THUMBS_UP = '\u{1F44D}';
export const THUMBS_DOWN = '\u{1F44E}';
/**
 * "Received": deliberately not a thumbs up, which would read as an approval.
 */
export const RECEIVED = '\u{1F4E8}';

export const CHAT_LIST_LIMIT = 10;
export const RECENT_JOBS_SCANNED = 1000;
export const MIN_JOB_ID_CHARS = 4;

export const TELEGRAM_API_ROOT = 'https://api.telegram.org';
export const VOICE_OPENAI_BASE = 'https://api.openai.com/v1';
export const VOICE_OPENAI_TIMEOUT_MS = 2 * MINUTE_MS;
export const VOICE_WHISPER_TIMEOUT_MS = 5 * MINUTE_MS;
/** About 45 minutes of speech; the request limit bounds it anyway. */
export const MAX_TRANSCRIPT = 40_000;
/**
 * Formats whisper.cpp reads by itself; anything else (Opus voice notes) is
 * converted with ffmpeg first.
 */
export const WHISPER_NATIVE_FORMATS = new Set(['.wav', '.mp3', '.flac']);

export const CHANNEL_UPDATE_RETRIES = 3;

/** How long a platform file download may take. */
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const KIB = 1024;
export const MIB = KIB * KIB;

export const MAX_ORIGINAL_NAME = 80;
export const NAME_RANDOM_BYTES = 6;

export const BRIEF_BOARD_LINES = 8;
export const BRIEF_BOARD_CHARS = 800;
export const BRIEF_ALERT_CHARS = 100;
export const BRIEF_JOBS_SCANNED = 1000;

export const RECENTLY_FINISHED = 5;

export const MAX_COMMAND_ARGS = 8;

/**
 * An issue base deep enough to name its repository:
 * https://host/ORG/REPO/issues/.
 */
export const REPO_BASE_DEPTH = 5;

export const TITLE_CHARS = 80;
export const DETAIL_CHARS = 160;
export const PROGRESS_CHARS = 200;

export const ALERT_CHARS = 2000;
export const REQUEST_TITLE_CHARS = 70;

export const SUMMARY_QUOTED = 160;

export const QUOTE_CHARS = 500;
export const DM_CONTEXT_CHARS = 400;

export const PLATFORM_IDS_REMEMBERED = 500;

/** The Bot API serves files up to 20 MB; getFile refuses bigger ones. */
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export const DISCORD_MISSING_ACCESS = 50001;
export const DISCORD_MEMBER_PAGE = 1000;
export const DISCORD_MEMBER_PAGES = 10;

export const DISCORD_CANNOT_DM = 50007;
export const DISCORD_CONTENT_LIMIT = 2000;

export const SLACK_PAGE_LIMIT = 10;
export const SLACK_PAGE_SIZE = 200;
/**
 * users.info calls in flight at once while listing members (Bolt's client
 * retries 429s by itself).
 */
export const SLACK_LOOKUPS_AT_ONCE = 8;

export const SLACK_THREADS_KEPT = 500;

export const WHATSAPP_WRAPPERS_UNWRAPPED = 4;

export const WHATSAPP_BACKOFF_MAX_DOUBLINGS = 6;
export const WHATSAPP_QR_WAIT_MAX_MS = 15_000;

export const WHATSAPP_INBOUND_REMEMBERED = 300;

/** Saved attachments are readable by the daemon's user only. */
export const ATTACHMENT_FILE_MODE = 0o600;

/** At most this many people are mentioned on one notification. */
export const MAX_MENTIONED = 32;

/** The dashboard's own chat channel, which no setting lists. */
export const WEB_CHANNEL_ID = 'web';

/** An upload no message took within this long is deleted. */
export const WEB_UPLOAD_PENDING_MS = HOUR_MS;

/** Per node: since when the database does not know a file, by its name. */
export const UNKNOWN_UPLOADS_NAMESPACE = 'web-chat.unknown-uploads';

/** The alert about files that have to go and that a node cannot delete. */
export const STUCK_FILES = 'web-chat.stuck_files';

/** Uploads one person may hold before sending them. */
export const WEB_PENDING_UPLOADS = 50;

/** Messages one person may send from the dashboard per hour. */
export const WEB_MESSAGES_PER_HOUR = 120;

/** An answer that takes longer is late, and the chat says why. */
export const WEB_DELAY_MS = MINUTE_MS;

/** Files one message may carry. */
export const WEB_MESSAGE_FILES = 10;

/** The longest message the dashboard sends. */
export const WEB_MESSAGE_CHARS = 8000;

/** What chat says of one matter; the dashboard has the rest. */
export const MESSAGE_CHARS = 400;

/** What the note on a cut and the link behind it take. A text that is longer by
 * less stays whole, since the cut one would not be shorter. */
export const CUT_ROOM = 100;

/** Notes of the orchestrator that reach one person at once within an hour. */
export const NOTES_PER_HOUR = 3;

/** Per person, when the orchestrator's last notes went out at once. */
export const NOTES_NAMESPACE = 'messaging-notes';

/** Bounds mention notification fan-out before deduplicating recipients. */
export const MENTION_NOTICE_SCAN_LIMIT = 20;

/** A stored person ID preceded by a boundary that can start a mention. */
export const STABLE_MENTION_PATTERN = /(?:^|[\s(])@(pe_[a-z\d]+)\b/g;

/** The longest name of a person a message shows. */
export const NAME_CHARS = 60;
