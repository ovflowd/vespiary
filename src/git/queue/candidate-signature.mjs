import { isVespiaryError } from '#core/errors.mjs';
import { git } from '#executor/git.mjs';

import { forPerson } from './failure-cause.mjs';
import { verifyRange } from './fast-forward.mjs';
import { signer } from './land.mjs';
import { nodeOf } from './unjudged.mjs';

/** @import { access } from './land.mjs' */
/** @import {Job,Project} from '#services/types.d.ts' */
/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {Entry} from './merge.mjs' */

/** Landing refuses a commit without the project's signature. Say so before the
 * checks run and an owner approves it, and name the node that made it.
 * @param {ModuleContext} ctx - Leader
 * @param {Project} p - Git project
 * @param {{e:Entry,job:Job}} work - Entry with a new candidate and its integration
 * @param {Pick<Awaited<ReturnType<typeof access>>,'grant'|'options'>} remote - Remote access */
export async function assertSigned(ctx, p, { e, job }, { grant, options }) {
  const publicKey = await signer(ctx, grant);
  const candidate = String(e.candidate);
  await git(['init', '--bare', '--quiet'], options);
  await git(
    ['fetch', '--quiet', '--no-tags', '--depth=1', '--', p.source, candidate],
    options
  );
  try {
    // Older commits of the work may come from other nodes.
    await verifyRange(options, `${candidate}^!`, publicKey);
  } catch (error) {
    if (!isVespiaryError(error) || error.code !== 'E_CONFLICT') {
      throw error;
    }
    if (!publicKey) {
      throw forPerson(
        'The project needs a signature but has no signing key. Choose a Git profile that signs, or turn off “Require signature”'
      );
    }
    const node = await nodeOf(ctx, job);
    throw forPerson(
      `The commit made on ${node ?? 'the node of the integration'} does not have the signature of the project's key. Update Vespiary on that node or install the key in its signer, then retry`
    );
  }
}
