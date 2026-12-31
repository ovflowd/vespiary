import {
  backupIdParams,
  backupListQuery,
  offerBody,
  restoreBody,
} from '#api/routes/backup.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const PASSKEY =
  "A dashboard session confirms it with a passkey; an owner's full-access token and the server's command may without.";

/** @type {Operation[]} */
export const BACKUP_OPERATIONS = [
  {
    method: 'GET',
    path: `${V1}/backup`,
    id: 'getBackup',
    tag: 'Status',
    summary: "Download a new backup of this node's store",
    description: `A consistent copy of the data as a SQLite database, also of a PostgreSQL store, made through the daemon's own connection, checked with \`PRAGMA quick_check\` and encrypted with the backup key, with its SHA-256 in \`x-vespiary-sha256\`. It is not kept on the server. ${PASSKEY} Audited as \`store.backup\`. One at a time (\`409\` while another is made). No other program may open a live \`vespiary.db\`.`,
    roles: ADMIN,
    produces: 'binary',
  },
  {
    method: 'GET',
    path: `${V1}/backups`,
    id: 'listBackups',
    tag: 'Status',
    summary: 'List the backups kept on the server',
    description:
      "Newest first: the ones made or uploaded here, and the copies a move, an undo or a restore kept. `current` is false for one made with another key than the node's. `next` goes into `cursor` until it is null. There is no scheduled backup and nothing removes old ones.",
    roles: ADMIN,
    query: backupListQuery,
  },
  {
    method: 'GET',
    path: `${V1}/backups/status`,
    id: 'getBackupStatus',
    tag: 'Status',
    summary: 'Read the last backup, the key and the last restore',
    description:
      '`key` names the backup key without its bytes, and is null before the first backup; `key.shownAt` is null until somebody read the key, to save it. `restore` says how the last restore asked for on the dashboard ended, and in `restore.report` what came back without its credential or switched off.',
    roles: ADMIN,
  },
  {
    method: 'POST',
    path: `${V1}/backups`,
    id: 'createBackup',
    tag: 'Status',
    summary: 'Make a backup now and keep it on the server',
    description:
      'Makes the backup key at the first one. One copy at a time (`409` while another is made). Audited as `store.backup.create`.',
    roles: ADMIN,
    body: 'none',
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/backups/:id/file`,
    id: 'downloadBackup',
    tag: 'Status',
    summary: 'Download a kept backup',
    description: `The encrypted file, with its SHA-256 in \`x-vespiary-sha256\`. ${PASSKEY} Audited as \`store.backup\`.`,
    roles: ADMIN,
    params: backupIdParams,
    produces: 'binary',
  },
  {
    method: 'POST',
    path: `${V1}/backups/upload`,
    id: 'uploadBackup',
    tag: 'Status',
    summary: 'Upload a backup, verified whole before it is kept',
    description:
      'The `application/octet-stream` body, up to 4 GiB. A file that was changed, cut short or added to, or that is not an encrypted backup, is refused (`400`). Needs a passkey confirmation. One at a time (`409`). Audited as `store.backup.upload`.',
    roles: ADMIN,
    sessionOnly: true,
    noToken: true,
    headers: [
      {
        name: 'x-vespiary-backup-key',
        description:
          "The key the file was made with, where it is not this node's.",
      },
    ],
    body: 'binary',
    status: 201,
  },
  {
    method: 'POST',
    path: `${V1}/backups/key/show`,
    id: 'showBackupKey',
    tag: 'Status',
    summary: 'Read the backup key, to save it',
    description: `Without the key a backup is lost. ${PASSKEY} Audited as \`store.backup-key.show\`.`,
    roles: ADMIN,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/backups/key/change`,
    id: 'changeBackupKey',
    tag: 'Status',
    summary: 'Make a new backup key',
    description:
      "Backups made until now open only with the old key. A dashboard session confirms it with a passkey, the server's command may without, and no token may. Audited as `store.backup-key.change`.",
    roles: ADMIN,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/backups/:id/restore/credentials`,
    id: 'offerBackupCredentials',
    tag: 'Status',
    summary: 'Which credentials of an upload a restore could keep',
    description:
      'For the session that uploaded the file, on an installation with no job, no stored credential and nobody else: `{ "ask": true, "list", "credentials": [{ "what", "name", "to" }], "people": ["…"] }`, `to` holding every address the credential can be sent to and `people` naming the backup’s other people, who come back without any role, right or passkey. Else `{ "ask": false }`. Restore with `keepCredentials` set to `list` to keep them; they stay off until turned on. Needs a passkey confirmation.',
    roles: ADMIN,
    sessionOnly: true,
    noToken: true,
    params: backupIdParams,
    body: offerBody,
  },
  {
    method: 'POST',
    path: `${V1}/backups/:id/restore`,
    id: 'restoreBackup',
    tag: 'Status',
    summary: 'Restart Vespiary and restore a kept backup',
    description:
      'Verifies the whole file, then stops the daemon to start again, which puts the backup in place of the database before it opens it; a restore that fails leaves the database as it was. It waits at most 5 minutes for that start. It ends all sign-ins and tokens, holds jobs, review loops, requests and merge queues, keeps projects, stored credentials, MCP servers, node file rules, owners’ passkeys and the settings that run, reach or approve something as they are, and switches off what only the backup has. With `keepCredentials` it keeps the listed credentials of the backup on an empty installation, checked again as it is applied. Refused while a job runs or another node uses the database, or where the disk has too little free space (`409`). Needs a passkey confirmation. Audited as `store.restore.request`.',
    roles: ADMIN,
    sessionOnly: true,
    noToken: true,
    params: backupIdParams,
    body: restoreBody,
    status: 202,
  },
];
