export const GATE_FAILURE_PREFIX = 'blocked: gate failing';

const HEADER = /^(\[.*\]) \((.*)\)$/;
const CUT = / … \(cut, \d+ more characters[^()]*\)$/;
const SPEC_TEST = /^\s*✖ (.+) \([\d.]+ms\)$/gm;
const STACK =
  /^(?:at |test at |node:|npm (?:ERR!|error) (?:code|path|command|A complete log)|[{}[\],]+$)/;
const FOOTER =
  /^(?:✔|▶|✖ failing tests:|TAP version|\d+\.\.\d+|Time:|Duration\s|Start at\s|Snapshots:|Ran all test suites\.)/;

/** Keep paths and job IDs in the evidence, out of the summary.
 * @param {string} text - One line from the command or its output
 * @returns {string} The failure line with local paths and volatile timing details removed.
 */
const displayLine = text =>
  text
    .replaceAll(
      /(?:file:\/\/)?(?:[a-z]:)?[/\\](?:[^/\s"'<>()[\]\\]+[/\\])+[^\s"'<>()[\]\\]*/gi,
      '[path]'
    )
    .replaceAll(/\bj_[a-z0-9_]+\b/gi, '[job]')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .replace(/[\uD800-\uDBFF]$/, '');

/**
 * @param {string} output - node:test TAP output
 * @returns {string[]} The failing test names extracted from the TAP output.
 */
const tapFailures = output => {
  const names = [];
  let name;
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    const test = /^not ok \d+ - (.+)$/.exec(line);
    if (test) {
      name = test[1];
    } else if (line === "failureType: 'subtestsFailed'") {
      name = undefined;
    } else if (line === '...' && name) {
      names.push(name);
      name = undefined;
    }
  }
  return names;
};

/** Summarize the node:test spec or TAP reporter, or show the last useful lines.
 * @param {string[]} command - Failing command and arguments
 * @param {string} outcome - Exit status, signal or launch error
 * @param {string} output - Captured check output with terminal controls removed
 * @returns {string} A compact, plain-text error
 */
export const summarizeGateFailure = (command, outcome, output) => {
  const [program = '', ...args] = command;
  const executable = /^(?:[a-z]:)?[/\\]/i.test(program)
    ? program.split(/[/\\]/).at(-1)
    : program;
  const name = displayLine([executable, ...args].join(' '));
  const exit = /^\d+$/.test(outcome) ? `exit ${outcome}` : displayLine(outcome);
  const title = `Check failed${
    name ? ` · ${name}` : ''
  }${exit ? ` (${exit})` : ''}`;
  const spec = output.lastIndexOf('✖ failing tests:');
  const count = [...output.matchAll(/^(?:ℹ fail|# fail)\s+(\d+)\s*$/gm)].at(
    -1
  )?.[1];
  const names = (
    spec >= 0
      ? [
          ...output.slice(spec + '✖ failing tests:'.length).matchAll(SPEC_TEST),
        ].map(match => match[1])
      : tapFailures(output)
  )
    .map(displayLine)
    .filter(Boolean);

  if (Number(count) > 0) {
    const total = Number(count);
    const shown = names.slice(0, Math.min(total, 5));
    const more =
      shown.length && total > shown.length
        ? ` · ${total - shown.length} more`
        : '';
    return `${title}. ${total}${
      total === 1 ? ' test failed' : ' tests failed'
    }${shown.length ? ` · ${shown.join(', ')}${more}` : '.'}`;
  }

  const lines = output
    .split('\n')
    .map(line => line.trim())
    .filter(
      line =>
        line && !STACK.test(line) && !/^[#ℹ>]/.test(line) && !FOOTER.test(line)
    );
  const last = lines.slice(-3).map(displayLine).filter(Boolean);
  return last.length ? `${title} · ${last.join(' · ')}` : `${title}.`;
};

/** Read the summary, including for errors stored before summaries were recorded.
 * @param {{error?: string|null, gateFailureSummary?: unknown, metadata?: Record<string, unknown>}} source - Job or failure event
 * @returns {string|null} The summary of a gate failure
 */
export const gateFailureSummary = source => {
  if (!source.error?.startsWith(GATE_FAILURE_PREFIX)) {
    return null;
  }
  const saved =
    source.gateFailureSummary ?? source.metadata?.gateFailureSummary;
  if (typeof saved === 'string' && saved) {
    return saved;
  }
  const [, header = '', ...output] = source.error.replace(CUT, '').split('\n');
  const match = HEADER.exec(header);
  if (match) {
    try {
      const command = JSON.parse(match[1]);
      if (
        Array.isArray(command) &&
        command.every(arg => typeof arg === 'string')
      ) {
        return summarizeGateFailure(command, match[2], output.join('\n'));
      }
    } catch {
      // The command can be cut off in older failure records.
    }
  }
  return 'Check failed.';
};
