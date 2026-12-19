import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { restrictWrites, sandboxedCommand } from '../sandbox-probe.mjs';

describe('the sandbox /proc modes', () => {
  it('mounts a fresh /proc in a new PID namespace by default', () => {
    const args = restrictWrites(['/w'], ['true'], 'mount');
    assert.ok(args.includes('--unshare-pid'));
    assert.deepEqual(
      args.slice(args.indexOf('--proc'), args.indexOf('--proc') + 2),
      ['--proc', '/proc']
    );
  });

  it('shares the already restricted /proc read-only where mounting one is refused', () => {
    const args = restrictWrites(['/w'], ['true'], 'shared');
    assert.equal(args.includes('--unshare-pid'), false);
    assert.equal(args.includes('--proc'), false);
    const at = args.indexOf('--ro-bind', args.indexOf('/dev'));
    assert.deepEqual(args.slice(at, at + 3), ['--ro-bind', '/proc', '/proc']);
    assert.deepEqual(
      args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 3),
      ['--bind', '/w', '/w']
    );
    assert.deepEqual(args.slice(-1), ['true']);
  });

  it('leaves a command alone when no sandbox is wanted', async () => {
    const invocation = { command: 'codex', args: ['exec'] };
    const boxed = await sandboxedCommand([], invocation, process.env, false);
    assert.deepEqual(boxed, invocation);
  });
});
