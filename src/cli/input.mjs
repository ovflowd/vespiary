import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { text as readText } from 'node:stream/consumers';

import { password } from '@clack/prompts';

import { invalid } from '#core/errors.mjs';

import { isInteractive } from './io.mjs';
import { unwrapPrompt } from './prompts.mjs';

/** @import { Io, Output } from './types.d.ts' */

/** @type {WeakSet<object>} */
const stdinConsumed = new WeakSet();

/**
 * Reads all of stdin, once: a second reader in the same invocation would
 * silently get nothing, so it fails instead.
 *
 * @param {Io} io - The invocation's I/O
 * @returns {Promise<string>} Everything on stdin
 */
const readStdin = async io => {
  if (stdinConsumed.has(io.stdin)) {
    throw invalid(
      'stdin was already read by another option; use @file or env:NAME'
    );
  }

  stdinConsumed.add(io.stdin);

  const text = await readText(io.stdin);

  return text;
};

/**
 * Drops one trailing newline, which editors and `echo` add.
 *
 * @param {string} text - The text
 * @returns {string} The text without its final newline
 */
const stripFinalNewline = text => text.replace(/\r?\n$/, '');

/**
 * Reads a file named on the command line, relative to the working directory.
 *
 * @param {Io} io - The invocation's I/O
 * @param {string} path - The file
 * @returns {Promise<string>} Its text, without the final newline
 */
const readFileArg = async (io, path) => {
  const full = resolve(io.cwd, path);

  try {
    const text = await readFile(full, 'utf8');

    return stripFinalNewline(text);
  } catch (error) {
    throw invalid(
      `cannot read ${full}: ${/** @type {Error} */ (error).message}`,
      undefined,
      error
    );
  }
};

/**
 * A value that may come from stdin (`-`), a file (`@path`) or the argument
 * itself. For non-secret text such as prompts and setting values.
 *
 * @param {Io} io - The invocation's I/O
 * @param {string} value - The argument as given
 * @returns {Promise<string>} The value
 */
export const readValueArg = async (io, value) => {
  if (value === '-') {
    const text = await readStdin(io);

    return stripFinalNewline(text);
  }

  if (value.startsWith('@') && value.length > 1) {
    return readFileArg(io, value.slice(1));
  }

  return value;
};

/**
 * The file a secret argument names with `@path` or `file:path`.
 *
 * @param {string} value - The argument as given
 * @returns {string | null} The path, or null when it names no file
 */
const secretFile = value => {
  if (value.startsWith('@') && value.length > 1) {
    return value.slice(1);
  }

  return value.startsWith('file:') ? value.slice('file:'.length) : null;
};

/**
 * Rejects an empty prompt answer.
 *
 * @param {string | undefined} text - The answer so far
 * @returns {string | undefined} The problem, or undefined when it is fine
 */
const requireAnswer = text => (text ? undefined : 'required');

/**
 * Reads a secret from a hidden prompt on a terminal, else from stdin.
 *
 * @param {{ io: Io, flag: string, label?: string }} options - The I/O, the
 * flag it is for and the prompt label
 * @returns {Promise<string>} The secret
 */
const readInteractiveSecret = async ({ io, flag, label }) => {
  if (io.stdin.isTTY && isInteractive(io)) {
    const answer = await password({
      message: label ?? `Value for ${flag}`,
      input: io.stdin,
      output: io.stdout,
      validate: requireAnswer,
    });

    return unwrapPrompt(answer);
  }

  const text = await readStdin(io);
  const secret = text.trim();

  if (!secret) {
    throw invalid(`${flag}: nothing on stdin`);
  }

  return secret;
};

/**
 * Resolves a secret given to a flag, in order of preference: `-` (stdin, or a
 * hidden prompt on a terminal), `@path` or `file:path`, `env:NAME`. A literal
 * value still works but is visible in shell history and `ps`, so it warns.
 * `true` (the flag given without a value) behaves like `-`.
 *
 * @param
 * {{ io: Io, out: Output, flag: string, value: string | true, label?: string }}
 * options - The I/O, the output for the warning, the flag, its value and the
 * prompt label
 * @returns {Promise<string>} The secret
 */
export const readSecret = async ({ io, out, flag, value, label }) => {
  if (value === true || value === '-') {
    return readInteractiveSecret({ io, flag, label });
  }

  const file = secretFile(value);

  if (file) {
    const text = await readFileArg(io, file);
    const trimmed = text.trim();

    if (!trimmed) {
      throw invalid(`${flag}: the file is empty`);
    }

    return trimmed;
  }

  if (value.startsWith('env:')) {
    const name = value.slice('env:'.length);
    const resolved = io.env[name];

    if (!resolved) {
      throw invalid(`${flag}: environment variable ${name} is not set`);
    }

    return resolved;
  }

  out.warn(
    `${flag} was given on the command line, where shell history and ps can see it; prefer ${flag} - (stdin), @file or env:NAME`
  );

  return value;
};
