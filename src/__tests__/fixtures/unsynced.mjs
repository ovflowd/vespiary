/**
 * Loaded into a process of a test: its databases and files are not flushed to
 * the disk. A flush matters only when the machine loses power, which no test
 * does, and each one stops the whole process until the disk answers. A test
 * that kills a process still finds all it wrote.
 */
import { open } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

/** @import { FileHandle } from 'node:fs/promises' */

const { exec } = DatabaseSync.prototype;

/**
 * @this {DatabaseSync}
 * @param {string} sql - The script
 * @returns {void}
 */
DatabaseSync.prototype.exec = function unsynced(sql) {
  exec.call(
    this,
    sql === 'PRAGMA synchronous = FULL' ? 'PRAGMA synchronous = OFF' : sql
  );
};

const handle = await open(process.execPath);
Object.assign(Object.getPrototypeOf(handle), {
  /**
   * Still refuses a closed file.
   * @this {FileHandle}
   */
  async sync() {
    await this.stat();
  },
});
await handle.close();
