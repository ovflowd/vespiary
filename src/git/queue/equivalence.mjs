/** @import { Entry as EntryType } from './types.d.ts' */

import { conflict } from '#core/errors.mjs';
import { git, gitTry } from '#executor/git.mjs';
import { isContained } from '#executor/landing-rule.mjs';

import { qualifiedBranchName } from '../branches/work-target.mjs';
import { coverage } from './containment.mjs';
import {
  linkRemoved,
  live,
  prune,
  retire,
  supersede,
  withdraw,
} from './hygiene.mjs';
import { access, fetchHistory } from './land.mjs';
import { noteAnswer, noteOutage, resting } from './landing-pause.mjs';
import { contiguous, replaced } from './range-approval.mjs';
import { origins } from './repair-origin.mjs';
import { retireFailed, tidy } from './retention.mjs';
import { includesCommit } from './reviewed-range.mjs';
import { sourceBranch } from './state.mjs';
import { failureText, group } from './summary.mjs';

/** @import { GitOptions } from '#executor/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project, Job} from '#services/types.d.ts' */
/** @import {Entry,Lane} from './merge.mjs' */

/** Comparing takes several Git processes per entry, and the lane saves only
 * after the pass. The rest follows on the next ticks. */
const BATCH = 10;

/** @param {Entry} e - Reviewed work
 * @param {string} tip - Verified containing commit
 * @param {string} base - Target branch */
export function equivalent(e, tip, base) {
  delete e.retryAt;
  delete e.approved;
  delete e.overlap;
  e.state = 'landed-equivalent';
  e.observedBase = tip;
  e.candidate = tip;
  e.reason = `Already on ${base}`;
}

/** @param {Job} job - Completed integration
 * @param {string} tip - Current target
 * @param {string} source - Pinned remote
 * @returns {boolean}
 * True only when the successful job confirms both the expected source and target.
 */
export function cleanIntegration(job, tip, source) {
  const m = job.metadata;
  return (
    job.state === 'succeeded' &&
    !job.error &&
    !job.pushError &&
    !m.gitError &&
    m.mergeSource === source &&
    m.baseCommit === tip &&
    m.commit === tip &&
    m.commits === 0 &&
    m.committed === false &&
    job.resultSummary?.trim() === completeReport
  );
}

export const completeReport = 'INTEGRATED\nEQUIVALENCE: COMPLETE';

/** Patch IDs ignore whitespace and survive reverts. Require a clean merge of
 * the exact reviewed change that leaves the target tree unchanged.
 * @param {GitOptions} options - Private repo
 * @param {{source:string,tip:string}} target - Protected branch
 * @param {Entry} entry - Reviewed revision
 * @returns {Promise<boolean | undefined>}
 * Undefined when available evidence is insufficient to establish equivalence.
 */
export async function contains(options, { source, tip }, entry) {
  const { head, reviewedBase } = entry;
  delete entry.overlap;
  if (tip === head) {
    return true;
  }
  if (!reviewedBase || entry.netRange) {
    return false;
  }
  const present = await includesCommit(options, head, head);
  if (!present) {
    const fetched = await gitTry(
      ['fetch', '--no-tags', '--', source, head],
      options
    );
    if (fetched === null) {
      return undefined;
    }
  }
  // The target may already have incorporated and reverted a prefix before
  // enrollment. Its merge base with head would omit that prefix.
  const valid = await includesCommit(options, head, reviewedBase);
  if (!valid) {
    return false;
  }
  const covered = await coverage(options, { base: reviewedBase, head, tip });
  if (covered?.files === 0) {
    return false;
  }
  // Integration reports what is in doubt.
  const range = { base: tip, head, fork: reviewedBase };
  const found = await isContained(
    (args, input) => git(args, { ...options, input }),
    range
  ).catch(() => false);
  const { files = 0, contained = 0 } = covered ?? {};
  if (!found && contained < files && contained * 2 > files) {
    entry.overlap = covered;
  }
  return found;
}

/** Derive ranges from jobs and trust a combined range only with the
 * boundaries that produced it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Persisted replacement links
 * @param {Entry[]} entries - Live work
 * @returns {Promise<Map<EntryType, {bases:string[],removed:Entry[]}>>}
 * The unresolved boundaries that still need proof.
 */
async function boundaries(ctx, p, lane, entries) {
  /** @type {Map<Entry,{bases:string[],removed:Entry[]}>} */
  const unproven = new Map();
  for (const entry of entries) {
    delete entry.unverified;
    const rows = replaced(lane, entry);
    // Entries from before the upgrade have no record of rejected rounds.
    if (
      !rows.length &&
      !entry.range &&
      !lane.entries.some(
        e => e.state === 'removed' && e.series === entry.series
      ) &&
      entry.reviewedBase &&
      typeof entry.reworked === 'boolean'
    ) {
      continue;
    }
    const { bases, net, reworked, removed } = await contiguous(ctx, p, entry, {
      rows,
      lane,
    });
    /** @type {string|undefined} */
    let base;
    if (bases.length < 2) {
      base = bases[0];
      delete entry.range;
    } else if (!removed.length && entry.range?.bases.join() === bases.join()) {
      base = entry.range.base;
    } else {
      delete entry.range;
      delete entry.inspected;
      entry.unverified = 'Reviewed range not verified';
      unproven.set(entry, { bases, removed });
    }
    if (entry.reviewedBase !== base) {
      delete entry.settled;
      delete entry.inspected;
    }
    entry.reviewedBase = base;
    entry.netRange = net || undefined;
    entry.reworked = reworked;
  }
  return unproven;
}

/** @param {GitOptions} options - Private repo
 * @param {string} source - Pinned remote
 * @param {Entry} entry - Latest approved work
 * @param {{ctx:ModuleContext,lane:Lane,bases:string[],removed:Entry[]}} range - Proposed boundaries and links
 * @returns {Promise<boolean>} Whether comparison can proceed */
async function prove(options, source, entry, { ctx, lane, bases, removed }) {
  try {
    const { head } = entry;
    const present = await includesCommit(options, head, head);
    if (!present) {
      await git(['fetch', '--no-tags', '--', source, head], options);
    }
    const base = await combine(options, head, bases);
    delete entry.unverified;
    if (base && !linkRemoved(lane, removed, entry)) {
      entry.state = 'failed';
      entry.reason = 'Queue dependency cycle';
      return false;
    }
    entry.reviewedBase = base;
    entry.range = { bases, base };
    return true;
  } catch (error) {
    entry.unverified = failureText(error);
    entry.comparedAt = ctx.clock.now();
    return false;
  }
}

/** @param {string} output - Of git ls-remote
 * @returns {Map<string,string>} Commits by ref */
const advertised = output =>
  new Map(
    output
      .trim()
      .split('\n')
      .map(line => {
        const [sha, ref] = line.split('\t');
        return [ref, sha];
      })
  );

/** Overlapping paths could cancel a change from an earlier review.
 * @param {GitOptions} options - Local history
 * @param {string} head - Newest commit
 * @param {string[]} ranges - Newest boundary first
 * @returns {Promise<string | undefined>}
 * The combined boundary, or undefined when combining would be unsafe.
 */
async function combine(options, head, ranges) {
  let end = head;
  const paths = new Set();
  for (const base of ranges) {
    const valid = await includesCommit(options, end, base);
    if (!valid) {
      return;
    }
    const diff = await git(
      ['diff', '--no-renames', '--name-only', '-z', base, end],
      options
    );
    for (const file of diff.split('\0').filter(Boolean)) {
      if (paths.has(file)) {
        return;
      }
      paths.add(file);
    }
    end = base;
  }
  return end;
}

/** The next entry is about to use workers, so it always comes first. The rest
 * take turns, because a busy target moves before a long queue is through.
 * @param {Entry[]} entries - Work not compared with this tip
 * @returns {EntryType[]} A bounded work list with the next dispatch first.
 */
function batch(entries) {
  const next = entries.find(e => e.state !== 'failed');
  const turns = entries
    .filter(e => e !== next)
    .toSorted((a, b) => (a.comparedAt ?? 0) - (b.comparedAt ?? 0));
  return [...(next ? [next] : []), ...turns].slice(0, BATCH);
}

/** One unreadable change must not hold up the others.
 * @param {ModuleContext} ctx - Daemon
 * @param {GitOptions} options - Private repo
 * @param {{source:string,tip:string,base:string}} target - Protected branch
 * @param {Entry} entry - Reviewed work */
async function compare(ctx, options, target, entry) {
  entry.comparedAt = ctx.clock.now();
  try {
    const found = await contains(options, target, entry);
    if (found !== undefined) {
      entry.inspected = target.tip;
    }
    if (found) {
      equivalent(entry, target.tip, target.base);
    }
  } catch (error) {
    ctx.log.warn({ err: error, job: entry.id }, 'Could not compare work');
  }
}

/** Share one target fetch across a batch of entries. Unavailable history
 * leaves work eligible for normal integration and credential retries.
 * @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Current queue
 * @param {Entry[]} entries - Work to inspect
 * @returns {Promise<{refs:Map<string,string>,settled:(e:Entry)=>boolean}|undefined>} Remote branches and the entries whose comparison is done */
async function inspect(ctx, p, lane, entries) {
  const unproven = await boundaries(ctx, p, lane, entries);
  if (resting(ctx, lane, unproven.keys())) {
    return;
  }
  await using cleanup = new AsyncDisposableStack();
  try {
    const { options } = await access(ctx, p, cleanup, entries[0]);
    const output = await git(['ls-remote', '--heads', '--', p.source], options);
    const refs = advertised(output);
    const tip = refs.get(`refs/heads/${qualifiedBranchName(lane.base)}`);
    if (!tip || !/^[a-f0-9]{40}$/.test(tip)) {
      return;
    }
    if (entries.every(e => e.inspected === tip)) {
      noteAnswer(lane);
    }
    const pending = entries.filter(e => e.inspected !== tip);
    const compared = new Set(batch(pending));
    /**
     * @param {Entry} e - Work that may retire for another reason
     * @returns {boolean}
     * True only for an inspection made at the current protected tip.
     */
    const settled = e => e.inspected === tip;
    if (!pending.length) {
      return { refs, settled };
    }
    await git(['init', '--bare', '--quiet'], options);
    await fetchHistory(options, p.source, lane.base, tip);
    noteAnswer(lane);
    for (const entry of pending) {
      const range = unproven.get(entry);
      if (range) {
        const ready = await prove(options, p.source, entry, {
          ctx,
          lane,
          ...range,
        });
        if (!ready) {
          continue;
        }
      }
      if (!compared.has(entry)) {
        continue;
      }
      await compare(
        ctx,
        options,
        { source: p.source, tip, base: lane.base },
        entry
      );
    }
    return { refs, settled };
  } catch (error) {
    noteOutage(ctx, lane, error);
    for (const entry of unproven.keys()) {
      if (entry.unverified) {
        entry.unverified = failureText(error);
      }
    }
  }
}

/** @param {ModuleContext} ctx - Daemon
 * @param {Project} p - Git project
 * @param {Lane} lane - Queue including new entry
 * @param {Job} job - Reviewed work */
export async function rejectDuplicate(ctx, p, lane, job) {
  const entries = lane.entries;
  const added = entries.at(-1);
  if (!added) {
    throw conflict('Missing reviewed entry');
  }
  await supersede(ctx, lane, job, added);
  for (const e of entries.slice(0, -1)) {
    if (group(e) === 'Retired') {
      continue;
    }
    if (!e.sourceBranch && added.sourceBranch) {
      const source = await ctx.services.jobs.get(e.id);
      e.sourceBranch = sourceBranch(source);
    }
    if (
      e.head === added.head ||
      (added.sourceBranch && e.sourceBranch === added.sourceBranch)
    ) {
      throw conflict('Source branch or reviewed commit already queued');
    }
  }
  await inspect(ctx, p, lane, [added]);
  if (added.state === 'failed') {
    throw conflict(added.reason ?? 'Queue dependency cycle');
  }
}

/** @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {Lane} lane - Leased queue
 * @param {{staleDays:number,failedRetentionHours:number,historyDays:number}} policy - Maximum ages */
export async function sweep(ctx, p, lane, policy) {
  if (
    lane.entries.some(
      e =>
        e.inFlight ||
        ['unknown: verify', 'needs verification'].includes(e.state)
    )
  ) {
    return;
  }
  await prune(ctx, p, lane);
  const entries = lane.entries.filter(live);
  if (entries.length) {
    const seen = await inspect(ctx, p, lane, entries);
    /** Work that may be on the target must not leave as deleted or failed.
     * @param {Entry} e - Live work
     * @returns {boolean | undefined}
     * The prior outcome when it can safely settle the entry, or undefined.
     */
    const settled = e => seen?.settled(e);
    for (const e of entries.filter(live)) {
      // An expired approval must not wait for its turn.
      if (ctx.clock.now() - e.reviewedAt > policy.staleDays * 86400000) {
        retire(e, `Review older than ${policy.staleDays} days`);
        continue;
      }
      const reason = seen && settled(e) && movedBranch(seen.refs, lane, e);
      if (reason) {
        await withdraw(ctx, p, { lane, entry: e }, reason);
      }
    }
    const rest = entries.filter(e => live(e) && settled(e));
    await retireFailed(ctx, lane, rest, policy.failedRetentionHours);
  }
  await tidy(ctx, p, lane, policy);
}

/** @param {Map<string,string>} refs - Branches of the remote
 * @param {Lane} lane - Leased queue
 * @param {Entry} e - Queue entry
 * @returns {string|undefined} Whether a branch behind this approval moved */
function movedBranch(refs, lane, e) {
  for (const row of [e, ...origins(lane, e)]) {
    const tip = refs.get(`refs/heads/${row.sourceBranch}`);
    if (row.sourceBranch && tip !== row.head) {
      const reason = tip ? 'Reviewed branch moved' : 'Source branch deleted';
      return row === e ? reason : `${reason} for ${row.id}`;
    }
  }
}
