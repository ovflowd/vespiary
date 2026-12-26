import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { readTextFile } from '#core/fs.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { GITHUB_WEB } from '../constants.mjs';
import { MAX_EVENT_BYTES, MAX_EVENTS_PER_TICK } from './constants.mjs';

/** @import { GithubScope, HookEvent, SlotJob } from './types.d.ts' */

const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** The fields of a hook file. Everything in it comes from the job. */
const eventSchema = z.looseObject({
  phase: z.enum(['started', 'completed']),
  at: z.number().int().min(0),
});

/**
 * Each optional field, bounded: one that is off is dropped, not trusted.
 *
 * @type {Record<string, z.ZodType>}
 */
const FIELDS = {
  repo: z.string().regex(REPO),
  workflow: z
    .string()
    .max(200)
    .transform(value => value.replaceAll(/[^\w .()/:-]/g, '').slice(0, 120)),
  runId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  jobId: z.string().regex(/^[\w-]{1,100}$/),
  attempt: z.coerce.number().int().positive().max(1000),
};

/**
 * A parsed hook event as a satellite reports it to the primary. The job
 * wrote it and a node relays it, so the primary checks the same bounds again.
 */
export const hookEventSchema = z.strictObject({
  phase: z.enum(['started', 'completed']),
  at: z.number().int().min(0),
  repo: z.string().regex(REPO).nullable(),
  workflow: z
    .string()
    .max(120)
    .regex(/^[\w .()/:-]*$/)
    .nullable(),
  runId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  jobId: z
    .string()
    .regex(/^[\w-]{1,100}$/)
    .nullable(),
  attempt: z.number().int().positive().max(1000).nullable(),
});

/**
 * One optional field of a hook file, or null when it is missing or off.
 *
 * @param {Record<string, unknown>} value - The parsed file
 * @param {string} name - The field
 * @returns {any} The value, or null
 */
const field = (value, name) => {
  const schema = FIELDS[name];
  const parsed = schema ? schema.safeParse(value[name]) : null;

  return parsed?.success && parsed.data !== '' ? parsed.data : null;
};

/**
 * Where a slot's job hooks drop their files: one per event, written by the
 * slot user, read and deleted by the daemon.
 *
 * @param {string} root - The runners root
 * @param {number} slot - The slot
 * @returns {string} The directory
 */
export const eventsDir = (root, slot) =>
  join(root, 'ci', 'events', String(slot));

/**
 * Reads and deletes a slot's hook files, oldest first. Invalid ones are
 * dropped: the job wrote them. It never throws.
 *
 * @param {string} root - The runners root
 * @param {number} slot - The slot
 * @returns {Promise<HookEvent[]>} The events
 */
export const takeEvents = async (root, slot) => {
  const dir = eventsDir(root, slot);
  let entries;

  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  // Folders stay for root's cleanup, so they must not use up a tick's share.
  const names = entries
    .filter(entry => !entry.isDirectory())
    .map(entry => entry.name)
    .toSorted()
    .slice(0, MAX_EVENTS_PER_TICK);

  /** @type {HookEvent[]} */
  const events = [];

  for (const name of names) {
    const event = await takeEvent(join(dir, name));

    if (event) {
      events.push(event);
    }
  }

  return events;
};

/**
 * Reads and deletes one hook file. The job wrote it, so one it made
 * unreadable or undeletable (mode 000, a directory) is dropped: it must not
 * stop the pass, and root's cleanup after the job removes what is left. Only
 * the entry itself goes: a link is not followed, a directory not entered.
 *
 * @param {string} path - The file
 * @returns {Promise<HookEvent | null>} The event, or null
 */
const takeEvent = async path => {
  const text = await readEvent(path);

  try {
    await unlink(path);
  } catch {
    // Left for the cleanup.
  }

  return parseEvent(text);
};

/**
 * One hook file's text, or null when it cannot be read: no links followed,
 * and a bounded read.
 *
 * @param {string} path - The file
 * @returns {Promise<string | null>} The text
 */
const readEvent = async path => {
  try {
    const text = await readTextFile(path, { maxBytes: MAX_EVENT_BYTES });

    return text;
  } catch {
    return null;
  }
};

/**
 * One hook file as an event, or null.
 *
 * @param {string | null} text - The file
 * @returns {HookEvent | null} The event
 */
export const parseEvent = text => {
  const value = parseJsonOrNull(text ?? '');
  const parsed = eventSchema.safeParse(value);

  if (!parsed.success) {
    return null;
  }

  const fields = /** @type {Record<string, unknown>} */ (value);

  return {
    phase: parsed.data.phase,
    at: parsed.data.at * 1000,
    repo: field(fields, 'repo'),
    workflow: field(fields, 'workflow') || null,
    runId: field(fields, 'runId'),
    jobId: field(fields, 'jobId'),
    attempt: field(fields, 'attempt'),
  };
};

/**
 * Whether a repository belongs to the pool's scope: hook text is the job's,
 * so a repository outside it is not shown as if it were.
 *
 * @param {GithubScope} scope - The scope
 * @param {string} repo - `owner/repo`
 * @returns {boolean} True when it does
 */
const inScope = (scope, repo) => {
  const [owner = ''] = repo.split('/');

  return scope.kind === 'org'
    ? owner.toLowerCase() === scope.owner.toLowerCase()
    : repo.toLowerCase() === `${scope.owner}/${scope.repo}`.toLowerCase();
};

/**
 * A job from its `started` event. The link is built here from validated
 * parts, never taken from the job.
 *
 * @param {HookEvent} event - The event
 * @param {GithubScope} scope - The pool's scope
 * @param {number} now - When the daemon saw it
 * @returns {SlotJob} The job
 */
export const jobFromEvent = (event, scope, now) => {
  const repo = event.repo && inScope(scope, event.repo) ? event.repo : null;
  let url = null;
  if (repo && event.runId) {
    const attempt = event.attempt ? `/attempts/${event.attempt}` : '';
    url = `${GITHUB_WEB}/${repo}/actions/runs/${event.runId}${attempt}`;
  }

  return {
    repo,
    workflow: event.workflow,
    runId: repo ? event.runId : null,
    url,
    // The job's clock may be off: never in the future.
    startedAt: Math.min(event.at || now, now),
    endedAt: null,
    result: 'running',
    cancelledBy: null,
  };
};
