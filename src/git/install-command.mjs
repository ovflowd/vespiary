import { reader } from './followup-places.mjs';
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Project} from '#services/types.d.ts' */

/** The command that installs exactly what a lockfile names, where the package
 * manager has one that all its versions know.
 * @type {[string, string[]][]} */
const lockfiles = [
  ['package-lock.json', ['npm', 'ci']],
  ['npm-shrinkwrap.json', ['npm', 'ci']],
  ['pnpm-lock.yaml', ['pnpm', 'install', '--frozen-lockfile']],
  ['yarn.lock', ['yarn', 'install']],
  ['bun.lock', ['bun', 'install', '--frozen-lockfile']],
];

/** @param {Pick<ModuleContext,'paths'|'env'>} ctx - Daemon
 * @param {Pick<Project,'name'|'sourceKind'|'defaultBranch'>} project - Any project
 * @returns {Promise<string[]|null>} How to install its packages, or null without a package.json in this node's clone */
export async function installCommand(ctx, project) {
  if (project.sourceKind !== 'git') {
    return null;
  }
  const read = reader(
    /** @type {ModuleContext} */ (ctx),
    ctx.paths.repo(project.name)
  );
  const branch = project.defaultBranch
    ? `refs/remotes/origin/${project.defaultBranch}`
    : 'HEAD';
  const tree = await read(['ls-tree', '--name-only', branch]);
  const files = new Set(tree?.out.split('\n'));
  if (!files.has('package.json')) {
    return null;
  }
  const locked = lockfiles.find(([file]) => files.has(file));
  return locked?.[1] ?? ['npm', 'install'];
}
