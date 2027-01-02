import { z } from 'zod';

import { invalid } from '#core/errors.mjs';

export const hostKind = z.enum(['github', 'gitlab', 'gitea']);
export const authKind = z.enum([
  'classic',
  'fine-grained',
  'app',
  'pat',
  'device',
  'oauth',
]);
export const capability = z.enum([
  'code',
  'issues',
  'projects',
  'pulls',
  'ci',
  'webhooks',
  'profile',
  'packages',
]);
export const level = z.enum(['read', 'write']);
export const selection = z.partialRecord(capability, level);

/**
 * description and affected features, followed by equivalent GitHub,
 * GitLab, and Gitea permissions. GitHub entries are [classic/OAuth,
 * fine-grained/App]; the other hosts use [read, write].
 */
export const catalogue = {
  code: {
    label: 'Code',
    read: 'Browse repository files and fetch branches.',
    write: 'Push branches and update repository files.',
    github: ['repo', ['contents']],
    gitlab: ['read_api read_repository', 'read_api write_repository'],
    gitea: ['read:repository', 'write:repository'],
  },
  issues: {
    label: 'Issues',
    read: 'Read issues, labels and milestones.',
    write: 'Create and update issues, labels and milestones.',
    github: ['repo', ['issues']],
    gitlab: ['read_api', 'api'],
    gitea: ['read:issue', 'write:issue'],
  },
  projects: {
    label: 'Projects and boards',
    read: 'Read projects, issue boards or milestones.',
    write: 'Update projects, issue boards or milestones.',
    github: ['project', ['organization_projects']],
    gitlab: ['read_api', 'api'],
    gitea: ['read:issue', 'write:issue'],
  },
  pulls: {
    label: 'Pull requests',
    read: 'Read pull or merge requests and reviews.',
    write: 'Open, review, update and merge requests.',
    github: ['repo', ['pull_requests']],
    gitlab: ['read_api', 'api'],
    gitea: ['read:repository read:issue', 'write:repository write:issue'],
  },
  ci: {
    label: 'CI',
    read: 'Read checks, workflow runs and pipelines.',
    write:
      'Cancel queued and running workflows for replaced Vespiary commits on GitHub.',
    github: ['repo', ['actions', 'checks', 'statuses', 'administration']],
    gitlab: ['read_api', null],
    gitea: ['read:repository', null],
  },
  webhooks: {
    label: 'Webhooks',
    read: 'List repository webhooks.',
    write: 'Manage repository webhooks.',
    github: ['admin:repo_hook', ['repository_hooks']],
    gitlab: ['read_api', 'api'],
    gitea: ['read:repository', 'write:repository'],
  },
  profile: {
    label: 'Profile',
    read: 'Identify the account and list its organizations.',
    write: null,
    github: ['read:org', ['members']],
    gitlab: ['read_api', null],
    gitea: ['read:user read:organization', null],
  },
  packages: {
    label: 'Packages',
    read: 'Read package metadata.',
    write: null,
    github: ['read:packages', []],
    gitlab: ['read_api', null],
    gitea: ['read:package', null],
  },
};

/** @import { HostKind, AuthKind, Capability, Level, Selection } from './types.d.ts' */

export const authMethods = /** @type {const} */ ({
  github: ['fine-grained', 'classic', 'device', 'app'],
  gitlab: ['pat', 'device'],
  gitea: ['pat', 'oauth'],
});

/**
 * Resolve the permission names for one operation.
 * @param {HostKind} kind - Provider
 * @param {AuthKind} auth - Credential type
 * @param {Capability} group - Operation group
 * @param {Level} access - Requested access
 * @returns {string[]} Provider permissions
 */
export const permissions = (kind, auth, group, access) => {
  const entry = catalogue[group];
  if (!entry[access]) {
    return [];
  }
  if (kind === 'github') {
    const [scope, keys] = entry.github;
    if (auth === 'classic' || auth === 'device') {
      if (group === 'projects') {
        return [access === 'read' ? 'read:project' : 'project'];
      }
      if (group === 'webhooks') {
        return [access === 'read' ? 'read:repo_hook' : 'admin:repo_hook'];
      }
      return [/** @type {string} */ (scope)];
    }
    if (group === 'ci' && access === 'write') {
      return [
        'actions=write',
        'contents=read',
        'checks=read',
        'statuses=read',
        'administration=read',
      ];
    }
    return /** @type {string[]} */ (keys).map(key => `${key}=${access}`);
  }
  return (entry[kind][access === 'read' ? 0 : 1] ?? '')
    .split(' ')
    .filter(Boolean);
};

/**
 * Remove redundant scopes and ensure enough access to verify identity.
 * @param {HostKind} kind - Provider
 * @param {Set<string>} combined - Scope set
 */
const simplifyScopes = (kind, combined) => {
  if (kind === 'gitlab' && !combined.has('api') && !combined.has('read_api')) {
    combined.add('read_user');
  }
  if (combined.has('api')) {
    combined.delete('read_api');
    combined.delete('read_repository');
    combined.delete('write_repository');
  }
  if (combined.has('write_repository')) {
    combined.delete('read_repository');
  }
  for (const name of combined) {
    if (
      name.startsWith('read:') &&
      combined.has(name.replace('read:', 'write:'))
    ) {
      combined.delete(name);
    }
  }
};

/**
 * Validate a selection and reduce it to one set of provider permissions.
 * @param {HostKind} kind - Provider
 * @param {AuthKind} auth - Credential type
 * @param {Selection} selected - Requested access
 * @returns {string[]} Provider permissions
 */
export const requestedPermissions = (kind, auth, selected) => {
  if (!(/** @type {readonly string[]} */ (authMethods[kind]).includes(auth))) {
    throw invalid('This host does not support the selected sign-in method');
  }
  const combined = new Set();
  if (kind === 'gitea') {
    combined.add('read:user');
  }
  for (const group of capability.options) {
    const access = selected[group];
    if (!access) {
      continue;
    }
    const required = permissions(kind, auth, group, access);
    if (!required.length) {
      throw invalid(`Unsupported permission: ${group} ${access}`);
    }
    for (const name of required) {
      combined.add(name);
    }
  }
  if (kind === 'github' && combined.has('contents=write')) {
    combined.delete('contents=read');
  }
  simplifyScopes(kind, combined);
  if (
    kind === 'github' &&
    (auth === 'classic' || auth === 'device') &&
    selected.code !== 'write'
  ) {
    // The repo scope includes write access, so the interface must surface it explicitly.
    if (combined.has('repo')) {
      throw invalid(
        'GitHub classic and OAuth repository access requires Code write access. Use a fine-grained token for read-only repository access.'
      );
    }
  }
  return [...combined];
};

export { unionSelection } from '#web/lib/git-selection.mjs';

/**
 * Validate the compatibility scope field accepted by the legacy device CLI.
 * @param {'github'|'gitlab'} kind - OAuth provider
 * @param {string} scope - Explicit scopes
 * @returns {string} Validated, de-duplicated scope string
 */
export const validateDeviceScopes = (kind, scope) => {
  const identity =
    kind === 'github'
      ? ['read:user']
      : ['read_user', 'write_repository', 'openid', 'profile'];
  const permitted = new Set([
    ...identity,
    ...capability.options.flatMap(group => [
      ...permissions(kind, 'device', group, 'read'),
      ...permissions(kind, 'device', group, 'write'),
    ]),
  ]);
  const values = [...new Set(scope.split(/[\s,]+/).filter(Boolean))];
  if (!values.length || values.some(value => !permitted.has(value))) {
    throw invalid('Use scopes listed in the git host permission catalogue');
  }
  return values.join(' ');
};
