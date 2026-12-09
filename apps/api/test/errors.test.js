import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isDependencyError } from '../src/errors.js';

describe('error classification', () => {
  it('treats database outages as retryable dependencies, not internal bugs', () => {
    assert.equal(isDependencyError({ code: '57P03' }), true, 'cannot_connect_now');
    assert.equal(isDependencyError({ code: '08006' }), true, 'connection_failure');
    assert.equal(isDependencyError({ code: '53300' }), true, 'too_many_connections');
    assert.equal(isDependencyError({ code: 'ECONNREFUSED' }), true, 'socket refused');
  });

  it('follows the wrapped cause, because pg hides the socket error', () => {
    assert.equal(isDependencyError({ message: 'query failed', cause: { code: 'ECONNRESET' } }), true);
  });

  it('keeps genuine application errors as 500s', () => {
    assert.equal(isDependencyError({ code: '23505' }), false, 'unique violation is a bug to fix');
    assert.equal(isDependencyError({ code: '42P01' }), false, 'missing table is a migration bug');
    assert.equal(isDependencyError(new Error('boom')), false);
    assert.equal(isDependencyError(null), false);
  });
});
