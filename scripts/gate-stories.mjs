// oxlint-disable import/no-default-export -- The runner loads the default reporter export.
import { writeFile } from 'node:fs/promises';
import { relative } from 'node:path';

/** @import { Reporter } from 'vitest/node' */

/** Vitest's JSON reporter omits the theme and viewport. */
export default class StoryReport {
  /** @type {Reporter['onTestRunEnd']} */
  onTestRunEnd = async (modules, errors, reason) => {
    const failures = [];
    const skipped = [];
    let blocked = errors.length > 0 || reason === 'interrupted';
    for (const file of modules) {
      const before = failures.length;
      for (const test of file.children.allTests()) {
        const id = `${file.project.name} > ${relative(process.cwd(), file.moduleId)} > ${test.fullName}`;
        const result = test.result();
        if (result.state === 'failed') {
          failures.push(id);
        }
        if (result.state === 'skipped') {
          skipped.push({ id, reason: result.note || 'no reason supplied' });
        }
      }
      blocked ||=
        file.errors().length > 0 ||
        (file.state() === 'failed' && before === failures.length);
    }
    await writeFile(
      String(process.env.VESPIARY_GATE_REPORT),
      JSON.stringify({
        failures,
        skipped,
        blocked,
        complete: modules.length > 0,
      })
    );
  };
}
