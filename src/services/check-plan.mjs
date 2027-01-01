/** What a change can probably do without: the reviewer's block, the floor that
 * no agent can go below, and how sure Vespiary can be. */

import { scrubText } from '#core/scrub.mjs';
import { onOneLine, truncate } from '#core/text.mjs';

/** @import { Step } from './check-steps.mjs' */
/** `sure` is the reviewer's number, that nothing left out would fail.
 * @typedef {{how:'skip'|'only',sure:number,text:string}} Proposal */
/** What code knows about one step for one change.
 * @typedef {{when:boolean,editsTests:string[],deletesTest:boolean,files?:string[],required:boolean,red?:boolean,failedHere:boolean,wrongHere:boolean,runs:number,unclear:boolean,waiting:boolean,usualMs:number|null,failed:number,stopped:number}} StepFacts */
/** `later` is left to after landing by the project's own setting.
 * @typedef {{name:string,how:'skip'|'only'|'later',sure:number|null,text:string,files?:string[],stopped:number}} Left */
/** @typedef {{left:Left[],kept:{name:string,why:string}[],of:number}} Choice */

const OPEN = '```vespiary-plan';
const REVIEW = '```vespiary-review';
const TEXT_MAX = 200;
const LINE = /^([^:]{1,60}): (skip|only) (\d{1,3})(?: (.*))?$/;

/** The numbers below are guesses. */
/** Commits with a result below which nothing is left out. */
export const RUNS_MIN = 10;
/** A faster step is not worth a risk. */
const QUICK_MS = 60_000;
/** What the risks of all that is left out may add up to, in percent. */
const RISK_MAX = 10;
/** Earlier choices with a result before they limit what is shown. */
export const TRIED_MIN = 10;

/** @param {string[]} lines - A report
 * @returns {[number,number]|undefined} Where its one plan block begins and ends */
function blockOf(lines) {
  const start = lines.indexOf(OPEN);
  if (start < 0 || lines.lastIndexOf(OPEN) !== start) {
    return;
  }
  const end = lines.indexOf('```', start + 1);
  return end < 0 ? undefined : [start, end];
}

/** @param {string} line - Of a report
 * @returns {boolean} Whether it says nothing */
const blank = line => !line.trim();

/** The reasons of a plan are not the prose of the review. Only a reviewer that
 * was asked for one has them, and only a well formed block right before the
 * findings counts, or the block could hide that the review was not done.
 * @param {string} report - Of the reviewer
 * @param {string|null|undefined} prompt - What it was asked
 * @returns {string} The report as its prose is judged */
export function withoutPlan(report, prompt) {
  if (!prompt?.includes(OPEN)) {
    return report;
  }
  const lines = report.trimEnd().split(/\r?\n/);
  const block = blockOf(lines);
  if (!block) {
    return report;
  }
  const [start, end] = block;
  const review = lines.lastIndexOf(REVIEW);
  const formed =
    review > end &&
    lines.slice(end + 1, review).every(blank) &&
    lines
      .slice(start + 1, end)
      .every(line => blank(line) || LINE.test(line.trim()));
  return formed ? lines.toSpliced(start, end - start + 1).join('\n') : report;
}

/** Folders that name a part of the code, at most. */
const PART_DEPTH = 4;

/** @param {string[]} paths - Changed files
 * @returns {string} The deepest folder that holds all of them, empty for the top */
export function partOf(paths) {
  const [first = [], ...rest] = paths.map(path => path.split('/').slice(0, -1));
  let depth = Math.min(first.length, PART_DEPTH);
  for (const folders of rest) {
    let same = 0;
    while (same < depth && folders[same] === first[same]) {
      same++;
    }
    depth = same;
  }
  return first.slice(0, depth).join('/');
}

/** Manifests, lock files and what sets up a test run, beside the protected
 * paths of the queue. Here a file too many only means that more is checked. */
const BUILD_FILES = [
  /(?:^|\/)(?:package\.swift|package\.resolved|mix\.exs|pubspec\.yaml|packages\.config|global\.json|nuget\.config|environment\.ya?ml)$/i,
  /(?:^|\/)(?:cmakelists\.txt|cmakepresets\.json|meson\.build|meson\.options|meson_options\.txt|configure|configure\.ac)$/i,
  /(?:^|\/)(?:build|build\.bazel|module\.bazel|workspace|workspace\.bazel|\.bazelrc|\.bazelversion|go\.work|go\.work\.sum)$/i,
  /(?:^|\/)(?:podfile|cartfile|cartfile\.resolved|gradle\.properties|rust-toolchain|rust-toolchain\.toml|build\.zig|build\.zig\.zon)$/i,
  /(?:^|\/)(?:deps\.edn|project\.clj|rebar\.config|cabal\.project|stack\.yaml|project\.toml|manifest\.toml|gleam\.toml|shard\.yml)$/i,
  /(?:^|\/)(?:description|vcpkg\.json|conanfile\.(?:txt|py)|cpanfile|\.rspec|\.sdkmanrc|\.java-version|\.bun-version|\.go-version|\.env(?:\.[^/]+)?)$/i,
  /\.(?:lock|lockfile|lockb|lock\.json|versions\.toml|csproj|fsproj|vbproj|vcxproj|slnx?|props|targets|cabal|gemspec|podspec|bzl|nix|cmake|sbt)$/i,
  /(?:^|\/)(?:constraints[^/]*\.txt|requirements[^/]*\.in|requirements\/[^/]+\.(?:txt|in))$/i,
  /\.setup\.[cm]?[jt]sx?$/i,
  /(?:^|\/)(?:setup[-_]?tests?|global[-_]?(?:setup|teardown)|(?:test|spec|rails)[-_]helper)\.[a-z]+$/i,
  /(?:^|\/)(?:tests?|specs?|__tests__)\/(?:.*\/)?setup\.[a-z]+$/i,
];

/** @param {string} path - Of a changed file
 * @returns {boolean} Whether every check counts as needed for it */
export const setsUpChecks = path => BUILD_FILES.some(name => name.test(path));

/** Only one block, right before the findings at the end of the report, counts,
 * so that a quoted one plans nothing. A broken plan is no plan.
 * @param {string} report - Of the reviewer
 * @param {Set<string>} names - Steps that may be left out
 * @returns {Map<string,Proposal>} What the reviewer would not run, by step */
export function parsePlan(report, names) {
  const lines = report.trimEnd().split(/\r?\n/);
  const none = new Map();
  const block = blockOf(lines);
  if (!block || lines.at(-1) !== '```') {
    return none;
  }
  const [start, end] = block;
  const next = lines.findIndex((line, i) => i > end && line.trim() !== '');
  if (lines[next] !== REVIEW || lines.lastIndexOf(REVIEW) !== next) {
    return none;
  }
  return proposalsIn(lines.slice(start + 1, end), names);
}

/** The author of a job names what its own run does without. Only a block that
 * ends its last message counts, so that a quoted one says nothing.
 * @param {string} report - Of the author
 * @param {Set<string>} names - Steps that it may leave out
 * @returns {Map<string,Proposal>} What it would not run, by step */
export function parseJobPlan(report, names) {
  const lines = report.trimEnd().split(/\r?\n/);
  const block = blockOf(lines);
  return block && block[1] === lines.length - 1
    ? proposalsIn(lines.slice(block[0] + 1, block[1]), names)
    : new Map();
}

/** @param {string[]} lines - Inside a plan block
 * @param {Set<string>} names - Steps that may be named
 * @returns {Map<string,Proposal>} Them, none if one line is wrong */
function proposalsIn(lines, names) {
  /** @type {Map<string,Proposal>} */
  const plan = new Map();
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const [, name, how, sure, text = ''] = LINE.exec(line.trim()) ?? [];
    if (!names.has(name) || plan.has(name) || Number(sure) > 100) {
      return new Map();
    }
    plan.set(name, {
      how: /** @type {Proposal['how']} */ (how),
      sure: Number(sure),
      text: text.trim(),
    });
  }
  return plan;
}

/** @param {{setupCommand?:string|null}} project - Its setup
 * @param {Step[]} steps - All steps
 * @returns {string[]} The commands whose files count like settings of a check */
export const commandsOf = ({ setupCommand }, steps) => [
  ...steps.flatMap(({ command, subset, whole }) =>
    [command, subset, whole].flatMap(argv => (argv ? [argv.join(' ')] : []))
  ),
  setupCommand ?? '',
];

/** @param {Step} step - One step
 * @returns {boolean} Whether a plan or the project's settings can leave it out */
export const plannable = step => step.run !== 'always';

/** @param {string} text - Of a reviewer
 * @returns {string} One short line without secrets */
const shown = text => truncate(onOneLine(scrubText(text, Infinity)), TEXT_MAX);

/** The reasons for which no agent can leave a step out, the strongest first.
 * `whole` also forbids to run only some of its test files.
 * @param {StepFacts} facts - What code knows
 * @param {Step} step - The step
 * @param {{how:Left['how'],all:string|undefined,alone?:boolean}} asked - What
 * would be done, why every check runs if so, and whether it can land without a
 * person
 * @returns {{why:string,whole:boolean}[]} Those that apply */
function floorsOf(facts, step, { how, all, alone }) {
  /** @type {[unknown,string,boolean?][]} */
  const rules = [
    [all, shown(String(all)), true],
    [facts.when, 'the change touches what it watches'],
    [facts.required, 'GitHub may require it'],
    [
      alone && !step.skipAlone,
      'it can land without a person, and the list keeps the check for that',
      true,
    ],
    [facts.failedHere, 'it failed in this work before'],
    [
      facts.wrongHere,
      'it was wrongly left out for this part of the code',
      true,
    ],
    [facts.red, 'it failed on the target and has not passed there since', true],
    [
      step.selects && !step.whole,
      'it picks its own tests and no command runs all of them',
      true,
    ],
    [facts.deletesTest, 'the change removes one of its tests', true],
    [
      how === 'skip' && facts.editsTests.length,
      'the change edits its tests',
      true,
    ],
    [facts.runs < RUNS_MIN, 'there are too few results of it', true],
    [facts.unclear, 'it ended without a result since it last passed', true],
    [facts.waiting, 'there is no later result since it was left out', true],
    [
      facts.usualMs !== null && facts.usualMs < QUICK_MS,
      'it takes less than a minute',
      true,
    ],
  ];
  return rules.flatMap(([holds, why, whole = false]) =>
    holds ? [{ why, whole }] : []
  );
}

/** @param {Step} step - A step that is not set to always
 * @param {StepFacts} facts - What code knows
 * @param {Proposal|undefined} proposal - What the reviewer said
 * @param {{all?:string,alone?:boolean}} change - Why every check runs, if so,
 * and whether it can land without a person
 * @returns {{left?:Left,why?:string}} Whether it is left out, or why not */
function judged(step, facts, proposal, { all, alone }) {
  const how = proposal?.how ?? 'later';
  const only = how === 'only';
  if (only && !(step.subset && facts.files)) {
    return { why: 'the files to run are not all tests of it' };
  }
  const floors = floorsOf(facts, step, { how, all, alone });
  // Some reasons allow a part of the step, if the project says so.
  const floor =
    only && step.shorten ? floors.find(rule => rule.whole) : floors[0];
  if (floor) {
    return { why: floor.why };
  }
  return {
    left: {
      name: step.name,
      how,
      sure: proposal?.sure ?? null,
      // Of `only`, the text names the files.
      text: only || !proposal ? '' : shown(proposal.text),
      ...(only && {
        files: [...new Set([...(facts.files ?? []), ...facts.editsTests])],
      }),
      stopped: facts.stopped,
    },
  };
}

/** @param {Left} item - Left out
 * @returns {number} Its risk in percent, none that anybody estimated */
const riskOf = item => (item.sure === null ? 0 : 100 - item.sure);

/** What the queue could leave out. Without the reviewer's word, only what the
 * project itself set to after landing.
 * @param {Step[]} steps - All steps of the project
 * @param {StepFacts[]} facts - In their order
 * @param {{proposals:Map<string,Proposal>,all?:string,alone?:boolean}} change
 * What the reviewer said, why every check runs if so, and whether it can land
 * without a person
 * @returns {Choice} What would be left out, and why the rest is not */
export function choose(steps, facts, { proposals, all, alone }) {
  /** @type {Left[]} */
  const left = [];
  /** @type {Choice['kept']} */
  const kept = [];
  for (const [index, step] of steps.entries()) {
    const proposal = proposals.get(step.name);
    if (!plannable(step) || (!proposal && step.run !== 'after-landing')) {
      continue;
    }
    const result = judged(step, facts[index], proposal, { all, alone });
    if (result.left) {
      left.push(result.left);
    } else {
      kept.push({ name: step.name, why: String(result.why) });
    }
  }
  const keep =
    /** @type {(item:Left,why:string)=>void} */
    (item, why) => {
      left.splice(left.indexOf(item), 1);
      kept.push({ name: item.name, why });
    };
  const riskiest = left.toSorted((a, b) => riskOf(b) - riskOf(a));
  let risk = riskiest.reduce((sum, item) => sum + riskOf(item), 0);
  for (const item of riskiest) {
    if (risk <= RISK_MAX) {
      break;
    }
    keep(item, 'all that is left out would be too much of a risk');
    risk -= riskOf(item);
  }
  if (left.filter(item => item.how !== 'only').length === steps.length) {
    const time = /** @type {(item:Left)=>number} */ (
      item =>
        facts[steps.findIndex(step => step.name === item.name)].usualMs ??
        Infinity
    );
    const [quickest] = left.toSorted((a, b) => time(a) - time(b));
    keep(quickest, 'something has to run');
  }
  return { left, kept, of: steps.length };
}

/** Never more than the reviewer's number, and, once there is enough to go by,
 * never more than earlier choices held. A number about checks that nobody
 * judged would claim something nobody knows.
 * @param {Left[]} left - What would be left out
 * @param {{held:number,tried:number}} record - Earlier choices with a result
 * @returns {number|null} In percent, or nothing unless all of it was estimated */
export function sureness(left, { held, tried }) {
  if (!left.length || left.some(item => item.sure === null)) {
    return null;
  }
  const risk = left.reduce((sum, item) => sum + riskOf(item), 0);
  const estimate = Math.max(0, 100 - risk);
  return tried < TRIED_MIN
    ? estimate
    : Math.min(estimate, Math.floor((100 * held) / tried));
}

/** @param {number|null} ms - A usual time
 * @returns {string} It in words */
const usual = ms => {
  if (ms === null) {
    return 'time unknown';
  }
  return ms < QUICK_MS
    ? 'under a minute'
    : `about ${Math.round(ms / QUICK_MS)} min`;
};

/** What the reviewer is asked, with what the history says about each check.
 * @param {Step[]} steps - All steps of the project
 * @param {Pick<StepFacts,'usualMs'|'runs'|'failed'|'stopped'>[]} facts - In their order
 * @returns {string|undefined} Nothing if no check can be left out */
export function planNote(steps, facts) {
  const lines = steps.flatMap((step, i) => {
    if (!plannable(step)) {
      return [];
    }
    const { usualMs, runs, failed, stopped } = facts[i];
    const tests = step.subset
      ? `; can run single test files matching ${step.tests.join(' ')}`
      : '';
    return [
      `- ${step.name}: ${truncate(onOneLine(scrubText(step.command.join(' '), Infinity)), TEXT_MAX)} (${usual(usualMs)}; failed on ${failed} of ${runs} landed commits; stopped ${stopped} changes before landing${tests})`,
    ];
  });
  if (!lines.length) {
    return;
  }
  return [
    'Also say which of the checks below this change cannot make fail. The merge queue may leave those out before it lands and run them only afterwards, so name a check only if you are sure.',
    `Put one block directly before the ${REVIEW.slice(3)} block, with one line for each check that is not needed, or only in part, and no line for one that has to run:`,
    `${OPEN}\n<name>: skip <0-100> <one sentence why>\n<name>: only <0-100> <test files, separated by spaces>\n\`\`\``,
    'The number is how sure you are that nothing left out would fail. Leave the block out if you are not sure.',
    'Checks:',
    ...lines,
  ].join('\n');
}
