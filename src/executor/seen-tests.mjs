/** What a check without a report prints about its tests, for people to know. It
 * decides nothing. Each run has to prove itself: whatever does not add up says
 * nothing at all, and so does a run that is over a limit. */

import { hash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

import { onOneLine, truncate } from '#core/text.mjs';

import {
  FAILED_KEPT,
  FILE_MAX,
  NAME_MAX,
  SLOW_KEPT,
  SLOW_MS,
} from './check-evidence.mjs';
import { LINE_MAX, nodeReader, PATH_MAX, requireProof } from './seen-node.mjs';
import { playwrightReader } from './seen-playwright.mjs';
import { vitestReader } from './seen-vitest.mjs';

/** @import { Seen } from './check-evidence.mjs' */
/** @import { Read } from './seen-node.mjs' */
/** @typedef {{cwd:string,mask:(text:string)=>string}} Place Where the check ran, and what hides secrets */
/** `file` is the one below the check's own folder, if it is known.
 * @typedef {{id:string,path:string,ms:number,file:string,result:'failed'|'flaky'|'passed',shared?:boolean}} Known */

/** Of one run. */
const BYTES_MAX = 64 * 1024 * 1024;
/** Of all runs of a job. */
const TIME_MAX_MS = 1000;
/** The sum of a runner. Two kinds can mean that one runner ran the other, or that
 * the check has two parts. */
const SUM =
  /^(?:ℹ tests \d|Tests:? +\d|Test (?:Files|Suites):? +\d|(?:=+ )?\d+ (?:pass|fail|flaky|examples?,)|# tests \d|test result: |ok {2}\t|--- (?:PASS|FAIL): |OK \(\d+ test)/;
/** Those of the runners that are read. */
const READ = {
  node: /^ℹ/,
  vitest: /^Test(?:s| Files) {2}/,
  playwright: /^\d+ (?:failed|flaky|passed \([\d.]+[a-z]+\))$/,
};
/** @typedef {keyof typeof READ} Format */
const formats = /** @type {Format[]} */ (Object.keys(READ));
/** Nobody sees these, and a secret with one inside is not recognized. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/** Colors go, and what a progress bar wrote over.
 * @param {string} line - As printed
 * @returns {string} As a person reads it */
function shown(line) {
  const plain = line.includes('\u001B') ? stripVTControlCharacters(line) : line;
  const text = plain.endsWith('\r') ? plain.slice(0, -1) : plain;
  return text.slice(text.lastIndexOf('\r') + 1);
}

/** Cuts a stream into lines of a bounded length.
 * @param {(line:string,whole:boolean)=>void} take - Gets each line, or its start if it is too long
 * @returns {{write:(chunk:Buffer)=>void,end:()=>void}} The stream */
function lines(take) {
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let whole = true;
  /** @param {string} text - Next part of a line */
  const add = text => {
    whole &&= rest.length + text.length <= LINE_MAX;
    rest = (rest + text).slice(0, LINE_MAX);
  };
  /** Hand on the line, which is complete. */
  const flush = () => {
    take(shown(rest), whole);
    rest = '';
    whole = true;
  };
  return {
    /** @param {Buffer} chunk - Next part of the stream */
    write: chunk => {
      const [first, ...more] = decoder.write(chunk).split('\n');
      add(first);
      for (const text of more) {
        flush();
        add(text);
      }
    },
    /** The last line can lack its end. */
    end: () => {
      add(decoder.end());
      flush();
    },
  };
}

/** Runs parts of the reading. An error or too much time ends all of it, also
 * inside of a part that asks.
 * @param {number} spentBefore - Milliseconds that other runs of the job took
 * @returns {{run:<T>(work:()=>T)=>T|undefined,requireTime:()=>void,spentMs:()=>number,heldUpMs:()=>number}} How to run and ask, and what it took */
function bounded(spentBefore) {
  let spent = 0;
  let over = spentBefore >= TIME_MAX_MS;
  let start = 0;
  let heldUp = 0;
  let { idle } = performance.eventLoopUtilization();
  /** While the loop waits for output, the check makes up for the reading. */
  const catchUp = () => {
    const before = idle;
    ({ idle } = performance.eventLoopUtilization());
    heldUp = Math.max(0, heldUp - (idle - before));
  };
  /** @returns {boolean} Whether there is no time left */
  const isLate = () =>
    spentBefore + spent + performance.now() - start > TIME_MAX_MS;
  return {
    /** @template T
     * @param {()=>T} work - Next part
     * @returns {T|undefined} Its result, unless it is over by now */
    run: work => {
      if (over) {
        return;
      }
      catchUp();
      start = performance.now();
      let result;
      try {
        result = work();
        over = isLate();
      } catch {
        over = true;
      }
      const took = performance.now() - start;
      spent += took;
      heldUp += took;
      return over ? undefined : result;
    },
    /** Ends the part that asks if there is no time left. */
    requireTime: () => {
      requireProof(!isLate());
    },
    /** @returns {number} Milliseconds of this run */
    spentMs: () => spent,
    /** @returns {number} By how many milliseconds the check ended later for it */
    heldUpMs: () => {
      catchUp();
      return heldUp;
    },
  };
}

/** A runner names a file from the folder it was started in, which can be another
 * one than the check's. Something else in its output has the whole path.
 * @param {Set<string>} folders - Those that a run names, which had only one
 * @param {string} cwd - Of the check
 * @returns {(file:string)=>string} The file below that folder, or nothing if it is not certain */
function fileFinder(folders, cwd) {
  const [folder] = folders;
  return file => {
    if (folders.size !== 1 || !file) {
      return '';
    }
    const local = relative(cwd, join(folder, file)).replaceAll('\\', '/');
    const inside = !/^(?:\.\.(?:\/|$)|\/|[a-z]:)/i.test(local);
    return inside &&
      statSync(join(cwd, local), { throwIfNoEntry: false })?.isFile()
      ? local
      : '';
  };
}

/** @param {string} text - From the output
 * @param {Place['mask']} mask - Hides secrets
 * @returns {string|undefined} It on one line, unless it is too long to look through or holds a secret */
function harmless(text, mask) {
  if (text.length > LINE_MAX) {
    return;
  }
  const line = onOneLine(text);
  const spellings = new Set([text.replaceAll(UNSEEN, ''), line]);
  return [...spellings].every(value => mask(value) === value)
    ? line
    : undefined;
}

/** @param {Known} test - What was read
 * @param {Place} place - Of the check
 * @returns {Seen['tests']} It, or nothing if its name cannot be shown */
function toTest({ id, path, ms, file, result, shared }, { mask }) {
  const name = harmless(path, mask);
  const known = file.length <= FILE_MAX && harmless(file, mask) === file;
  if (!name || !known) {
    return [];
  }
  return [
    {
      id,
      file,
      name: truncate(name, NAME_MAX),
      result,
      ...(ms > SLOW_MS && { durationMs: Math.round(ms) }),
      ...(shared && { shared }),
    },
  ];
}

/** @param {Format} format - Of the output
 * @param {string} file - As the runner names it, if it does
 * @param {string} path - Whole name
 * @returns {string} Id, which no test of a report has */
const idOf = (format, file, path) =>
  hash('sha256', JSON.stringify([format, file, path]));

/** @param {Format} format - Of the output
 * @param {Read} read - What agrees in itself
 * @param {number|null} code - Exit code of the check
 * @param {Place} place - Of the check
 * @returns {{sums:Omit<Seen,'tests'>,tests:Known[]}} What to keep, before anybody looked at the names */
function summarize(format, read, code, { cwd }) {
  const { ran, failed, flaky = 0, mended = [], slow, untimed, names } = read;
  requireProof(code === Number(failed.length > 0));
  // A file that cannot load is no test.
  requireProof(
    failed.every(
      ({ file, path }) => file && !`/${file}`.endsWith(`/${path ?? '/'}`)
    )
  );
  const folders = [...failed, ...mended, ...slow].flatMap(
    test => test.folders ?? []
  );
  const find = fileFinder(new Set(folders), cwd);
  /** @type {Known[]} */
  const tests = [
    ...failed.map(test => ({
      ...test,
      result: /** @type {const} */ ('failed'),
    })),
    ...mended.map(test => ({
      ...test,
      result: /** @type {const} */ ('flaky'),
    })),
    ...slow.map(test => ({ ...test, result: /** @type {const} */ ('passed') })),
  ].flatMap(({ path, ms, file = '', result, shared }) =>
    path && path.length <= PATH_MAX
      ? [{ id: idOf(format, file, path), path, ms, file, result, shared }]
      : []
  );
  const same = Map.groupBy(tests, test => test.id);
  /** @param {Known['result']} result - How they went
   * @returns {Known[]} The tests that nothing else has the name of */
  const alone = result =>
    tests.filter(
      test => test.result === result && same.get(test.id)?.length === 1
    );
  /** @param {Known['result']} result - How they went
   * @returns {Known[]} Them in an order that no other run changes */
  const inOrder = result =>
    alone(result).toSorted((a, b) => (a.id < b.id ? -1 : 1));
  return {
    sums: {
      format,
      ran,
      failed: failed.length,
      flaky,
      ...(untimed && { untimed }),
      ...(names && {
        names: hash('sha256', JSON.stringify(names.toSorted())),
      }),
    },
    tests: [
      ...[...inOrder('failed'), ...inOrder('flaky')].slice(0, FAILED_KEPT),
      ...alone('passed')
        .toSorted((a, b) => b.ms - a.ms)
        .slice(0, SLOW_KEPT),
    ].map(test => ({ ...test, file: find(test.file) })),
  };
}

/** Reads along with a check. No error leaves it.
 * @param {number} [spentBefore] - Milliseconds that reading took in earlier checks of the job
 * @returns {{output:(chunk:Buffer)=>void,error:(chunk:Buffer)=>void,spentMs:()=>number,heldUpMs:()=>number,end:(code:number|null,place:Place)=>Seen|undefined}}
 * Handlers of the two streams, the time they took and by how much they held up the check, and what the run says */
export function seenTests(spentBefore = 0) {
  /** @typedef {ReturnType<typeof nodeReader> & Partial<ReturnType<typeof vitestReader>>} Reader */
  /** @type {Map<Format,Reader>} */
  const readers = new Map([
    ['node', nodeReader()],
    ['vitest', vitestReader()],
    ['playwright', playwrightReader()],
  ]);
  /** @type {Format|undefined} */
  let format;
  const { run, requireTime, spentMs, heldUpMs } = bounded(spentBefore);
  let bytes = 0;
  /** All read along, and what one cannot read ends only that one.
   * @param {'line'|'error'} stream - Where the line is from
   * @returns {(line:string,whole:boolean)=>void} Handler */
  const look = stream => (line, whole) => {
    requireTime();
    const text = line.trimStart();
    if (SUM.test(text)) {
      const own = formats.find(name => READ[name].test(text));
      // No runner here has its sum on stderr, so it is that of another run.
      requireProof(own && stream === 'line' && (!format || format === own));
      format = own;
    }
    for (const [name, reader] of readers) {
      try {
        reader[stream]?.(line, whole);
      } catch {
        readers.delete(name);
      }
    }
    // The checks after this one need the time.
    requireProof(readers.size);
  };
  const stdout = lines(look('line'));
  const stderr = lines(look('error'));
  /** @param {ReturnType<typeof lines>} stream - Where the output belongs
   * @returns {(chunk:Buffer)=>void} Handler */
  const reading = stream => chunk => {
    run(() => {
      bytes += chunk.length;
      requireProof(bytes <= BYTES_MAX);
      stream.write(chunk);
    });
  };
  return {
    output: reading(stdout),
    error: reading(stderr),
    spentMs,
    heldUpMs,
    /** @param {number|null} code - Exit code of the check
     * @param {Place} place - Of the check
     * @returns {Seen|undefined} What it says, if all of it agrees */
    end: (code, place) =>
      run(() => {
        stdout.end();
        stderr.end();
        const read = format && readers.get(format)?.result();
        if (!format || !read) {
          return;
        }
        const { sums, tests } = summarize(format, read, code, place);
        return {
          ...sums,
          tests: tests.flatMap(test => {
            requireTime();
            return toTest(test, place);
          }),
        };
      }),
  };
}
