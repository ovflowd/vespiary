import { z } from "zod";

import { parseInput } from "./shared.js";

/** @import { ServiceDeps } from './shared.js' */

/** @typedef {{ text: string, updatedAt: number | null, updatedBy: string | null }} Board */

/** The board's markdown. */
export const boardTextSchema = z.string().max(100_000);

/**
 * The orchestrator's published status text.
 * @param {ServiceDeps} deps
 */
export function createBoardService({ store, tx, clock }) {
  return {
    /** @returns {Promise<Board>} */
    async get() {
      const row = await store.get("SELECT * FROM board WHERE id = 1");
      if (!row) return { text: "", updatedAt: null, updatedBy: null };
      return { text: row.text, updatedAt: Number(row.updated_at), updatedBy: row.updated_by ?? null };
    },

    /**
     * @param {string} text
     * @param {{ by: string }} actor
     * @returns {Promise<Board>}
     */
    async set(text, actor) {
      const body = parseInput(boardTextSchema, text, "board");
      const now = clock.now();
      await tx.run(async () => {
        await store.run(
          `INSERT INTO board (id, text, updated_at, updated_by) VALUES (1, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
          [body, now, actor.by],
        );
        await tx.append("board.updated", { kind: "board", id: "1" }, { by: actor.by, length: body.length });
      });
      return { text: body, updatedAt: now, updatedBy: actor.by };
    },
  };
}

/** @typedef {ReturnType<typeof createBoardService>} BoardService */
