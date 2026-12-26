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

/** Sum coverage in twelve equal windows, including links opened before the range.
 * @param {number} from - Start of the range
 * @param {Row[]} rows - Recent sessions and older rows on the page
 * @param {number} now - Snapshot time
 * @returns {{ nodeId: string; nodeName: string | null; reconnects: number; uptime: number[]; }[]} Per-node uptime fractions and reconnect counts
 */
const activity = (from, rows, now) => {
  const range = Math.max(1, now - from);
  /** @type {Map<string,{nodeId:string,nodeName:string|null,reconnects:number,uptime:number[]}>} */
  const nodes = new Map();
  for (const row of rows) {
    const start = Number(row.connected_at);
    // Whole numbers, so that a covered window adds up to exactly 1.
    const since = (start - from) * 12;
    const until = (Number(row.disconnected_at ?? now) - from) * 12;
    const node = nodes.get(row.node_id) ?? {
      nodeId: row.node_id,
      nodeName: row.node_name,
      reconnects: 0,
      uptime: Array(12).fill(0),
    };
    nodes.set(row.node_id, node);
    if (!row.first_connection && start >= from) {
      node.reconnects++;
    }
    node.uptime = node.uptime.map((value, i) => {
      const left = i * range;
      const overlap = Math.min(until, left + range) - Math.max(left, since);
      return value + Math.max(0, overlap);
    });
  }
  return [...nodes.values()].map(node => ({
    ...node,
    uptime: node.uptime.map(value => Math.min(1, value / range)),
  }));
};

/** Normalize database timestamps and include elapsed time for open sessions.
 * @param {Row} row - Stored connection
 * @param {number} now - Snapshot time
 * @returns {{ id: any, nodeId: any, nodeName: any, connectedAt: number,
 * disconnectedAt: number | null, durationMs: number, reason: any,
 * firstConnection: boolean, closeCode: any, remoteKind: any, version: any,
 * minMs: any, maxMs: any }} The stored session for display.
 */
const session = (row, now) => ({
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
});

/** Page by session or by node, counting all overlapping sessions for uptime.
 * @param {Pick<ServiceDeps,"store"|"nodeId"|"clock">} deps - Listener
 * @param {{view?:"nodes",node?:string,hours:number,offset:number,limit:number}} query - Filters
 * @returns {Promise<{more:boolean,from?:number,to?:number,activity:ReturnType<typeof activity>,sessions:ReturnType<typeof session>[]}>} Newest sessions first
 */
const readPage = async (
  { store, nodeId: hub, clock },
  { view, node, hours, offset, limit }
) => {
  const now = clock.now();
  const filter = node ? ' AND node_id=?' : '';
  const ids = node ? [node] : [];
  const summary = view === 'nodes';
  const since = hours ? now - hours * hour : 0;
  const source = `FROM tunnel_sessions WHERE hub_id = ?${filter}
       AND (disconnected_at IS NULL OR disconnected_at >= ?)`;
  const order = 'connected_at DESC, seq DESC';
  const select = summary
    ? `SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY ${order}) AS position,
           MIN(connected_at) OVER () AS oldest
         ${source}
       ) ranked WHERE position = 1`
    : `SELECT * ${source}`;
  const rows = await store.all(`${select} ORDER BY ${order} LIMIT ? OFFSET ?`, [
    hub,
    ...ids,
    since,
    limit + 1,
    offset,
  ]);
  const visible = rows.slice(0, limit);
  const from = summary ? since || Number(rows[0]?.oldest ?? now) : now - hour;
  const targets = summary ? visible.map(row => row.node_id) : ids;
  const scope = targets.length
    ? ` AND node_id IN (${targets.map(() => '?').join(',')})`
    : '';
  /** @type {Row[]} */
  let recent = [];
  if (!summary || visible.length) {
    recent = await store.all(
      `SELECT node_id, node_name, connected_at, disconnected_at, first_connection
     FROM tunnel_sessions WHERE hub_id = ?${scope}
       AND (disconnected_at IS NULL OR disconnected_at >= ?)`,
      [hub, ...targets, from]
    );
  }
  const inactive = visible.filter(
    row => row.disconnected_at !== null && Number(row.disconnected_at) < from
  );
  return {
    more: rows.length > limit,
    ...(summary && { from, to: now }),
    activity: activity(from, [...recent, ...inactive], now),
    sessions: visible.map(row => session(row, now)),
  };
};

/** Keep each listener's history separate on a shared store.
 * @param {Pick<ServiceDeps,'store'|'nodeId'|'clock'>} deps - Listener identity and storage
 * @returns {{ recover: () => Promise<void>, open: (link: { id: string, nodeId:
 * string, since: number, remote: string, version: string }) =>
 * Promise<boolean>, close: (end: { id: string, at: number, reason: string,
 * code: number, min: number | null, max: number | null }) => Promise<void>,
 * oldest: () => Promise<number | null>, page: (query: Parameters<typeof
 * readPage>[1]) => ReturnType<typeof readPage>, prune: (before: number) =>
 * Promise<number> }} Session history operations for this listener.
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
   * @returns {Promise<boolean>} Whether this is the first tunnel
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
   * @returns {Promise<number | null>} Epoch milliseconds or null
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
   * @returns {ReturnType<typeof readPage>} Session page
   */
  page: query => readPage({ store, nodeId: hub, clock }, query),
  /** Preserve live links even when older than the retention window.
   * @param {number} before - Expiry cutoff
   * @returns {Promise<number>} Deleted rows
   */
  async prune(before) {
    const result = await store.run(pruneSql, [before]);
    return result.changes;
  },
});
