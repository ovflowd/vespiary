/**
 * @typedef {object} TreeFile
 * @property {string} path - The path
 * @property {string} [status] - `add`, `modify`, `delete` or `rename`, none for
 * a file that is not a change
 * @property {string} [oldPath] - The path a rename moves it from
 * @property {number} [additions] - Lines added
 * @property {number} [deletions] - Lines removed
 * @property {boolean} [binary] - Whether it is compared as binary
 */

/**
 * @typedef {object} TreeNode
 * @property {'dir' | 'file'} kind - A folder or a file
 * @property {string} name - What the row shows: a file's name, or a folder's
 * with the single folders under it, as `pricing/styles`
 * @property {string} path - The full path, the key of the row
 * @property {TreeNode[]} children - A folder's folders, then its files
 * @property {TreeFile | null} file - A file's change
 * @property {number} files - How many files it holds, itself for a file
 * @property {number} additions - Lines added under it
 * @property {number} deletions - Lines removed under it
 */

/**
 * @typedef {object} TreeRow
 * @property {TreeNode} node - The folder or file
 * @property {number} level - Its depth, 1 for the top
 * @property {number} size - How many rows share its parent
 * @property {number} position - Its place among them, from 1
 * @property {string | null} parent - Its parent folder's path
 */

/**
 * A folder with nothing in it yet.
 *
 * @param {string} name - Its name
 * @param {string} path - Its path
 * @returns {TreeNode} The folder
 */
const folder = (name, path) => ({
  kind: 'dir',
  name,
  path,
  children: [],
  file: null,
  files: 0,
  additions: 0,
  deletions: 0,
});

/**
 * Orders folders before files, each by name.
 *
 * @param {TreeNode} a - One node
 * @param {TreeNode} b - The other
 * @returns {number} Their order
 */
const byKindAndName = (a, b) => {
  if (a.kind !== b.kind) {
    return a.kind === 'dir' ? -1 : 1;
  }

  return a.name.localeCompare(b.name);
};

/**
 * Sorts a folder, merges each run of folders holding only one folder into
 * one row, and adds up its counts.
 *
 * @param {TreeNode} node - The folder
 * @returns {TreeNode} It, finished
 */
const finish = node => {
  if (node.kind === 'file') {
    return node;
  }

  let current = node;

  while (
    current.path &&
    current.children.length === 1 &&
    current.children[0]?.kind === 'dir'
  ) {
    const only = /** @type {TreeNode} */ (current.children[0]);

    current = { ...only, name: `${current.name}/${only.name}` };
  }

  const children = current.children.map(finish).toSorted(byKindAndName);

  return {
    ...current,
    children,
    files: children.reduce((sum, child) => sum + child.files, 0),
    additions: children.reduce((sum, child) => sum + child.additions, 0),
    deletions: children.reduce((sum, child) => sum + child.deletions, 0),
  };
};

/**
 * The folders and files of a change list, as a tree under a root with no
 * name. A folder that holds only one folder shares its row, as
 * `pricing/styles`.
 *
 * @param {TreeFile[]} files - The files
 * @returns {TreeNode} The root
 */
export const buildTree = files => {
  const root = folder('', '');

  for (const file of files) {
    const parts = file.path.split('/');
    const name = /** @type {string} */ (parts.pop());
    let at = root;

    for (const [index, part] of parts.entries()) {
      const path = parts.slice(0, index + 1).join('/');
      let next = at.children.find(
        child => child.kind === 'dir' && child.path === path
      );

      if (!next) {
        next = folder(part, path);
        at.children.push(next);
      }

      at = next;
    }

    at.children.push({
      kind: 'file',
      name,
      path: file.path,
      children: [],
      file,
      files: 1,
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
    });
  }

  return finish(root);
};

/**
 * Whether a file's path, or the path it moves from, holds the filter.
 *
 * @param {TreeNode} node - A file
 * @param {string} filter - The filter, lower case
 * @returns {boolean} True when it does
 */
const fileMatches = (node, filter) =>
  node.path.toLowerCase().includes(filter) ||
  (node.file?.oldPath ?? '').toLowerCase().includes(filter);

/**
 * Keeps the files that match a filter, and the folders that hold one.
 *
 * @param {TreeNode[]} nodes - Folders and files
 * @param {string} filter - The filter, lower case
 * @returns {TreeNode[]} Those that match
 */
const matching = (nodes, filter) =>
  nodes.flatMap(node => {
    if (node.kind === 'file') {
      return fileMatches(node, filter) ? [node] : [];
    }

    const children = matching(node.children, filter);

    return children.length > 0 ? [{ ...node, children }] : [];
  });

/**
 * The rows a tree shows, top to bottom: the files of a closed folder are
 * left out. A filter keeps the files whose path holds it, case ignored, and
 * the folders that hold them.
 *
 * @param {TreeNode} root - The tree
 * @param {{ closed?: Set<string>, filter?: string }} [options] - The paths
 * of the folders closed, and the filter
 * @returns {TreeRow[]} The rows
 */
export const treeRows = (root, options = {}) => {
  const filter = (options.filter ?? '').trim().toLowerCase();
  const closed = options.closed ?? new Set();
  /** @type {TreeRow[]} */
  const rows = [];

  /**
   * Adds a folder's rows.
   *
   * @param {TreeNode[]} nodes - Its children
   * @param {number} level - Their depth
   * @param {string | null} parent - Its path
   */
  const walk = (nodes, level, parent) => {
    for (const [index, node] of nodes.entries()) {
      rows.push({
        node,
        level,
        size: nodes.length,
        position: index + 1,
        parent,
      });

      if (node.kind === 'dir' && !closed.has(node.path)) {
        walk(node.children, level + 1, node.path);
      }
    }
  };

  walk(filter ? matching(root.children, filter) : root.children, 1, null);

  return rows;
};

/**
 * The files of a tree in the order it shows them, every folder open.
 *
 * @param {TreeNode} root - The tree
 * @returns {TreeNode[]} The files
 */
export const treeFiles = root =>
  treeRows(root)
    .map(row => row.node)
    .filter(node => node.kind === 'file');
