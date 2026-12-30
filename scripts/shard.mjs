import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Seconds of a test file that is not in the list of slow ones. */
const USUAL = 1.3;
const LIST = join(import.meta.dirname, '../test/slow-files.json');

/**
 * Deals the files out so that every shard takes about as long: the slowest
 * first, each to the shard with the least to do. Node's own `--test-shard`
 * deals them out by name, and its shards differ by chance.
 *
 * @param {string[]} files - Every test file
 * @param {string} shard - Which part of how many, as in `1/4`
 * @param {Record<string, number>} slow - Seconds of the slow ones
 * @param {number} [usual] - Seconds of any other
 * @returns {string[]} The files of this shard, the slowest first
 */
export const share = (files, shard, slow, usual = USUAL) => {
  const [index = 0, total = 0] = shard.split('/').map(Number);
  if (![index, total].every(Number.isInteger) || index < 1 || index > total) {
    throw new Error(`Not a shard: ${shard}`);
  }
  /** @type {{seconds: number, files: string[]}[]} */
  const shards = Array.from({ length: total }, () => ({
    seconds: 0,
    files: [],
  }));
  /**
   * @param {string} file - A test file
   * @returns {number} How long it takes
   */
  const seconds = file => slow[file] ?? usual;
  for (const file of files.toSorted(
    (a, b) => seconds(b) - seconds(a) || (a < b ? -1 : 1)
  )) {
    const least = shards.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.seconds += seconds(file);
    least.files.push(file);
  }
  return shards[index - 1].files;
};

if (import.meta.main) {
  const [shard = '', ...args] = process.argv.slice(2);
  const patterns = args.filter(arg => arg.includes('*'));
  const slow = JSON.parse(readFileSync(LIST, 'utf8'));
  const mine = share(globSync(patterns), shard, slow);
  if (!mine.length) {
    // Without a file, Node would look for tests by itself.
    throw new Error(`No test files for shard ${shard}`);
  }
  const options = args.filter(arg => !patterns.includes(arg));
  if (!options.some(option => option.startsWith('--test-reporter='))) {
    options.push('--test-reporter=spec', '--test-reporter-destination=stdout');
  }
  const { status, error } = spawnSync(
    process.execPath,
    [
      '--test',
      ...options,
      `--test-reporter=${join(import.meta.dirname, 'slow-files.mjs')}`,
      '--test-reporter-destination=stdout',
      ...mine,
    ],
    { stdio: 'inherit' }
  );
  if (error) {
    throw error;
  }
  process.exitCode = status ?? 1;
}
