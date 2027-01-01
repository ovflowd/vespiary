/** What a change of a task sets in its row. */

import { toJson } from '#store/columns.mjs';

import { isStarted } from './goal-write.mjs';
import { wordsDigest } from './vouch.mjs';

/** @import { StoredGoal } from './goal-rows.mjs' */
/** @import { PlannedTask, TaskIssue, TaskWriter } from './types.d.ts' */

/**
 * A goal's jobs are queued with nobody looking. Besides what Start showed, only
 * a link its starter sets themselves, with the right to let a job deliver to its
 * issue, is one they know of.
 *
 * @param {string | null} url - The address of an issue being linked to a task
 * @param {Pick<StoredGoal, 'stage' | 'startedBy'> | null} goal - The goal the
 * task is in
 * @param {TaskWriter} writer - Who links it
 * @returns {string | null} The address to keep as seen by the goal's starter
 */
export const seenBy = (url, goal, writer) =>
  isStarted(goal) && writer.delivers && writer.by === goal?.startedBy
    ? url
    : null;

/**
 * @param {PlannedTask & { writers: string[] }} task - The stored task
 * @param {boolean} wrote - Whether their words are now in it
 * @param {TaskWriter} writer - Who changes it
 * @returns {Set<string>} Everybody whose words it has
 */
const writersAfter = (task, wrote, writer) => {
  const writers = new Set(task.writers);

  if (wrote && writer.personId) {
    writers.add(writer.personId);
  }

  return writers;
};

/**
 * @param {PlannedTask['stage']} stage - Where it goes
 * @param {TaskWriter} writer - Who sends it there
 * @returns {Record<string, string | null>} The columns to set
 */
const stageColumns = (stage, writer) => ({
  stage,
  done_by: stage === 'done' ? writer.by : null,
});

/**
 * @param {PlannedTask & { writers: string[] }} task - The stored task
 * @param {{ title?: string, body?: string }} patch - What changes
 * @param {TaskIssue | null | undefined} linked - The new issue, if it changes
 * @returns {boolean} Whether words of it change
 */
const writesWords = (task, { title: name, body: text }, linked) =>
  // Saving a form that changed no words makes nobody a writer of them.
  [
    [name, task.title],
    [text, task.body],
    [linked && linked.url, task.issue?.url ?? null],
  ].some(([next, known]) => next !== undefined && next !== known);

/**
 * @param {{ title?: string, body?: string }} patch - What changes
 * @param {TaskIssue | null | undefined} linked - The new issue, if it changes
 * @returns {Record<string, string | null>} The columns of its words to set
 */
const textColumns = ({ title: name, body: text }, linked) => ({
  ...(name !== undefined && { title: name }),
  ...(text !== undefined && { body: text }),
  ...(linked !== undefined && {
    issue: linked && toJson(linked),
    issue_url: linked?.url ?? null,
  }),
});

/**
 * @param {PlannedTask} task - The stored task
 * @param {string | null | undefined} goal - The goal asked for, if any
 * @returns {boolean} Whether it leaves where it is for that
 */
const movesTo = (task, goal) => goal !== undefined && goal !== task.goalId;

/**
 * @param {PlannedTask} task - The stored task
 * @param {{ goal?: string | null }} patch - What changes
 * @param {{ linked: TaskIssue | null | undefined, writer: TaskWriter, into: StoredGoal | null }} context
 * - The new issue, if it changes, who changes it, and the goal it is in after
 * @returns {Record<string, string | null>} What the starter of its goal is to
 * have seen of its issue link from now on, when that changes
 */
const seenColumns = (task, { goal }, { linked, writer, into }) => {
  const known = task.issue?.url ?? null;
  const url = linked === undefined ? known : (linked?.url ?? null);

  if (url !== known) {
    return { issue_seen: seenBy(url, into, writer) };
  }

  // What one goal's starter saw says nothing about another goal.
  return movesTo(task, goal) ? { issue_seen: null } : {};
};

/**
 * @param {{ goal?: string | null, needs?: string[] }} patch - What changes
 * @returns {Record<string, string | null>} The columns of its place in a goal
 */
const goalColumns = ({ goal, needs }) => ({
  ...(goal !== undefined && { goal_id: goal }),
  ...(needs !== undefined && { needs: toJson(needs) }),
});

/**
 * @param {PlannedTask & { writers: string[] }} task - The stored task
 * @param {{ title?: string, body?: string, person?: string | null, stage?: PlannedTask['stage'], goal?: string | null, needs?: string[] }} patch
 * - What changes, its needs already checked
 * @param {{ linked: TaskIssue | null | undefined, writer: TaskWriter, into: StoredGoal | null }} context
 * - The new issue, if it changes, who changes it, and the goal it is in after
 * @returns {Record<string, string | null>} The columns to set
 */
export const changedColumns = (task, patch, { linked, writer, into }) => {
  const { title: name, body: text, person: who, stage } = patch;
  const wrote = writesWords(task, patch, linked);
  const moves = movesTo(task, patch.goal);
  const writers = writersAfter(task, wrote, writer);
  const reopens = stage === 'open' && task.stage !== 'open';
  // Who may steer vouches for what they write or open again in a started goal.
  // What they move into one waits for a Start that shows it.
  const vouches =
    !moves && writer.steer && isStarted(into) && (wrote || reopens);

  return {
    ...textColumns(patch, linked),
    ...(who !== undefined && { person_id: who }),
    ...goalColumns(patch),
    ...seenColumns(task, patch, { linked, writer, into }),
    ...(moves && { vouched: null }),
    ...(vouches && {
      vouched: wordsDigest({
        title: name ?? task.title,
        body: text ?? task.body,
        issue: linked === undefined ? task.issue : linked,
        fromIssue: task.fromIssue,
        writers: [...writers],
      }),
    }),
    ...(stage && stageColumns(stage, writer)),
    writers: toJson([...writers]),
  };
};
