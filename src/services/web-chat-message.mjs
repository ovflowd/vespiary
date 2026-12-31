import { fromJson } from '#store/columns.mjs';

import { digestBatch } from './notifications.mjs';
import { aadOf, openField, readColumn } from './private-text.mjs';

/** @import { Secrets } from '#core/types.d.ts' */
/** @import { Row } from '#store/types.d.ts' */
/** @import { WebChatMessage } from './types.d.ts' */

/**
 * A message row as the API returns it.
 *
 * @param {Secrets} secrets - Opens what a person wrote and got
 * @param {Row} row - The row
 * @param {Map<string,string>} [lines] - Authorized digest lines by notification key
 * @returns {WebChatMessage} The message
 */
export const messageOf = (secrets, row, lines) => {
  const digest = row.kind === 'digest';
  const parts = fromJson(row.parts, []);
  return {
    id: Number(row.id),
    direction: row.direction,
    kind: digest ? 'notice' : row.kind,
    text: digest
      ? digestBatch(
          /** @type {string[]} */ (parts).flatMap(key => lines?.get(key) ?? [])
        ).text
      : readColumn(
          secrets,
          row.text,
          row.text_sealed,
          aadOf.chat(row.person_id)
        ),
    parts: digest
      ? []
      : parts.map((/** @type {Record<string, any>} */ part) =>
          openField(secrets, 'name', part, aadOf.upload(part.uploadId))
        ),
    requestId: row.request_id ?? null,
    receivedAt: row.received_at === null ? null : Number(row.received_at),
    createdAt: Number(row.created_at),
  };
};
