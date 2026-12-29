import { scrubText } from '#core/scrub.mjs';
import { refusal, runGit } from '#executor/git.mjs';

import { ASKPASS_PASSWORD_ENV, GITHUB_API } from './constants.mjs';
import { hostRequest } from './http.mjs';
import { parseRemote } from './remote.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import { Transport, FetchLike, HostResponse } from './types.d.ts' */

/**
 * GitLab's merge endpoint pins only the source and may synthesize a
 * different commit. Use receive-pack for the exact target lease there.
 * @param {GitOptions} options - Isolated repository
 * @param {{source:string,base:string,expected:string,head:string,method?:string,transport?:Transport|null}} target - Verified pair
 * @param {FetchLike} [request] - Host client
 * @returns {Promise<{ status: string; refused: boolean; confirmed: boolean; }>}
 * The transport outcome with any confirmed refusal or new tip.
 */
export async function swap(options, target, request = globalThis.fetch) {
  const { source, base, expected, head, transport, method } = target;
  const repo = parseRemote(source);
  const token = hostToken(transport, repo?.host);
  const ref = `refs/heads/${base}`;
  if (token && repo && /^[\w.-]+(?:\/[\w.-]+)+$/.test(repo.path)) {
    // Nothing is sent yet, so a failed lookup only rules out the API.
    const api = await canFastForward(request, {
      ...repo,
      base,
      method,
      token,
    }).catch(() => false);
    if (api) {
      const response = await hostRequest(
        request,
        `${GITHUB_API}/repos/${repo.path}/git/refs/heads/${base}`,
        { token, method: 'PATCH', body: { sha: head, force: false } }
      );

      return githubResult(response, head, token);
    }
  }
  const result = await runGit(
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

  const detail =
    result.code && /^!\t.*\t\[remote rejected\]/m.test(result.stdout)
      ? refusal(
          result.stdout,
          result.stderr,
          options.env[ASKPASS_PASSWORD_ENV] ?? token ?? undefined
        )
      : '';
  return {
    status: `git exit ${result.code ?? 'unavailable'}${detail ? `: ${detail}` : ''}`,
    refused:
      result.code === 1 &&
      result.stdout
        .split('\n')
        .some(line => line === `!\t${head}:${ref}\t[rejected] (stale info)`),
    confirmed:
      result.code === 0 &&
      result.stdout
        .split('\n')
        .some(line => line.startsWith(` \t${head}:${ref}\t`)),
  };
}
/** @param {HostResponse} response - GitHub ref update
 * @param {string} head - Candidate commit
 * @param {string} token - Credential to mask
 * @returns {{ status: string; refused: boolean; confirmed: boolean; }}
 * The observed HTTP outcome and whether it proves refusal or confirms the new tip.
 */
function githubResult(response, head, token) {
  const message = response.body?.message;
  const detail =
    response.status >= 400 && typeof message === 'string'
      ? scrubText(message, 500, token).replaceAll(/[\p{Cc}\p{Cf}]/gu, ' ')
      : '';
  return {
    status: `GitHub HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    refused:
      response.status === 422 &&
      response.body?.message === 'Update is not a fast forward',
    confirmed: response.status === 200 && response.body?.object?.sha === head,
  };
}

/** @param {Transport|null|undefined} transport - Scoped grant
 * @param {string|undefined} host - Exact remote host
 * @returns {string | null}
 * Null when the transport credential does not apply to this host.
 */
function hostToken(transport, host) {
  return transport?.kind === 'https' && transport.host === host
    ? transport.password
    : null;
}
/** A fast-forward pins the old tip only with a single parent and a host
 * policy that forbids both rewinds and deletion, including by admins.
 * Active branch rules omit bypass actors. Without classic protection we
 * cannot verify administrator enforcement, so keep the explicit Git lease.
 * @param {FetchLike} request - Host client
 * @param {{host:string,path:string,base:string,method?:string,token:string}} repo - Verified remote
 * @returns {Promise<boolean>}
 * False if any required branch-protection setting cannot be verified.
 */
async function canFastForward(request, { host, path, base, method, token }) {
  if (host !== 'github.com' || (method ?? 'squash') !== 'squash') {
    return false;
  }
  const { status, body } = await hostRequest(
    request,
    `${GITHUB_API}/repos/${path}/branches/${encodeURIComponent(base)}/protection`,
    { token }
  );

  return (
    status === 200 &&
    body?.allow_force_pushes?.enabled === false &&
    body?.allow_deletions?.enabled === false &&
    body?.enforce_admins?.enabled === true
  );
}
