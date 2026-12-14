import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { password } from "@clack/prompts";

import { invalid } from "../core/errors.js";
import { isInteractive } from "./io.js";
import { unwrapPrompt } from "./prompts.js";

/** @import { Io } from './io.js' */
/** @import { Output } from './io.js' */

/** @type {WeakSet<object>} */
const stdinConsumed = new WeakSet();

/**
 * Reads all of stdin once; a second reader in the same invocation would silently get nothing.
 * @param {Io} io
 * @returns {Promise<string>}
 */
async function readStdin(io) {
  if (stdinConsumed.has(io.stdin)) throw invalid("stdin was already read by another option; use @file or env:NAME");
  stdinConsumed.add(io.stdin);
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of io.stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** @param {string} text */
const stripFinalNewline = (text) => text.replace(/\r?\n$/, "");

/**
 * @param {Io} io
 * @param {string} path
 */
async function readFileArg(io, path) {
  const full = resolve(io.cwd, path);
  try {
    const text = await readFile(full, "utf8");
    return stripFinalNewline(text);
  } catch (error) {
    throw invalid(`cannot read ${full}: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * A value that may come from stdin (`-`), a file (`@path`) or the argument itself. For non-secret text such as
 * prompts and setting values.
 * @param {Io} io
 * @param {string} value
 */
export async function readValueArg(io, value) {
  if (value === "-") {
    const text = await readStdin(io);
    return stripFinalNewline(text);
  }
  if (value.startsWith("@") && value.length > 1) return readFileArg(io, value.slice(1));
  return value;
}

/**
 * Resolves a secret given to a flag, in order of preference: `-` (stdin, or a hidden prompt on a terminal), `@path`
 * or `file:path`, `env:NAME`. A literal value still works but is visible in shell history and `ps`, so it warns.
 * `true` (flag given without a value) behaves like `-`.
 * @param {{ io: Io, out: Output, flag: string, value: string | true, label?: string }} options
 * @returns {Promise<string>}
 */
export async function readSecret({ io, out, flag, value, label }) {
  if (value === true || value === "-") {
    if (io.stdin.isTTY && isInteractive(io)) {
      const answer = await password({
        message: label ?? `Value for ${flag}`,
        input: io.stdin,
        output: io.stdout,
        validate: (text) => (text ? undefined : "required"),
      });
      return unwrapPrompt(answer);
    }
    const text = await readStdin(io);
    const secret = text.trim();
    if (!secret) throw invalid(`${flag}: nothing on stdin`);
    return secret;
  }
  const file =
    value.startsWith("@") && value.length > 1 ? value.slice(1) : value.startsWith("file:") ? value.slice(5) : null;
  if (file) {
    const text = await readFileArg(io, file);
    return requireNonEmpty(flag, text);
  }
  if (value.startsWith("env:")) {
    const name = value.slice(4);
    const resolved = io.env[name];
    if (!resolved) throw invalid(`${flag}: environment variable ${name} is not set`);
    return resolved;
  }
  out.warn(
    `${flag} was given on the command line, where shell history and ps can see it; prefer ${flag} - (stdin), @file or env:NAME`,
  );
  return value;
}

/**
 * @param {string} flag
 * @param {string} value
 */
function requireNonEmpty(flag, value) {
  const trimmed = value.trim();
  if (!trimmed) throw invalid(`${flag}: the file is empty`);
  return trimmed;
}
