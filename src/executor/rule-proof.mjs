import { z } from 'zod';

import { canProbe, isSwap, probeFiles, probesOf } from './check-probe.mjs';
import {
  NO_ANSWER,
  includes,
  plan,
  ruleDigest,
  selection,
} from './check-selection.mjs';

/** @import { Adapter, Checks, Rule } from './check-selection.mjs' */

/** Files offered for each probe needed. Not every change makes a test fail. */
const FILES_PER_PROBE = 4;

/** Changes one job tries at most, which bounds what it reports. */
export const PLACES_PER_JOB = 256;

const PATH_MAX = 400;
const name = z.string().min(1).max(64);
const file = z.string().min(1).max(PATH_MAX);
const fields = {
  file,
  line: z.int().positive().max(1_000_000),
  place: z.string().regex(/^[a-f0-9]{16}\.\d{1,7}$/),
  from: z.string().max(8),
  to: z.string().max(8),
};
/** @param {{from:string,to:string}} change - Reported change
 * @returns {boolean} Whether Vespiary makes such a change */
const known = ({ from, to }) => isSwap(from, to);
const change = z.strictObject(fields).refine(known);
/** @typedef {z.output<typeof change>} Change */
/** Places of earlier jobs: those that count, and the others since a job had
 * tried all there are.
 * @typedef {{digest:string,probes:number,done?:string[],unnoticed?:string[]}} Wanted */

/** What the wrapper has to do. The daemon writes it from the pinned commit. */
export const proofPlanSchema = z.strictObject({
  seed: z.string().min(1).max(200),
  commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  needed: z.int().positive(),
  timeoutMs: z.int().positive(),
  checks: z
    .array(z.strictObject({ name, subset: z.array(z.string()).optional() }))
    .min(1)
    .max(64),
  files: z.array(
    z.strictObject({
      file,
      selected: z.array(
        z.strictObject({ name, files: z.array(z.string()).optional() })
      ),
      // Whether the rule leaves out test files for a change of this one.
      omits: z.boolean(),
    })
  ),
  skip: z.array(z.string()),
  more: z.boolean(),
});
/** @typedef {z.output<typeof proofPlanSchema>} ProofPlan */

/** @param {Pick<Change,'file'|'place'>} change - A change
 * @returns {string} The place that counts only once */
export const placeOf = ({ file: path, place }) => `${path}:${place}`;

/** What one job found. Its caught changes count only if all checks passed
 * without a change, both before and after. */
export const proofResultSchema = z
  .strictObject({
    state: z.enum([
      'passed',
      'missed',
      'unclean',
      'leftover',
      'paused',
      'short',
    ]),
    caught: z.array(change).max(PLACES_PER_JOB),
    unnoticed: z.array(change).max(PLACES_PER_JOB),
    unclear: z.array(change).max(PLACES_PER_JOB),
    missed: z
      .strictObject({ ...fields, checks: z.array(name).min(1).max(64) })
      .refine(known)
      .optional(),
    failed: z.array(name).max(64).optional(),
    // The checks passed at first, and no longer at the end.
    late: z.boolean().optional(),
  })
  .refine(({ state, caught, unnoticed, unclear, missed }) => {
    const places = [...caught, ...unnoticed, ...unclear].map(placeOf);
    return (
      (state === 'missed') === Boolean(missed) &&
      (state !== 'unclean' || !places.length) &&
      new Set(places).size === places.length
    );
  });
/** @typedef {z.output<typeof proofResultSchema>} ProofResult */

/** Whether a node's report can be about this rule. The files themselves are
 * only on the node.
 * @param {ProofResult} result - Validated report
 * @param {Rule} rule - The rule that was asked for
 * @param {Checks} checks - Project commands
 * @returns {boolean} False when it names other files or checks */
export const provesRule = (
  { caught, unnoticed, unclear, missed, failed = [] },
  rule,
  checks
) => {
  const names = new Set(checks.map(c => c.name));
  return (
    [...caught, ...unnoticed, ...unclear, ...(missed ? [missed] : [])].every(
      p => canProbe(p.file) && includes(rule, p.file)
    ) && [...failed, ...(missed?.checks ?? [])].every(c => names.has(c))
  );
};

/** Files with a line nobody tried, those with fewer tried lines first, so that
 * a job goes on where the last one stopped.
 * @param {Map<string,string>} sources - Files of the kind
 * @param {string} seed - Rule digest and commit
 * @param {Set<string>} skip - Places tried before
 * @returns {string[]} In the order to try them */
function inOrder(sources, seed, skip) {
  /** @type {Map<string,number>} */
  const tried = new Map();
  for (const [path, text] of sources) {
    const places = new Set(probesOf(path, text, seed).map(placeOf));
    const open = places.difference(skip);
    if (open.size) {
      tried.set(path, places.size - open.size);
    }
  }
  return probeFiles([...tried.keys()], seed).toSorted(
    (a, b) => Number(tried.get(a)) - Number(tried.get(b))
  );
}

/** Choose the files and what the rule alone would run for a change of each.
 * @param {{commit:string,directory?:string,files:string[],rules:Rule[],checks:Checks}} target - Pinned tree
 * @param {Wanted} wanted - Rule, number of probes and what earlier jobs did
 * @param {{adapter:Adapter,read:(files:string[])=>Promise<Map<string,string>>}} tree - Installed adapter, and the text of files
 * @returns {Promise<Omit<ProofPlan,'timeoutMs'>|undefined>} Nothing when the
 * target has no such rule */
export async function planProof(
  { commit: base, directory, files, rules, checks },
  { digest, probes, done = [], unnoticed = [] },
  { adapter, read }
) {
  const rule = rules.find(r => ruleDigest(r, checks) === digest);
  if (!rule) {
    return;
  }
  // Guards judge how a kind may change, such as only by new files.
  const { guards: _guards, ...bare } = rule;
  const trusted = new Set([ruleDigest(bare, checks)]);
  const seed = `${digest}:${base}`;
  const skip = [...done, ...unnoticed];
  const sources = await read(
    files.filter(p => canProbe(p) && p.length <= PATH_MAX && includes(bare, p))
  );
  const order = inOrder(sources, seed, new Set(skip));
  const found = [];
  let looked = 0;
  let unanswered = false;
  for (const path of order) {
    if (found.length >= probes * FILES_PER_PROBE) {
      break;
    }
    looked++;
    const shadow = await plan(
      {
        base,
        target: base,
        directory,
        paths: [path],
        landed: [],
        files,
        special: false,
        checks,
        rules: [bare],
      },
      adapter
    );
    unanswered ||= shadow.reason === NO_ANSWER;
    const { mode, selected, leftOut } = selection(shadow, trusted, checks);
    const omits = Boolean(shadow.rules[0].omittedTests);
    // A file that runs everything anyway says nothing about the rule.
    if (mode === 'selected' && (leftOut.length || omits)) {
      found.push({ file: path, selected, omits });
    }
  }
  return {
    seed,
    commit: base,
    needed: probes,
    checks: checks.map(({ name: own, subset }) => ({ name: own, subset })),
    files: found,
    skip,
    more: unanswered || looked < order.length,
  };
}
