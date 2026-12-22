/** @import {Run} from './conflict-hunks.mjs' */

const plain = [
  '--literal-pathspecs',
  'diff',
  '--no-renames',
  '--no-textconv',
  '--no-ext-diff',
];

/** @param {Run} run - Protected Git
 * @param {string} from - Range start
 * @param {string} to - Range end
 * @param {string[]} [paths] - Limit to these files */
export const patch = (run, from, to, paths = []) =>
  run([...plain, '--binary', '-U0', from, to, '--', ...paths]);

/** Keep changed bytes, modes and paths, ignoring only hunk positions and blob identifiers.
 * @param {string} diff - Zero context patch */
export const patchKey = diff =>
  diff
    .replaceAll(/^@@ .*? @@.*$/gm, '@@')
    .replaceAll(/^index [a-f0-9]+\.\.[a-f0-9]+/gm, 'index');

/** @param {Run} run - Protected Git
 * @param {[string,string]} range - Commits or trees
 * @param {Iterable<string>} paths - One file, or all its names
 * @param {string[]} [flags] - More options
 * @returns {Promise<string[]|undefined>} Lines and modes that were removed and added, unknown for a binary file */
export async function changedLines(run, range, paths, flags = []) {
  const diff = await run([...plain, '-U0', ...flags, ...range, '--', ...paths]);
  if (/^Binary files .* differ$/m.test(diff)) {
    return undefined;
  }
  // A file that becomes a link has one section for each.
  return diff.split(/^diff --git /m).flatMap(section => {
    const lines = section.split('\n');
    const start = lines.findIndex(line => line.startsWith('@@ '));
    const header = start < 0 ? lines : lines.slice(0, start);
    const hunks = start < 0 ? [] : lines.slice(start);
    const modes = header.map(line =>
      line
        .replace(/^(?:old|deleted file) mode /, '-mode ')
        .replace(/^new (?:file )?mode /, '+mode ')
    );
    return [
      ...modes.filter(line => /^[-+]mode /.test(line)),
      ...hunks.filter(line => /^[-+]/.test(line)),
    ];
  });
}

/** @param {string[]|undefined} lines - Change of one file
 * @returns {boolean} Whether nothing it finds gets lost */
export const onlyAdds = lines =>
  lines?.every(line => line.startsWith('+')) === true;

/** Lines without a letter or digit, such as a closing brace, are in every file
 * and say nothing about where they came from.
 * @param {string} line - Changed line */
export const telling = line => /[\p{L}\p{N}]/u.test(line);

/** @param {string[]} lines - Change of one file
 * @returns {Map<string,{added:number,removed:number}>} How often each line came and went */
export function tally(lines) {
  const sums = new Map();
  for (const line of lines.filter(telling)) {
    const text = line.slice(1);
    const sum = sums.get(text) ?? { added: 0, removed: 0 };
    sum[line.startsWith('+') ? 'added' : 'removed']++;
    sums.set(text, sum);
  }
  return sums;
}
