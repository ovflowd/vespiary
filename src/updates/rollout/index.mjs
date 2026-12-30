import { nodeHealth } from '#cluster/health.mjs';
import { conflict } from '#core/errors.mjs';
import { VERSION } from '#core/version.mjs';

import { KV_NAMESPACE } from '../constants.mjs';
import { getRequest, withNodeLock } from '../state.mjs';
import { compareVersions } from '../versions.mjs';
import { channel, runRelease } from './node.mjs';
import { preview } from './plan.mjs';

/** @import {ModuleContext} from '#src/types.d.ts' */
/** @import {NodeInfo} from '#services/types.d.ts' */
/** @import {ReleaseReport} from './node.mjs' */
/** @import {Behind,Plan,Step,Control} from './plan.mjs' */
const KEY = 'rollout';
const DRAIN_MS = 15 * 60000;
const INSTALL_MS = 37 * 60000;

/**
 * Checks the UTC start window, including windows crossing midnight.
 * @param {string} window - Daily range
 * @param {number} now - Epoch milliseconds
 * @returns {boolean}
 * Whether the supplied time falls inside the daily UTC interval.
 */
export const withinWindow = (window, now) => {
  const start = window.slice(0, 5);
  const end = window.slice(6);
  const time = new Date(now).toISOString().slice(11, 16);
  return start < end
    ? time >= start && time < end
    : time >= start || time < end;
};

/**
 * Reads the durable plan, including the last terminal result.
 * @param {ModuleContext} ctx - Primary
 * @returns {Promise<Plan|undefined>} Plan
 */
const read = ctx => ctx.services.kv.get(KV_NAMESPACE, KEY);

/**
 * Finds the single active attempt, including while paused or cancelling.
 * @param {Plan|undefined} plan - Latest plan
 * @returns {Step | undefined}
 * The in-flight node, or undefined when no attempt owns the plan.
 */
const active = plan =>
  plan?.nodes.find(row =>
    ['draining', 'installing', 'checking'].includes(row.state)
  );

/**
 * Blocks competing updates and undrain requests.
 * @param {ModuleContext} ctx - Primary
 * @param {string} id - Node
 */
export const guardRollout = async (ctx, id) => {
  const plan = await read(ctx);
  if (active(plan)?.id === id) {
    throw conflict('Cluster update in progress');
  }
};

/**
 * Refuses to undrain a node while an update is pending or running on it.
 * The node runs an update only while drained, and an undrain in the middle
 * would let the primary lease it jobs that use the CLI being replaced. The
 * request takes the node back into service when it closes; cancel it to do
 * so sooner.
 *
 * @param {ModuleContext} ctx - The module context
 * @param {string} id - The node
 * @returns {Promise<void>}
 */
export const assertMayUndrain = async (ctx, id) => {
  await guardRollout(ctx, id);
  const pending = await getRequest(ctx.services, id);

  // One that waits for its approval has not drained the node yet.
  if (pending && pending.state !== 'approval') {
    throw conflict(
      `an update of ${pending.target} is pending on node ${id}: the node takes jobs again once it finishes, or cancel it (vespiary updates cancel --node ${id})`,
      { requestId: pending.id }
    );
  }
};

/**
 * Writes a transition together with the audit trail.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan} plan - Rollout
 * @param {string} action - Transition
 * @param {Step} [row] - Node
 */
const save = async (ctx, plan, action, row) => {
  await ctx.services.kv.set(KV_NAMESPACE, KEY, plan);
  await ctx.services.audit.record({
    actor: plan.actor,
    ...plan.behind,
    via: 'updates',
    action: `updates.cluster.${action}`,
    target: row?.id ?? plan.primary,
    data: {
      version: plan.version,
      status: plan.status,
      state: row?.state,
      detail: row?.detail,
    },
  });
};

/**
 * Starts a plan, unless it could not update what was asked for.
 * @param {ModuleContext} ctx - Primary
 * @param {Control & {behind?:Behind}} command - Selection, with who is behind it
 * @param {string} actor - Operator
 * @returns {Promise<Plan>} The saved rollout plan after its initial transition.
 */
const start = async (ctx, { behind, ...input }, actor) => {
  if (!ctx.isLeader()) {
    throw conflict('Start a cluster update on the primary leader');
  }
  const plan = await preview(ctx, input, actor);
  if (plan.nodes[0]?.state === 'template') {
    throw conflict('Update the primary via its Coder template first');
  }
  if (input.node && plan.nodes.some(row => row.state === 'offline')) {
    throw conflict('This satellite is offline. Update it once it is back');
  }
  const blocked = plan.nodes.find(row => row.state === 'blocked');
  if (input.node && blocked) {
    throw conflict(`${blocked.name} cannot update. ${blocked.detail}`);
  }
  plan.status = 'running';
  plan.behind = behind;
  await save(ctx, plan, 'start');
  return plan;
};

/**
 * Serializes controls with work transitions. Cancellation finishes any install.
 * @param {ModuleContext} ctx - Primary
 * @param {Control & {behind?:Behind}} command - Action, with the person and token behind it for the audit log
 * @param {string} actor - Operator
 * @returns {Promise<Plan>}
 * The plan or preview produced by the requested control action.
 */
export const control = async (ctx, { behind, ...input }, actor) =>
  withNodeLock(KEY, async () => {
    const plan = await read(ctx);
    if (input.action === 'status') {
      if (plan?.status === 'complete' && plan.version !== VERSION) {
        return preview(ctx, { ...input, version: undefined }, actor);
      }
      return plan ?? preview(ctx, input, actor);
    }
    if (input.action === 'preview') {
      return preview(ctx, input, actor);
    }
    const busy =
      plan && ['running', 'paused', 'cancelling'].includes(plan.status);
    if (input.action === 'start') {
      if (busy) {
        throw conflict('Cluster update already active');
      }
      return start(ctx, { behind, ...input }, actor);
    }
    if (!busy || plan.status === 'cancelling') {
      throw conflict('No controllable update');
    }
    plan.status = { pause: 'paused', resume: 'running', cancel: 'cancelling' }[
      input.action
    ];
    plan.actor = actor;
    plan.behind = behind;
    await save(ctx, plan, input.action);
    return plan;
  });

/**
 * Binds a sync to the authenticated worker. No worker selects its target.
 * @param {ModuleContext} ctx - Primary
 * @param {string} id - Node id
 * @param {ReleaseReport} report - Last observed state
 * @returns {Promise<{ id: string;
 * from: string;
 * version: string;
 * } | undefined>}
 * The install assignment for the reporting worker, if one is pending.
 */
export const exchange = async (ctx, id, report) => {
  const kv = ctx.services.kv;
  const key = `channel:${id}`;
  const old = await kv.get(KV_NAMESPACE, key);
  if (old !== report.channel) {
    await kv.set(KV_NAMESPACE, key, report.channel);
    await ctx.services.eventsLog.changed('updates');
  }
  const plan = await read(ctx);
  const row = active(plan);
  if (!plan || row?.id !== id || row.state === 'draining') {
    return undefined;
  }
  if (report.id === row.attempt) {
    await kv.set(KV_NAMESPACE, `progress:${id}`, report);
    if (
      report.state === 'failed' ||
      report.state === 'healthy' ||
      report.state === 'rolled-back'
    ) {
      return undefined;
    }
  }
  return { id: row.attempt, from: row.from, version: plan.version };
};

/**
 * Restores only drains taken by this plan, stopping on any failure. An
 * offline satellite is skipped: nothing was installed on it.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan} plan - Plan
 * @param {Step} row - Node
 * @param {[string,string?]} outcome - State and reason
 */
const finish = async (ctx, plan, row, ...outcome) => {
  const [state, detail] = outcome;
  row.state = state;
  row.detail = detail;
  if (!['healthy', 'cancelled', 'offline'].includes(state)) {
    plan.status = 'failed';
  }
  if (state === 'cancelled') {
    plan.status = 'cancelled';
  }
  if (row.restore && state !== 'failed') {
    const nodes = await ctx.services.nodes.list();
    if (nodes.some(node => node.id === row.id)) {
      await ctx.services.nodes.setDraining(row.id, false, { by: 'updates' });
    }
  }
  if (state === 'failed' && row.restore) {
    row.detail = `${detail}. Node remains drained.`;
  }
  await save(ctx, plan, state, row);
};

/**
 * Whether a node still reports. The primary runs this check itself, and a
 * satellite must not get ahead of it, so it always counts.
 * @param {Plan} plan - Current plan
 * @param {NodeInfo} node - Registered node
 * @param {number} now - Epoch milliseconds
 * @returns {boolean}
 * Whether the node should count toward available rollout capacity.
 */
const reports = (plan, node, now) =>
  node.id === plan.primary || nodeHealth(node, now) === 'online';

/**
 * Takes the next node out of service, or skips one that stays offline.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan} plan - Current plan
 * @param {Step} row - Node
 * @param {NodeInfo} node - Registered node
 */
const startDrain = async (ctx, plan, row, node) => {
  const now = ctx.clock.now();
  if (!reports(plan, node, now)) {
    // No satellite can report while the primary restarts, so give it time.
    if (now - node.lastSeenAt > DRAIN_MS) {
      await finish(ctx, plan, row, 'offline');
    }
    return;
  }
  const pending = await getRequest(ctx.services, row.id);
  if (
    pending ||
    node.version !== row.from ||
    row.channel === 'unknown' ||
    row.channel === 'unavailable' ||
    compareVersions(row.from, plan.version) > 0
  ) {
    await finish(
      ctx,
      plan,
      row,
      'blocked',
      'Pending update, changed version or missing update channel. Check node and preview again.'
    );
    return;
  }
  row.restore = !node.draining;
  row.since = now;
  row.state = 'draining';
  await ctx.services.nodes.setDraining(row.id, true, { by: 'updates' });
  await save(ctx, plan, 'drain', row);
};

/**
 * Checks capacity before issuing the only outstanding install command.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan} plan - Current plan
 * @param {Step} row - Node
 * @returns {Promise<void>}
 */
const drain = async (ctx, plan, row) => {
  const now = ctx.clock.now();
  const registered = await ctx.services.nodes.list();
  const node = registered.find(candidate => candidate.id === row.id);
  if (!node) {
    row.restore = false;
    return finish(ctx, plan, row, 'blocked', 'Node left the cluster');
  }
  if (row.state === 'waiting') {
    return startDrain(ctx, plan, row, node);
  }
  if (plan.status === 'cancelling') {
    return finish(ctx, plan, row, 'cancelled');
  }
  const online = reports(plan, node, now);
  if (now - row.since > DRAIN_MS) {
    return online
      ? finish(ctx, plan, row, 'timeout', 'Drain timed out')
      : finish(ctx, plan, row, 'offline');
  }
  if (plan.status === 'paused' || !node.draining || !online) {
    return;
  }
  const jobs = await ctx.services.queue.leasedBy(row.id);
  const runners = await ctx.services.runners.slotsInUse(row.id);
  if (jobs.length || runners) {
    return;
  }
  row.since = now;
  row.state = 'installing';
  await save(ctx, plan, 'install', row);
};

/**
 * Evaluates progress without waiting for a remote daemon inside a transaction.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan} plan - Current plan
 * @param {Step} row - Node
 * @returns {Promise<void>}
 */
const progress = async (ctx, plan, row) => {
  /** @type {ReleaseReport|undefined} */
  const result = await ctx.services.kv.get(KV_NAMESPACE, `progress:${row.id}`);
  if (result?.id === row.attempt && result.state) {
    const { state, detail, version } = result;
    if (state === 'healthy' && version === plan.version) {
      return finish(ctx, plan, row, state);
    }
    if (state === 'rolled-back' && version === row.from) {
      return finish(ctx, plan, row, state, detail);
    }
    if (state === 'failed') {
      return finish(ctx, plan, row, state, detail ?? 'Health check failed');
    }
    if (state === 'checking' && row.state !== state) {
      row.state = state;
      row.detail = detail;
      await save(ctx, plan, 'checking', row);
    }
  }
  if (ctx.clock.now() - row.since > INSTALL_MS) {
    return finish(ctx, plan, row, 'failed', 'No verified response or rollback');
  }
};

/**
 * Reconciles drift only inside the window and never retries a stopped rollout.
 * @param {ModuleContext} ctx - Primary
 * @param {Plan|undefined} last - Last rollout
 */
const automatic = async (ctx, last) => {
  const settings = await ctx.services.settings.get('updates');
  const policy = settings.cluster;
  if (
    policy?.auto !== 'after-primary' ||
    !withinWindow(policy.window, ctx.clock.now())
  ) {
    return;
  }
  if (
    last &&
    last.status !== 'complete' &&
    (last.version === VERSION || last.nodes[0]?.from === VERSION)
  ) {
    return;
  }
  const plan = await preview(ctx, { action: 'start' }, 'automatic');
  if (
    plan.nodes.some(
      row => row.state === 'waiting' && row.channel === 'unknown'
    ) ||
    !plan.nodes
      .slice(1)
      .some(
        row => row.state === 'waiting' && compareVersions(row.from, VERSION) < 0
      )
  ) {
    return;
  }
  plan.status = 'running';
  await save(ctx, plan, 'start');
};

/**
 * Advances one phase per round, always checking the primary first.
 * @param {ModuleContext} ctx - Primary
 * @returns {Promise<void>}
 */
const advance = async ctx => {
  const plan = await read(ctx);
  if (!plan || !['running', 'paused', 'cancelling'].includes(plan.status)) {
    return automatic(ctx, plan);
  }
  const current = active(plan);
  if (current) {
    return current.state === 'draining'
      ? drain(ctx, plan, current)
      : progress(ctx, plan, current);
  }
  if (plan.status === 'paused') {
    return;
  }
  const row = plan.nodes.find(item => item.state === 'waiting');
  if (!row || plan.status === 'cancelling') {
    plan.status = plan.status === 'cancelling' ? 'cancelled' : 'complete';
    await save(ctx, plan, plan.status);
    return;
  }
  if (row.from !== plan.version) {
    return drain(ctx, plan, row);
  }
  row.since = ctx.clock.now();
  row.state = 'checking';
  await save(ctx, plan, 'checking', row);
};

/**
 * Runs local checks outside the lock, so the controls stay responsive.
 * @param {ModuleContext} ctx - Primary
 * @param {typeof runRelease} [execute] - Local release channel
 */
export const rolloutTick = async (ctx, execute = runRelease) => {
  if (ctx.config.cluster.mode === 'satellite') {
    return;
  }
  if (ctx.isLeader()) {
    await withNodeLock(KEY, () =>
      ctx.services.kv.transaction(() => advance(ctx))
    );
  } else if (ctx.config.cluster.mode !== 'member') {
    return;
  }
  // The original member can finish its own check after leadership changes.
  const task = await exchange(ctx, ctx.nodeId, {
    channel: channel(),
    version: VERSION,
  });
  if (task) {
    const result = await execute(ctx, task);
    await exchange(ctx, ctx.nodeId, result);
  }
};
