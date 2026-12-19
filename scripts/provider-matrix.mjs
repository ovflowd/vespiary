import { readFile, writeFile } from 'node:fs/promises';

import { conform, roles } from '#providers/conformance/suite.mjs';
import { listProviders } from '#providers/registry.mjs';

/**
 * @param {Record<string,Record<string,boolean>>} proof - Offline role results
 */
export function matrix(proof) {
  const rows = ['| Provider | Job | Orchestrator |', '| --- | --- | --- |'];
  for (const adapter of listProviders()) {
    const result = proof[adapter.id];
    const mode = adapter.capabilities.interactive
      ? 'interactive and headless'
      : 'headless only';
    rows.push(
      `| ${adapter.id} | ${result.job ? 'yes' : 'failed contract'} | ${result.orchestrator ? mode : 'failed contract'} |`
    );
  }
  return rows.join('\n');
}

/** Publish only a complete successful run. */
async function generate() {
  /** @type {Record<string,Record<string,boolean>>} */
  const proof = {};
  for (const { id } of listProviders()) {
    proof[id] = {};
    for (const role of roles) {
      const result = await conform(id, role);
      if (!result.ok) {
        throw new Error(`${id} ${role} — ${result.reason}`);
      }
      proof[id][role] = result.ok;
    }
  }
  const doc = await readFile('docs/providers.md', 'utf8');
  const next = doc.replace(
    /<!-- contract -->[^]*?<!-- end contract -->/u,
    `<!-- contract -->\n\n${matrix(proof)}\n\n<!-- end contract -->`
  );
  await writeFile('docs/providers.md', next);
  await writeFile(
    'src/providers/conformance/proof.json',
    `${JSON.stringify(proof, null, 2)}\n`
  );
}
if (import.meta.main) {
  await generate();
}
