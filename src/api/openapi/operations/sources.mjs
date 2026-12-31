import { z } from 'zod';

import { idParams } from '#api/validation.mjs';
import {
  checksQuery,
  fixBody,
  leaveBody,
  refreshBody,
} from '#git/ci/routes.mjs';
import { acceptance } from '#integrations/terms.mjs';
import {
  createSchema as remoteCreate,
  updateSchema as remoteUpdate,
} from '#services/file-remotes.mjs';
import { importSchema } from '#sources/git-import.mjs';
import {
  accountParams,
  branchesQuery,
  reposQuery,
} from '#sources/git-routes.mjs';
import {
  browseQuery,
  diffQuery,
  pinBody,
  remoteParams,
  writesQuery,
} from '#sources/routes.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ, ORCHESTRATOR } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const ADMINS_ONLY =
  "Admins only: it shows what the account's credential reaches, which Vespiary does not limit further.";

/** @type {Operation[]} */
const PROJECTS = [
  {
    method: 'GET',
    path: `${V1}/projects/:id/checks`,
    id: 'listProjectChecks',
    tag: 'Projects',
    summary: 'See how the checks of a project do',
    description:
      'One entry per check of the merge queue and per job of GitHub Actions, over the last 90 days and 24 commits of each branch. All runs of one commit on one branch count as one result, and only code that landed counts. `labels` holds `flaky`, `slow` and `breaks`; it is information and changes no result. A person also gets the tests that passed and failed on one commit in the last 90 days, with `flakedAt`, when that was last, and with `repair`, what Vespiary does about a flaky or slow test. `share` is null below 5 results. `unclear` counts commits with a run that ended without a result, and `stopped` the changes that a check failed before they landed. With `failed`, the ids of jobs, the answer is shorter and explains their failed checks: `checks` has only those with a label or a labelled test, without runs, and `failures` what failed in each job.',
    roles: READ,
    projects: 'scoped',
    params: idParams,
    query: checksQuery,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/ci/refresh`,
    id: 'refreshCI',
    tag: 'Projects',
    summary: 'Refresh default branch CI or a published job commit',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
    body: refreshBody,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/ci/leave`,
    id: 'leaveCISteps',
    tag: 'Projects',
    summary: 'Stop repairs and messages for red CI steps',
    description:
      'They stay quiet until they pass. Also the way out for a step whose job was renamed or removed.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: idParams,
    body: leaveBody,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/ci/fix`,
    id: 'fixCI',
    tag: 'Projects',
    summary: 'Queue a reviewed fix for a failing default branch commit',
    roles: ORCHESTRATOR,
    action: 'queue',
    params: idParams,
    body: fixBody,
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id/snapshot`,
    id: 'getProjectSnapshot',
    tag: 'Projects',
    summary: "Read a file project's last snapshot",
    description:
      'What the last pull from its remote brought in and what it left out, `null` before the first. Any other kind of project is a 400.',
    roles: READ,
    projects: 'scoped',
    params: remoteParams,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/pull`,
    id: 'pullProject',
    tag: 'Projects',
    summary: 'Pull a file project now',
    description:
      'Pulls a new snapshot from its remote on the node that answers, however recent the last one is, and returns it.',
    roles: ADMIN,
    person: 'may `steer` in the project',
    params: remoteParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${V1}/sources/git`,
    id: 'listGitSources',
    tag: 'Projects',
    summary: 'List the Git accounts projects can be imported from',
    description: `With \`lists\`, whether the account lists its repositories. \`jobTools\` belongs to a retired feature: jobs get no \`gh\` or \`glab\` login. ${ADMINS_ONLY}`,
    roles: ADMIN,
  },
  {
    method: 'GET',
    path: `${V1}/sources/git/:account/repos`,
    id: 'listGitSourceRepos',
    tag: 'Projects',
    summary: 'List the repositories a Git account reaches',
    description: `Filtered by \`search\`, every word in the path or description, and cached for ten minutes unless \`refresh=true\`. \`sort=recent\` puts the most recently changed first instead of ordering by path, and \`limit\` returns at most that many matches; \`matched\` says how many there are and \`total\` how many the account reaches. Continue with the last repository path as \`after\` and the returned \`generation\`. Replace earlier pages when \`restarted\` is true. ${ADMINS_ONLY}`,
    roles: ADMIN,
    params: accountParams,
    query: reposQuery,
  },
  {
    method: 'GET',
    path: `${V1}/sources/git/:account/branches`,
    id: 'listGitSourceBranches',
    tag: 'Projects',
    summary: "List a repository's branches",
    description:
      'With its default branch. `repo` is a repository of the listing; an SSH key or a generic host takes a URL, whose branches `git ls-remote` lists.',
    roles: ADMIN,
    params: accountParams,
    query: branchesQuery,
  },
  {
    method: 'POST',
    path: `${V1}/projects/import`,
    id: 'importProject',
    tag: 'Projects',
    summary: 'Import a project from a Git account',
    description:
      "Creates a git project from one of the account's repositories and maps it to the account, so its clones, fetches and pushes use the account's credential. `pushBranches` defaults to off unless a fresh check confirms write access. Leave out `tools`: jobs no longer get a `gh` or `glab` login, and it is still refused for an account that could not have given them one.",
    roles: ADMIN,
    body: importSchema,
    status: 201,
  },
];

/** @type {Operation[]} */
const REMOTES = [
  {
    method: 'GET',
    path: `${V1}/sources/remotes`,
    id: 'listFileRemotes',
    tag: 'File remotes',
    summary: 'List file remotes',
    description:
      'SFTP, SCP and Samba remotes, each with the projects using it. Never a key or password.',
    roles: READ,
    projects: 'scoped',
  },
  {
    method: 'GET',
    path: `${V1}/sources/remotes/:id`,
    id: 'getFileRemote',
    tag: 'File remotes',
    summary: 'Read a file remote',
    description: 'By id or name, with the projects using it.',
    roles: READ,
    projects: 'scoped',
    params: remoteParams,
  },
  {
    method: 'POST',
    path: `${V1}/sources/remotes`,
    id: 'addFileRemote',
    tag: 'File remotes',
    summary: 'Add a file remote',
    description:
      'A key or password goes in, never out. An SSH remote is unusable until an admin pins its host key.',
    roles: ADMIN,
    ownerOnly: true,
    body: z.union(
      remoteCreate.options.map(schema => schema.safeExtend(acceptance.shape))
    ),
    status: 201,
  },
  {
    method: 'PATCH',
    path: `${V1}/sources/remotes/:id`,
    id: 'updateFileRemote',
    tag: 'File remotes',
    summary: 'Change a file remote',
    description:
      'Its fields or its credential. A new host or port drops the pinned host key.',
    roles: ADMIN,
    params: remoteParams,
    body: remoteUpdate,
  },
  {
    method: 'DELETE',
    path: `${V1}/sources/remotes/:id`,
    id: 'deleteFileRemote',
    tag: 'File remotes',
    summary: 'Remove a file remote',
    description: 'One a project uses cannot be removed.',
    roles: ADMIN,
    params: remoteParams,
    status: 204,
  },
  {
    method: 'POST',
    path: `${V1}/sources/remotes/:id/scan`,
    id: 'scanFileRemoteKeys',
    tag: 'File remotes',
    summary: "List the SSH host keys a remote's server offers",
    description:
      "With the pinned one, so an admin can compare a fingerprint with the server's own before pinning it.",
    roles: ADMIN,
    params: remoteParams,
    body: 'none',
  },
  {
    method: 'POST',
    path: `${V1}/sources/remotes/:id/pin`,
    id: 'pinFileRemoteKey',
    tag: 'File remotes',
    summary: "Pin an SSH remote's host key",
    description:
      'By a fingerprint the scan showed. Pinning again, after the server changed its key, is audited.',
    roles: ADMIN,
    params: remoteParams,
    body: pinBody,
  },
  {
    method: 'POST',
    path: `${V1}/sources/remotes/:id/test`,
    id: 'testFileRemote',
    tag: 'File remotes',
    summary: 'Test a file remote',
    description:
      'Lists its root with the stored credential: `{ ok, entries, error }`, where `entries` is how many it found.',
    roles: ADMIN,
    params: remoteParams,
    body: 'none',
  },
  {
    method: 'GET',
    path: `${V1}/sources/remotes/:id/browse`,
    id: 'browseFileRemote',
    tag: 'File remotes',
    summary: 'List a folder of a file remote',
    description:
      "`path` is a folder under the remote's root, the root itself when left out.",
    roles: ADMIN,
    params: remoteParams,
    query: browseQuery,
  },
  {
    method: 'GET',
    path: `${V1}/sources/writes`,
    id: 'listSourceWrites',
    tag: 'File remotes',
    summary: 'List writes back to file remotes',
    description:
      'Newest first. Continue with the last write id as `before`. States include `pending` with its approval, `applying`, `applied`, `conflict` with the paths, `failed` with its error, and `denied`. A conflict or failure also raises a `source.write_conflict` or `source.write_failed` alert.',
    roles: READ,
    projects: 'scoped',
    query: writesQuery,
  },
  {
    method: 'GET',
    path: `${V1}/sources/writes/:id/files`,
    id: 'listSourceWriteFiles',
    tag: 'File remotes',
    summary: 'List the files of a write back',
    description:
      'Each file the write changes as `{ path, status, oldPath?, additions, deletions, binary }`, where `status` is `add`, `modify`, `delete` or `rename`: a delete and an add git pairs as a move are one `rename` from `oldPath`. With `skipped`, the paths it leaves out and why. A 409 when the write was proposed on another node, which keeps its commits.',
    roles: READ,
    projects: 'scoped',
    params: remoteParams,
  },
  {
    method: 'GET',
    path: `${V1}/sources/writes/:id/diff`,
    id: 'getSourceWriteDiff',
    tag: 'File remotes',
    summary: 'Read the diff of one file of a write back',
    description:
      '`path` must be one the write changes, exactly; any other is a 404. Returns `{ path, status, oldPath?, binary, truncated, patch }`: `patch` is the unified diff, empty for a binary file, cut at 512 KiB with `truncated`, and empty with `truncated` for a file too large to compare. Text Markdown files within the preview budget also return `markdown: { source, truncated }` for the resulting revision (or the base revision for a deletion).',
    roles: READ,
    projects: 'scoped',
    params: remoteParams,
    query: diffQuery,
  },
];

/** @type {Operation[]} */
export const SOURCE_OPERATIONS = [...PROJECTS, ...REMOTES];
