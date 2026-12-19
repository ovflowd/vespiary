import { accessHolds } from '#api/auth/scope.mjs';
import { authOf } from '#api/helpers.mjs';
import { openSse } from '#api/sse.mjs';
import { createPaneReader } from '#web/lib/pane-lines.mjs';

/**
 * Follow a pane without putting its contents on the persisted event bus.
 * @param {import('fastify').FastifyRequest} request - Authenticated reader
 * @param {import('fastify').FastifyReply} reply - Event response
 * @param {import('#api/types.d.ts').RouteContext} ctx - Server resources
 * @param {() => Promise<{text:string,columns?:number,mode:string}>} capture - Current session
 */
export const streamPane = async (request, reply, ctx, capture) => {
  const paneLines = createPaneReader();
  const holds = await accessHolds(ctx.services, authOf(request));
  const stream = openSse(request, reply, ctx);
  /** @type {string[]} */
  let previous = [];
  /** @type {Awaited<ReturnType<typeof capture>> | undefined} */
  let last;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  stream.onClose(() => clearTimeout(timer));

  /** Schedule after capture so a slow tmux can never queue more work. */
  const update = async () => {
    try {
      const allowed = await holds();
      if (!allowed) {
        stream.close();
        return;
      }
      if (stream.closed()) {
        return;
      }
      if (!reply.raw.writableNeedDrain) {
        const frame = await capture();
        if (stream.closed()) {
          return;
        }
        const { text, mode, columns } = frame;
        if (
          last?.text !== text ||
          last.columns !== columns ||
          last.mode !== mode
        ) {
          const lines = paneLines(text);
          let keep = 0;
          while (keep < lines.length && lines[keep] === previous[keep]) {
            keep++;
          }
          stream.send({
            data: { mode, columns, keep, lines: lines.slice(keep) },
          });
          previous = lines;
          last = frame;
        }
      }
      timer = setTimeout(update, 800);
    } catch {
      stream.close();
    }
  };
  await update();
};
