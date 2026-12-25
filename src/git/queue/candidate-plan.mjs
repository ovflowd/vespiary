import { DAY_MS } from '#core/constants.mjs';
import { conflict, isVespiaryError } from '#core/errors.mjs';
import { ownJobCapacity } from '#executor/capacity.mjs';
import { keyBlob, signerKey } from '#executor/git-access.mjs';
import { git, readGit } from '#executor/git.mjs';
import { mergeReviewed, named } from '#executor/landing-rule.mjs';
import { mergeTree, record, sharedVersion } from '#executor/shared-version.mjs';
import { runsAgents } from '#services/nodes.mjs';

import { storedMessage } from '../commit-payload.mjs';
import { resolveProject } from '../grant.mjs';

/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Run} from '#executor/conflict-hunks.mjs' */
/** @import {Range} from '#executor/shared-version.mjs' */
/** @import {Job, NodeInfo} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** One commit of a candidate, byte for byte: its content, the author line and
 * the message. A commit that copies a reviewed one has that commit's author
 * and message. One the executor writes itself has no author here, which means
 * the project's profile, and its message is worked out for the job that asks.
 * @typedef {{tree:string,author:string|null,message?:string}} Expected */
/** What the queue itself worked out about a candidate before anybody built it.
 * `title` is the approved title of a commit the executor writes itself.
 * @typedef {{commits:Expected[],first:string[],title?:string}} Plan */
/** A plan and how far the signatures for it got. `below` is the commit that
 * the last signature made: without it no later commit is signed.
 * `train` names the one job the entry waits for.
 * @typedef {Plan & {entry:string,target:string,train:string,next:number,below?:string}} Lending */
/** What the queue keeps of a candidate job that any node may take.
 * @typedef {{plan?:Plan,answers?:string[]}} Queued */

export const LENDING = 'git.lent';
/** Why a node got no signature for a job. */
export const REFUSED = 'git.lent.refused';
/** What the entry of such a job says before the reason. */
const AGAIN =
  'Another node got no signature for this candidate, which is built again on the node with the key.';
/** The repair answers the queue gave a job that any node may take. */
const ANSWERS = 'git.lent.answers';
const COMMIT_MAX = 1024 * 1024;

/** @param {GitOptions} options - The queue's own repository
 * @param {string} commit - Reviewed commit
 * @returns {Promise<Pick<Expected,'author'|'message'>|undefined>} The bytes a copy of it keeps. Nothing for a commit Git would convert */
async function copied(options, commit) {
  const raw = await readGit(['cat-file', 'commit', commit], {
    ...options,
    maxBytes: COMMIT_MAX,
  });
  const text = raw.toString('latin1');
  const end = text.indexOf('\n\n');
  const headers = text.slice(0, end);
  const author = /^author ([^\n]+)$/m.exec(headers)?.[1];
  if (end < 0 || !author || /^encoding /m.test(headers)) {
    return;
  }
  return { author, message: storedMessage(text.slice(end + 2)) };
}

/** How Git names a conflict of the reviewed change with its target. */
const CONFLICT = 'Reviewed changes conflict with target in ';

/** Every commit of the range on the target, one on the other.
 * @param {GitOptions} options - The queue's own repository
 * @param {Range} range - Target and reviewed range
 * @returns {Promise<{commits?:Expected[],conflicts?:Set<string>}>} No commits if Git cannot say beforehand, and the files in which one of them conflicts */
async function rebased(options, range) {
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  const shared = await sharedVersion(run, range);
  const list = await run([
    'rev-list',
    '--reverse',
    '--parents',
    `${shared}..${range.head}`,
  ]);
  const rows = list
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(row => row.split(' '));
  if (rows.some(row => row.length !== 2)) {
    return {};
  }
  /** @type {Expected[]} */
  const commits = [];
  let below = range.base;
  for (const [commit, parent] of rows) {
    const merged = await mergeTree(run, below, [
      `--merge-base=${parent}`,
      below,
      commit,
    ]);
    if (merged.conflicts.size) {
      return { conflicts: merged.conflicts };
    }
    const current = await run(['rev-parse', `${below}^{tree}`]);
    if (merged.tree !== current.trim()) {
      const source = await copied(options, commit);
      if (!source) {
        return {};
      }
      commits.push({ tree: merged.tree, ...source });
      below = await record(run, merged.tree, [below]);
    }
  }
  return { commits };
}

/** The one commit of a candidate that is no rebase: two parents for a kept
 * history. With conflict repair on, the executor copies the reviewed head.
 * Otherwise it writes a squash itself, as the project's profile.
 * @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @param {string} tree - Content of the merged change
 * @returns {Promise<Plan|undefined>} Nothing if Git cannot say beforehand */
async function single(options, work, tree) {
  const { base, head, method, replays, title } = work;
  const current = await git(['rev-parse', `${base}^{tree}`], options);
  const keep = method === 'keep';
  const first = keep ? [base, head] : [base];
  if (tree === current.trim()) {
    return { commits: [], first };
  }
  if (!keep && !replays) {
    return { commits: [{ tree, author: null }], first, title: title ?? '' };
  }
  const source = await copied(options, head);
  return source && { commits: [{ tree, ...source }], first };
}

/** @typedef {Range & {method:string,replays?:boolean,leader?:boolean,title?:string,unsigned?:boolean}} Work
 * Target, reviewed range and history policy. `replays` with conflict repair
 * on, `unsigned` if nobody needs the plan */

/** The commits a clean candidate consists of, from the two commits the queue
 * already holds. A leader with a conflict fails here, as it did before.
 * @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @returns {Promise<{plan?:Plan,refusal?:string}>} No plan for a change that does not apply cleanly, with what Git refused about it */
async function planned(options, work) {
  const { method, leader, unsigned } = work;
  const { base, head, fork } = work;
  const range = { base, head, fork };
  /** @type {Run} */
  const run = (args, input) => git(args, { ...options, input });
  try {
    const tree = await mergeReviewed(run, range);
    if (unsigned) {
      return {};
    }
    if (method === 'rebase') {
      const { commits, conflicts } = await rebased(options, range);
      // The whole change applies, but one of its commits does not.
      return conflicts
        ? { refusal: `${CONFLICT}${named(conflicts)}` }
        : { plan: commits && { commits, first: [base] } };
    }
    const plan = await single(options, work, tree);
    return { plan };
  } catch (error) {
    if (leader || !isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    return { refusal: error.message };
  }
}

/** @param {GitOptions} options - The queue's own repository
 * @param {Work} work - Target, reviewed range and history policy
 * @returns {Promise<Plan|undefined>} Nothing for a change that does not apply cleanly */
export async function planCandidate(options, work) {
  const { plan } = await planned(options, work);
  return plan;
}

/** Whether the signer of this node holds the key of the project's profile, so
 * that a candidate built here has the project's signature.
 * @param {ModuleContext} ctx - Leader
 * @param {string} projectId - Project of the queue
 * @returns {Promise<boolean>} False for a key Vespiary holds, which every node gets signatures of */
export async function signsHere(ctx, projectId) {
  const project = await ctx.services.projects.get(projectId);
  const { profile } = await resolveProject(ctx.services, project);
  if (profile?.signing !== 'signer' || !profile.publicKey) {
    return false;
  }
  const { signing } = await ctx.services.settings.get('executor');
  const held = await signerKey(profile.signerSocket ?? signing.socket);
  return held !== null && held === keyBlob(profile.publicKey);
}

/** Where a candidate that needs the project's signature is built: on any node
 * if this node knows its commits and lends its signer for exactly those, else
 * on this node.
 * @typedef {{plan?:Plan,nodeAffinity?:string}} Place */
/** @typedef {{requireSignature:boolean}} Signed - Whether a queue wants signatures */

/** What the queue knows of a change when it places its candidate: `lead` is
 * the conflict with its target and files, or whatever else Git refused. With
 * `repairs` the queue repairs conflicts itself, and with `generated` a command
 * of the repository writes the files again.
 * @typedef {{lead:string,target:string,repairs?:boolean,generated?:boolean}} Found */

/** An entry shows the first 300 characters of its reason, so the names of
 * files give way to what the owner can do.
 * @param {string} lead - The conflict and its files
 * @param {string} rest - Why nobody repairs it here, and what to do
 * @returns {string} Both, with as many files as fit */
function fitted(lead, rest) {
  const names = lead.split(', ');
  let text = lead;
  while (names.length > 1 && text.length + rest.length > 300) {
    names.pop();
    text = `${names.join(', ')} and more`;
  }
  return text + rest;
}

/** @param {string} target - Target branch
 * @param {Iterable<string>} files - Files in conflict
 * @returns {string} How the queue names a conflict */
const conflictLead = (target, files) =>
  `Conflicts with ${target} in ${named(files)}`;

/** @param {{targetBranch?:unknown}} replay - Metadata of the job that found the conflict
 * @param {string[]} files - Files in conflict
 * @param {{paths:string[]}[]} rules - The files each command of the repository writes
 * @returns {Pick<Found,'lead'|'target'>} The conflict in the files a command writes again */
export function generatedConflict(replay, files, rules) {
  const target = String(replay.targetBranch);
  const outputs = files.filter(file =>
    rules.some(rule => rule.paths.includes(file))
  );
  return { lead: conflictLead(target, outputs), target };
}

/** Why nobody builds a candidate that only this node may sign. A conflict
 * comes first, because the owner acts on that. Whatever ends once the node
 * takes jobs again is marked, so that a retry stays on offer.
 * @param {string} node - Name of this node
 * @param {{state:string,remedy:string}} idle - Why it takes no such job, and what changes that
 * @param {Found} [found] - What the queue knows of the change
 * @returns {Error} The failure of the entry */
function unplaced(node, { state, remedy }, found) {
  const only = `Only node ${node} holds the key that signs this candidate`;
  const first = remedy[0].toUpperCase() + remedy.slice(1);
  const later = { node: true };
  if (!found) {
    return conflict(`${only}, and ${state}. ${first}, then retry.`, later);
  }
  const { lead, target } = found;
  if (!lead.startsWith('Conflicts with ')) {
    return conflict(`${lead}. ${only}, and ${state}.`, later);
  }
  const holder = `node ${node}, which holds the project's signing key`;
  if (found.generated) {
    const why = `: only ${holder}, may run the command that regenerates them, but ${state}. ${first} and retry, or turn off requireSignature so that another node builds it.`;
    return conflict(fitted(lead, why), later);
  }
  const fix = `Queue a fix or rebase the work on ${target}`;
  if (!found.repairs) {
    const why = `: this queue repairs no conflicts. ${fix}.`;
    return conflict(fitted(lead, why));
  }
  const why = `: the queue can try a repair only on ${holder}, but ${state}. ${fix}, or ${remedy} and retry.`;
  return conflict(fitted(lead, why), later);
}

/** This node as the place of a candidate that only its signer may sign. Its
 * job is queued like any other, so a node without agents cannot have it.
 * @param {ModuleContext} ctx - Leader
 * @param {Found} [found] - What the queue knows of the change
 * @returns {Promise<{nodeAffinity:string,own?:NodeInfo}>} This node, and its row if it is registered */
async function pinHere(ctx, found) {
  const nodes = await ctx.services.nodes.list();
  const own = nodes.find(node => node.id === ctx.nodeId);
  if (own && !runsAgents(own)) {
    const state = 'agents are switched off there';
    const remedy = 'switch them on';
    throw unplaced(own.name, { state, remedy }, found);
  }
  return { nodeAffinity: ctx.nodeId, own };
}

/** A candidate without a plan: nobody else gets a signature for it, so it is
 * built here. A node on its own builds everything anyway.
 * @param {ModuleContext} ctx - Leader
 * @param {Pick<Job,'projectId'>} source - Reviewed job
 * @param {Signed} policy - Settings of the queue
 * @param {Found} [found] - What the queue knows of the change
 * @returns {Promise<Place & {own?:NodeInfo}>} This node, or any */
export async function placeCandidate(ctx, source, policy, found) {
  const lender = await lends(ctx, source, policy);
  if (!lender) {
    return {};
  }
  const nodes = await ctx.services.nodes.list();
  if (!nodes.some(node => node.id !== ctx.nodeId)) {
    return {};
  }
  return pinHere(ctx, found);
}

/** Where the candidate of an entry is built: where its plan says, if it has
 * one. Otherwise it holds a repaired conflict, the answer of an agent that
 * nobody knows beforehand.
 * @param {ModuleContext} ctx - Leader
 * @param {Signed} policy - Settings of the queue
 * @param {{entry:{repair?:{report:{files:string[]}}},lane:{base:string}}} work - Entry and its queue
 * @param {{source:Pick<Job,'projectId'>,place?:Place}} input - Reviewed job and where a clean candidate may be built
 * @returns {Promise<Place>} This node, or any */
export async function placeEntry(ctx, policy, { entry, lane }, input) {
  const { source, place } = input;
  if (place) {
    return place;
  }
  const files = entry.repair?.report.files ?? [];
  const target = lane.base;
  const found = files.length
    ? { lead: conflictLead(target, files), target, repairs: true }
    : undefined;
  return placeCandidate(ctx, source, policy, found);
}

/** Where a candidate runs again after another node got no signature for it:
 * always here if the queue wants signatures, so that it cannot go round again.
 * @param {ModuleContext} ctx - Leader
 * @param {Signed} policy - Settings of the queue
 * @returns {Promise<Place>} This node, or any */
export async function placeAgain(ctx, { requireSignature }) {
  if (!requireSignature) {
    return {};
  }
  const { nodeAffinity } = await pinHere(ctx);
  return { nodeAffinity };
}

/** Why this node takes no jobs, if it takes none.
 * @param {ModuleContext} ctx - Leader
 * @param {NodeInfo} [own] - Its row
 * @returns {Promise<string|undefined>} The reason, for the owner */
async function idle(ctx, own) {
  if (own?.draining) {
    return 'it is drained';
  }
  const { limit } = await ownJobCapacity(ctx);
  return limit === 0 ? 'its job limit is 0' : undefined;
}

/** Queues a job that regenerates files, whose commits nobody can plan. It runs
 * commands of the repository, so a node that takes no jobs does not build it:
 * the entry fails now instead of waiting for a job that never starts.
 * @param {ModuleContext} ctx - Leader
 * @param {Signed} policy - Settings of the queue
 * @param {Parameters<ModuleContext['services']['queue']['enqueue']>[0] & {project:string}} input - The job
 * @param {Pick<Found,'lead'|'target'>} conflicted - The conflict whose files it regenerates
 * @returns {Promise<Job>} The queued job */
export async function enqueueUnplanned(ctx, policy, input, conflicted) {
  const source = { projectId: input.project };
  const found = { ...conflicted, generated: true };
  const place = await placeCandidate(ctx, source, policy, found);
  const { nodeAffinity, own } = place;
  if (nodeAffinity) {
    const why = await idle(ctx, own);
    if (why) {
      const node = own?.name ?? nodeAffinity;
      const state = `it takes no jobs (${why})`;
      throw unplaced(node, { state, remedy: 'let it take jobs' }, found);
    }
  }
  return ctx.services.queue.enqueue(
    { ...input, nodeAffinity },
    { by: 'merge-queue' }
  );
}

/** @param {ModuleContext} ctx - Leader
 * @param {Pick<Job,'projectId'>} source - Reviewed job
 * @param {Signed} policy - Settings of the queue
 * @returns {Promise<boolean>} Whether other nodes need this node's signer for its candidates */
async function lends(ctx, { projectId }, { requireSignature }) {
  if (!requireSignature) {
    return false;
  }
  const lender = await signsHere(ctx, projectId);
  return lender;
}

/** Plans a new candidate from the two commits the queue holds.
 * @param {ModuleContext} ctx - Leader
 * @param {GitOptions} options - The queue's own repository
 * @param {{source:Pick<Job,'projectId'>,policy:Signed,work:Work,target:string}} candidate - Reviewed job, settings of the queue, reviewed range and history policy, target branch
 * @returns {Promise<Place>} Where it may be built */
export async function prepareCandidate(ctx, options, candidate) {
  const { source, policy, work, target } = candidate;
  const lender = await lends(ctx, source, policy);
  if (!lender && !work.leader) {
    return {};
  }
  // Finding a conflict of a leader here saves the batch a job that ends the
  // same way.
  const task = { ...work, unsigned: !lender };
  const { plan, refusal } = await planned(options, task);
  if (!lender) {
    return {};
  }
  if (plan) {
    return { plan };
  }
  const found = refusal
    ? { lead: leadOf(refusal, target), target, repairs: work.replays }
    : undefined;
  return placeCandidate(ctx, source, policy, found);
}

/** @param {string} refusal - What Git refused about the reviewed change
 * @param {string} target - Target branch
 * @returns {string} A conflict as the queue names it, anything else as it is */
const leadOf = (refusal, target) =>
  refusal.startsWith(CONFLICT)
    ? conflictLead(target, [refusal.slice(CONFLICT.length)])
    : refusal;

/** Keeps what the queue gave a candidate job that any node may take, so that
 * nothing the node reports later is taken for it.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - The queued job
 * @param {Queued} given - Its commits, if the queue knows them, and its repair answers
 * @param {Pick<Lending,'entry'|'target'|'train'>} queue - Entry, branch and worker slot the candidate is for */
export async function recordCandidate(ctx, job, { plan, answers }, queue) {
  const { kv } = ctx.services;
  if (job.nodeAffinity) {
    return;
  }
  if (answers) {
    await kv.set(ANSWERS, job.id, answers);
  }
  if (!plan) {
    return;
  }
  const old = ctx.clock.now() - 7 * DAY_MS;
  for (const namespace of [LENDING, REFUSED, ANSWERS]) {
    await kv.prune(namespace, old);
  }
  /** @type {Lending} */
  const lending = { ...plan, ...queue, next: 0 };
  await kv.set(LENDING, job.id, lending);
}

/** A node that got no signature from this node, or lost one on the way, leaves
 * no candidate. The same step then runs here.
 * @param {ModuleContext} ctx - Leader
 * @param {Job} job - Ended candidate job
 * @returns {Promise<{answers?:string[],why:string}|undefined>} What the queue gave the job and what its entry says about it, if it has to run again here */
export async function refusedLending(ctx, job) {
  const { kv } = ctx.services;
  if (
    job.nodeAffinity ||
    (job.state === 'succeeded' && !job.metadata.gitError)
  ) {
    return;
  }
  const refused = await kv.get(REFUSED, job.id);
  /** @type {Lending|undefined} */
  const lending = await kv.get(LENDING, job.id);
  if (!refused && !lending?.next) {
    return;
  }
  const answers = await kv.get(ANSWERS, job.id);
  const why = refused
    ? `This node's signer refused it: ${refused}`
    : 'A signature of this node did not arrive there';
  return { answers, why: `${AGAIN} ${why}` };
}
