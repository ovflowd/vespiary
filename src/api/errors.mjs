import { ZodError } from 'zod';

import { isVespiaryError } from '#core/errors.mjs';

import { STATUS_CODES } from './constants.mjs';

/** @import { FastifyError } from 'fastify' */
/** @import { ErrorResponse } from './types.d.ts' */

/**
 * Maps a thrown value to the API's error response. Anything unexpected is a
 * 500 whose message never leaks internals.
 *
 * @param {unknown} error - The thrown value
 * @returns {ErrorResponse} The status and the `{ error }` body
 */
export const toErrorResponse = error => {
  if (isVespiaryError(error)) {
    return { status: error.status, body: { error: error.toJSON() } };
  }

  if (error instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: {
          code: 'E_INVALID',
          message: 'invalid request',
          details: error.issues,
        },
      },
    };
  }

  const fastifyError = /** @type {FastifyError} */ (error);
  const status = Number(fastifyError?.statusCode);

  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return {
      status,
      body: {
        error: {
          code: STATUS_CODES[status] ?? 'E_INVALID',
          message: fastifyError.message || 'bad request',
        },
      },
    };
  }

  return {
    status: 500,
    body: { error: { code: 'E_INTERNAL', message: 'internal error' } },
  };
};
