import { spawnSync } from 'node:child_process';
import { globSync, statSync } from 'node:fs';

/**
 * Deals the files out by size. The largest are often the slowest, and Node's
 * own `--test-shard` deals them out by name, so its shards differ by chance.
 * This needs no table of times to keep up to date.
 *
 * @param {{path: string, size: number}[]} files - Every test file
 * @param {string} shard - Which part of how many, as in `1/4`
 * @returns {string[]} The files of this shard
 */
export const share = (files, shard) => {
  const [index = 0, total = 0] = shard.split('/').map(Number);
  if (![index, total].every(Number.isInteger) || index < 1 || index > total) {
    throw new Error(`Not a shard: ${shard}`);
  }
  return files
    .toSorted((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1))
    .filter((_, i) => i % total === index - 1)
    .map(({ path }) => path);
};

if (import.meta.main) {
  const [shard = '', ...args] = process.argv.slice(2);
  const patterns = args.filter(arg => arg.includes('*'));
  const files = globSync(patterns).map(path => ({
    path,
    size: statSync(path).size,
  }));
  const mine = share(files, shard);
  if (!mine.length) {
    // Without a file, Node would look for tests by itself.
    throw new Error(`No test files for shard ${shard}`);
  }
  const options = args.filter(arg => !patterns.includes(arg));
  const { status, error } = spawnSync(
    process.execPath,
    ['--test', ...options, ...(options.some(o => o.includes('--test-reporter')) ? [] : ['--test-reporter=spec', '--test-reporter-destination=stdout']), '--test-reporter=./scripts/timing-once.mjs', '--test-reporter-destination=stdout', ...mine],
    { stdio: 'inherit' }
  );
  if (error) {
    throw error;
  }
  process.exitCode = status ?? 1;
}
