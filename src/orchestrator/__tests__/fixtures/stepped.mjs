import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** @import { Spawner } from '../../types.d.ts' */

/**
 * A provider CLI that prints its first events at once and the next ones each
 * time it gets SIGUSR2. It ends with the last.
 *
 * @param {object[][]} steps - The events of each step
 * @returns {string} The script
 */
const steppedCli = steps => `
const steps = ${JSON.stringify(steps)};
const next = () => {
  const lines = steps.shift().map(event => JSON.stringify(event) + '\\n');
  process.stdout.write(lines.join(''), () => {
    if (steps.length === 0) process.exit(0);
  });
};
process.on('SIGUSR2', next);
next();
setTimeout(() => process.exit(), 30_000);
`;

/**
 * Turns that go on only when the test says so. The first step of each has to
 * print something.
 *
 * @param {object[][][]} scripts - The steps of each turn, in order
 * @returns {{ turns: { spoke: Promise<unknown>; next: () => void; }[]; spawn: Spawner; }} The turns so far and the spawner that runs them.
 */
export const steppedTurns = scripts => {
  /** @type {{ spoke: Promise<unknown>, next: () => void }[]} */
  const turns = [];
  /** @type {Spawner} */
  const spawner = (command, _args, options) => {
    const script = steppedCli(scripts[turns.length] ?? [[]]);
    const child = spawn(command, ['-e', script], options);
    turns.push({
      spoke: once(child.stdout, 'data'),
      next: () => child.kill('SIGUSR2'),
    });
    return child;
  };

  return { turns, spawn: spawner };
};
