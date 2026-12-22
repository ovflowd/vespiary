import { apiBase, apiIdentity } from '#git/hosts.mjs';

export const id = '071_issue_endpoints';
export const sqlite = '';
export const postgres = '';

/** An account edited since the snapshot could point elsewhere. Leave such
 * links unbound until an authorized user explicitly links the issue again.
 * @param {import('../types.d.ts').Queryable} db - Migration transaction */
export async function backfill(db) {
  const accounts = await db.all(
    'SELECT id,host,host_type,api_url,updated_at FROM git_accounts'
  );
  const byId = new Map(accounts.map(row => [row.id, row]));
  const jobs = await db.all(
    'SELECT id,issue_links FROM jobs WHERE issue_links IS NOT NULL'
  );
  for (const job of jobs) {
    const links =
      typeof job.issue_links === 'string'
        ? JSON.parse(job.issue_links)
        : job.issue_links;
    if (!Array.isArray(links?.issues)) {
      continue;
    }
    let changed = false;
    for (const item of links.issues) {
      const account = byId.get(item?.connectionId);
      if (
        !account ||
        item.endpoint !== undefined ||
        account.host !== item.domain ||
        account.host_type !== item.host ||
        !(Number(account.updated_at) < item.refreshedAt)
      ) {
        continue;
      }
      const api = apiBase({
        host: account.host,
        hostType: account.host_type,
        apiUrl: account.api_url,
      });
      if (api) {
        item.endpoint = apiIdentity(api);
        changed = true;
      }
    }
    if (changed) {
      await db.run('UPDATE jobs SET issue_links = ? WHERE id = ?', [
        JSON.stringify(links),
        job.id,
      ]);
    }
  }
}
