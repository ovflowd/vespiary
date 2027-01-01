/** @import { HostDeps } from '../types.d.ts' */

import { stripVTControlCharacters } from 'node:util';

import { z } from 'zod';

import { MINUTE_MS } from '#core/constants.mjs';
import { maskPrivateKeys, scrubError, scrubText } from '#core/scrub.mjs';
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

/** How much of a log is held at once. Real ones of failed tests have 500 KB. */
const LOG_MAX = 4 * 1024 * 1024;

/** Read a log up to the end of its failed step, and hold only the newest part.
 * `HOST_TIMEOUT_MS` ends one that never stops.
 * @param {Response} response - Plain job log
 * @param {Failure['steps'][number]|undefined} step - Its failed step
 * @returns {Promise<string>} The step or its end, with what came before. The end
 * of the log if the step has no times */
async function readLog({ body }, step) {
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  let begun = false;
  for await (const chunk of body ?? []) {
    chunks.push(chunk);
    size += chunk.length;
    while (size - chunks[0].length >= LOG_MAX) {
      size -= Number(chunks.shift()?.length);
    }
    if (step?.end) {
      const last = lastOf(step.end);
      // The first line of a chunk can be half of one.
      const lines = Buffer.from(chunk).toString('latin1').split('\n').slice(1);
      const times = lines.map(timeOf).filter(Number.isFinite);
      begun ||= times.some(time => time < last);
      if (begun && Number(times.at(-1)) >= last) {
        break;
      }
    }
  }
  return Buffer.concat(chunks).subarray(-LOG_MAX).toString();
}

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

/** What a job gets of a log, and how much of that goes to the first error. */
const EXCERPT_MAX = 4000;
/** Room for error lines that a header before them would hide. */
const MARKS_MAX = 1000;
const ERROR_MAX = EXCERPT_MAX / 2;
/** Scrubbed with a part but not shown, as a cut can split a credential. */
const MARGIN = 16000;
/** How GitHub marks an error in a log. */
const ERROR_MARK = '##[error]';

/** GitHub writes the time first, but not in further lines of one message.
 * @param {string} line - Line of a log
 * @returns {number} Its time, or NaN */
const timeOf = line =>
  Date.parse(/^\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(line)?.[0] ?? '');

/** GitHub gives whole seconds.
 * @param {number} end - End of a step
 * @returns {number} Before when it wrote its last line */
const lastOf = end => end + 1000;

/** The failed step alone, before anything is masked: the scrubber hides all
 * that follows a header, and checking out the repository prints one.
 * @param {string} raw - Plain job log
 * @param {Failure} failure - Step boundaries
 * @param {string} token - Daemon credential
 * @returns {string} A bounded, scrubbed excerpt: around its first error, and
 * its end */
export function excerpt(raw, { steps: [step] }, token) {
  const lines = maskPrivateKeys(stripVTControlCharacters(raw)).split('\n');
  const { start, end } = step ?? {};
  let inside = false;
  const own = lines.filter(line => {
    const time = timeOf(line);
    if (start && end && Number.isFinite(time)) {
      inside = time >= start && time < lastOf(end);
    }
    return inside;
  });
  const text = (own.length ? own : lines).join('\n');
  const shown = aroundError(text, token);
  if (shown.includes(ERROR_MARK) || !text.includes(ERROR_MARK)) {
    return shown;
  }
  // An ordinary word such as "basic" can look like a header, which hides all
  // that follows. Only lines with the mark, each masked whole before any cut.
  const marks = text
    .split('\n')
    .filter(line => line.includes(ERROR_MARK))
    .map(line => scrubText(line, Infinity, token))
    .join('\n')
    .slice(0, MARKS_MAX);
  return `${marks}\n${cutStart(shown, EXCERPT_MAX - marks.length - 1)}`;
}

/** @param {string} text - Log of the failed step, without private keys
 * @param {string} token - Daemon credential
 * @returns {string} Its scrubbed part around the first error, and its end */
function aroundError(text, token) {
  const at = text.indexOf(ERROR_MARK);
  if (at === -1 || at >= text.length - ERROR_MAX) {
    return endOf(text, EXCERPT_MAX, token);
  }
  // Mostly what follows the mark, where the message is.
  const before = ERROR_MAX / 4;
  const part = cutOut(text, at - before - MARGIN, at + ERROR_MAX + MARGIN);
  const mark = part.indexOf(ERROR_MARK);
  const from = Math.max(0, mark - before);
  const first = shownOf(part, from, mark - before + ERROR_MAX, token);
  if (!first.includes(ERROR_MARK)) {
    return endOf(text, EXCERPT_MAX, token);
  }
  const rest = EXCERPT_MAX - first.length - 1;
  return `${first}\n${endOf(text, rest, token)}`;
}

/** Whole lines, or whole words of one long line: half a credential looks like
 * none.
 * @param {string} text - Log of a step
 * @param {number} from - Where to start
 * @param {number} to - Where to end
 * @returns {string} Less than that, unless it is one word */
const cutOut = (text, from, to) => {
  let part = text.slice(Math.max(0, from), to);
  const gap = part.includes('\n') ? '\n' : ' ';
  if (to < text.length && part.includes(gap)) {
    part = part.slice(0, part.lastIndexOf(gap));
  }
  return from > 0 ? part.slice(part.indexOf(gap) + 1) : part;
};

/** Masking makes a text shorter, so what is around the shown part is measured
 * after it was masked too. Else that part would move into view.
 * @param {string} part - Shown text with its margins
 * @param {number} from - Where the shown text starts
 * @param {number} to - Where it ends
 * @param {string} token - Daemon credential
 * @returns {string} The scrubbed text between them */
const shownOf = (part, from, to, token) => {
  const clean = scrubText(part, Infinity, token);
  const head = scrubText(part.slice(0, from), Infinity, token);
  const tail = scrubText(part.slice(to), Infinity, token);
  return clean.slice(head.length, Math.max(0, clean.length - tail.length));
};

/** @param {string} text - Log of a step
 * @param {number} limit - Longest result
 * @param {string} token - Daemon credential
 * @returns {string} Its scrubbed end */
const endOf = (text, limit, token) => {
  const part = cutOut(text, text.length - limit - MARGIN, text.length);
  const from = text.length > limit + MARGIN ? part.length - limit : 0;
  return cutStart(shownOf(part, from, part.length, token), limit);
};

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
 * @returns {Promise<{ path: string; clean: (value: string) => string; get<T>(suffix: string, schema: z.ZodType<T>, once?: boolean): Promise<T>; log(failure: Failure): Promise<string>; diff(from: string, to: string): Promise<string>; }>}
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
 * @returns {{ path: string; clean: (value: string) => string; get<T>(suffix: string, schema: z.ZodType<T>, once?: boolean): Promise<T>; log(failure: Failure): Promise<string>; diff(from: string, to: string): Promise<string>; }}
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
     * @param {boolean} [once] - Nobody asks again, so the answer is not kept
     * and pushes out none that is asked for all the time
     * @returns {Promise<T>}
     * Cached or newly fetched data in the caller's parsed result type.
     */
    async get(suffix, schema, once = false) {
      const key = JSON.stringify([id, path, suffix]);
      const old = cache.get(key);
      const res = await request(suffix, old?.tag);
      if (res.status === 304 && old) {
        return /** @type {T} */ (old.data);
      }
      const text = await bounded(res, 8 * 1024 * 1024);
      const data = schema.parse(JSON.parse(text));
      const tag = res.headers.get('etag');
      if (!once && tag && tag.length <= 256) {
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
      const raw = await readLog(body, failure.steps[0]);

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
