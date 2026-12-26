import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { TOOLS } from '#mcp/server.mjs';
import { ACCESS_ROLES } from '#mcp/tools/access.mjs';

import {
  DOC,
  END,
  renderToolReference,
  ROLE_ORDER,
  START,
  withReference,
} from '../mcp-reference.mjs';

describe('the MCP tool reference in docs/mcp.md', () => {
  it('is what scripts/mcp-reference.mjs generates from the tools', async () => {
    const text = await readFile(DOC, 'utf8');
    assert.equal(
      withReference(text),
      text,
      'docs/mcp.md is stale: run node scripts/mcp-reference.mjs'
    );
  });

  it('lists every tool exactly once, with every role that sees it', async () => {
    const text = await readFile(DOC, 'utf8');
    const section = text.slice(text.indexOf(START), text.indexOf(END));
    for (const tool of TOOLS) {
      const rows = section
        .split('\n')
        .filter(line => line.startsWith(`| \`${tool.name}\` `));
      assert.equal(rows.length, 1, tool.name);
    }
    const listed = new Set(ROLE_ORDER);
    for (const roles of Object.values(ACCESS_ROLES)) {
      for (const role of roles) {
        assert.ok(listed.has(role), `${role} is missing from ROLE_ORDER`);
      }
    }
  });

  it('refuses a document without the markers', () => {
    assert.throws(() => withReference('# MCP\n'), /no <!-- tools:start/);
    assert.match(renderToolReference(), /^### Status and usage/);
  });

  it("escapes what Markdown would read as HTML, and names the orchestrator's own arguments", () => {
    const reference = renderToolReference();
    assert.doesNotMatch(reference, /<\w/);
    assert.match(reference, /as &lt;pool&gt;\/&lt;slot&gt; addresses/);
    assert.match(
      reference,
      /`approval_ref`\?, `wait_sec`\?; the orchestrator's: `id`, `reason`\?/
    );
  });
});
