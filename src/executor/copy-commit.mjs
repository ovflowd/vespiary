/** @import { Run } from './conflict-hunks.mjs' */

/** Keep the original author and date when replacing just the subject. Both
 * paths go through the same configured signer.
 * @param {Run} run - Protected Git
 * @param {string} commit - Reviewed commit
 * @param {Record<string,string>|undefined} subjects - Generated subjects to repair
 * @param {boolean} [empty] - Allow provisional empty commits */
export async function copyCommit(run, commit, subjects, empty = false) {
  const args = ['commit', ...(empty ? ['--allow-empty'] : [])];
  const subject = subjects?.[commit];
  if (!subject) {
    await run([...args, '-C', commit]);
    return;
  }
  const raw = await run([
    'log',
    '--no-show-signature',
    '-1',
    '--format=%an <%ae>%x00%aI%x00%B',
    commit,
  ]);
  const [author, date, message] = raw.split('\0');
  await run(
    [...args, '--author', author, '--date', date, '-F', '-'],
    message.replace(/^[^\n]*/, () => subject)
  );
}
