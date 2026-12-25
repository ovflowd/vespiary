import { conflict } from '#core/errors.mjs';
import { keyBlob, signerKey } from '#executor/git-access.mjs';
import { named } from '#executor/landing-rule.mjs';
import { runsAgents } from '#services/nodes.mjs';

import { resolveProject } from '../grant.mjs';
import { CONFLICT, planned } from './candidate-history.mjs';
/** @import {GitOptions} from '#executor/types.d.ts' */
/** @import {Job, NodeInfo} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import { Plan, Work } from './candidate-history.mjs' */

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
export function unplaced(node, { state, remedy }, found) {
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
