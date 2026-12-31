import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseProcStat } from '#core/proc.mjs';
import { tempDirectory } from '#test/temp.mjs';

const SCRIPT = join(import.meta.dirname, '../forward.sh');

describe(
  "the script the primary's key starts on a node",
  { skip: process.platform !== 'linux' && 'needs /proc' },
  () => {
    // Ending the wrong parent once logged out the person who ran the tests. A
    // regression here reaches only this test's own processes.
    it('notes and ends only an SSH server', async t => {
      await using dir = await tempDirectory('vsp-forward-');
      const script = join(dir.path, 'forward.sh');
      const note = join(dir.path, 'forward.pid');
      await copyFile(SCRIPT, script);
      const other = spawn('sleep', ['30']);
      t.after(() => other.kill('SIGKILL'));
      await once(other, 'spawn');
      const line = await readFile(`/proc/${other.pid}/stat`, 'utf8');
      const stat = parseProcStat(line);
      const before = `${other.pid} ${stat?.startTime}\n`;
      await writeFile(note, before);

      // A session of its own whose parent is no sshd, as when sshd is gone.
      const run = spawn('sh', [script], {
        detached: true,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      const [said] = await once(run.stdout, 'data');
      run.stdin.end();
      await once(run, 'exit');

      assert.equal(String(said), 'ready\n');
      assert.equal(other.signalCode, null);
      const after = await readFile(note, 'utf8');
      assert.equal(after, before);
    });
  }
);
