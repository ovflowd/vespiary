/** @import {Store} from '#store/types.d.ts' */

/**
 * Page authorized posts by category and include older candidates for queued summaries.
 * @param {Store} store - Database
 * @param {{sql:string,params:string[]}} scope - Visibility predicate and bindings
 * @param {Record<string,number>} [pending] - Retained occurrences by time
 * @returns {Promise<{id:number,text:string,kind:string,read:boolean,at:number,
 * outsideWindow:boolean}[]>} Recent posts and retention candidates
 */
export const notificationPosts = async (store, { sql, params }, pending) => {
  const fields = 'id, text, notification_kind, notification_read, created_at';
  const since = Object.values(pending ?? {}).reduce(
    (first, at) => Math.min(first, at),
    Infinity
  );
  const posts = [];
  for (const [operator, limit] of /** @type {const} */ ([
    ['=', 50],
    ['<>', 1000],
  ])) {
    const query = `SELECT ${fields} FROM web_chat_messages WHERE ${sql}
      AND notification_kind ${operator} 'activity'`;
    const recent = await store.all(`${query} ORDER BY id DESC LIMIT ?`, [
      ...params,
      limit,
    ]);
    posts.push(...recent.map(row => ({ row, outsideWindow: false })));
    if (recent.length === limit && Number.isFinite(since)) {
      const older = await store.all(
        `${query} AND id < ? AND created_at >= ? ORDER BY id DESC`,
        [...params, recent.at(-1)?.id, since]
      );
      for (const row of older) {
        posts.push({ row, outsideWindow: true });
      }
    }
  }
  return posts
    .map(({ row, outsideWindow }) => ({
      id: Number(row.id),
      text: String(row.text),
      kind: String(row.notification_kind),
      read: Boolean(row.notification_read),
      at: Number(row.created_at),
      outsideWindow,
    }))
    .toSorted((a, b) => b.id - a.id);
};
