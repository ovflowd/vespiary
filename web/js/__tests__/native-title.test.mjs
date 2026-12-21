import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { it } from 'node:test';

// Component props such as <${Card} title=...> and SVG <title> nodes are
// headings. Only attributes on literal elements create browser tooltips.
const nativeTitle = /<[a-z][\w-]*\b(?:[^<>]|=>)*?\stitle\s*=\s*(?:["']|\$\{)/iu;

it('distinguishes HTML attributes from component headings', () => {
  assert.match('<span title="hint">', nativeTitle);
  assert.match('<button onClick=${() => save()}\n title=${hint}>', nativeTitle);
  assert.doesNotMatch('<${Card} title="Heading">', nativeTitle);
  assert.doesNotMatch('<svg><title>Label</title></svg>', nativeTitle);
});

it('uses Tooltip for dashboard hints', () => {
  const cwd = new URL('../', import.meta.url);
  const violations = [];
  for (const file of globSync('**/*.mjs', {
    cwd,
    exclude: ['vendor/**', '**/__tests__/*.test.mjs'],
  })) {
    const source = readFileSync(new URL(file, cwd), 'utf8');
    if (
      nativeTitle.test(source) ||
      /\bh\(\s*['"][a-z][\w-]*['"]\s*,\s*\{[^}]*\btitle\s*:/iu.test(source) ||
      /(?<!document)\.title\s*=(?!=)|\.setAttribute\(['"]title['"]/.test(source)
    ) {
      violations.push(file);
    }
  }
  assert.deepEqual(
    violations,
    [],
    'Use Tooltip instead of native title attributes'
  );
});
