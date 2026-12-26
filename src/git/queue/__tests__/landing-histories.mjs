import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { finalizeWorkspace } from '#executor/finalize.mjs';
import { MergeConflictError, git, gitTry } from '#executor/git.mjs';

import { assertCandidate, assertRange } from '../reviewed-range.mjs';

/** @import { Step, Review, Profile, Outcome, Share } from './types.d.ts' */
/** @typedef {Awaited<ReturnType<typeof createHistory>>} History */

/** @param {number} seed - Repeatable start
 * @returns {()=>number} Values from 0 to 1 */
export function random(seed) {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0;

  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Busy histories in few small files, so that most rules get exercised.
 * @type {Profile} */
export const hostile = {
  files: 4,
  lines: 9,
  work: 5,
  target: 5,
  merges: 0.4,
  revert: 0.35,
  part: 0.4,
  tricks: 0.35,
  hot: 0,
  partial: 0.3,
};

/** Both sides also merge older commits of each other, and once each other's tip
 * at the same time, so they end up with several merge bases.
 * @type {Profile} */
export const crossed = {
  ...hostile,
  work: 6,
  target: 6,
  merges: 0.5,
  part: 1.2,
  tricks: 0.2,
  crossed: 0.7,
};

/** What a project sees in a normal week.
 * @type {Profile} */
export const ordinary = {
  files: 40,
  lines: 60,
  work: 4,
  target: 14,
  merges: 0.35,
  revert: 0.02,
  part: 0.25,
  tricks: 0,
  hot: 0.6,
  partial: 0,
};

/** Initialize the seeded checkout. File names and content share a sequence.
 * @param {string} home - Scratch home
 * @param {number} seed - Repeatable start
 * @returns {Promise<{ next: () => number; root: string; options: { cwd: string; env: { PATH: string; HOME: string; TMPDIR: string; GIT_AUTHOR_NAME: string; GIT_AUTHOR_EMAIL: string; GIT_COMMITTER_NAME: string; GIT_COMMITTER_EMAIL: string; }; }; run: (...args: string[]) => Promise<string>; pick: (limit: number) => number; chance: (odds: number) => boolean; sequence: () => number; token: () => string; steps: Step[]; write: (path: string, lines: string[]) => Promise<void>; commit: (name: string, by: Step['by']) => Promise<string>; tracked: () => Promise<string[]>; }>}
 */
const createCheckout = async (home, seed) => {
  const next = random(seed);
  const root = join(home, `history-${seed}`);
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    TMPDIR: home,
    GIT_AUTHOR_NAME: 'Author',
    GIT_AUTHOR_EMAIL: 'author@example.org',
    GIT_COMMITTER_NAME: 'Author',
    GIT_COMMITTER_EMAIL: 'author@example.org',
  };
  const options = { cwd: root, env };
  await git(['init', '-q', '-b', 'main', root], { cwd: home, env });
  /**
   * @param {string[]} args - Git arguments
   * @returns {Promise<string>}
   */
  const run = async (...args) => {
    const out = await git(args, options);

    return out.trim();
  };
  /**
   * @param {number} limit - Exclusive upper bound
   * @returns {number}
   */
  const pick = limit => Math.floor(next() * limit);
  /**
   * @param {number} odds - Probability
   * @returns {boolean}
   */
  const chance = odds => next() < odds;
  let serial = 0;
  const sequence = () => serial++;
  const token = () => `line ${seed}-${sequence()}`;
  /** @type {Step[]} */
  const steps = [];

  /** @param {string} path - File
   * @param {string[]} lines - Content
   * @returns {Promise<void>}
   */
  const write = (path, lines) =>
    writeFile(join(root, path), lines.map(s => `${s}\n`).join(''));

  /** @param {string} name - Subject
   * @param {Step['by']} by - Side
   * @returns {Promise<string>} Commit */
  const commit = async (name, by) => {
    await run('add', '-A');
    await run('commit', '-q', '--allow-empty', '-m', `${by} ${name}`);
    const sha = await run('rev-parse', 'HEAD');
    steps.push({ sha, by });
    return sha;
  };

  /** @returns {Promise<string[]>} Tracked files */
  const tracked = async () => {
    const out = await run('ls-files', '-z');

    return out.split('\0').filter(Boolean);
  };

  return {
    next,
    root,
    options,
    run,
    pick,
    chance,
    sequence,
    token,
    steps,
    write,
    commit,
    tracked,
  };
};

/** Generate edits using the same random stream as history construction.
 * @param {Awaited<ReturnType<typeof createCheckout>>} checkout - Seeded repository
 * @param {Profile} profile - Change probabilities
 * @returns {(by: Step['by']) => Promise<string>}
 */
const createChanges = (
  { next, root, pick, chance, sequence, token, write, commit, tracked },
  profile
) => {
  /** @param {string[]} lines - Content to change in place */
  const edit = lines => {
    const at = 1 + pick(Math.max(1, lines.length - 1));
    const repeated = profile.tricks > 0 && chance(0.25);
    const line = repeated ? 'same' : token();
    const kind = pick(3);
    if (kind === 0 || lines.length < 3) {
      lines.splice(at, 0, line);
    } else if (kind === 1) {
      lines[at] = line;
    } else {
      lines.splice(at, 1);
    }
  };

  /** @param {string} path - Existing file */
  const trick = async path => {
    const file = join(root, path);
    const kind = pick(5);
    if (kind === 0) {
      await rm(file);
    } else if (kind === 1) {
      await rename(file, join(root, `renamed-${sequence()}`));
    } else if (kind === 2) {
      await chmod(file, chance(0.5) ? 0o755 : 0o644);
    } else if (kind === 3) {
      await writeFile(file, `\0${token()}\0`);
    } else {
      await write(`added-${sequence()}`, [token(), token()]);
    }
  };

  /**
   * @param {Step['by']} by - Side that commits
   * @returns {Promise<string>}
   */
  async function change(by) {
    const paths = await tracked();
    const count = 1 + pick(Math.min(3, paths.length));
    for (let i = 0; i < count && paths.length; i++) {
      // Most changes go to a few files.
      const at = Math.floor(next() ** 2 * paths.length);
      const [path] = paths.splice(at, 1);
      if (path === 'CHANGELOG.md') {
        continue;
      }
      const text = await readFile(join(root, path), 'utf8');
      if (chance(profile.tricks) || text.includes('\0')) {
        await trick(path);
      } else {
        const lines = text.split('\n').filter(Boolean);
        edit(lines);
        await write(path, lines);
      }
    }
    if (chance(profile.hot)) {
      const text = await readFile(join(root, 'CHANGELOG.md'), 'utf8');
      await writeFile(join(root, 'CHANGELOG.md'), `${text}- ${token()}\n`);
    }
    return commit('change', by);
  }

  return change;
};

/** Simulate merges, conflict resolutions, reverts and cherry-picks.
 * @param {Awaited<ReturnType<typeof createCheckout>>} checkout - Seeded repository
 * @param {Profile} profile - Resolution probabilities
 * @returns {{ merge: (other: string, by: Step['by'], flags?: string[]) => Promise<string>; repeat: (sha: string, action: 'revert' | 'cherry-pick', by: Step['by']) => Promise<void>; }}
 */
const createMerges = ({ root, run, options, pick, chance, steps }, profile) => {
  /** Settle a conflict like a person would. Some drop a side by mistake.
   * @param {string} path - Conflicting file */
  const settle = async path => {
    const file = join(root, path);
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text === null) {
      await run('rm', '-q', '--cached', '--ignore-unmatch', '--', path);
      return;
    }
    const sloppy = chance(profile.partial) ? pick(2) : 2;
    const merged = text.replaceAll(
      /^<{7} .*\n([\s\S]*?)^={7}\n([\s\S]*?)^>{7} .*\n/gm,
      (_, ours, theirs) => [ours, theirs, ours + theirs][sloppy]
    );
    await writeFile(file, merged);
  };

  /** @param {string} other - Commit to merge
   * @param {Step['by']} by - Side that merges
   * @param {string[]} [flags] - Merge options
   * @returns {Promise<string>}
   */
  async function merge(other, by, flags = ['--no-ff']) {
    const before = await run('rev-parse', 'HEAD');
    const clean = await gitTry(
      ['merge', '-q', '--no-edit', ...flags, other],
      options
    );
    if (clean === null) {
      const list = await run('diff', '--name-only', '--diff-filter=U', '-z');
      for (const path of list.split('\0').filter(Boolean)) {
        await settle(path);
      }
      await run('add', '-A');
      await run('commit', '-q', '--allow-empty', '-m', `${by} merge`);
    } else if (flags.includes('--squash')) {
      await run('commit', '-q', '--allow-empty', '-m', `${by} squash`);
    }
    const sha = await run('rev-parse', 'HEAD');
    if (sha !== before) {
      steps.push({ sha, by });
    }
    return sha;
  }

  /** @param {string} sha - Commit to undo or copy
   * @param {'revert'|'cherry-pick'} action - What to do with it
   * @param {Step['by']} by - Side */
  const repeat = async (sha, action, by) => {
    const flags = action === 'revert' ? ['--no-edit'] : ['--allow-empty'];
    const done = await gitTry([action, ...flags, sha], options);
    if (done === null) {
      await gitTry([action, '--abort'], options);
      return;
    }
    const head = await run('rev-parse', 'HEAD');
    steps.push({ sha: head, by });
  };

  return { merge, repeat };
};

/** Every line is unique except for a few repeated ones, so the origin of a
 * line is known without asking Git.
 * @param {string} home - Scratch directory
 * @param {number} seed - Repeatable history
 * @param {Profile} profile - Size and habits of the project
 * @returns {Promise<{ seed: number; profile: Profile; root: string; options: { cwd: string; env: { PATH: string; HOME: string; TMPDIR: string; GIT_AUTHOR_NAME: string; GIT_AUTHOR_EMAIL: string; GIT_COMMITTER_NAME: string; GIT_COMMITTER_EMAIL: string; }; }; run: (...args: string[]) => Promise<string>; pick: (limit: number) => number; chance: (odds: number) => boolean; steps: Step[]; start: string; change: (by: Step['by']) => Promise<string>; commit: (name: string, by: Step['by']) => Promise<string>; merge: (other: string, by: Step['by'], flags?: string[]) => Promise<string>; repeat: (sha: string, action: 'revert' | 'cherry-pick', by: Step['by']) => Promise<void>; write: (path: string, lines: string[]) => Promise<void>; token: () => string; }>}
 */
export async function createHistory(home, seed, profile) {
  const checkout = await createCheckout(home, seed);
  const { root, options, run, pick, chance, steps, write, token, commit } =
    checkout;
  const change = createChanges(checkout, profile);
  const { merge, repeat } = createMerges(checkout, profile);
  await write('CHANGELOG.md', ['# Changes', '']);
  for (let i = 0; i < profile.files; i++) {
    const size = 3 + pick(profile.lines);
    const lines = [`# file ${i}`, ...Array.from({ length: size }, token)];
    if (profile.tricks && chance(0.5)) {
      lines.splice(1, 0, 'same');
      lines.push('same');
    }
    await write(`file-${i}`, lines);
  }
  const start = await commit('start', 'landing');

  return {
    seed,
    profile,
    root,
    options,
    run,
    pick,
    chance,
    steps,
    start,
    change,
    commit,
    merge,
    repeat,
    write,
    token,
  };
}

/** @param {History} history - Repository
 * @param {string} branch - Side to merge
 * @returns {Promise<string>} Its tip, or an older commit in crossed histories */
const mergeable = async ({ profile, chance, pick, run }, branch) => {
  if (!profile.crossed || !chance(profile.crossed)) {
    return run('rev-parse', branch);
  }
  const list = await run('rev-list', '--first-parent', '-4', branch);
  const commits = list.split('\n');

  return commits[pick(commits.length)];
};

/** @param {History} history - Repository with the work checked out */
const working = async history => {
  const { chance, pick, steps, profile, change, merge, repeat } = history;
  const foreign = steps.filter(step => step.by === 'target');
  if (chance(profile.merges)) {
    const other = await mergeable(history, 'main');
    await merge(other, 'work');
  } else if (foreign.length && chance(profile.tricks / 4)) {
    await repeat(foreign[pick(foreign.length)].sha, 'cherry-pick', 'work');
  } else if (chance(profile.tricks / 8)) {
    await merge('main', 'work', ['--squash']);
  }
  await change('work');
  if (chance(profile.tricks / 3)) {
    await repeat('HEAD', 'revert', 'work');
  }
};

/** @param {History} history - Repository with the target checked out
 * @param {boolean} started - Whether the work has a first part to land
 * @returns {Promise<string|undefined>} Head of a part that landed */
const advancing = async (history, started) => {
  const { chance, pick, profile, run } = history;
  if (started && chance(profile.part / 3)) {
    const head = await mergeable(history, 'work');
    const ways = [['--no-ff'], ['--squash'], ['--ff']];
    await history.merge(head, 'landing', ways[pick(ways.length)]);
    return head;
  }
  const list = await run(
    'rev-list',
    '-6',
    '--no-merges',
    '--min-parents=1',
    'main'
  );
  const recent = list.split('\n').filter(Boolean);
  if (recent.length && chance(profile.revert)) {
    await history.repeat(recent[pick(recent.length)], 'revert', 'target');
  } else {
    await history.change('target');
  }
};

/** Merge the tips into each other. Neither side then has a single last common
 * version.
 * @param {History} history - Repository
 * @returns {Promise<string>} Head of the part that landed */
const exchange = async ({ run, merge }) => {
  const own = await run('rev-parse', 'work');
  const other = await run('rev-parse', 'main');
  await run('switch', '-q', 'work');
  await merge(other, 'work');
  await run('switch', '-q', 'main');
  await merge(own, 'landing');
  return own;
};

/** Grow two sides that merge, land, revert and copy each other.
 * @param {History} history - Repository with a first commit
 * @returns {Promise<Review>} A reviewed range and the target it meets */
export async function grow(history) {
  const { run, pick, chance, start, profile, options } = history;
  await run('branch', 'work');
  const forks = new Set([start]);
  const total = 1 + pick(profile.work) + pick(profile.target + 1);
  let own = 0;
  for (let i = 0; i < total || !own; i++) {
    if (profile.crossed && own && i === Math.ceil(total / 2)) {
      const landed = await exchange(history);
      forks.add(landed);
    }
    const share = profile.work / (profile.work + profile.target);
    if (chance(share) || i >= total) {
      own++;
      await run('switch', '-q', 'work');
      await working(history);
    } else {
      await run('switch', '-q', 'main');
      const landed = await advancing(history, own > 0);
      if (landed) {
        forks.add(landed);
      }
    }
  }
  const head = await run('rev-parse', 'work');
  const base = await run('rev-parse', 'main');
  // A later review can also start where the target was when the work took it.
  const known = await run('merge-base', head, base);
  forks.add(known);
  forks.delete(head);
  const usable = [...forks];
  const fork = usable[pick(usable.length)] ?? start;
  await gitTry(['switch', '-q', '--detach', base], options);
  return { fork, head, base };
}

/** Build a candidate with the real executor and pass it to the leader's check.
 * @param {History} history - Repository
 * @param {Review} review - Reviewed range and target
 * @param {{mergeMethod:string,conflicts:boolean}} policy - Queue settings
 * @returns {Promise<Outcome>} What the queue would do */
export async function land(history, { fork, head, base }, policy) {
  const { root, options, run } = history;
  const { mergeMethod, conflicts } = policy;
  try {
    await assertRange(options, { head, reviewedBase: fork }, base, mergeMethod);
  } catch (error) {
    return { outcome: 'conflict', reason: String(error) };
  }
  /** @type {string[]} */
  let answers = [];
  let hunks = '';
  for (let round = 0; round < 8; round++) {
    await run('switch', '-qfC', 'queue', base);
    const done = await finalizeWorkspace(
      /** @type {any} */ ({
        run: git,
        probe: gitTry,
        worktreeEnv: () => options.env,
      }),
      /** @type {any} */ ({
        workspace: { root, isGit: true, branch: 'queue', baseCommit: base },
        job: {
          id: 'j_queue',
          title: 'Integrate',
          createdBy: 'merge-queue',
          provider: 'claude',
          metadata: {
            deterministic: true,
            replayChange: conflicts,
            mergeMethod,
            mergeHead: head,
            reviewedBase: fork,
            mergeMessage: 'approved',
            answers,
          },
        },
        gitUser: { name: 'Queue', email: 'queue@example.org' },
      })
    );
    await gitTry(['reset', '-q', '--hard'], options);
    if (done.error) {
      const reason = String(done.error);
      const asked = reason.endsWith('new review');

      return { outcome: asked ? 'asked' : 'conflict', reason };
    }
    const open = done.replay?.hunks.filter(
      (/** @type {any} */ h) => h.resolution === undefined
    );
    if (open?.length) {
      // A careful repair keeps the target's lines and adds the new ones.
      const added = open.map((/** @type {any} */ h) => {
        const before = String(h.base).split('\n');
        const lines = String(h.incoming).split('\n');

        return h.main + lines.filter(s => s && !before.includes(s)).join('\n');
      });
      answers = [...answers, ...added];
      hunks += JSON.stringify(open);
      continue;
    }
    if (!done.committed) {
      // The leader refuses to call such work landed.
      const differs = done.replay?.equivalent === false;

      return { outcome: differs ? 'asked' : 'unchanged' };
    }
    const result = await run('rev-parse', 'queue');
    const repaired = done.replay?.equivalent === false;
    await assertCandidate(options, {
      expected: base,
      head: result,
      method: mergeMethod,
      reviewed: head,
      reviewedBase: fork,
      repaired: repaired ? done.replay?.files : undefined,
    });
    return { outcome: 'landed', result, repaired, hunks };
  }
  return { outcome: 'conflict', reason: 'Too many repair rounds' };
}

/** Lines, files and modes of a commit with how often each occurs. A file is
 * known by its first line, so a rename does not lose anything.
 * @param {History} history - Repository
 * @param {string} tree - Commit or tree
 * @param {string[]} [paths] - Limit to these files
 * @returns {Promise<Map<string,number>>} Content */
async function content({ options, run }, tree, paths = []) {
  /** @type {Map<string,number>} */
  const found = new Map();
  /**
   * @param {string} name - Item
   * @returns {Map<string, number>}
   */
  const add = name => found.set(name, (found.get(name) ?? 0) + 1);
  // Prints nothing and exits 1 for a tree without text.
  const text = await gitTry(
    ['grep', '-z', '-e', '', tree, '--', ...paths],
    options
  );
  /** @type {Map<string,string>} */
  const titles = new Map();
  for (const row of (text ?? '').split('\n')) {
    const [file, line] = row.split('\0');
    if (line === undefined) {
      continue;
    }
    const path = file.slice(tree.length + 1);
    const title = titles.get(path) ?? line;
    titles.set(path, title);
    add(line === 'same' ? `${title} has same` : line);
  }
  const files = await run('ls-tree', '-r', '-z', tree, '--', ...paths);
  for (const row of files.split('\0').filter(Boolean)) {
    const [info, path] = row.split('\t');
    const [mode, , blob] = info.split(' ');
    const title = titles.get(path);
    add(`path ${path}`);
    add(title ? `${title} is ${mode}` : `binary ${blob}`);
  }
  return found;
}

/** @param {History} history - Repository
 * @param {string[]} sides - Parents of a merge
 * @returns {Promise<string|undefined>} What Git makes of them, unless a person had to choose */
const automatic = async ({ options }, sides) => {
  const args = ['merge-tree', '--write-tree', ...sides];
  try {
    const out = await git(args, options);

    return out.trim();
  } catch (error) {
    if (error instanceof MergeConflictError) {
      return undefined;
    }
    throw error;
  }
};

/** @param {Map<string,number>} side - Content
 * @param {string} item - Line, file or mode
 * @returns {number}
 */
const count = (side, item) => side.get(item) ?? 0;

/** @param {Map<string,number>[]} sides - Contents
 * @returns {Set<string>} Everything in any of them */
const items = (...sides) => new Set(sides.flatMap(side => [...side.keys()]));

/** What nobody can see in the queue: which side made which change.
 * @param {History} history - Repository
 * @param {Review} review - Reviewed range and target
 * @returns {Promise<{authored:Map<string,Share>,settled:Set<string>,touched:Set<string>}>} The work's own changes, with its copies of target changes, its choices in conflicts, and what the target did since the work last took it */
const origins = async (history, { fork, head, base }) => {
  const { run, steps } = history;
  /** @type {Set<string>} */
  const settled = new Set();
  /** @type {Set<string>} */
  const touched = new Set();
  /** @type {Map<string,Share>} */
  const authored = new Map();
  /** @param {string} range - Revision limit
   * @param {string} not - Known commits
   * @returns {Promise<Set<string>>}
   */
  const list = async (range, not) => {
    const out = await run('rev-list', range, `^${not}`);

    return new Set(out.split('\n').filter(Boolean));
  };
  const later = await list(base, head);
  const inReview = await list(head, fork);
  /** @param {string} item - Changed line
   * @param {{change:number,own:boolean,chosen:boolean}} step - By how many, whether the work did it, and whether a person settled a conflict */
  const record = (item, { change, own, chosen }) => {
    if (!own || chosen) {
      (own ? settled : touched).add(item);
      return;
    }
    const sum = authored.get(item) ?? { net: 0, lost: 0, gained: 0 };
    sum.net += change;
    sum.lost += Math.max(0, -change);
    sum.gained += Math.max(0, change);
    authored.set(item, sum);
  };
  for (const { sha, by } of steps) {
    const parents = await run('show', '-s', '--format=%P', sha);
    const sides = parents.split(' ');
    const own = by === 'work';
    const relevant = (own ? inReview : later).has(sha);
    // A squash landing repeats the work's own change.
    if (!relevant || (by === 'landing' && !sides[1])) {
      continue;
    }
    const now = await content(history, sha);
    // A merge only counts for what its author changed on top of Git's result.
    let source = /** @type {string|undefined} */ (parents);
    if (sides[1]) {
      source = await automatic(history, sides);
    }
    const known = source ? [source] : sides;
    const old = await Promise.all(known.map(side => content(history, side)));
    for (const item of items(now, ...old)) {
      const changes = old.map(side => count(now, item) - count(side, item));
      if (changes.some(Boolean)) {
        record(item, { change: changes[0], own, chosen: !source });
      }
    }
  }
  return { authored, settled, touched };
};

/**
 * @param {string} item - Line, file or mode
 * @returns {boolean}
 */
const isMode = item => / is \d+$/.test(item);

/** Everything in files that the review showed as new.
 * @param {History} history - Repository
 * @param {Review} review - Reviewed range
 * @returns {Promise<Map<any, any>>}
 */
const additions = async (history, { fork, head }) => {
  const out = await history.run(
    'diff-tree',
    '-r',
    '--name-only',
    '--no-renames',
    '--diff-filter=A',
    fork,
    head
  );
  const paths = out.split('\n').filter(Boolean);
  if (!paths.length) {
    return new Map();
  }
  return content(history, head, paths);
};

/** Compare a landing with who changed what. Nothing the target had may
 * disappear, and nothing it removed may return, unless the review showed the
 * work doing so itself. Nothing the work did may go missing either.
 * @param {History} history - Repository
 * @param {Review} review - Reviewed range and target
 * @param {Outcome} landing - Landed commit, conflicts a repair rewrote, and whether another review saw the result
 * @returns {Promise<string[]>} Lost, restored or missing content */
export async function judge(history, review, landing) {
  const { fork, head, base } = review;
  const { result = base, hunks: excused = '', repaired } = landing;
  const [start, reviewed, target, after] = await Promise.all(
    [fork, head, base, result].map(tree => content(history, tree))
  );
  const { authored, settled, touched } = await origins(history, review);
  const fresh = await additions(history, review);
  /**
   * @param {string} item - Changed line
   * @returns {number}
   */
  const shown = item => count(reviewed, item) - count(start, item);
  /** @param {string} item - Changed line
   * @param {number} landed - By how many
   * @returns {boolean}
   */
  const explained = (item, landed) => {
    const side = landed < 0 ? 'lost' : 'gained';
    const size = Math.abs(landed);
    const events = authored.get(item)?.[side] ?? 0;

    return (
      (settled.has(item) || events >= size) &&
      (repaired ||
        item.endsWith(' has same') ||
        Math.sign(landed) * shown(item) >= size ||
        (landed > 0 && count(fresh, item) >= size))
    );
  };
  /**
   * @param {string} item - Changed line
   * @returns {number}
   */
  const landed = item => count(after, item) - count(target, item);
  const wrong = [...items(target, after)].filter(item => {
    // The mode of a file that came or went says nothing new.
    const partial = isMode(item) && !(after.has(item) && start.has(item));
    const change = landed(item);

    return (
      change && !partial && !excused.includes(item) && !explained(item, change)
    );
  });
  const missing = [...authored.keys()].filter(item => {
    const net = authored.get(item)?.net ?? 0;
    const excuse = touched.has(item) || excused.includes(item);
    const unique = !isMode(item) && !item.endsWith(' has same');
    const done = after.has(item) === net > 0;

    return net * shown(item) > 0 && !done && !excuse && unique;
  });

  return [
    ...wrong.map(item => `${landed(item) < 0 ? 'lost' : 'restored'} ${item}`),
    ...missing.map(item => `missing ${item}`),
  ];
}
