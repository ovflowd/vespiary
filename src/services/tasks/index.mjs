/** Tasks people write down, and how far each one is. */

import { bindOperations } from '#core/operations.mjs';

import {
  boardTasks,
  boardWarnings,
  candidatesFor,
  placeCard,
  putOnBoard,
  takeOffBoard,
} from './board-tasks.mjs';
import {
  addBoard,
  findBoard,
  listBoards,
  removeBoard,
  updateBoard,
} from './boards.mjs';
import { findGoal } from './goal-rows.mjs';
import { advanceGoals } from './goal-run.mjs';
import {
  addGoal,
  listGoals,
  pauseGoal,
  previewGoal,
  removeGoal,
  startGoal,
  updateGoal,
  viewGoal,
} from './goals.mjs';
import { addIssue, openIssues, withTaskIds } from './import.mjs';
import { candidates, link, unlink } from './links.mjs';
import { startPreview } from './preview.mjs';
import { findTask } from './rows.mjs';
import { settle } from './saved.mjs';
import { start } from './start.mjs';
import { list, taskOfJob, view } from './views.mjs';
import { add, move, update } from './write.mjs';

/** @import { BoundOperations } from '../types.d.ts' */
/** @import { TaskDeps } from './types.d.ts' */

/**
 * @param {TaskDeps} deps - The store and the services tasks use
 * @returns {BoundOperations<{ find: typeof findTask, view: typeof view,
 * list: typeof list, taskOfJob: typeof taskOfJob, add: typeof add, addIssue:
 * typeof addIssue, openIssues: typeof openIssues, withTaskIds: typeof withTaskIds,
 * update: typeof update, move: typeof move, candidates: typeof candidates, link: typeof link, unlink: typeof unlink, startPreview: typeof startPreview, start: typeof start,
 * settle: typeof settle, boards: typeof listBoards, board: typeof findBoard,
 * addBoard: typeof addBoard, updateBoard: typeof updateBoard, removeBoard:
 * typeof removeBoard, boardWarnings: typeof boardWarnings, boardTasks: typeof boardTasks, boardCandidates: typeof
 * candidatesFor, putOnBoard: typeof putOnBoard, takeOffBoard: typeof
 * takeOffBoard, placeCard: typeof placeCard, goal: typeof findGoal, goals:
 * typeof listGoals, goalView: typeof viewGoal, goalPreview: typeof previewGoal,
 * addGoal: typeof addGoal, updateGoal: typeof updateGoal, removeGoal: typeof
 * removeGoal, startGoal: typeof startGoal, pauseGoal: typeof pauseGoal,
 * advanceGoals: typeof advanceGoals }>} The service
 */
export const createTasksService = deps =>
  bindOperations(deps, {
    find: findTask,
    view,
    list,
    taskOfJob,
    add,
    addIssue,
    openIssues,
    withTaskIds,
    update,
    move,
    candidates,
    link,
    unlink,
    startPreview,
    start,
    settle,
    boards: listBoards,
    board: findBoard,
    addBoard,
    updateBoard,
    removeBoard,
    boardWarnings,
    boardTasks,
    boardCandidates: candidatesFor,
    putOnBoard,
    takeOffBoard,
    placeCard,
    goal: findGoal,
    goals: listGoals,
    goalView: viewGoal,
    goalPreview: previewGoal,
    addGoal,
    updateGoal,
    removeGoal,
    startGoal,
    pauseGoal,
    advanceGoals,
  });
