/**
 * Refuses what waits for another machine while a store transaction is open: it
 * would hold up every other write, on SQLite every read too. Git hosts are
 * refused by the product itself (`hostDeps`); this covers tests only.
 */
import { ChildProcess } from 'node:child_process';
import { Socket } from 'node:net';
import { basename } from 'node:path';

import { inOpenTransaction } from '#store/open-transactions.mjs';

/** Programs that always ask a file server, a Git host or a model. */
const REMOTE =
  /^(?:ssh|sftp|scp|smbclient|curl|gh|glab|claude|codex|grok|copilot|opencode|ollama)$/;

/** What Git asks its remote for, after options such as `-C <dir>`. */
const REMOTE_GIT =
  /^git(?: -[cC] \S+| --?[\w-]+(?:=\S*)?)* (?:fetch|push|pull|clone|ls-remote|lfs)(?: |$)/;

/**
 * @param {string[]} args - A program with its arguments, maybe in a jail
 * @returns {boolean} Whether it waits for another machine
 */
const isRemote = args =>
  args.some(
    (arg, index) =>
      REMOTE.test(index === 0 ? basename(arg) : '') ||
      (basename(arg) === 'git' &&
        REMOTE_GIT.test(['git', ...args.slice(index + 1)].join(' ')))
  );

/** @param {string} what - What was about to wait */
const refuse = what => {
  if (inOpenTransaction()) {
    throw new Error(`${what} inside a store transaction`);
  }
};

const { spawn } = /** @type {any} */ (ChildProcess.prototype);
const { connect } = Socket.prototype;

Object.assign(ChildProcess.prototype, {
  /**
   * @param {{ file: string, args?: string[] }} options - What to start
   * @returns {unknown} As `spawn` of Node.js
   */
  spawn(options) {
    const args = [options.file, ...(options.args ?? []).slice(1)];
    if (isRemote(args)) {
      refuse(`${args.join(' ')} was started`);
    }
    return spawn.call(this, options);
  },
});

Object.assign(Socket.prototype, {
  /**
   * @param {unknown[]} args - Where to connect
   * @returns {unknown} As `connect` of Node.js
   */
  connect(...args) {
    refuse('a connection was opened');
    return Reflect.apply(connect, this, args);
  },
});
