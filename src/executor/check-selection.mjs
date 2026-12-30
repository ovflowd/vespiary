import { hash } from 'node:crypto';
import { posix } from 'node:path';

import { parse } from 'yaml';
import { z } from 'zod';

import { landPolicy } from '#config/sections/merge-queue.mjs';

import { canProbe } from './check-probe.mjs';
import { readerFor } from './check-report.mjs';

const name = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/);
const path = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    p =>
      !/[\\\0\uFFFD]/.test(p) &&
      !/^([a-z]:|\/)/i.test(p) &&
      p.split('/').every(part => part && part !== '.' && part !== '..')
  );
// Each further star in one part of a path multiplies the time of a match.
const glob = path.refine(
  p =>
    !/[!{}()[\]]/.test(p) &&
    p.length <= 256 &&
    p.split('/').every(part => part.split('*').length <= 3)
);
const patterns = z.array(glob).min(1).max(16);
const ruleSchema = z.strictObject({
  kind: name,
  match: patterns,
  except: patterns.optional(),
  selects: z.array(name).min(1).max(64),
  narrow: z
    .union([
      z.strictObject({ adapter: z.literal('node-es-modules') }),
      z.strictObject({
        files: z.union([patterns, z.literal('{changed}')]),
        widen: z.record(glob, z.literal('all')).optional(),
      }),
    ])
    .optional(),
  guards: z
    .array(z.enum(['numbering', 'no-edit-of-landed', 'one-directory']))
    .max(3)
    .optional(),
  by: z.string().min(1).max(200),
  why: z.string().min(1).max(500),
});
const fileSchema = z.strictObject({
  rules: z
    .array(ruleSchema)
    .max(64)
    .refine(rs => new Set(rs.map(r => r.kind)).size === rs.length),
});
const argv = landPolicy.shape.checks.unwrap().element;
export const checkSelection = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        name,
        command: argv,
        subset: argv
          .refine(args => args.filter(a => a === '{files}').length === 1)
          .optional(),
        max: z.int().positive().max(4096).optional(),
        reader: z.enum(['node', 'junit']).optional(),
      })
    )
    .min(1)
    .max(64)
    .refine(
      cs =>
        new Set(cs.map(c => c.name)).size === cs.length &&
        new Set(cs.map(c => JSON.stringify(c.command))).size === cs.length
    ),
});
/** @typedef {z.output<typeof checkSelection>['checks']} Checks */
/** @typedef {(Checks[number] & {project?:string[]})[]} BoundChecks */
/** @typedef {z.output<typeof ruleSchema>} Rule */
/** @import {Project} from '#services/types.d.ts' */
/** @typedef {{base:string,target:string,directory?:string,paths:string[],landed:string[],files:string[],special:boolean,checks:Checks,rules:Rule[]}} Inputs */
/** @typedef {(paths:string[])=>Promise<string[]>} Adapter */

/** Bind each declaration to what decides its result on both nodes: the check
 * reader, and the source, whose folder the command runs in.
 * @param {Checks} checks - Project declarations
 * @param {Parameters<typeof readerFor>[1]} readers - Effective bindings
 * @param {Pick<Project,'sourceKind'|'source'>} project - Where the checks run
 * @returns {BoundChecks} Digest inputs */
export function bindChecks(checks, readers, { sourceKind, source }) {
  return checks.map(c => ({
    ...c,
    reader: readerFor(c.command, readers),
    project: [sourceKind, source],
  }));
}

/** Read bounded data without aliases or executable tags.
 * @param {string} text - Target blob
 * @returns {Rule[]} Validated rules */
export function parseRules(text) {
  if (Buffer.byteLength(text) > 65536) {
    throw new Error('Rules too large');
  }
  return fileSchema.parse(parse(text, { maxAliasCount: 0, schema: 'core' }))
    .rules;
}

/** Bind the approval to the effective settings, independent of JSON key order.
 * @param {Rule} rule - One entry
 * @param {Checks} checks - Project commands
 * @param {string} [version] - Installed adapter revision
 * @returns {string} Approval key */
export function ruleDigest(rule, checks, version = '3') {
  return hash(
    'sha256',
    JSON.stringify(
      [rule, checks, rule.narrow && 'adapter' in rule.narrow ? version : null],
      (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .toSorted()
                .map(k => [k, v[k]])
            )
          : v
    )
  );
}
// No choice starts with `.*`: it would read a long path again from each slash.
const hard =
  /(^|\/)(?:\.vespiary\/checks\.yaml|\.gitmodules|\.github|\.circleci|\.gitlab-ci\.yml|Jenkinsfile|scripts|ci|fixtures?(?:[.-].*)?|harness(?:[.-].*)?|test-utils|test-harness|test-support|runner(?:[.-].*)?|check(?:s)?[.-].*|run-tests.*|node-es-modules\.mjs|\.storybook|\.nycrc.*|\.c8rc.*|\.mocharc.*|\.testrc.*|\.travis\.yml|azure-pipelines\.yml|pnpm-workspace\.yaml|bun\.lockb?|Pipfile|deno\.jsonc?|\.coveragerc|\.npmrc|(?:setup|teardown|conftest|preview|test-runner|coverage|config)[.-].*|[^/]*\.config\..*|package(?:-lock)?\.json|npm-shrinkwrap\.json|[^/]*\.lock(?:b)?|[^/]*\.lock\.json|[^/]*-lock\.ya?ml|pyproject\.toml|pytest\.ini|tox\.ini|requirements.*\.txt|Cargo\.toml|go\.(?:mod|sum)|pom\.xml|composer\.json|Gemfile|Makefile)(?:\/|$)/i;

/** @param {string} p - Relative path
 * @param {string[]} globs - Globs
 * @returns {boolean} Any match */
const matches = (p, globs) => globs.some(g => posix.matchesGlob(p, g));
/** @param {Rule} rule - Artifact
 * @param {string} p - Relative path
 * @returns {boolean} Included and not excepted */
export const includes = (rule, p) =>
  matches(p, rule.match) && !matches(p, rule.except ?? []);

/** @param {string[]} paths - Changed migrations
 * @param {string[]} landed - Target migrations
 * @returns {boolean} Unique new numbers after the target */
function ordered(paths, landed) {
  const numbers = [...landed, ...paths].map(p =>
    Number(/^\d+/.exec(posix.basename(p))?.[0])
  );
  const before = numbers.slice(0, landed.length);
  const last = Math.max(-1, ...before);
  return (
    numbers.every(Number.isSafeInteger) &&
    new Set(numbers).size === numbers.length &&
    numbers.slice(landed.length).every(n => n > last)
  );
}
const entry = z.object({
  rule: ruleSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  count: z.int().nonnegative(),
  paths: z.array(path),
  files: z.array(path).max(4096).optional(),
  omittedTests: z.int().nonnegative().optional(),
  probeable: z.enum(['all', 'some', 'none']).optional(),
});
/** More changed files than this always run everything. */
export const PATHS_MAX = 4096;
export const shadowSchema = z.object({
  base: z.string().optional(),
  target: z.string().optional(),
  directory: path.or(z.literal('')).optional(),
  catalogKnown: z.boolean().optional(),
  paths: z.array(path).max(PATHS_MAX),
  rules: z.array(entry).max(64),
  guards: z.array(z.string()),
  reason: z.string().optional(),
});
/** @typedef {z.output<typeof shadowSchema>} Shadow */

/** @param {Rule} rule - Applicable rule
 * @param {string[]} changed - Matching changes
 * @param {string[]} existing - Target paths
 * @returns {string[]} Violations */
function violations(rule, changed, existing) {
  const landed = new Set(existing);
  return (rule.guards ?? []).filter(guard => {
    if (guard === 'numbering') {
      return !ordered(changed, existing);
    }
    if (guard === 'no-edit-of-landed') {
      return changed.some(p => landed.has(p));
    }
    return new Set(changed.map(p => posix.dirname(p))).size > 1;
  });
}

/** What test files of other languages have in common, such as `.feature`.
 * @param {string} p - Relative path
 * @returns {string} The name from its first dot on */
const ending = p => /(?<=.)\..*$/.exec(posix.basename(p))?.[0] ?? '';

/** Everything runs then, but another time the adapter may answer. */
export const NO_ANSWER = 'adapter unavailable';

/** @param {Shadow} result - Selection being assembled
 * @param {Shadow['rules'][number]} row - One rule
 * @param {string[]} files - Inventory
 * @param {{adapter?:Adapter,timeout:number}} options - Adapter deadline */
async function narrow(result, row, files, { adapter, timeout }) {
  const { paths } = result;
  const {
    paths: changed,
    rule: { narrow: n },
  } = row;
  if (!n) {
    return;
  }
  let timer;
  try {
    let list;
    if ('adapter' in n) {
      if (!adapter) {
        throw new Error('No adapter');
      }
      const limit = new Promise((_resolve, reject) => {
        timer = setTimeout(reject, timeout);
      });
      list = await Promise.race([
        adapter(changed),
        /** @type {Promise<never>} */ (limit),
      ]);
    } else {
      if (paths.some(p => matches(p, Object.keys(n.widen ?? {})))) {
        return;
      }
      const wanted = n.files;
      list =
        wanted === '{changed}'
          ? changed
          : files.filter(p => matches(p, wanted));
    }
    const known = new Set(files);
    if (
      !list.length ||
      list.length > 4096 ||
      list.some(p => !path.safeParse(p).success || !known.has(p))
    ) {
      result.reason = 'empty or unsafe subset';
    } else {
      const subset = new Set(list);
      const endings = new Set(list.map(ending).filter(Boolean));
      const omittedTests = files.filter(
        p =>
          (p.endsWith('.test.mjs') || endings.has(ending(p))) &&
          !subset.has(p) &&
          subsetArgument(p, result.directory)
      ).length;
      Object.assign(row, { files: [...subset].toSorted(), omittedTests });
    }
  } catch {
    result.reason = NO_ANSWER;
  } finally {
    clearTimeout(timer);
  }
}
/** @param {string} reason - Fallback
 * @returns {{mode:string,reason:string,selected:never[],leftOut:never[]}} Whole gate */
const full = reason => ({ mode: 'full', reason, selected: [], leftOut: [] });

/** @param {string[]} existing - Files of the kind on the target
 * @param {string[]} changed - Those of the change
 * @returns {'all'|'some'|'none'|undefined} How many a probe can change, which
 * nobody knows without a file on the target */
function probeable(existing, changed) {
  const files = [...existing, ...changed];
  if (files.every(canProbe)) {
    return files.length ? 'all' : undefined;
  }
  if (files.some(canProbe)) {
    return 'some';
  }
  return existing.length ? 'none' : undefined;
}

/** Evaluate drafts too, so that a full run can supply evidence before trust.
 * @param {Inputs} input - Pinned trees and settings
 * @param {Adapter} [adapter] - Installed adapter
 * @param {number} [timeout] - Adapter budget in milliseconds
 * @returns {Promise<Shadow>} Candidate subsets and fallback reasons */
export async function plan(input, adapter, timeout = 30000) {
  const { base, target, directory, checks, files, landed } = input;
  const paths = [...new Set(input.paths)].toSorted();
  /** @type {Shadow} */
  const result = { base, target, directory, paths, rules: [], guards: [] };
  const seen = new Set();
  if (
    !base ||
    !target ||
    !paths.length ||
    input.special ||
    paths.some(p => hard.test(p) || !path.safeParse(p).success)
  ) {
    result.reason = 'unknown base or unsafe change';
  }
  for (const rule of input.rules) {
    const changed = paths.filter(p => includes(rule, p));
    const existing = landed.filter(p => includes(rule, p));
    const row = {
      rule,
      digest: ruleDigest(rule, checks),
      count: existing.length,
      paths: changed,
      probeable: probeable(existing, changed),
    };
    result.rules.push(row);
    const selected = checks.filter(c => rule.selects.includes(c.name));
    if (selected.length !== rule.selects.length) {
      result.reason = 'unknown check';
    }
    if (!changed.length) {
      continue;
    }
    for (const p of changed) {
      seen.add(p);
    }
    result.guards.push(...violations(rule, changed, existing));
    if (!result.reason && selected.some(c => c.subset)) {
      await narrow(result, row, files, { adapter, timeout });
    }
  }
  if (seen.size !== paths.length) {
    result.reason = 'unmatched path';
  }
  if (result.guards.length) {
    result.reason = 'guard failed';
  }
  return result;
}

/** Render a file below the check's working directory as one safe argument.
 * @param {string} file - Repository-relative file
 * @param {string} [directory] - Repository-relative working directory
 * @returns {string|undefined} Argument, if the file is below the directory */
export function subsetArgument(file, directory = '') {
  const prefix = directory ? `${directory}/` : '';
  if (!file.startsWith(prefix)) {
    return;
  }
  const local = file.slice(prefix.length);
  return path.safeParse(local).success ? `./${local}` : undefined;
}

/** @param {Shadow} snapshot - Matched paths
 * @param {Set<string>} trusted - Allowed digests
 * @param {Checks} [checks] - Effective declarations
 * @returns {{mode:string,reason?:string,leftOut:{name:string,rules:string[]}[],selected:{name:string,files?:string[]}[]}} Proposed check list */
export function selection(snapshot, trusted, checks = []) {
  const active = snapshot.rules.filter(r => r.paths.length);
  const reason = fallback(snapshot, active, trusted, checks);
  if (reason) {
    return full(reason);
  }
  const selected = [];
  const leftOut = [];
  for (const check of checks) {
    const rows = active.filter(r => r.rule.selects.includes(check.name));
    if (!rows.length) {
      leftOut.push({ name: check.name, rules: active.map(r => r.rule.kind) });
      continue;
    }
    if (!check.subset || rows.some(r => !r.files)) {
      selected.push({ name: check.name });
    } else {
      const subset = [...new Set(rows.flatMap(r => r.files ?? []))]
        .toSorted()
        .map(p => subsetArgument(p, snapshot.directory));
      if (!subset.length || subset.length > (check.max ?? 4096)) {
        return full('subset limit');
      }
      const files = subset.filter(file => file !== undefined);
      if (files.length !== subset.length) {
        return full('subset outside check directory or unsafe');
      }
      selected.push({ name: check.name, files });
    }
  }
  return selected.length
    ? { mode: 'selected', selected, leftOut }
    : full('empty selection');
}

/** @param {Shadow} snapshot - Observations
 * @param {Shadow['rules']} active - Matching rules
 * @param {Set<string>} trusted - Allowed digests
 * @param {Checks} checks - Effective settings
 * @returns {string|undefined} Why to run the full list */
function fallback(snapshot, active, trusted, checks) {
  const covered = new Set(active.flatMap(r => r.paths));
  if (
    !snapshot.base ||
    !snapshot.target ||
    snapshot.guards.length ||
    !snapshot.paths.length ||
    snapshot.paths.some(p => hard.test(p) || !covered.has(p))
  ) {
    return snapshot.reason ?? 'unsafe or uncovered path';
  }
  if (
    snapshot.reason ||
    !active.length ||
    active.some(
      r => !trusted.has(r.digest) || ruleDigest(r.rule, checks) !== r.digest
    )
  ) {
    return snapshot.reason ?? 'untrusted rule';
  }
}
