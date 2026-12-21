import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

test('reserves uppercase styling for section eyebrows', () => {
  const directory = new URL('../../../css/', import.meta.url);
  for (const name of readdirSync(directory).filter(file =>
    file.endsWith('.css')
  )) {
    const css = readFileSync(new URL(name, directory), 'utf8').replaceAll(
      /\/\*[\s\S]*?\*\//g,
      ''
    );
    for (const [, selector] of css.matchAll(
      /([^{}]+)\{[^{}]*\btext-transform\s*:\s*uppercase\b/gi
    )) {
      assert.match(selector.trim(), /^\.(?:setup-)?eyebrow$/, name);
    }
  }
});
