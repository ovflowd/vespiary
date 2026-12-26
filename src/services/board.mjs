import { z } from 'zod';

import { invalid } from '#core/errors.mjs';
import { bindOperations } from '#core/operations.mjs';
import { cutText } from '#core/text.mjs';
import { parseInput } from '#core/validation.mjs';

import { SERIALIZABLE } from './constants.mjs';
import { getValue, setValue } from './kv.mjs';

/** @import { Actor, Board, BoardSection, BoardService, ServiceDeps } from './types.d.ts' */
/** @import { BoundOperations } from './types.d.ts' */

/** The longest board, whole or joined from the orchestrators' sections. */
const BOARD_MAX = 100_000;

/** The board's markdown. */
export const boardTextSchema = z.string().max(BOARD_MAX);

/** Where each orchestrator's section of a shared board is kept. */
const SECTIONS = { namespace: 'board', key: 'sections' };

/** When each orchestrator last wrote its section, by id. */
const SECTION_TIMES = { namespace: 'board', key: 'sectionTimes' };

/** The section that comes first: the orchestrator a single one always was. */
const FIRST_SECTION = 'main';

/** Between two sections of the joined board. */
const SEPARATOR = '\n\n';

/**
 * The heading of one orchestrator's section.
 *
 * @param {string} id - The orchestrator
 * @returns {string} The heading and the blank line after it
 */
const sectionHeading = id => `## Orchestrator \`${id}\`\n\n`;

/**
 * The orchestrators in board order: `main` first, then by id.
 *
 * @param {string[]} ids - The orchestrators with a section
 * @returns {string[]} The same ids, sorted
 */
const sectionOrder = ids =>
  ids.toSorted((a, b) => {
    if (a === FIRST_SECTION || b === FIRST_SECTION) {
      return a === FIRST_SECTION ? -1 : 1;
    }

    return a.localeCompare(b);
  });

/**
 * How long each section may be: an equal share of the board once headings
 * and separators are counted, so one long section never pushes the joined
 * board past its limit and refuses the others' writes. A section alone is
 * the whole board.
 *
 * @param {string[]} ids - The orchestrators with a section
 * @returns {number} The longest section, in characters
 */
export const sectionLimit = ids => {
  if (ids.length <= 1) {
    return BOARD_MAX;
  }

  const overhead =
    ids.reduce((sum, id) => sum + sectionHeading(id).length, 0) +
    SEPARATOR.length * (ids.length - 1);

  return Math.floor((BOARD_MAX - overhead) / ids.length);
};

/**
 * The board made of each orchestrator's section. One section alone is the
 * whole board, as it was before there were several. A section longer than
 * its share (written while fewer orchestrators shared the board) is cut.
 *
 * @param {Record<string, string>} sections - The text by orchestrator
 * @returns {string} The board
 */
const composeSections = sections => {
  const ids = sectionOrder(Object.keys(sections));
  if (ids.length === 1) {
    return sections[/** @type {string} */ (ids[0])] ?? '';
  }

  const limit = sectionLimit(ids);

  return ids
    .map(id => {
      const text = sections[id]?.trim() ?? '';
      const fitted = cutText(text, limit, {
        where: 'trimmed to fit the shared board',
      });

      return `${sectionHeading(id)}${fitted}`;
    })
    .join(SEPARATOR);
};

/**
 * Refuses a section longer than its share of the shared board.
 *
 * @param {string} body - The section's text
 * @param {string[]} ids - Every orchestrator with a section, this one included
 * @returns {void}
 */
const assertSectionFits = (body, ids) => {
  const limit = sectionLimit(ids);
  const length = body.trim().length;
  if (length > limit) {
    throw invalid(
      `board: ${ids.length} orchestrators share the board, so each section holds at most ${limit} characters (this one has ${length}); shorten it`,
      { limit, length }
    );
  }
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
 * A whole-board write (a human's) drops the sections. Section writes use
 * serializable isolation because they read and rewrite the same row.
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
      await setValue(deps, { ...SECTION_TIMES, value: {} });

      return writeBoard(deps, body, actor);
    }

    const saved = await getValue(deps, SECTIONS.namespace, SECTIONS.key);
    const sections = { ...saved, [section]: body };
    assertSectionFits(body, Object.keys(sections));
    await setValue(deps, { ...SECTIONS, value: sections });
    const board = await writeBoard(
      deps,
      parseInput(boardTextSchema, composeSections(sections), 'board'),
      actor
    );
    const times = await getValue(
      deps,
      SECTION_TIMES.namespace,
      SECTION_TIMES.key
    );
    await setValue(deps, {
      ...SECTION_TIMES,
      value: { ...times, [section]: board.updatedAt },
    });

    return board;
  }, SERIALIZABLE);
};

/**
 * Each orchestrator's own section of the board, in board order, so the
 * dashboard can show an orchestrator its part alone. Empty when the board was
 * written whole, as a human's write does.
 *
 * @param {ServiceDeps} deps - The store
 * @returns {Promise<BoardSection[]>} The sections and when each was written
 */
const listSections = async deps => {
  /** @type {Record<string, string> | undefined} */
  const saved = await getValue(deps, SECTIONS.namespace, SECTIONS.key);
  /** @type {Record<string, number> | undefined} */
  const times = await getValue(
    deps,
    SECTION_TIMES.namespace,
    SECTION_TIMES.key
  );

  return sectionOrder(Object.keys(saved ?? {})).map(id => ({
    id,
    text: saved?.[id] ?? '',
    updatedAt: times?.[id] ?? null,
  }));
};

/**
 * Forgets when the sections no longer kept were written.
 *
 * @param {ServiceDeps} deps - The store
 * @param {string[]} kept - The sections left
 * @returns {Promise<void>}
 */
const keepTimes = async (deps, kept) => {
  /** @type {Record<string, number> | undefined} */
  const times = await getValue(
    deps,
    SECTION_TIMES.namespace,
    SECTION_TIMES.key
  );
  if (!times) {
    return;
  }

  const left = Object.entries(times).filter(([id]) => kept.includes(id));
  await setValue(deps, { ...SECTION_TIMES, value: Object.fromEntries(left) });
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
    await keepTimes(deps, Object.keys(sections));
    await writeBoard(deps, composeSections(sections), actor);
  }, SERIALIZABLE);

/**
 * Removes the sections of orchestrators no longer configured, however they
 * were removed (the API, the settings, `vespiary config`).
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @param {string[]} keep - The configured orchestrators
 * @param {Actor} actor - Who removed them
 * @returns {Promise<string[]>} The sections dropped
 */
const pruneSections = (deps, keep, actor) =>
  deps.tx.run(async () => {
    const saved = await getValue(deps, SECTIONS.namespace, SECTIONS.key);
    const kept = new Set(keep);
    const gone = Object.keys(saved ?? {}).filter(id => !kept.has(id));
    if (gone.length === 0) {
      return [];
    }

    const sections = Object.fromEntries(
      Object.entries(saved).filter(([id]) => kept.has(id))
    );
    await setValue(deps, { ...SECTIONS, value: sections });
    await keepTimes(deps, Object.keys(sections));
    await writeBoard(deps, composeSections(sections), actor);

    return gone;
  }, SERIALIZABLE);

/**
 * The orchestrator's published status text.
 *
 * @param {ServiceDeps} deps - The store, transactor and clock
 * @returns {BoundOperations<{ get: typeof getBoard, set: typeof setBoard,
 * sections: typeof listSections, dropSection: typeof dropSection,
 * pruneSections: typeof pruneSections }>} The bound board operations
 */
export const createBoardService = deps =>
  bindOperations(deps, {
    get: getBoard,
    set: setBoard,
    sections: listSections,
    dropSection,
    pruneSections,
  });
