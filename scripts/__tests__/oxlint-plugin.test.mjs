import { describe, it } from 'node:test';

import { RuleTester } from 'oxlint/plugins-dev';

import plugin from '../oxlint-plugin.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester();

tester.run('no-then', plugin.rules['no-then'], {
  valid: [
    'const answer = await work();',
    'if (typeof result.then === "function") consume(result);',
    'const recovered = await work().catch(fallback);',
  ],
  invalid: [
    {
      code: 'await Promise.resolve().then(work).catch(fallback);',
      errors: [{ messageId: 'await' }],
    },
    {
      code: "async function load() { return read()['then'](parse); }",
      errors: [{ messageId: 'await' }],
    },
  ],
});

tester.run('no-inline-import-type', plugin.rules['no-inline-import-type'], {
  valid: [
    "/** @import { Result } from './types.d.ts' */",
    "const lazy = await import('./lazy.mjs');",
    "/** Describes import('node:fs').\n * @returns {string} A path */",
  ],
  invalid: [
    {
      code: "/** @type {typeof import('./lazy.mjs')} */ let lazy;",
      errors: [{ messageId: 'hoist' }],
    },
    {
      code: '/** @param\n * {{ key: {}, value: import("pkg").Result }} data */',
      errors: [{ messageId: 'hoist' }],
    },
  ],
});
