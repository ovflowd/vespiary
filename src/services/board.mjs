import { z } from 'zod';

import { bindOperations, parseInput } from './utils.mjs';

/** @import { Actor, Board, BoardService, ServiceDeps } from './types.d.ts' */

/** The board's markdown. */
export const boardTextSchema = z.string().max(100_000);

/**
 * The board the orchestrator last published, empty before the first one.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<Board>} The board, empty before the first write
 */
const getBoard = async ({ store }) => {
  const row = await store.get('SELECT * FROM board WHERE id = 1');

  if (!row) {
    return { text: '', updatedAt: null, updatedBy: null };
  }

  return {
    text: row.text,
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by ?? null,
  };
};

/**
 * Replaces the board's text.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} text - The new markdown
 * @param {Actor} actor - Who wrote it
 * @returns {Promise<Board>} The board as written
 */
const setBoard = async ({ store, tx, clock }, text, actor) => {
  const body = parseInput(boardTextSchema, text, 'board');
  const now = clock.now();

  await tx.run(async () => {
    await store.run(
      `INSERT INTO board (id, text, updated_at, updated_by) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      [body, now, actor.by]
    );
    await tx.append(
      'board.updated',
      { kind: 'board', id: '1' },
      { by: actor.by, length: body.length }
    );
  });

  return { text: body, updatedAt: now, updatedBy: actor.by };
};

/**
 * The orchestrator's published status text.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The board service
 */
export const createBoardService = deps =>
  bindOperations(deps, { get: getBoard, set: setBoard });
