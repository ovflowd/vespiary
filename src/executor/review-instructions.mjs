import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, sep } from 'node:path';

import { HARDENED_GIT } from './constants.mjs';
import { git } from './git.mjs';
import { unlock } from './review-scratch.mjs';

/** @import { Project } from '#services/types.d.ts' */
/** @import { InstructionFile, Workspace } from './types.d.ts' */

/** Texts an agent CLI reads on its own, as their documentation spells them. */
const TEXTS = new Set([
  '.cursorrules',
  'AGENT.md',
  'AGENTS.local.md',
  'AGENTS.md',
  'AGENTS.override.md',
  'Agents.md',
  'CLAUDE.local.md',
  'CLAUDE.md',
  'CONTEXT.md',
  'Claude.md',
  'GEMINI.md',
  'copilot-instructions.md',
]);

/** Its settings, which can name programs to start. */
const SETTINGS = new Set([
  '.claude.json',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
]);

/** The other texts, in one of the folders below. */
const TEXT_PATH =
  /(?:^|\/)\.(?:agents|claude|codex|copilot|cursor|github|grok|opencode)\/(?:skills(?:\/|$)|(?:instructions|rules)\/.*\.mdc?$)/;

/** Folders that hold nothing else. */
const FOLDERS = new Set([
  '.agents',
  '.claude',
  '.codex',
  '.copilot',
  '.cursor',
  '.grok',
  '.opencode',
]);

/** What Copilot reads in folders that other tools use as well. */
const NESTED = new Set([
  '.github/agents',
  '.github/copilot',
  '.github/extensions',
  '.github/hooks',
  '.github/instructions',
  '.github/lsp.json',
  '.github/mcp.json',
  '.github/prompts',
  '.github/skills',
  '.vscode/mcp.json',
]);

/** Those folders. As a link one would lead to such files under other names. */
const PARENTS = new Set([...NESTED].map(path => path.split('/')[0]));

/** Regular files and links. A submodule holds no files of the commit. */
const MODES = new Set(['100644', '100755', '120000']);
const LINK = '120000';

/**
 * Whether an entry is one that agent CLIs load by themselves, or a folder of
 * them. A page of the project such as `docs/agents.md` is none.
 *
 * @param {string} name - File or folder name
 * @param {string} parent - Name of the folder it is in
 * @returns {boolean} True for instructions and settings of an agent
 */
const loaded = (name, parent) => {
  const own = name.toLowerCase();

  return (
    TEXTS.has(name) ||
    SETTINGS.has(own) ||
    FOLDERS.has(own) ||
    NESTED.has(`${parent.toLowerCase()}/${own}`)
  );
};

/**
 * @param {string} path - Repository path
 * @returns {boolean} Whether it is an instruction or lies in a folder of them
 */
export const isInstruction = path => {
  const names = path.split('/');

  return names.some((name, index) => loaded(name, names[index - 1] ?? ''));
};

/**
 * Whether the reviewer may have the trusted version of an instruction. Settings,
 * hooks, servers and plugins start programs by their path in the repository, and
 * the export has the reviewed ones there.
 *
 * @param {InstructionFile} entry - One of the trusted commit
 * @returns {boolean} True for a text, or a link in place of a whole folder
 */
const isText = ({ mode, path }) => {
  const name = posix.basename(path);

  return (
    isInstruction(path) &&
    !SETTINGS.has(name.toLowerCase()) &&
    (TEXTS.has(name) ||
      TEXT_PATH.test(path) ||
      (mode === LINK && FOLDERS.has(name)))
  );
};

/**
 * A link becomes the file of the same commit that it names, because the export
 * holds the reviewed version there. One to a folder of instructions stays.
 *
 * @param {(args: string[], input?: string) => Promise<string>} run - Git in
 * the repository
 * @param {Map<string, InstructionFile>} tree - Every file of the commit
 * @param {InstructionFile} entry - One of its instructions
 * @returns {Promise<InstructionFile | null>} Null for a link to anything else
 */
const followed = async (run, tree, entry) => {
  if (entry.mode !== LINK) {
    return entry;
  }

  const target = await run(['cat-file', 'blob', entry.id]).catch(() => '/');
  const path = posix.join(posix.dirname(entry.path), target);
  const file = tree.get(path);
  if (file && file.mode !== LINK) {
    return { ...file, path: entry.path };
  }

  return !target.startsWith('/') &&
    !path.startsWith('..') &&
    isInstruction(path)
    ? entry
    : null;
};

/**
 * Where a branch of a project folder is.
 *
 * @param {(args: string[]) => Promise<string>} run - Git in the repository
 * @param {string} branch - Full name of the branch
 * @returns {Promise<string>} The commit
 */
const branchTip = async (run, branch) => {
  const format = '--format=%(refname) %(objectname) %(symref)';
  const found = await run(['for-each-ref', format, branch]);
  const [name, tip, link] = found.split(/[ \n]/, 3);
  // Only a branch of exactly this name counts, and no link.
  if (name !== branch || link) {
    throw new Error(`${branch} is no branch`);
  }

  return tip;
};

/**
 * The instructions a reviewer may follow, without any settings: those of the
 * commit where the work left the project's default branch, never those of the
 * reviewed commit. A project that names no default branch gets none. One on a
 * file server has none to name and gets those of its last pull, which the
 * daemon noted. Files the clone has not loaded are left out.
 *
 * @param {Workspace} workspace - Detached review
 * @param {Pick<Project, 'defaultBranch'> & { snapshot?: string | null }} project - Its
 * project, and the commit of the last pull for one on a file server
 * @param {Record<string, string>} env - The daemon's Git environment
 * @returns {Promise<InstructionFile[]>} What to put into the export, none if
 * there is no such commit
 */
export const trustedInstructions = async (workspace, project, env) => {
  const { commonDir, baseCommit, remote } = workspace;
  const { defaultBranch, snapshot } = project;
  if (!commonDir || !baseCommit || !(snapshot || defaultBranch)) {
    return [];
  }

  /**
   * @param {string[]} args - Git command that only reads objects
   * @param {string} [input] - Its stdin
   * @returns {Promise<string>} Its output
   */
  const run = (args, input) =>
    git(['--no-replace-objects', ...HARDENED_GIT, ...args], {
      cwd: commonDir,
      env: {
        ...env,
        GIT_DIR: commonDir,
        GIT_COMMON_DIR: commonDir,
        GIT_NO_LAZY_FETCH: '1',
      },
      input,
    });
  try {
    let trusted = snapshot;
    if (!trusted) {
      // What the host said, not the clone, whose refs a job can write.
      let tip = workspace.defaultTip;
      if (!remote) {
        tip = await branchTip(run, `refs/heads/${defaultBranch}`);
      }
      if (!tip) {
        return [];
      }
      const shared = await run(['merge-base', tip, baseCommit]);
      trusted = shared.trim();
    }
    const listed = await run(['ls-tree', '-r', '-z', trusted]);
    /** @type {Map<string, InstructionFile>} */
    const tree = new Map();
    for (const line of listed.split('\0').filter(Boolean)) {
      const tab = line.indexOf('\t');
      const [mode, , id] = line.slice(0, tab).split(' ');
      const path = line.slice(tab + 1);
      if (MODES.has(mode)) {
        tree.set(path, { mode, id, path });
      }
    }
    const entries = [];
    for (const entry of tree.values()) {
      if (isText(entry)) {
        const file = await followed(run, tree, entry);
        entries.push(...(file ? [file] : []));
      }
    }
    if (!entries.length) {
      return [];
    }

    const known = await run(
      ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
      `${entries.map(({ id }) => id).join('\n')}\n`
    );
    const blobs = new Set(known.split('\n'));

    return entries.filter(({ id }) => blobs.has(`blob ${id}`));
  } catch {
    return [];
  }
};

/**
 * Names of files are bytes and need not be UTF-8. One character stands for each.
 *
 * @param {string} path - Path with a character for each byte
 * @returns {Buffer} What the file system knows it by
 */
const bytes = path => Buffer.from(path, 'latin1');

/**
 * Removes a file or a folder, also where setup or a package manager closed the
 * folder to changes, as Go does with its modules.
 *
 * @param {string} path - Entry of an export with nothing running in it, with a
 * character for each byte
 * @returns {Promise<void>}
 */
const remove = async path => {
  const options = { recursive: true, force: true };
  try {
    await rm(bytes(path), options);
  } catch {
    await unlock(bytes(dirname(path)).toString());
    await rm(bytes(path), options);
  }
};

/**
 * Takes every instruction and agent setting out of an export, whether it came
 * with the reviewed commit, its setup wrote it or a package brought it. Where
 * the reviewer starts, Git must not find a repository either: the settings of
 * one name programs that Git runs. A `.git` makes one, and so does a `HEAD`
 * with the right files beside it.
 *
 * @param {string} root - The export, with nothing running in it
 * @param {string} cwd - The folder in it where the reviewer starts
 * @returns {Promise<void>}
 */
export const clearInstructions = async (root, cwd) => {
  const start = Buffer.from(cwd).toString('latin1');
  const pending = [Buffer.from(root).toString('latin1')];
  for (const dir of pending) {
    // Git looks in the working folder and in those above it.
    const searched = relative(dir, start).split(sep)[0] !== '..';
    const entries = await readdir(bytes(dir), {
      encoding: 'buffer',
      withFileTypes: true,
    });
    for (const entry of entries) {
      const name = entry.name.toString('latin1');
      const path = join(dir, name);
      const own = name.toLowerCase();
      const isFolder = entry.isDirectory();
      if (
        loaded(name, basename(dir)) ||
        // They hide files from search tools.
        own === '.ignore' ||
        own === '.rgignore' ||
        (PARENTS.has(own) && !isFolder) ||
        (searched && (own === '.git' || (name === 'HEAD' && !isFolder)))
      ) {
        await remove(path);
      } else if (isFolder) {
        pending.push(path);
      }
    }
  }
};

/**
 * Whether the folder of a file is still one of the export. The reviewed commit
 * or its setup can have a link or a file there instead.
 *
 * @param {string} root - The export
 * @param {string} path - Repository path of a file
 * @returns {Promise<boolean>} False if writing it would leave the export
 */
export const fitsInto = async (root, path) => {
  let dir = root;
  for (const name of dirname(path).split('/')) {
    dir = join(dir, name);
    const stat = await lstat(dir).catch(() => null);
    if (!stat) {
      return true;
    }
    if (!stat.isDirectory()) {
      return false;
    }
  }

  return true;
};

/**
 * The instructions a review CLI is handed by name, as it no longer finds them
 * itself.
 *
 * @param {Workspace} workspace - Detached review
 * @returns {string[] | undefined} Paths below its working directory. Undefined
 * for a job that is no review
 */
export const handedInstructions = ({ instructions, root, cwd }) => {
  const below = relative(root, cwd).split(sep).join('/');

  return instructions
    ?.filter(({ mode }) => mode !== LINK)
    .map(({ path }) => posix.relative(below, path))
    .filter(path => !path.startsWith('..'));
};
