import { join } from 'node:path';

import { z } from 'zod';

import { MAX_COMMAND_OUTPUT_BYTES } from '#core/constants.mjs';
import { conflict, VespiaryError } from '#core/errors.mjs';
import { lstatOrNull, readTextFile } from '#core/fs.mjs';
import { parseJsonOrNull } from '#core/text.mjs';

import { mergeBases } from './branches.mjs';
import { loadFiles } from './clone.mjs';
import { MergeConflictError } from './git.mjs';
import { stageAll, stageConflicts } from './stage-files.mjs';
import { worktreeOptions } from './workspace-context.mjs';
import { writeWorktreeFile } from './worktree-files.mjs';

/** @import {GitOptions, Workspace, WorkspaceContext} from './types.d.ts' */

/** Pending work that needs another agent pass. */
export class UnresolvedMerge extends VespiaryError {
  /** @param {string} message - Resolution instructions */
  constructor(message) {
    super('E_CONFLICT', message);
  }
}

/** Author of commits that never reach a branch. */
export const identity = [
  '-c',
  'user.name=Vespiary',
  '-c',
  'user.email=vespiary@localhost',
];
/** A full commit or tree id. */
export const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

const id = z.string().regex(objectId);
const mergeState = z.object({
  tree: id,
  base: id,
  ours: z.union([z.literal('HEAD'), id]),
  // Records of the index: mode, object, stage, tab and path.
  entries: z.array(z.string().regex(/^[0-7]{6} [a-f0-9]{40,64} [1-3]\t/)),
  checkedOut: z.boolean(),
  complete: z.boolean(),
});

/** @typedef {z.infer<typeof mergeState>} MergeState */

/** Twice the longest answer of git, for the quotes of JSON. */
const SAVED_MAX_BYTES = 2 * MAX_COMMAND_OUTPUT_BYTES;

/** Read what the daemon saved in the Git directory of a worktree. Only the
 * exact form counts, and the error never quotes the file.
 * @template T
 * @param {string} file - Path
 * @param {z.ZodType<T>} schema - What the daemon writes there
 * @param {string} what - Its name in the error
 * @returns {Promise<T|null>} Null if there is no such file */
const readSaved = async (file, schema, what) => {
  const text = await readTextFile(file, { maxBytes: SAVED_MAX_BYTES });
  if (text === null) {
    return null;
  }
  const saved = schema.safeParse(parseJsonOrNull(text));
  if (!saved.success) {
    throw conflict(
      `${what} saved in ${file} is not valid. While no job runs, the owner must remove that file. Then retry the job.`
    );
  }
  return saved.data;
};

/** Where the merge the daemon began is saved. */
export const MERGE_FILE = 'vespiary-merge.json';
const IGNORED_FILE = 'vespiary-ignored.json';

/** The merge the daemon began in a checkout.
 * @param {string} gitDir - Private Git directory
 * @returns {Promise<MergeState|null>} Null if there was none */
export const readMerge = gitDir =>
  readSaved(join(gitDir, MERGE_FILE), mergeState, 'The merge');

/**
 * A review or fix can inspect each patch without a Git login. Include the
 * parents at the edge of the range, even for a synthetic comparison base.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Prepared checkout
 * @param {string} base - Resolved comparison commit
 * @param {Record<string,string>} [auth] - Transport environment
 */
export async function loadRange(context, workspace, base, auth) {
  if (!auth || !workspace.repoDir) {
    return;
  }
  const history = await context.run(
    ['rev-list', '--boundary', 'HEAD', `^${base}`],
    worktreeOptions(context, workspace)
  );
  if (history) {
    await loadFiles(
      context,
      workspace.repoDir,
      [history.replaceAll('-', '')],
      auth
    );
  }
}

/** Load the files a merge of two commits reads, which gets no credential.
 * @param {WorkspaceContext} context - Git runner
 * @param {Workspace} workspace - Job worktree
 * @param {string[]} commits - The commits, by any name
 * @param {Record<string,string>} [auth] - Transport environment */
export async function loadMerge(context, workspace, commits, auth) {
  const { repoDir } = workspace;
  if (!repoDir || !auth) {
    return;
  }
  const options = worktreeOptions(context, workspace);
  // The shared clone has a HEAD of its own.
  const tips = await context.run(['rev-parse', ...commits], options);
  const shared = await mergeBases(context, options, commits);
  // An empty line would end the list.
  await loadFiles(context, repoDir, [tips.trim(), ...shared], auth);
}

/** Refreshing divergent commits would make a two-parent commit that neither
 * rebase integration path can replay after another target advance.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {{ rebaseQueue?: boolean }} job - Work being prepared or published
 * @param {{target:string,work?:string}} range - New target and snapshot including any pending merge parent
 * @returns {Promise<string|null>} Shared base for retained work, or null to allow integration */
export const keepLinear = async (
  context,
  options,
  job,
  { target, work = 'HEAD' }
) => {
  if (!job.rebaseQueue) {
    return null;
  }
  const ancestor = await context.probe(
    ['merge-base', '--is-ancestor', 'HEAD', target],
    options
  );
  if (ancestor !== null) {
    return null;
  }
  // A continuation can start on a parent's branch with the newer target
  // recorded as its base even though that target is absent from the branch.
  const shared = await context.run(['merge-base', target, work], options);
  return shared.trim();
};

/** Compute a merge without moving the branch or touching the index.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} ours - Job snapshot
 * @param {string} base - Updated target
 * @returns {Promise<{ tree: string; entries: string[]; }>}
 * The result tree and any unresolved index entries.
 */
export async function mergeTree(context, options, ours, base) {
  try {
    const tree = await context.run(
      [
        '-c',
        'merge.conflictStyle=zdiff3',
        'merge-tree',
        '--write-tree',
        '-z',
        '--no-messages',
        ours,
        base,
      ],
      options
    );
    return { tree: tree.split('\0')[0].trim(), entries: [] };
  } catch (error) {
    if (!(error instanceof MergeConflictError)) {
      throw error;
    }
    return { tree: error.tree, entries: error.entries };
  }
}

/**
 * @param {string|null} [gitDir] - Private Git directory
 * @returns {Promise<Set<string>>}
 * Paths excluded from broad staging, empty when there is no protection list.
 */
const protectedPaths = async gitDir => {
  if (!gitDir) {
    return new Set(/** @type {string[]} */ ([]));
  }
  const paths = await readSaved(
    join(gitDir, IGNORED_FILE),
    z.array(z.string()),
    'The list of ignored files'
  );
  return new Set(paths ?? []);
};

/** Only an explicit addition may promote previously ignored work.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {string|null} gitDir - Private Git directory
 * @returns {Promise<string | void>}
 * The staging command outcome for the selected set of files.
 */
export async function addWork(context, options, gitDir) {
  const paths = await protectedPaths(gitDir);
  if (context.isolated) {
    return stageAll(context, options, paths);
  }
  if (!paths.size) {
    return context.run(['add', '-A'], options);
  }
  const others = await context.run(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    options
  );
  const files = others.split('\0').filter(path => path && !paths.has(path));
  await context.run(['add', '-u'], options);
  if (files.length) {
    await context.run(
      [
        '--literal-pathspecs',
        'add',
        '--pathspec-from-file=-',
        '--pathspec-file-nul',
      ],
      { ...options, input: [...files, ''].join('\0') }
    );
  }
}

/** Include file/directory replacements in both directions.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string} tree - Incoming tree or range
 * @param {string|null} [gitDir] - Retained worktree metadata */
export async function protectIgnored(context, options, tree, gitDir) {
  const ignored = await context.run(
    ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'],
    options
  );
  const paths = await protectedPaths(gitDir);
  if (paths.size) {
    const list = await context.run(['ls-files', '--others', '-z'], options);
    const others = new Set(list.split('\0'));
    for (const path of paths) {
      if (!others.has(path)) {
        paths.delete(path);
      }
    }
  }
  for (const path of ignored.split('\0').filter(Boolean)) {
    paths.add(path);
  }
  if (!paths.size) {
    return;
  }
  if (gitDir && ignored) {
    await writeWorktreeFile(gitDir, IGNORED_FILE, JSON.stringify([...paths]));
  }
  const incoming = await context.run(
    tree.includes('..')
      ? ['log', '--format=', '--name-only', '--no-renames', '-z', tree, '--']
      : ['ls-tree', '-rz', '--name-only', tree],
    options
  );
  const files = new Set(incoming.split('\0'));
  const directories = new Set();
  for (const path of files) {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      directories.add(path.slice(0, i));
    }
  }
  for (const path of paths) {
    const parts = path.split('/');
    if (
      directories.has(path) ||
      parts.some((_, i) => files.has(parts.slice(0, i + 1).join('/')))
    ) {
      throw conflict('Base update would overwrite ignored work');
    }
  }
}

/**
 * @param {string} base - Incoming commit
 * @returns {string} A confirmation filename scoped to the target base.
 */
export const confirmationFile = base => `merge-resolved-${base}`;

/** @param {string} base - Current target
 * @param {boolean} conflicts - Whether resolution is needed
 * @param {boolean} finished - Whether the conflicts are all that is left to do
 * @returns {string}
 * Guidance for the agent about staged changes and remaining checks.
 */
export const mergeInstructions = (base, conflicts, finished) => {
  const next = conflicts
    ? `Resolve conflicts on disk and remove all conflict markers. After resolving ALL binary and structural conflicts (including deletions), confirm the on-disk result with touch "$TMPDIR/${confirmationFile(base)}".`
    : 'Preserve the merged changes.';
  const [before, checks] =
    conflicts && finished
      ? [
          ' An earlier run finished this job. Its work is in this checkout, so do not start over.',
          'Rerun only the checks that the files in conflict affect, not all of them.',
        ]
      : ['', 'Rerun checks on this tree.'];
  return `The executor merged base ${base}.${before} ${next} ${checks} The executor stages and commits the result.`;
};

/** Return only marker fragments, even for blobs larger than the command output limit.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {{tree?:string,path:string,pattern:string,textOnly?:boolean}} search - Marker search
 * @returns {Promise<string>}
 * Matching output from the selected tree or staged index.
 */
const markers = (context, options, { tree, path, pattern, textOnly }) => {
  return context.run(
    [
      'grep',
      textOnly ? '-I' : '-a',
      '-h',
      '-o',
      '--no-color',
      '--no-line-number',
      ...(tree ? [] : ['--cached']),
      '-E',
      pattern,
      ...(tree ? [tree] : []),
      '--',
      `:(literal)${path}`,
    ],
    { ...options, allowNoMatch: true }
  );
};

/**
 * @param {string} base - Incoming commit
 * @returns {string} A pattern anchored to the expected closing marker.
 */
const closing = base => `^>+ ${base}(:|\r?$)`;

/** Stage text resolutions and explicitly confirmed marker-free conflicts.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Job worktree
 * @param {string|null} gitDir - Private Git directory
 * @param {{jobId:string,pending?:string}} merge - Scratch owner and pending parent */
export async function stageWork(context, options, gitDir, { jobId, pending }) {
  const unmerged = await context.run(
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    options
  );
  if (unmerged) {
    if (!pending) {
      throw new UnresolvedMerge('Missing pending merge parent');
    }
    const confirmation = await lstatOrNull(
      join(context.paths.job(jobId).scratch, confirmationFile(pending))
    );
    for (const path of unmerged.split('\0').filter(Boolean)) {
      if (confirmation?.isFile()) {
        break;
      }
      const found = await markers(context, options, {
        tree: 'AUTO_MERGE',
        path,
        pattern: closing(pending),
        textOnly: true,
      });
      if (!found) {
        throw new UnresolvedMerge(
          `After resolving all marker-free conflicts, explicitly confirm with touch "$TMPDIR/${confirmationFile(pending)}" or stage the resolutions with git add or git rm`
        );
      }
    }
    if (context.isolated) {
      await stageConflicts(context, options);
    } else {
      await context.run(
        [
          '--literal-pathspecs',
          'add',
          '-A',
          '--pathspec-from-file=-',
          '--pathspec-file-nul',
        ],
        { ...options, input: unmerged }
      );
    }
  }
  const tree = await context.run(['write-tree'], options);
  const index = tree.trim();
  // The job knows this name before, and can write a ref of its choice there.
  await context.run(
    [
      'update-ref',
      '--no-deref',
      `refs/worktree/vespiary-index/${index}`,
      index,
    ],
    options
  );
  await addWork(context, options, gitDir);
  if (pending) {
    await checkMarkers(context, options, gitDir, pending);
  }
}

/** Inspect the staged blobs directly, including files marked -diff.
 * Git's opening and closing lines carry labels, unlike a Setext underline.
 * @param {WorkspaceContext} context - Git runner
 * @param {GitOptions} options - Checkout
 * @param {string|null} gitDir - Private Git directory
 * @param {string} pending - Incoming parent
 */
const checkMarkers = async (context, options, gitDir, pending) => {
  let state = null;
  if (gitDir) {
    state = await readMerge(gitDir);
  }
  let entries = state?.entries ?? [];
  if (state?.base !== pending) {
    const undo = await context.run(
      ['ls-files', '--resolve-undo', '-z'],
      options
    );
    entries = undo.split('\0');
  }
  const tree = state?.base === pending ? state.tree : 'AUTO_MERGE';
  const paths = new Set(
    entries.map(entry => entry.slice(entry.indexOf('\t') + 1))
  );
  for (const path of paths) {
    if (!path) {
      continue;
    }
    const original = await markers(context, options, {
      tree,
      path,
      pattern: closing(pending),
    });
    const size = original.indexOf(' ');
    if (size < 1) {
      continue;
    }
    const pattern = `^(<{${size}}|>{${size}})( |\r?$)`;
    const staged = await markers(context, options, {
      path,
      pattern,
    });
    if (staged) {
      throw new UnresolvedMerge(
        'Check merged files for unresolved conflict markers'
      );
    }
  }
};
