/** @import { ServiceDeps } from './types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */

const hour = 3_600_000;
const finish = `UPDATE tunnel_sessions SET disconnected_at = ?,
  duration_ms = CASE WHEN connected_at > ? THEN 0 ELSE ? - connected_at END`;

const pruneSql = `DELETE FROM tunnel_sessions
  WHERE disconnected_at IS NOT NULL AND (
    disconnected_at < ? OR seq IN (
      SELECT seq FROM (
        SELECT seq, ROW_NUMBER() OVER (
          PARTITION BY node_id
          ORDER BY (disconnected_at IS NULL) DESC, connected_at DESC, seq DESC
        ) AS position FROM tunnel_sessions
      ) ranked WHERE position > 5000
    )
  )`;

/** Sum coverage in twelve five-minute windows, including links opened before the hour.
 * @param {Row[]} rows - Recent sessions and older rows on the page
 * @param {number} now - Snapshot time
 * @returns Per-node uptime fractions and reconnect counts
 */
const activity = (rows, now) => {
  const step = hour / 12;
  /** @type {Map<string,{nodeId:string,nodeName:string|null,reconnects:number,uptime:number[]}>} */
  const nodes = new Map();
  for (const row of rows) {
    const start = Number(row.connected_at);
    const end = Number(row.disconnected_at ?? now);
    const node = nodes.get(row.node_id) ?? {
      nodeId: row.node_id,
      nodeName: row.node_name,
      reconnects: 0,
      uptime: Array(12).fill(0),
    };
    nodes.set(row.node_id, node);
    if (!row.first_connection && start >= now - hour) {
      node.reconnects++;
    }
    node.uptime.forEach((value, i) => {
      const left = now - hour + i * step;
      const overlap = Math.max(
        0,
        Math.min(end, left + step) - Math.max(left, start)
      );
      node.uptime[i] = Math.min(1, value + overlap / step);
    });
  }
  return [...nodes.values()];
};

/** Read one page and independent last-hour metrics.
 * @param {Pick<ServiceDeps,"store"|"nodeId"|"clock">} deps - Listener
 * @param {{node?:string,hours:number,offset:number,limit:number}} query - Filters
 * @returns Newest sessions first
 */
const readPage = async (
  { store, nodeId: hub, clock },
  { node, hours, offset, limit }
) => {
  const now = clock.now();
  const filter = node ? ' AND node_id=?' : '';
  const ids = node ? [node] : [];
  const rows = await store.all(
    `SELECT * FROM tunnel_sessions WHERE hub_id = ?${filter}
       AND (disconnected_at IS NULL OR disconnected_at >= ?)
     ORDER BY connected_at DESC, seq DESC LIMIT ? OFFSET ?`,
    [hub, ...ids, hours ? now - hours * hour : 0, limit + 1, offset]
  );
  const recent = await store.all(
    `SELECT node_id, node_name, connected_at, disconnected_at, first_connection
     FROM tunnel_sessions WHERE hub_id = ?${filter}
       AND (disconnected_at IS NULL OR disconnected_at >= ?)`,
    [hub, ...ids, now - hour]
  );
  const visible = rows.slice(0, limit);
  const inactive = visible.filter(
    row =>
      row.disconnected_at !== null && Number(row.disconnected_at) < now - hour
  );
  return {
    more: rows.length > limit,
    activity: activity([...recent, ...inactive], now),
    sessions: visible.map(row => ({
      id: row.id,
      nodeId: row.node_id,
      nodeName: row.node_name,
      connectedAt: Number(row.connected_at),
      disconnectedAt:
        row.disconnected_at === null ? null : Number(row.disconnected_at),
      durationMs: Math.max(
        0,
        Number(row.duration_ms ?? now - Number(row.connected_at))
      ),
      reason: row.reason,
      firstConnection: Boolean(row.first_connection),
      closeCode: row.close_code,
      remoteKind: row.remote_kind,
      version: row.version,
      minMs: row.min_ms,
      maxMs: row.max_ms,
    })),
  };
};

/** Keep each listener's history separate on a shared store.
 * @param {Pick<ServiceDeps,'store'|'nodeId'|'clock'>} deps - Listener identity and storage
 * @returns Session operations
 */
export const createTunnelSessions = ({ store, nodeId: hub, clock }) => ({
  /** Recover links abandoned by an unclean exit. */
  async recover() {
    const now = clock.now();
    await store.run(
      `${finish}, reason = 'primary restarted'
       WHERE hub_id = ? AND disconnected_at IS NULL`,
      [now, now, now, hub]
    );
  },
  /** Claim the first connection atomically with the session.
   * @param {{id:string,nodeId:string,since:number,remote:string,version:string}} link - Accepted hello
   * @returns Whether this is the first tunnel
   */
  open: link =>
    store.tx(async db => {
      const { id, nodeId, since, remote, version } = link;
      const seen = await db.run(
        'UPDATE nodes SET tunnel_seen=1 WHERE id=? AND tunnel_seen=0',
        [nodeId]
      );
      const last = await db.get(
        `SELECT id, version, reason FROM tunnel_sessions
         WHERE node_id = ? AND hub_id = ?
         ORDER BY connected_at DESC, seq DESC LIMIT 1`,
        [nodeId, hub]
      );
      if (
        !seen.changes &&
        last?.reason === 'node restarted' &&
        last.version !== version
      ) {
        await db.run("UPDATE tunnel_sessions SET reason='update' WHERE id=?", [
          last.id,
        ]);
      }
      await db.run(
        `INSERT INTO tunnel_sessions
         (id, hub_id, node_id, connected_at, remote_kind, version, first_connection, node_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT name FROM nodes WHERE id = ?))`,
        [id, hub, nodeId, since, remote, version, seen.changes, nodeId]
      );
      return Boolean(seen.changes);
    }),
  /** Finish only the matching socket, even after replacement.
   * @param {{id:string,at:number,reason:string,code:number,min:number|null,max:number|null}} end - Close snapshot
   */
  async close({ id, at, reason, code, min, max }) {
    await store.run(
      `${finish}, reason = ?, close_code = ?, min_ms = ?, max_ms = ?
       WHERE id = ? AND disconnected_at IS NULL`,
      [at, at, at, reason, code, min, max, id]
    );
  },
  /** Oldest retained connection on this listener.
   * @returns Epoch milliseconds or null
   */
  async oldest() {
    const row = await store.get(
      'SELECT MIN(connected_at) AS oldest FROM tunnel_sessions WHERE hub_id=?',
      [hub]
    );
    return row?.oldest === null || !row ? null : Number(row.oldest);
  },
  /** Read a filtered history page.
   * @param {Parameters<typeof readPage>[1]} query - Filters
   * @returns Session page
   */
  page: query => readPage({ store, nodeId: hub, clock }, query),
  /** Preserve live links even when older than the retention window.
   * @param {number} before - Expiry cutoff
   * @returns Deleted rows
   */
  async prune(before) {
    const result = await store.run(pruneSql, [before]);
    return result.changes;
  },
});
