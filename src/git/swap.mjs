import { conflict } from '#core/errors.mjs';
import { runCommand } from '#core/process.mjs';

import { hostRequest } from './http.mjs';
import { parseRemote } from './remote.mjs';

/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Transport,FetchLike} from './types.d.ts' */

/**
 * GitLab's merge endpoint pins only the source and may synthesize a
 * different commit. Use receive-pack for the exact target lease there.
 * @param {GitOptions} options - Isolated repository
 * @param {{source:string,base:string,expected:string,head:string,method?:string,transport?:Transport|null}} target - Verified pair
 * @param {FetchLike} [request] - Host client
 */
export async function swap(options, target, request = globalThis.fetch) {
  const { source, base, expected, head, transport, method } = target;
  const repo = parseRemote(source);
  const token = hostToken(transport, repo?.host);
  const ref = `refs/heads/${base}`;
  if (token && repo && /^[\w.-]+(?:\/[\w.-]+)+$/.test(repo.path)) {
    const api = await canFastForward(request, { ...repo, base, method, token });
    if (api) {
      const response = await hostRequest(
        request,
        `https://api.github.com/repos/${repo.path}/git/refs/heads/${base}`,
        { token, method: 'PATCH', body: { sha: head, force: false } }
      );
      return githubResult(response, head);
    }
    if (repo.host === 'gitlab.com') {
      const branch = await hostRequest(
        request,
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(repo.path)}/repository/branches/${encodeURIComponent(base)}`,
        { token }
      );
      if (branch.status !== 200 || branch.body?.commit?.id !== expected) {
        throw conflict('GitLab base changed or unavailable');
      }
    }
  }
  const result = await runCommand(
    'git',
    [
      'push',
      '--porcelain',
      '--no-follow-tags',
      `--force-with-lease=${ref}:${expected}`,
      '--',
      source,
      `${head}:${ref}`,
    ],
    options
  );
  return {
    status: `git exit ${result.code ?? 'unavailable'}`,
    refused:
      result.code === 1 &&
      result.stdout
        .split('\n')
        .some(line => line === `!\t${head}:${ref}\t[rejected] (stale info)`),
    confirmed: result.code === 0,
  };
}
/** @param {import('./http.mjs').HostResponse} response - GitHub ref update
 * @param {string} head - Candidate commit */
function githubResult(response, head) {
  return {
    status: `GitHub HTTP ${response.status}`,
    refused:
      response.status === 422 &&
      response.body?.message === 'Update is not a fast forward',
    confirmed: response.status === 200 && response.body?.object?.sha === head,
  };
}

/** @param {Transport|null|undefined} transport - Scoped grant
 * @param {string|undefined} host - Exact remote host */
function hostToken(transport, host) {
  return transport?.kind === 'https' && transport.host === host
    ? transport.password
    : null;
}
/** A fast-forward pins the old tip only with a single parent and a host
 * policy that forbids both rewinds and deletion, including by admins.
 * @param {FetchLike} request - Host client
 * @param {{host:string,path:string,base:string,method?:string,token:string}} repo - Verified remote */
async function canFastForward(request, { host, path, base, method, token }) {
  if (host !== 'github.com' || (method ?? 'squash') !== 'squash') {
    return false;
  }
  const { status, body } = await hostRequest(
    request,
    `https://api.github.com/repos/${path}/branches/${encodeURIComponent(base)}/protection`,
    { token }
  );
  return (
    status === 200 &&
    body?.allow_force_pushes?.enabled === false &&
    body?.allow_deletions?.enabled === false &&
    body?.enforce_admins?.enabled === true
  );
}
