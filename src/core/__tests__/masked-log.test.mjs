import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { KeyMask } from '../key-mask.mjs';
import { MaskedLog } from '../masked-log.mjs';

const KEY = 'sk-ant-api03-Zq7vK2mWx9LpRt4YbN8cHd5FgJ1sAeUo3TiQw6E';

/**
 * A log that keeps what it stores.
 *
 * @returns {{ log: MaskedLog; bytes: () => Buffer<ArrayBuffer>; }}
 */
const createLog = () => {
  /** @type {Buffer[]} */
  const stored = [];
  const log = new MaskedLog(new KeyMask([KEY]), bytes => stored.push(bytes));
  return { log, bytes: () => Buffer.concat(stored) };
};

/**
 * @param {string} text - A piece of an answer
 * @param {string} [type] - What it is a piece of
 * @returns {string}
 */
const record = (text, type = 'text') =>
  `${JSON.stringify({ type, data: text })}\n`;

/**
 * @param {string[][]} pieces - Text and kind of each piece
 * @returns {{ type: string, data: string }[]} The records stored for them
 */
const storePieces = pieces => {
  const { log, bytes } = createLog();
  for (const [text, type] of pieces) {
    log.addPiece(Buffer.from(record(text, type)), text, type ?? 'text');
  }
  log.flush();
  return bytes()
    .toString()
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line));
};

describe('MaskedLog', () => {
  it('stores the bytes it gets, cut anywhere, also those that are no text', () => {
    const bytes = Buffer.concat([
      Buffer.from('é 🐝 sk-ant sk-ant-api03-\r\n\n100% \\u00 &amp'),
      Buffer.from([0xff, 0xc3, 0x28, 0x00, 0xe2, 0x80, 0x0a]),
      Buffer.from('{"type":"result"}\n%\\'),
    ]);
    for (let size = 1; size <= bytes.length; size++) {
      const { log, bytes: stored } = createLog();
      for (let at = 0; at < bytes.length; at += size) {
        log.write(bytes.subarray(at, at + size));
      }
      log.flush();
      assert.deepEqual(stored(), bytes);
    }
  });

  it('keeps the other bytes of a chunk with a key', () => {
    const { log, bytes } = createLog();
    log.write(Buffer.concat([Buffer.from([0xff]), Buffer.from(`${KEY}\xE9`)]));
    log.flush();
    const rest = Buffer.concat([
      Buffer.from([0xff]),
      Buffer.from('[redacted]\xE9'),
    ]);
    assert.deepEqual(bytes(), rest);
  });

  it('stores nothing of a key that comes in two chunks', () => {
    for (let cut = 1; cut < KEY.length; cut++) {
      const { log, bytes } = createLog();
      log.write(`a ${KEY.slice(0, cut)}`);
      assert.equal(bytes().toString(), 'a ');
      log.write(`${KEY.slice(cut)} b`);
      assert.equal(bytes().toString(), 'a [redacted] b');
    }
  });

  it('stores what only begins like a key as soon as it goes on', () => {
    const { log, bytes } = createLog();
    log.write('uses');
    assert.equal(bytes().toString(), 'use');
    log.write(' it');
    assert.equal(bytes().toString(), 'uses it');
  });

  it('hides a key that is split over records, wherever it is cut', () => {
    for (let cut = 1; cut < KEY.length; cut++) {
      const stored = storePieces([
        [`a ${KEY.slice(0, cut)}`],
        [''],
        [KEY.slice(cut)],
        [' b'],
      ]);
      assert.deepEqual(
        stored.map(({ data }) => data),
        ['a [redacted]', '', '', ' b']
      );
    }
    const letters = [...`${KEY} b`].map(letter => [letter]);
    const text = storePieces(letters).map(({ data }) => data);
    assert.equal(text.length, letters.length, 'every record is still there');
    assert.equal(text.join(''), '[redacted] b');
  });

  it('keeps the order of the records, with waiting and empty ones', () => {
    const { log, bytes } = createLog();
    const lines = [
      record('says'),
      record(''),
      '{"type":"tool"}\n',
      record('s'),
      record('s', 'thought'),
      'no record\n',
      record('s'),
    ];
    for (const line of lines) {
      const { data, type } = line.startsWith('{') ? JSON.parse(line) : {};
      if (data === undefined) {
        log.add(Buffer.from(line));
      } else {
        log.addPiece(Buffer.from(line), data, type);
      }
    }
    log.flush();
    assert.equal(bytes().toString(), lines.join(''));
  });

  it('takes any number of records without text behind a waiting one', () => {
    const { log, bytes } = createLog();
    const [first, empty] = [record(`a ${KEY.slice(0, 20)}`), record('')];
    log.addPiece(Buffer.from(first), JSON.parse(first).data, 'text');
    for (let count = 0; count < 200_000; count++) {
      log.addPiece(Buffer.from(empty), '', 'text');
    }
    assert.equal(bytes().length, 0);
    log.flush();
    assert.ok(bytes().equals(Buffer.from(first + empty.repeat(200_000))));
  });

  it('finds a key in what it takes line by line', () => {
    const { log, bytes } = createLog();
    log.add(Buffer.from(`one ${KEY.slice(0, 20)}\n`));
    log.add(Buffer.from(`${KEY.slice(20)} two\n`));
    log.addPiece(Buffer.from(record('says')), 'says', 'text');
    log.add(Buffer.from('three\n'));
    log.send();
    assert.equal(
      bytes().toString(),
      `one [redacted] two\n${record('says')}three\n`
    );
  });

  it('stores nothing of a key in which every character is escaped, cut anywhere', () => {
    const hex = Buffer.from(KEY).toString('hex');
    let text = [...hex]
      .map(letter => `\\u00${letter.charCodeAt(0).toString(16)}`)
      .join('');
    for (let layer = 0; layer < 3; layer++) {
      text = JSON.stringify([text]);
    }
    for (const size of [40, 100, 200]) {
      const { log, bytes } = createLog();
      for (let at = 0; at < text.length; at += size) {
        log.write(text.slice(at, at + size));
      }
      log.flush();
      assert.match(bytes().toString(), /^[^a-z\d]*\[redacted\][^a-z\d]*$/);
    }
  });

  it('joins no texts of different kinds', () => {
    const pieces = [
      [KEY.slice(0, 20), 'thought'],
      [KEY.slice(20), 'text'],
    ];
    const stored = storePieces(pieces);
    assert.deepEqual(
      stored.map(({ data }) => data),
      pieces.map(([data]) => data)
    );
  });

  it('leaves out a record in which it cannot find the piece of a key', () => {
    const { log, bytes } = createLog();
    const [first, second] = [KEY.slice(0, 20), KEY.slice(20)];
    const blocks = JSON.stringify([first.slice(0, 5), first.slice(5)]);
    log.addPiece(Buffer.from(`${blocks}\n`), first, 'text');
    log.addPiece(Buffer.from(record(second)), second, 'text');
    log.flush();
    assert.equal(bytes().toString(), `[redacted]\n${record('')}`);
  });
});
