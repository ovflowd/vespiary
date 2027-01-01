/** Limits of task goals. */

/** The tasks one goal can have over its whole life, so that nothing refills it. */
export const GOAL_TASKS_MAX = 30;
/** The goals of one project that are not done. */
export const GOALS_MAX = 100;
/** The tasks one task can wait for. */
export const NEEDS_MAX = 10;
/** How often the task of a goal is started, by a person or by Vespiary. */
export const TASK_TRIES = 2;
/** The tasks Vespiary starts by itself in one project on one day. */
export const GOAL_STARTS_PER_DAY = 100;
/** Tasks in a row that did not get done and so pause their goal. */
export const GOAL_FAILURES_MAX = 3;
/** The longest text of a goal, which each job of it is given. */
export const GOAL_BODY_MAX = 4000;
