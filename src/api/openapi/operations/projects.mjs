import { checkAnswerBody, checkChoiceBody } from '#api/routes/check-steps.mjs';
import { orchestratorBody } from '#api/routes/orchestrator-approval.mjs';
import { listQuery } from '#api/routes/projects.mjs';
import { idParams } from '#api/validation.mjs';
import {
  createSchema as projectCreate,
  updateSchema as projectUpdate,
} from '#services/projects.mjs';

import { V1 } from '../constants.mjs';
import { ADMIN, READ } from '../roles.mjs';

/** @import { Operation } from '../types.d.ts' */

const restoreCi =
  'To restore an inactive legacy CI value for re-export, send `legacyCi` and omit `providerOverrides.ci`.';

/** @type {Operation[]} */
export const PROJECTS = [
  {
    method: 'GET',
    path: `${V1}/projects`,
    id: 'listProjects',
    tag: 'Projects',
    summary: 'List projects',
    description:
      'Admins can include legacy CI values in provider overrides with `includeLegacyCi=true` when exporting settings.',
    query: listQuery,
    roles: READ,
    projects: 'scoped',
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id`,
    id: 'getProject',
    tag: 'Projects',
    summary: 'Read a project',
    description:
      "By id or name. A commit's page on the Git host is at `commitRoot` followed by its hash; `commitRoot` is null for a project without one. The address assumes that the host has web pages; a plain SSH server has none. `installCommand` installs its packages, or is null if the clone on this node has no `package.json`.",
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'POST',
    path: `${V1}/projects`,
    id: 'createProject',
    tag: 'Projects',
    summary: 'Add a project',
    description: `For a Git URL, set \`autoPush\` to true to check the host account or daemon credentials, or to an account id to check that account. An explicit \`pushBranches\` takes precedence. On a standalone node, a \`path\` project's folder must exist. After resolving symlinks, a local folder that overlaps Vespiary's data or config folder is refused. The response includes a \`warning\` naming any other projects whose folders overlap. A file project names its \`remote\` and a folder under the remote's root as \`source\`. Also a dashboard person who manages every project, who may add only a Git project on another host that no project is on, with \`autoPush: true\` at most and nothing that runs a command or weakens a check. ${restoreCi}`,
    roles: ADMIN,
    person: 'may `manage` in every project, for a hosted Git URL',
    body: projectCreate,
    status: 201,
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id/members`,
    id: 'listProjectMembers',
    tag: 'Projects',
    summary: 'List who is in which group in a project',
    description:
      'Names only, with the groups each has there, and the `groups` the caller may give.',
    roles: ADMIN,
    person: 'may `manage` in the project',
    params: idParams,
  },
  {
    method: 'PATCH',
    path: `${V1}/projects/:id`,
    id: 'updateProject',
    tag: 'Projects',
    summary: 'Change a project',
    description: `Pass the project's \`version\` as \`expectedVersion\` to reject a stale edit with 409. A file project's \`sync\` is replaced whole, and it has no \`defaultBranch\`. Also a dashboard person who manages the project, who may set only what runs no command and weakens no protection; \`labels\` and review accounts only if they manage every project. ${restoreCi}`,
    roles: ADMIN,
    person:
      "may `manage` in the project, for the fields that are not an owner's",
    params: idParams,
    headers: [
      {
        name: 'If-Match',
        description:
          'The current project revision. A stale revision returns 409 and the current project.',
      },
    ],
    body: projectUpdate,
  },
  {
    method: 'PUT',
    path: `${V1}/projects/:id/orchestrator-approval`,
    id: 'setOrchestratorApproval',
    tag: 'Projects',
    summary: 'Allow the orchestrator to approve a project’s landings',
    description:
      "`on: true` lets reviewed work land without a person once GitHub's required checks pass, `false` stops that, and `null` follows `landing.orchestratorApproves`. A project answer shows both in `orchestratorApproval`. Turning it on takes a passkey on the dashboard, of an owner or of somebody who manages the project. A token of theirs may only turn it off.",
    roles: ADMIN,
    person:
      'may `manage` in the project; turning it on takes a passkey session',
    params: idParams,
    body: orchestratorBody,
  },
  {
    method: 'GET',
    path: `${V1}/projects/:id/check-steps`,
    id: 'getCheckSteps',
    tag: 'Projects',
    summary: 'See what a project checks and what it can leave out',
    description:
      'One entry per check of the merge queue with when it runs (`run`), whether it may be left out also when no person looks (`alone`), on how many landings it did not run before (`skipped`) and how often it failed although left out (`wrong`). `mode` is `everything` if no check is ever left out, `chosen` says whether somebody stored a list of steps, `queue` and `reviewer` what leaving out needs, `stopped` that two wrong choices made the queue run everything again, and `record` how many earlier choices held. `suggested` holds the questions nobody answered yet: a check that in `held` changes would have been left out and passed, and takes about `minutes`. `wrongs` lists the newest 20 failures of left-out checks: `check`, `at`, the `commit` of the change and its work as `entry` while that exists, `landed` (false if caught before landing), then `red`, the commit it failed on, and `repair` (`running`, `landed` or `person`) where Vespiary repairs it.',
    roles: READ,
    projects: 'scoped',
    params: idParams,
  },
  {
    method: 'PUT',
    path: `${V1}/projects/:id/check-steps`,
    id: 'setCheckSteps',
    tag: 'Projects',
    summary: 'Change what a project can leave out',
    description:
      "`mode: everything` runs every check and keeps what was chosen for each one. `mode: needed` leaves out what a change does not need: where nothing was chosen yet, every check becomes `when-it-matters`. `runs` sets single checks by their `id`. `alone` sets `skipAlone` of single checks by their `id`: whether one may also be left out of work that lands without a person, which only a check with another `run` than `always` can. Neither `mode` nor `runs` turns it on for the first time, and a check that ran `always` loses it when it gets another `run`. It changes `providerOverrides.checkSteps`, never which checks there are. It takes an owner's passkey on the dashboard. A change that newly lets a check be left out of work that lands without a person, or changes a step that may be, is refused to tokens and the CLI on the server. Plans that two wrong choices stopped are tried again only after an owner changes the list on the dashboard. A change starts the checks and the approval of waiting work over. Answers as the `GET`.",
    roles: ADMIN,
    person: 'may `manage` in the project; only an owner may change it',
    params: idParams,
    body: checkChoiceBody,
  },
  {
    method: 'POST',
    path: `${V1}/projects/:id/check-steps/answer`,
    id: 'answerCheckQuestion',
    tag: 'Projects',
    summary: 'Answer whether a check may be left out',
    description:
      'Answers one of the `suggested` questions of `GET /projects/:id/check-steps`, named by its `check`. `leaveOut: true` sets the check to `when-it-matters`, which asks for the passkey; `false` keeps it running and the question does not come back. Only a person answers: tokens and the socket are refused.',
    roles: ADMIN,
    sessionOnly: true,
    params: idParams,
    body: checkAnswerBody,
  },
  {
    method: 'DELETE',
    path: `${V1}/projects/:id`,
    id: 'deleteProject',
    tag: 'Projects',
    summary: 'Remove a project by ID',
    description: 'Also a dashboard person who owns the project.',
    roles: ADMIN,
    person: 'may `own` the project',
    params: idParams,
    status: 204,
  },
];
