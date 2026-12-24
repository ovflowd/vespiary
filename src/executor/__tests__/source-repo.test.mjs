import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { it } from 'node:test';

import { tempDirectory } from '#test/temp.mjs';

it(
  'leaves no upkeep of Git running in a source repository',
  { skip: process.platform === 'win32' && 'traces Git through a shell' },
  async () => {
    await using dir = await tempDirectory('vsp-trace-');
    const trace = join(dir.path, 'trace');
    const { PATH } = process.env;
    // The fixture passes no GIT_ variable on, so its Git is traced this way.
    await writeFile(
      join(dir.path, 'git'),
      `#!/bin/sh\nPATH='${PATH}' GIT_TRACE2_EVENT='${trace}' exec git "$@"\n`,
      { mode: 0o700 }
    );
    // The fixture reads the environment when it loads.
    process.env.PATH = `${dir.path}${delimiter}${PATH}`;
    const { createSourceRepo } = await import('#test/executor.mjs');
    const repo = await createSourceRepo();
    await rm(repo, { recursive: true, force: true });

    const events = await readFile(trace, 'utf8');
    assert.match(events, /"commit"/);
    assert.doesNotMatch(events, /"maintenance","run"/);
  }
);
