import { groupAlerts, needsAction, plain } from '#web/lib/alerts.mjs';

import { intArg } from '../arguments.mjs';
import { bind, clientOptions } from '../context.mjs';

/** @import { Command } from 'commander' */
/** @import { AlertGroup } from '#web/lib/alerts.mjs' */
/** @import { Column, Io } from '../types.d.ts' */

/**
 * Where an alert stands, in the words of the dashboard.
 *
 * @param {AlertGroup} group - Repeats of one alert
 * @returns {string} Why it is over, or what it still asks for
 */
const stateCell = group => {
  if (group.resolved) {
    return plain(group.events[0].data.resolution);
  }
  if (group.stale) {
    return 'stale';
  }

  return needsAction(group) ? 'needs action' : 'info';
};

/**
 * A table row of an alert, by its newest occurrence.
 *
 * @param {AlertGroup} group - Repeats of one alert
 * @returns {Record<string, unknown>} The cells
 */
const rowOf = group => {
  const [{ id, at, data }] = group.events;

  return {
    id,
    state: stateCell(group),
    severity: group.severity,
    times: group.events.length,
    last: at,
    title: group.title,
    about: data.subjectTitle,
  };
};

/** @type {Column[]} */
const ALERT_COLUMNS = [
  { key: 'id' },
  { key: 'state', max: 40 },
  { key: 'severity' },
  { key: 'times', align: 'right' },
  { key: 'last', format: 'time' },
  { key: 'title', max: 70, format: 'said' },
  { key: 'about', max: 40 },
];

/**
 * Collects the ids of a variadic argument.
 *
 * @param {string} value - This id
 * @param {number[]} [previous] - The ids so far
 * @returns {number[]} All of them
 */
const idList = (value, previous = []) => [
  ...previous,
  intArg({ min: 1 })(value),
];

/**
 * Registers `alerts`: what needs action, what is over, and dismissing.
 *
 * @param {Io} io - The process streams and environment
 * @param {Command} program - The root command
 * @returns {void}
 */
export const registerAlertCommands = (io, program) => {
  const alerts = program
    .command('alerts')
    .description('list alerts and dismiss them');

  const ls = alerts
    .command('ls')
    .option('--history', 'past alerts and why each is over, and other news')
    .option('--before <cursor>', 'page: the next cursor of the page before')
    .description('list open alerts, those that need action first');
  bind(io, clientOptions(ls), async ctx => {
    const client = await ctx.client();
    const page = await client.get('/events/recent', {
      alerts: ctx.opts.history ? 'history' : 'open',
      before: ctx.opts.before,
      limit: 100,
    });
    const { user } = await client.get('/auth/state');
    const { admin, actions } = user.rights;
    /**
     * @param {string} right - What an action takes
     * @returns {boolean} Whether the caller can take the action.
     */
    const may = right => admin || actions.includes(right);
    ctx.out.result(page, ({ events, next }) => {
      // The dashboard expands this group. A table needs a row, and so an id to
      // dismiss, for each job that waits to land.
      const groups = groupAlerts(events, new Map(), '', may).flatMap(group =>
        group.ready
          ? group.events.map(event => ({ ...group, events: [event] }))
          : [group]
      );
      ctx.out.table(groups.map(rowOf), ALERT_COLUMNS, { empty: 'no alerts' });
      if (next) {
        ctx.out.line(
          ctx.out.style('dim', `For older alerts, use --before ${next}`)
        );
      }
    });
  });

  const dismiss = alerts
    .command('dismiss')
    .argument('<ids...>', 'alert ids from alerts ls', idList)
    .description('close alerts and their earlier repeats for everyone');
  bind(io, clientOptions(dismiss), async (ctx, ids) => {
    const client = await ctx.client();
    const result = await client.post('/alerts/dismiss', { ids });
    ctx.out.result(result, ({ dismissed }) => {
      if (dismissed) {
        ctx.out.success(`dismissed ${dismissed}`);
      } else {
        ctx.out.line('nothing dismissed: no open alert has that id');
      }
    });
  });
};
