import { jobFileSource } from '#cluster/job-files.mjs';
import { DEFAULT_TAIL_BYTES } from '#core/constants.mjs';
import { every } from '#core/schedule.mjs';
import { FINISHED_STATES } from '#services/constants.mjs';

import { authOf } from './auth/caller.mjs';
import { accessHolds } from './auth/scope/stream-access.mjs';
import { FOLLOW_POLL_MS, LIVE_TAIL_BYTES } from './constants.mjs';
import { liveCall, openSse } from './sse.mjs';

/** @import {FastifyRequest,FastifyReply} from 'fastify' */
/** @import {JobFileKind} from '#cluster/types.d.ts' */
/** @import {RouteContext} from './types.d.ts' */

const FINISHED = new Set(/** @type {readonly string[]} */ (FINISHED_STATES));

/**
 * Streams a job file as SSE `chunk` events (initial tail, then appended
 * complete lines) until the job is finished and fully read, then sends `end`.
 * A satellite's job is read over its tunnel. It ends early once the caller's
 * session, token or permissions change (`accessHolds`).
 *
 * @param {RouteContext} ctx - The route context
 * @param
 * {{ request: FastifyRequest, reply: FastifyReply, jobId: string, kind: JobFileKind, paged:boolean,tail: number }}
 * target - The request and reply, the job, which file and how many lines to
 * start with
 * @returns {Promise<void>}
 */
export const follow = async (
  ctx,
  { request, reply, jobId, kind, paged, tail }
) => {
  const { jobs } = ctx.services;
  const source = await jobFileSource(ctx, jobId, kind);
  const initial = await source.tail(
    tail,
    true,
    paged ? Number.MAX_SAFE_INTEGER : undefined,
    // Only so much may wait for a page there.
    liveCall.getStore() ? LIVE_TAIL_BYTES : undefined
  );
  const holds = await accessHolds(ctx.services, authOf(request));
  const stream = openSse(request, reply, {
    streams: ctx.streams,
    // The first frame is a whole tail, and JSON escapes make it longer.
    maxBytes: 4 * DEFAULT_TAIL_BYTES,
  });

  if (initial.text || initial.olderUnavailable) {
    stream.send({
      event: 'chunk',
      data: {
        text: initial.text,
        next: initial.next,
        olderUnavailable: initial.olderUnavailable,
      },
    });
  }

  let offset = initial.size ?? 0;

  /**
   * Sends appended lines, or ends the stream once the job finished and
   * nothing is left to read.
   *
   * @returns {Promise<void>}
   */
  const poll = async () => {
    const holding = await holds();

    if (!holding) {
      stream.close();
    }

    if (!stream.ready()) {
      return;
    }

    const job = await jobs.get(jobId);
    const finished = FINISHED.has(job.state);
    const chunk = await source.from(offset, finished);

    offset = chunk.offset ?? offset;

    if (chunk.text) {
      stream.send({ event: 'chunk', data: { text: chunk.text } });

      return;
    }

    if (finished) {
      stream.send({ event: 'end', data: { state: job.state } });
      stream.close();
    }
  };

  const timer = every(FOLLOW_POLL_MS, poll, error => {
    request.log.warn({ err: error, jobId }, 'follow failed');
    stream.close();
  });

  stream.onClose(() => clearInterval(timer));
};
