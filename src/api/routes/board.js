import { z } from "zod";

import { boardTextSchema } from "../../services/board.js";
import { requireRead, requireRole } from "../auth/guard.js";
import { actorOf, audit, validate } from "../helpers.js";

/** @import { FastifyInstance } from 'fastify' */
/** @import { RouteContext } from './index.js' */

/**
 * @param {FastifyInstance} app
 * @param {RouteContext} ctx
 */
export async function registerBoardRoutes(app, { services }) {
  app.get("/board", { preHandler: requireRead() }, async () => services.board.get());

  app.put("/board", { preHandler: requireRole("orchestrator") }, async (request) => {
    const { text } = validate(z.strictObject({ text: boardTextSchema }), request.body, "body");
    const board = await services.board.set(text, actorOf(request));
    await audit(services, request, "board.set", null, { length: text.length });
    return board;
  });
}
