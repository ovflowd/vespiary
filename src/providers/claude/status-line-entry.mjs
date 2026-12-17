#!/usr/bin/env node
// The orchestrator's Claude Code status line: `status-line-entry.mjs --out
// <file>`. Claude Code runs it on every status line refresh, so it loads only
// the status line, not the CLI.
import { runStatusLine } from './status-line.mjs';

const args = process.argv.slice(2);
const out = args[0] === '--out' ? args[1] : undefined;
if (out) {
  process.exitCode = await runStatusLine({
    stdin: process.stdin,
    stdout: process.stdout,
    out,
  });
} else {
  process.stdout.write('\n');
}
