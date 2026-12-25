import assert from 'node:assert/strict';
import { chmod, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { installedGitProblem, oldGitProblem } from '../git-version.mjs';

const queue = 'The merge queue cannot land work with it.';
const push =
  'Work whose target branch moved is not pushed either, and its reviews fail.';

describe('Git version', () => {
  it('accepts the oldest supported Git, newer ones and unknown output', () => {
    for (const line of [
      'git version 2.43.0',
      'git version 2.43.7',
      'git version 2.50.1 (Apple Git-155)',
      'git version 2.47.1.windows.2',
      'git version 3.0.0',
      'git',
      undefined,
    ]) {
      assert.equal(oldGitProblem(line), null, line);
    }
  });

  it('says what an older Git breaks', () => {
    for (const version of ['2.42.4', '2.38.0']) {
      assert.equal(
        oldGitProblem(`git version ${version}`),
        `Git ${version} is too old here, Vespiary needs 2.43 or newer. ${queue}`
      );
    }
    assert.equal(
      oldGitProblem('git version 2.34.1'),
      `Git 2.34.1 is too old here, Vespiary needs 2.43 or newer. ${queue} ${push}`
    );
  });

  it('asks the Git on the PATH of the daemon', async () => {
    await using dir = await mkdtempDisposable(join(tmpdir(), 'vsp-git-'));
    const missing = await installedGitProblem({ PATH: dir.path });
    assert.equal(
      missing,
      'Git does not run here, Vespiary needs 2.43 or newer.'
    );
    const file = join(dir.path, 'git');
    await writeFile(file, '#!/bin/sh\necho "git version 2.40.1"\n');
    await chmod(file, 0o755);
    const old = await installedGitProblem({ PATH: dir.path });
    assert.match(String(old), /^Git 2\.40\.1 is too old here/);
  });
});
