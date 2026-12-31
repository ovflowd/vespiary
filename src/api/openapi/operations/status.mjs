import {
  auditStreamQuery,
  listQuery as auditQuery,
} from '#api/routes/audit.mjs';
import { boardBody } from '#api/routes/board.mjs';
import { dismissBody, recentQuery, streamQuery } from '#api/routes/events.mjs';
import { logsQuery } from '#api/routes/logs.mjs';
import { usageQuery } from '#api/routes/usage.mjs';
import { idParams } from '#api/validation.mjs';
import { checkBody, enrollBody } from '#messaging/push/sender.mjs';
import { memoryInput } from '#services/memories.mjs';
import {
  notificationChange,
  notificationQuery,
} from '#services/notifications.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, ORCHESTRATOR, READ, READ_OR_OWN_JOB } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

/** The usage query does not depend on the clock's reading for its shape. */
const DOCS_CLOCK = {
  /**
   * Any time will do.
   *
   * @returns {number} The epoch
   */
  now: () => 0,
};

/** @type {Operation[]} */
export const STATUS_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/notifications/push`,
    id: 'listPushDevices',
    tag: 'Status',
    summary: 'List your browsers and the public Web Push key',
    roles: READ,
    sessionOnly: true,
  },
  {
    method: 'POST',
    path: `${V1}/notifications/push`,
    id: 'enrollPushDevice',
    tag: 'Status',
    summary:
      'Turn on notifications for this browser with a recent passkey confirmation',
    roles: READ,
    sessionOnly: true,
    body: enrollBody,
  },
  {
    method: 'POST',
    path: `${V1}/notifications/push/check`,
    id: 'checkPushDevice',
    tag: 'Status',
    summary:
      'Check whether this subscription is yours and link it to this session',
    roles: READ,
    sessionOnly: true,
    body: checkBody,
  },
  {
    method: 'POST',
    path: `${V1}/notifications/push/:id/test`,
    id: 'testPushDevice',
    tag: 'Status',
    summary: 'Send a test notification to your browser',
    roles: READ,
    sessionOnly: true,
    params: idParams,
    body: 'none',
  },
  {
    method: 'DELETE',
    path: `${V1}/notifications/push/:id`,
    id: 'removePushDevice',
    tag: 'Status',
    summary: 'Stop notifications for your browser',
    roles: READ,
    sessionOnly: true,
    params: idParams,
  },
  {
    method: 'GET',
    path: `${V1}/capacity`,
    id: 'getCapacity',
    tag: 'Status',
    summary: 'Show node memory pools and admission decisions',
    description:
      'Returns the node pool snapshot with byte counts, PSI, slots, admission reason and project-scoped job segments, plus counts of learned and stale profiles. Each node includes its job limit and scoped jobs; where that limit is zero, `limitReason` is `paused` (set to zero on purpose) or `runners` (runners take every slot), else null, as it is on a node that runs no agents. Missing or stale pool readings are null.',
    roles: READ,
    projects: 'scoped',
  },
  {
    method: 'POST',
    path: `${V1}/capacity/reset`,
    id: 'resetCapacityHistory',
    tag: 'Status',
    summary: 'Reset learned peak memory estimates',
    body: 'none',
    roles: ADMIN,
    person: 'may `operate` in every project',
  },
  {
    method: 'POST',
    path: `${V1}/memories`,
    id: 'memoryCommand',
    tag: 'Status',
    summary: 'Search, export, import or manage memories',
    description:
      'Use action list with search, tags, scope or jobId. Scopes are shared (Shared), project (Projects) and person (Mine). For project scope, list covers all accessible projects unless projectId is supplied. Creating a project memory requires projectId. People can request facets for counts and tags. Owners can use retrieve with projectId and a task in body to preview job context and its conservative token count. For Markdown, preview then import files with name and text into one scope for review. Export with format markdown for heading sections. Writes require ownership or admin access. Agents and orchestrators suggest memories, which a person approves or rejects. Approve needs the revision that list shows, so it covers the text that was read. A note that nearly repeats an earlier one in its place lists it under repeats. Merge needs the id and revision of the note and, in into, those of the earlier one. It appends the text of the note to the earlier one and archives the note. For bulk approve, reject, merge or delete, send targets with id and revision for each note. Bulk merge also requires into from repeats for each pending suggestion. A failed check rolls back the whole batch. A job can leave out projectId for its own project. Use history with an id for the texts edits replaced (newest first, at most 20), and restore with that id and a version to put one back. Restore without a version makes an archived memory active again. Both need write access.',
    roles: READ_OR_OWN_JOB,
    projects: 'scoped',
    body: memoryInput,
  },
  {
    method: 'GET',
    path: `${V1}/notifications`,
    id: 'listNotifications',
    tag: 'Status',
    summary: 'List personal notifications and action counts',
    description:
      'Admins receive `requestedBy` and, when available, `requesterPersonId` for pending approvals. Owners who can acknowledge terms receive all pending integrations in `reviews` on every page. Terms notices stay unread until a current receipt is recorded.',
    roles: READ,
    projects: 'scoped',
    query: notificationQuery,
  },
  {
    method: 'POST',
    path: `${V1}/notifications`,
    id: 'changeNotifications',
    tag: 'Status',
    summary: 'Manage personal notifications and test delivery',
    description:
      'Use readSelected with up to 1000 visible keys and a read boolean to mark them read or undo that change. Required reviews are excluded.',
    roles: READ,
    projects: 'scoped',
    body: notificationChange,
    query: notificationQuery,
  },
  {
    method: 'GET',
    path: `${V1}/status`,
    id: 'getStatus',
    tag: 'Status',
    summary: 'Show the instance at a glance',
    description:
      "This node (with the leader's lease epoch), the leader, the `main` orchestrator and each orchestrator's state, the queues and today's usage. `held.total` counts visible queued jobs on hold and `held.reasons` gives counts by reason, and `held.until` when the first usage limit holding them resets, if it is known. `held.waiting` names the jobs that wait for one node, as in `GET /queue`. The orchestrator's `usageWindows` are those of the account it last ran with. `store.version` is the version of SQLite or of the PostgreSQL server, and `store.backupAt` when the last backup was made (`null` when none was). `store.files`, on Linux with a SQLite store, names the database files the daemon holds without SQLite's lock (`unlocked`) or has open though they were deleted (`deleted`); it is `null` where the daemon cannot tell. `store.searchIndex` is `false` for a PostgreSQL store without the extension `pg_trgm`, or without the right to use it, where searches of jobs and logs read all text. `eventLoop` has the median, 99th percentile and longest delay of the daemon's event loop over the last 10 seconds (`p50`, `p99` and `max`, in ms), or `null` before the first reading. A person limited to some projects is not told why an orchestrator failed or stopped (`error`, `reason`). `chat.enabled` says whether the dashboard chat is on (it runs on the leader), and `chat.files` whether the caller's person may attach files to it.",
    roles: READ,
    projects: 'scoped',
  },
  {
    method: 'GET',
    path: `${V1}/board`,
    id: 'getBoard',
    tag: 'Status',
    summary: "Read the status board and each orchestrator's section",
    description:
      "The whole board, and in `sections` each orchestrator's own part of it with when it last wrote it, `main` first. `sections` is empty when the board was written whole.",
    roles: READ,
    projects: 'whole',
  },
  {
    method: 'PUT',
    path: `${V1}/board`,
    id: 'setBoard',
    tag: 'Status',
    summary: "Replace the board's text",
    description:
      "An orchestrator's token writes its own orchestrator's section of the board.",
    roles: ORCHESTRATOR,
    body: boardBody,
  },
  {
    method: 'GET',
    path: `${V1}/usage`,
    id: 'getUsage',
    tag: 'Status',
    summary: 'Report tokens and cost',
    description:
      'Grouped usage with totals. Group by fix for first attempts and passes by project and model, including fallback spend and time. Input excludes cache and output excludes reasoning. Add input, output and reasoning for total tokens. `costUsd` sums reported charges, while `estimatedCostUsd` estimates subscription usage separately when every model has a known price. `since` and `until` take ms, an ISO date or a duration like `24h`; the default is the last 30 days. A report that takes long to compute is answered from memory for up to 30 seconds, and once more up to 5 minutes old while it is computed again; `asOf` is when its numbers were read, in ms.',
    roles: READ,
    projects: 'scoped',
    query: usageQuery(DOCS_CLOCK),
  },
  {
    method: 'GET',
    path: `${V1}/usage/limits`,
    id: 'getUsageLimits',
    tag: 'Status',
    summary: 'List the usage windows last seen',
    description:
      'The 5-hour and weekly windows last seen per account, and per provider for runs without an account.',
    roles: READ,
  },
  {
    method: 'GET',
    path: `${V1}/audit`,
    id: 'listAudit',
    tag: 'Status',
    summary: 'Read the audit log',
    description:
      'Admin changes, most recently published first. `actorPersonId` identifies the person behind the actor label when recorded. Set area=integrations to read installation history, which survives audit cleanup. `tokenId` is the API token it was done with. Search actor, action, target or token id. An action counts by its code and by the words the dashboard has for it. Dates are inclusive UTC days. Pass next as before until next is null.',
    roles: ADMIN,
    person: 'may `manage` in every project',
    query: auditQuery,
  },
  {
    method: 'GET',
    path: `${V1}/audit/stream`,
    id: 'streamAudit',
    tag: 'Status',
    summary: 'Follow the audit log',
    description:
      'Sends matching audit entries as audit events in commit order. Pass the newest matching ID as after to follow a page, or omit it to replay all matches. If the cursor has expired, replay starts at the oldest retained match. Filters follow the audit list, including inclusive UTC dates.',
    roles: ADMIN,
    person: 'may `manage` in every project',
    query: auditStreamQuery,
    produces: 'sse',
    headers: [
      {
        name: 'Last-Event-ID',
        description:
          'Last received audit ID. Takes precedence over after on reconnect.',
      },
    ],
  },
  {
    method: 'GET',
    path: `${V1}/logs`,
    id: 'listLogs',
    tag: 'Status',
    summary: 'Read the log',
    description:
      'Events and, for an admin or a person who manages every project, the audit log as one list, newest first, each with its `category` and `level` (`debug`, `info`, `notice`, `warning`, `error`, `critical`). `minLevel` keeps that level and above; `categories` takes a comma-separated list; `subject` is `kind:id`; `project` and `node` take an id or a name; `q` matches the type, actor or data; `since` and `until` take ms, an ISO date or a duration like `24h`. 50 entries by default, at most 200; pass opaque `next` as `before` with the same filters even on empty pages until null. At the scoped scan limit, `exhausted: false` and `scanned` report the number of rows examined alongside the continuation. Audit actors include `personId` when recorded. Logs and recent events share a limit of 20 requests per second per principal. Cursors expire after 15 minutes or a daemon restart. A person limited to some projects reads only the events about them, and never the audit log.',
    roles: READ,
    projects: 'scoped',
    query: logsQuery(DOCS_CLOCK),
  },
  {
    method: 'GET',
    path: `${V1}/backup`,
    id: 'getBackup',
    tag: 'Status',
    summary: "Download a backup of this node's store",
    description:
      "A consistent copy of the data as a SQLite file, also of a PostgreSQL store, made through the daemon's own connection and checked with `PRAGMA quick_check`, with its SHA-256 in `x-vespiary-sha256`. Audited as `store.backup`. One at a time (`409` while another is made). No other program may open a live `vespiary.db`. The text of private chats is in the copy encrypted with the master key; docs/security.md lists under Private chats what stays plain, which includes old chats in a copy made before they were encrypted.",
    roles: ADMIN,
    produces: 'binary',
  },
  {
    method: 'GET',
    path: `${V1}/events`,
    id: 'streamEvents',
    tag: 'Events',
    summary: 'Follow the events',
    description:
      'Server-sent events: replays the stored events after `since` (or `Last-Event-ID`), then streams new ones. `types` takes exact types or prefixes such as `job.` and `approval.`. Events carry ids, never secrets. A dashboard session also gets `data.changed`, which is not stored and has no id: something in the area it names changed, so an open page reads that again. The stream of a person limited to some projects ends once their permissions change, and the browser reconnects under the new ones.',
    roles: READ,
    projects: 'scoped',
    query: streamQuery,
    headers: [
      {
        name: 'Last-Event-ID',
        description:
          'The id of the last event a reconnecting client saw, which browsers send on their own; `since` wins when both are there.',
      },
    ],
    produces: 'sse',
  },
  {
    method: 'POST',
    path: `${V1}/alerts/dismiss`,
    id: 'dismissAlerts',
    tag: 'Events',
    summary: 'Dismiss alerts for everyone',
    description:
      'Closes the alerts with these event ids and the earlier repeats of each. A later repeat opens a new alert. Only alerts the caller may read are dismissed.',
    roles: ADMIN,
    person:
      'may `operate` in the project of each alert, and in every project for one of none',
    body: dismissBody,
  },
  {
    method: 'GET',
    path: `${V1}/live`,
    id: 'openLiveSocket',
    tag: 'Events',
    summary: "Open the dashboard's live socket",
    description:
      "The dashboard's own, and it changes without notice: scripts follow `GET /events` and the other streams instead. A WebSocket upgrade of this path carries the live streams of one browser tab. It needs an `Origin` from `dashboard.origins`, though it is a GET. A plain request only answers whether the page may open it.",
    roles: READ,
    sessionOnly: true,
    status: 204,
  },
  {
    method: 'GET',
    path: `${V1}/events/recent`,
    id: 'listRecentEvents',
    tag: 'Events',
    summary: 'List the newest events',
    description:
      'Newest first, in the shape the stream sends. `types` takes exact types or prefixes such as `job.`. `alerts=open` lists only alerts that still hold, `alerts=history` notices and alerts that are over. An alert is `stale` once it is old, and `resolved` with its `resolution` once it is over. Pass opaque `next` as `before` with the same filters even on empty pages until `next` is null. At the scoped scan limit, `exhausted: false` and `scanned` report the number of rows examined alongside the continuation. Logs and recent events share a limit of 20 requests per second per principal. Cursors expire after 15 minutes or a daemon restart. 20 by default, at most 100.',
    roles: READ,
    projects: 'scoped',
    query: recentQuery,
  },
];
