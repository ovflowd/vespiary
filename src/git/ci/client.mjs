/** @import { HostDeps } from '../types.d.ts' */

import { stripVTControlCharacters } from 'node:util';

import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { scrubError, scrubText } from '#core/scrub.mjs';
import { collapseWhitespace, cutStart, parseJsonOrNull } from '#core/text.mjs';

import { GITHUB_API, HOST_TIMEOUT_MS } from '../constants.mjs';
import { httpsToken } from '../credentials.mjs';
import { refusal } from '../github-rate-limit.mjs';
import { resolveProject } from '../grant.mjs';
import { apiBase } from '../hosts.mjs';
import { HostHttpError } from '../http.mjs';

/** @import { Context, Failure } from './types.d.ts' */
/** @import { Project } from '#services/types.d.ts' */
const comparison = z.object({
  files: z.array(
    z.object({ filename: z.string(), patch: z.string().optional() })
  ),
});

export const accessHint =
  'CI needs Actions: read. Grant Actions, Checks and Contents read access to the project’s GitHub account, then refresh CI.';
/** Waiting for a usable account or permission. */
export class MissingAccess extends Error {
  /** @param {string} [message] - GitHub's own words */
  constructor(message = 'no account that can read this repository') {
    super(message);
  }
}
/** Shared account cooldown. */
export class Limited extends Error {
  /** @param {number} until - Earliest next request */
  constructor(until) {
    super('GitHub rate limit');
    this.until = until;
  }
}

/** Say why a read failed, for the project page and the log.
 * @param {unknown} error - Failed read
 * @returns {string} Scrubbed reason */
export function reasonOf(error) {
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return 'GitHub sent an unexpected answer';
  }
  return error instanceof Error && error.name === 'TimeoutError'
    ? 'GitHub did not answer in time'
    : scrubError(error, 300);
}

/** @type {Map<string,{tag:string,data:unknown}>} */
const cache = new Map();

/** @typedef {Pick<Response,'status'|'headers'>&Partial<ReturnType<typeof refusal>>} Answer A status with what its body said */

/** @param {Answer} response - GitHub API
 * @param {number} now - Wall time
 * @param {boolean} limited - Message indicates throttling
 * @returns {number}
 * A retry timestamp in epoch milliseconds, or zero when there is no cooldown.
 */
function cooldown(response, now, limited) {
  const h = response.headers;
  const retry = h.get('retry-after');
  const empty = h.get('x-ratelimit-remaining') === '0';
  if (!retry && !empty && response.status !== 429) {
    return limited ? now + MINUTE_MS : 0;
  }
  const after =
    retry && !Number.isFinite(Number(retry))
      ? Date.parse(retry)
      : now + Number(retry) * 1000;

  return Math.max(
    now + 1000,
    after || 0,
    empty ? Number(h.get('x-ratelimit-reset')) * 1000 || now + MINUTE_MS : 0,
    !empty && !retry ? now + MINUTE_MS : 0
  );
}

/** Refuse oversized diagnostics before parsing or scrubbing.
 * @param {Response} response - Host response
 * @param {number} limit - Byte limit
 * @returns {Promise<string>}
 * Text from a response within the configured byte limit.
 */
const bounded = async (response, limit) => {
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) {
        throw new Error('CI response too large');
      }
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString();
};

/** Download only the signed artifact, without the API bearer.
 * @param {Context} ctx - Daemon
 * @param {Response} response - GitHub redirect
 * @returns {Promise<Response>}
 * The artifact response after validating any download redirect.
 */
const download = async (ctx, response) => {
  if (response.status !== 302) {
    return response;
  }
  const url = new URL(response.headers.get('location') ?? '');
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !/\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(
      url.hostname
    )
  ) {
    throw new Error('Unexpected artifact host');
  }
  const res = await ctx.host.fetch(url.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error('Expired log');
  }
  return res;
};

/** Scrub the entire diagnostic before selecting lines in the failed step.
 * @param {string} raw - Plain job log
 * @param {Failure} failure - Step boundaries
 * @param {string} token - Daemon credential
 * @returns {string} A bounded excerpt from the relevant failed step.
 */
export function excerpt(raw, failure, token) {
  const text = scrubText(stripVTControlCharacters(raw), Infinity, token);
  const step = failure.steps[0];
  const lines = text.split('\n').filter(line => {
    if (!step?.start || !step.end) {
      return true;
    }
    const time = Date.parse(line.split(' ', 1)[0]);

    return time >= step.start && time < step.end + 1000;
  });

  return cutStart(lines.join('\n'), 4000);
}

/** @param {Context} ctx - Daemon
 * @param {string} id - Git account */
export async function checkLimit(ctx, id) {
  const until = await ctx.services.kv.get('ci.limit', id);
  if (until > ctx.host.now()) {
    throw new Limited(until);
  }
}

/** Apply the same account cooldown to credential and repository requests.
 * @param {Context} ctx - Daemon
 * @param {string} id - Git account
 * @param {Answer} response - GitHub API
 * @param {Error|null} failure - Original failure or null for a usable result */
export async function checkResponse(ctx, id, response, failure) {
  const until = cooldown(
    response,
    ctx.host.now(),
    Boolean(response.rateLimitMessage)
  );
  if (until) {
    await ctx.services.kv.set('ci.limit', id, until);
  }
  if (!failure) {
    return;
  }
  if (until) {
    throw new Limited(until);
  }
  // GitHub also returns 404 for resources that have not appeared yet.
  if (response.status === 401 || response.denied) {
    throw new MissingAccess(failure.message);
  }
  throw failure;
}

/** @param {string} value - Text of the host
 * @param {string} token - Daemon credential
 * @returns {string} A sanitized display value of at most 200 characters.
 */
const cleanText = (value, token) =>
  scrubText(collapseWhitespace(stripVTControlCharacters(value)), 200, token);

/** Keep GitHub's own words: without them nobody can tell an outage from a
 * request it will never accept.
 * @param {Response} response - Refused request
 * @param {string} token - Daemon credential
 * @returns {Promise<{answer:Answer,error:Error}>} Classification and reason */
const refused = async (response, token) => {
  const { status, headers } = response;
  const text = await bounded(response, 16 * 1024).catch(() => '');
  const body = parseJsonOrNull(text);
  const page = text.trimStart().startsWith('<') ? '' : text;
  const said = cleanText(
    typeof body?.message === 'string' ? body.message : page,
    token
  );

  return {
    answer: { status, headers, ...(status === 403 && refusal(body)) },
    error: new Error([`HTTP ${status}`, said].filter(Boolean).join(': ')),
  };
};

/** @param {Context} ctx - Daemon
 * @param {Project} project - Saved GitHub remote
 * @returns {Promise<{ id: string; path: string; token: string; expiresAt: number | null; minted: boolean; workflows?: boolean; refreshDetail?: string; apiHost: HostDeps; checkCurrent?: () => Promise<void>; }>}
 * Credentials scoped to the selected account and repository path.
 */
async function credential(ctx, project) {
  const { account, repo } = await resolveProject(ctx.services, project);
  if (
    !account ||
    account.method === 'ssh' ||
    !repo ||
    repo.host !== 'github.com' ||
    account.host !== 'github.com' ||
    account.hostType !== 'github' ||
    apiBase(account) !== GITHUB_API ||
    !/^[-\w]+\/[\w.-]+$/.test(repo.path) ||
    /\/\.{1,2}$/.test(repo.path)
  ) {
    throw new MissingAccess();
  }
  await checkLimit(ctx, account.id);
  const auth = await httpsToken(ctx, account, {
    repo: repo.path,
    permissions: { actions: 'read', checks: 'read', contents: 'read' },
  }).catch(async error => {
    if (error instanceof HostHttpError) {
      await checkResponse(ctx, account.id, error.response, error);
    }
    throw error;
  });

  return { ...auth, id: account.id, path: repo.path };
}

/** @param {Context} ctx - Daemon
 * @param {Project} project - GitHub project
 * @returns {Promise<{ path: string; clean: (value: string) => string; get<T>(suffix: string, schema: z.ZodType<T>): Promise<T>; log(failure: Failure): Promise<string>; diff(from: string, to: string): Promise<string>; }>}
 * An authenticated client scoped to this repository.
 */
export async function connect(ctx, project) {
  const { id, path, token, checkCurrent } = await credential(ctx, project);
  /** @param {string} suffix - Relative API endpoint
   * @param {string} [tag] - Conditional read
   * @returns {Promise<Response>}
   * An accepted API response with its original body.
   */
  async function request(suffix, tag) {
    await checkLimit(ctx, id);
    await checkCurrent?.();
    const res = await ctx.host.fetch(`${GITHUB_API}/repos/${path}${suffix}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(HOST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        ...(tag ? { 'if-none-match': tag } : {}),
      },
    });
    const accepted =
      res.status === 200 ||
      res.status === 304 ||
      (res.status === 302 && suffix.endsWith('/logs'));
    if (accepted) {
      await checkResponse(ctx, id, res, null);
      return res;
    }
    const { answer, error } = await refused(res, token);
    await checkResponse(ctx, id, answer, error);
    return res;
  }
  return readers(ctx, { id, path, token, request });
}

/** Cache only parsed, allowlisted fields. No log or diff enters the cache.
 * @param {Context} ctx - Daemon
 * @param {{id:string,path:string,token:string,request:(suffix:string,tag?:string)=>Promise<Response>}} client - Repository
 * @returns {{ path: string; clean: (value: string) => string; get<T>(suffix: string, schema: z.ZodType<T>): Promise<T>; log(failure: Failure): Promise<string>; diff(from: string, to: string): Promise<string>; }}
 * Read operations scoped to the account and repository.
 */
function readers(ctx, { id, path, token, request }) {
  return {
    path,
    /**
     * @param {string} value - Display name
     * @returns {string} A display value safe to include in CI summaries.
     */
    clean: value => cleanText(value, token),
    /** @template T
     * @param {string} suffix - List endpoint
     * @param {z.ZodType<T>} schema - Allowed fields
     * @returns {Promise<T>}
     * Cached or newly fetched data in the caller's parsed result type.
     */
    async get(suffix, schema) {
      const key = JSON.stringify([id, path, suffix]);
      const old = cache.get(key);
      const res = await request(suffix, old?.tag);
      if (res.status === 304 && old) {
        return /** @type {T} */ (old.data);
      }
      const text = await bounded(res, 8 * 1024 * 1024);
      const data = schema.parse(JSON.parse(text));
      const tag = res.headers.get('etag');
      if (tag && tag.length <= 256) {
        if (cache.size >= 128) {
          cache.delete(cache.keys().next().value ?? '');
        }
        cache.set(key, { tag, data });
      } else {
        cache.delete(key);
      }
      return data;
    },
    /**
     * @param {Failure} failure - First failing job
     * @returns {Promise<string>} A masked excerpt of the selected check failure.
     */
    async log(failure) {
      const res = await request(`/actions/jobs/${failure.id}/logs`);
      const body = await download(ctx, res);
      const raw = await bounded(body, 256 * 1024);

      return excerpt(raw, failure, token);
    },
    /** @param {string} from - Last green
     * @param {string} to - Failed commit
     * @returns {Promise<string>}
     * A bounded patch with controls and secrets removed.
     */
    async diff(from, to) {
      const res = await request(`/compare/${from}...${to}?per_page=1`);
      const text = await bounded(res, 8 * 1024 * 1024);
      const { files } = comparison.parse(JSON.parse(text));
      const patch = files
        .map(f => [f.filename, f.patch ?? '(no patch)'].join('\n'))
        .join('\n');

      return scrubText(stripVTControlCharacters(patch), 12000, token);
    },
  };
}
