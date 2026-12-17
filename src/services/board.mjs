import { z } from 'zod';

import { getValue, setValue } from './kv.mjs';
import { bindOperations, parseInput } from './utils.mjs';

/** @import { Actor, Board, BoardService, ServiceDeps } from './types.d.ts' */

/** The board's markdown. */
export const boardTextSchema = z.string().max(100_000);

/** Where each orchestrator's section of a shared board is kept. */
const SECTIONS = { namespace: 'board', key: 'sections' };

/** The section that comes first: the orchestrator a single one always was. */
const FIRST_SECTION = 'main';

/**
 * The board made of each orchestrator's section. One section alone is the
 * whole board, as it was before there were several.
 *
 * @param {Record<string, string>} sections - The text by orchestrator
 * @returns {string} The board
 */
const composeSections = sections => {
  const ids = Object.keys(sections).toSorted((a, b) => {
    if (a === FIRST_SECTION || b === FIRST_SECTION) {
      return a === FIRST_SECTION ? -1 : 1;
    }

    return a.localeCompare(b);
  });
  if (ids.length === 1) {
    return sections[/** @type {string} */ (ids[0])] ?? '';
  }

  return ids
    .map(id => `## Orchestrator \`${id}\`\n\n${sections[id]?.trim() ?? ''}`)
    .join('\n\n');
};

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
 * Writes the board's text and its event.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} body - The markdown
 * @param {Actor} actor - Who wrote it
 * @returns {Promise<Board>} The board as written
 */
const writeBoard = async ({ store, tx, clock }, body, actor) => {
  const now = clock.now();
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

  return { text: body, updatedAt: now, updatedBy: actor.by };
};

/**
 * Replaces the board's text, or with `section` one orchestrator's part of it.
 * A whole-board write (a human's) drops the sections.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} text - The new markdown
 * @param {Actor} actor - Who wrote it
 * @param {{ section?: string | null }} [options] - The orchestrator whose
 * section this is
 * @returns {Promise<Board>} The board as written
 */
const setBoard = async (deps, text, actor, options = {}) => {
  const body = parseInput(boardTextSchema, text, 'board');
  const { section } = options;

  return deps.tx.run(async () => {
    if (!section) {
      await setValue(deps, { ...SECTIONS, value: {} });

      return writeBoard(deps, body, actor);
    }

    const saved = await getValue(deps, SECTIONS.namespace, SECTIONS.key);
    const sections = { ...saved, [section]: body };
    await setValue(deps, { ...SECTIONS, value: sections });

    return writeBoard(
      deps,
      parseInput(boardTextSchema, composeSections(sections), 'board'),
      actor
    );
  });
};

/**
 * Removes a removed orchestrator's section from the board.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string} section - The orchestrator
 * @param {Actor} actor - Who removed it
 * @returns {Promise<void>}
 */
const dropSection = (deps, section, actor) =>
  deps.tx.run(async () => {
    const saved = await getValue(deps, SECTIONS.namespace, SECTIONS.key);
    if (!saved || !Object.hasOwn(saved, section)) {
      return;
    }

    const { [section]: _dropped, ...sections } = saved;
    await setValue(deps, { ...SECTIONS, value: sections });
    await writeBoard(deps, composeSections(sections), actor);
  });

/**
 * The orchestrator's published status text.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns The board service
 */
export const createBoardService = deps =>
  bindOperations(deps, { get: getBoard, set: setBoard, dropSection });
