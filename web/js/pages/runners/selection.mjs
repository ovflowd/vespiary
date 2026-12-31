import { useListActions } from '../../lib/list-actions.mjs';
import { mayEverywhere } from '../../lib/rights.mjs';
import { runAction } from './actions.mjs';

/** @import {RunnerKind,UnitsProps} from './types.d.ts' */
/** @import {Command} from '../../lib/list-actions.mjs' */

/** @returns {boolean} Whether the viewer may start, stop and drain pools */
const operates = () => mayEverywhere('operate');

/** @param {string} action - Existing lifecycle action
 * @param {string} label - Visible name
 * @param {(row:any)=>boolean} eligible - Same state as the row button
 * @returns {Command} Command retaining individual live-work confirmations */
function lifecycle(action, label, eligible) {
  return {
    label,
    icon: action === 'drain' ? 'pause' : 'play',
    eligible,
    /** @param {any} row - Pool or slot */
    async apply(row) {
      const completed = await runAction(row, action, row.slot);
      if (!completed) {
        throw new Error('Cancelled. Remaining items were left unchanged.');
      }
    },
  };
}

/** @param {any[]} pools - All pools
 * @param {any[]} items - Visible page
 * @param {(id:string)=>RunnerKind} kindOf - Installed kinds
 * @param {()=>Promise<void>} reload - Refresh once
 * @returns {ReturnType<typeof useListActions>} Pool controls */
export function usePoolActions(pools, items, kindOf, reload) {
  /** @param {any} pool - Pool record
   * @returns {any} Row with its action context */
  const row = pool => ({
    pool,
    kind: kindOf(pool.kind),
    name: pool.name,
    id: pool.name,
  });
  const commands = [
    lifecycle(
      'drain',
      'Drain',
      r => !r.kind.unknown && r.pool.desired === 'running'
    ),
    lifecycle(
      'start',
      'Start',
      r => !r.kind.unknown && r.pool.desired !== 'running'
    ),
    lifecycle(
      'restart',
      'Restart',
      r => !r.kind.unknown && r.pool.desired === 'running'
    ),
    lifecycle(
      'stop',
      'Stop',
      r => !r.kind.unknown && r.pool.desired !== 'stopped'
    ),
  ];
  const bulk = useListActions(pools.map(row), commands, reload, {
    page: items.map(row),
    allowed: operates,
  });
  return {
    active: bulk.active,
    bar: bulk.bar,
    /** @param {any} pool - Pool record
     * @returns {ReturnType<typeof bulk.check>} Pool checkbox */
    check: pool => bulk.check(row(pool)),
  };
}

/** @param {Pick<UnitsProps,'pool'|'kind'|'reload'>} props - Pool and visible slots
 * @returns {ReturnType<typeof useListActions>} Slot controls */
export function useSlotActions({ pool, kind, reload }) {
  /** @param {any} slot - Visible instance
   * @returns {any} Action context */
  const row = slot => ({
    pool,
    kind,
    slot: slot.n,
    desired: slot.desired,
    name: `${pool.name} ${kind?.unit} ${slot.n}`,
    id: String(slot.n),
  });
  const commands = [
    lifecycle(
      'drain',
      'Drain',
      r => !r.kind?.unknown && r.desired === 'running'
    ),
    lifecycle(
      'start',
      'Enable',
      r => !r.kind?.unknown && r.desired !== 'running'
    ),
  ];
  const bulk = useListActions(
    kind ? (pool.slots ?? []).map(row) : [],
    commands,
    reload,
    { allowed: operates }
  );
  return {
    active: bulk.active,
    bar: bulk.bar,
    /** @param {any} slot - Instance
     * @returns {ReturnType<typeof bulk.check>} Slot checkbox */
    check: slot => kind && bulk.check(row(slot)),
  };
}
