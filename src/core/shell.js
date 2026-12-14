import { fileURLToPath } from "node:url";

/** This package's CLI entry point, which hooks, launchers and units run with `process.execPath`. */
export const CLI_ENTRY = fileURLToPath(new URL("../../bin/vespiary.js", import.meta.url));

/**
 * POSIX shell quoting, for command lines that a shell runs (Claude Code hook commands, generated scripts).
 * @param {string} value
 */
export function shellQuote(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/** @param {string[]} argv */
export const shellJoin = (argv) => argv.map(shellQuote).join(" ");

/**
 * systemd command-line quoting: double quotes, with `\`, `"`, `%` (specifiers) and `$` (variable expansion) escaped.
 * @param {string} value
 */
export function systemdQuote(value) {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$");
  return /^[\w@%+=:,./-]+$/.test(value) ? escaped : `"${escaped}"`;
}
