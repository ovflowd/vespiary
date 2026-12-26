import { apiBase, apiIdentity } from '#git/hosts.mjs';

/** @import { JobLinks } from '#services/issues/types.d.ts' */
/** @import { Queryable, Row } from '../types.d.ts' */

export const id = '071_issue_endpoints';
export const sqlite = '';
export const postgres = '';

/** An account edited since the snapshot could point elsewhere. Leave such
 * links unbound until an authorized user explicitly links the issue again.
 * @param {Queryable} db - Migration transaction */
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
    if (bindEndpoints(byId, links)) {
      await db.run('UPDATE jobs SET issue_links = ? WHERE id = ?', [
        JSON.stringify(links),
        job.id,
      ]);
    }
  }

  const outcomes = await db.all(
    "SELECT key,value FROM kv WHERE namespace='issue.outcomes'"
  );
  for (const row of outcomes) {
    const outcome = JSON.parse(row.value);
    if (bindEndpoints(byId, outcome.job?.links)) {
      await db.run(
        "UPDATE kv SET value=? WHERE namespace='issue.outcomes' AND key=?",
        [JSON.stringify(outcome), row.key]
      );
    }
  }
}

/**
 * @param {Map<string,Row>} byId - Accounts at upgrade
 * @param {JobLinks|undefined} links - Independent snapshot at enqueue or outcome time
 * @returns {boolean}
 * Whether at least one endpoint was attached through the related jobs.
 */
function bindEndpoints(byId, links) {
  if (!Array.isArray(links?.issues)) {
    return false;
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
  return changed;
}
