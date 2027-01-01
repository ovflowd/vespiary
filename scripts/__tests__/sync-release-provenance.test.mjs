import assert from 'node:assert/strict';
import { it } from 'node:test';

import { readText } from '#test/repo.mjs';

import { provenanceCopies } from '../sync-release-provenance.mjs';

it('has the provenance check, as it is, in every script that carries it', async () => {
  const copies = await provenanceCopies();

  assert.equal(copies.length, 3);
  for (const { path, current, expected } of copies) {
    assert.equal(
      current,
      expected,
      `${path}: run node scripts/sync-release-provenance.mjs`
    );
  }
});

// No test runs install.ps1: it needs Windows.
it('checks the provenance on Windows before npm installs anything', async () => {
  const script = await readText('scripts/install.ps1');
  const verify = script.indexOf(
    'node --use-env-proxy $verifier $package $version $attestations\n    if ($LASTEXITCODE) { throw'
  );
  const install = script.indexOf('npm.cmd install');

  assert.ok(verify >= 0 && verify < install);
  assert.match(
    script,
    /attestations\/sha256:\$\{digest\}\?predicate_type=provenance" -OutFile \$attestations/
  );
});
