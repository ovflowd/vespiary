/** Tasks people write down, and how far each one is. */

import { bindOperations } from '#core/operations.mjs';

import {
  boardTasks,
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
import { addIssue, openIssues } from './import.mjs';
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
 * typeof addIssue, openIssues: typeof openIssues, update: typeof update, move:
 * typeof move, candidates: typeof candidates, link: typeof link, unlink: typeof unlink, startPreview: typeof startPreview, start: typeof start,
 * settle: typeof settle, boards: typeof listBoards, board: typeof findBoard,
 * addBoard: typeof addBoard, updateBoard: typeof updateBoard, removeBoard:
 * typeof removeBoard, boardTasks: typeof boardTasks, boardCandidates: typeof
 * candidatesFor, putOnBoard: typeof putOnBoard, takeOffBoard: typeof
 * takeOffBoard, placeCard: typeof placeCard }>} The service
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
    boardTasks,
    boardCandidates: candidatesFor,
    putOnBoard,
    takeOffBoard,
    placeCard,
  });
