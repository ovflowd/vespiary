import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ERROR_STATUS } from '../constants.mjs';
import {
  conflict,
  invalid,
  isVespiaryError,
  notFound,
  VespiaryError,
} from '../errors.mjs';

describe('VespiaryError', () => {
  it('maps codes to HTTP status', () => {
    assert.equal(new VespiaryError('E_NOT_FOUND', 'x').status, 404);
    assert.equal(new VespiaryError('E_CONFLICT', 'x').status, 409);
    assert.equal(new VespiaryError('E_UNAVAILABLE', 'x').status, 503);
    assert.equal(ERROR_STATUS.E_UNAUTHENTICATED, 401);
  });

  it('serializes code, message and details only', () => {
    const error = invalid('bad', [{ path: ['a'] }]);
    assert.deepEqual(error.toJSON(), {
      code: 'E_INVALID',
      message: 'bad',
      details: [{ path: ['a'] }],
    });
    assert.deepEqual(notFound('gone').toJSON(), {
      code: 'E_NOT_FOUND',
      message: 'gone',
    });
  });

  it('is recognised by isVespiaryError', () => {
    assert.equal(isVespiaryError(conflict('x')), true);
    assert.equal(isVespiaryError(new Error('x')), false);
  });
});
