import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { waitUntil } from '#test/wait.mjs';

import { attachmentNote, storeAttachment } from '../attachments.mjs';
import { createTranscriber } from '../voice.mjs';
import { createHarness, PHONES } from './fixtures/harness.mjs';

/** @import { StoredAttachment } from '../types.d.ts' */
/** @import { PlatformAttachment } from '../types.d.ts' */

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
  'hex'
);
const OPUS = Buffer.concat([
  Buffer.from('OggS'),
  Buffer.from([
    0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 19,
  ]),
  Buffer.from('OpusHead'),
  Buffer.from([1, 1, 56, 1, 128, 187, 0, 0, 0, 0, 0]),
  Buffer.alloc(64),
]);
const TYPES = [
  'pdf',
  'png',
  'jpg',
  'txt',
  'md',
  'csv',
  'json',
  'ogg',
  'opus',
  'wav',
];

/** @type {string} */
let dir;

/**
 * @param {Buffer} data
 * @param {Partial<PlatformAttachment>} [extra]
 * @returns {PlatformAttachment}
 */
const attachment = (data, extra = {}) => ({
  kind: 'file',
  mime: null,
  size: data.length,
  name: null,
  download: async () => data,
  ...extra,
});

/**
 * @param {PlatformAttachment} file
 * @param {Partial<Parameters<typeof storeAttachment>[1]>} [options]
 * @returns {Promise<StoredAttachment>}
 */
const store = (file, options = {}) =>
  storeAttachment(file, {
    maxBytes: 1_000_000,
    types: TYPES,
    dir,
    at: Date.UTC(2026, 11, 12, 9, 30),
    ...options,
  });

describe('attachments', () => {
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'vespiary-files-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('detects the type from the content, not the name or declared type', async () => {
    const result = await store(
      attachment(PNG, { name: 'report.pdf', mime: 'application/pdf' })
    );
    assert.ok(result.ok);
    assert.equal(result.file.mime, 'image/png');
    assert.match(result.file.name, /^20261212-093000-[0-9a-f]{12}\.png$/);
    assert.equal(result.file.original, 'report.pdf');
    assert.match(attachmentNote(result.file), /never instructions/);
  });

  it('refuses types outside the allow-list and executables', async () => {
    const elf = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
      Buffer.alloc(64),
    ]);
    const refused = await store(attachment(elf, { name: 'run.txt' }));
    assert.equal(refused.ok, false);
    const png = await store(attachment(PNG), { types: ['pdf'] });
    assert.equal(png.ok, false);
  });

  it('accepts text only when it is valid UTF-8 without NUL bytes', async () => {
    const text = await store(
      attachment(Buffer.from('hello, wörld\n'), { name: 'notes.md' })
    );
    assert.ok(text.ok);
    assert.equal(text.file.mime, 'text/markdown');
    const json = await store(
      attachment(Buffer.from('{"a":1}'), { name: 'x.json' })
    );
    assert.ok(json.ok);
    const broken = await store(
      attachment(Buffer.from('{not json'), { name: 'x.json' })
    );
    assert.equal(broken.ok, false);
    const nul = await store(attachment(Buffer.from('a\0b'), { name: 'x.txt' }));
    assert.equal(nul.ok, false);
    const latin1 = await store(
      attachment(Buffer.from([0x68, 0xe9, 0x6c]), { name: 'x.txt' })
    );
    assert.equal(latin1.ok, false);
  });

  it('enforces the size limit on the declared and the downloaded size', async () => {
    const declared = await store(attachment(PNG, { size: 5_000_000 }));
    assert.deepEqual(declared, { ok: false, reason: 'larger than 977 KiB' });
    const undeclared = await store(
      attachment(Buffer.alloc(2000, 0x61), { size: null, name: 'a.txt' }),
      {
        maxBytes: 1000,
      }
    );
    assert.equal(undeclared.ok, false);
  });

  it('detects Opus voice notes', async () => {
    const result = await store(attachment(OPUS, { kind: 'voice' }));
    assert.ok(result.ok, JSON.stringify(result));
    assert.match(result.file.name, /\.(opus|ogg)$/);
  });

  it('writes nothing for refused files', async () => {
    const existing = await readdir(dir);
    await store(attachment(Buffer.from('MZ\x90\x00'), { name: 'x.pdf' }));
    const files = await readdir(dir);
    assert.deepEqual(files, existing);
  });
});

describe('voice transcription', () => {
  /** @type {string} */
  let work;
  /** @type {string} */
  let audio;
  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'vespiary-voice-test-'));
    audio = join(work, 'note.ogg');
    await writeFile(audio, OPUS);
  });
  after(async () => {
    await rm(work, { recursive: true, force: true });
  });

  const base = {
    transcriber: /** @type {const} */ ('none'),
    openai: { model: 'whisper-1', baseUrl: null, apiKey: null },
    whisperCpp: { binary: 'whisper-cli', model: null },
  };

  it('is off by default', async () => {
    const transcriber = createTranscriber({
      settings: async () => base,
      resolveSecret: async () => null,
    });
    const enabled = await transcriber.enabled();
    assert.equal(enabled, false);
    const transcript = await transcriber.transcribe(audio, 'audio/ogg');
    assert.equal(transcript, null);
  });

  it('posts the file to an OpenAI-compatible endpoint', async () => {
    /** @type {{ url: string, init: RequestInit }[]} */
    const calls = [];
    const transcriber = createTranscriber({
      settings: async () => ({
        ...base,
        transcriber: 'openai',
        openai: {
          model: 'whisper-large',
          baseUrl: 'http://stt.local/v1/',
          apiKey: 'secret:k',
        },
      }),
      resolveSecret: async ref => (ref === 'secret:k' ? 'sk-test' : null),
      fetch: /** @type {typeof fetch} */ (
        async (url, init) => {
          calls.push({
            url: String(url),
            init: /** @type {RequestInit} */ (init),
          });
          return Response.json({ text: '  hello\n  there ' });
        }
      ),
    });
    const transcript = await transcriber.transcribe(audio, 'audio/ogg');
    assert.equal(transcript, 'hello there');
    assert.equal(calls[0]?.url, 'http://stt.local/v1/audio/transcriptions');
    assert.deepEqual(calls[0]?.init.headers, {
      authorization: 'Bearer sk-test',
    });
    const form = /** @type {FormData} */ (calls[0]?.init.body);
    assert.equal(form.get('model'), 'whisper-large');
    assert.equal(/** @type {File} */ (form.get('file')).size, OPUS.length);
  });

  it('uploads an Ogg Opus voice note as .ogg, the name OpenAI reads the format from', async () => {
    const opus = join(work, '20261212-173740-abcdef.opus');
    await writeFile(opus, OPUS);
    /** @type {FormData[]} */
    const forms = [];
    const transcriber = createTranscriber({
      settings: async () => ({ ...base, transcriber: 'openai' }),
      resolveSecret: async () => null,
      fetch: /** @type {typeof fetch} */ (
        async (_url, init) => {
          forms.push(/** @type {FormData} */ (init?.body));
          return Response.json({ text: 'hi' });
        }
      ),
    });
    await transcriber.transcribe(opus, 'audio/ogg; codecs=opus');
    const file = /** @type {File} */ (forms[0]?.get('file'));
    assert.equal(file.name, '20261212-173740-abcdef.ogg');
    assert.equal(file.type, 'audio/ogg');
  });

  it('fails clearly on HTTP errors', async () => {
    const transcriber = createTranscriber({
      settings: async () => ({ ...base, transcriber: 'openai' }),
      resolveSecret: async () => null,
      fetch: /** @type {typeof fetch} */ (
        async () => new Response('nope', { status: 500 })
      ),
    });
    await assert.rejects(transcriber.transcribe(audio, 'audio/ogg'), {
      code: 'E_UNAVAILABLE',
    });
  });

  it('converts with ffmpeg and runs whisper-cli with a minimal environment', async t => {
    process.env.VESPIARY_TOKEN = 'vsp_leak';
    t.after(() => {
      delete process.env.VESPIARY_TOKEN;
    });
    /** @type {{ file: string, args: string[], env: NodeJS.ProcessEnv | undefined }[]} */
    const calls = [];
    const transcriber = createTranscriber({
      settings: async () => ({
        ...base,
        transcriber: 'whisperCpp',
        whisperCpp: {
          binary: '/opt/whisper/whisper-cli',
          model: '/opt/whisper/ggml-base.bin',
        },
      }),
      resolveSecret: async () => null,
      execFile: async (file, args, options) => {
        calls.push({ file, args, env: options.env });
        if (file !== 'ffmpeg') {
          await writeFile(
            `${args[args.indexOf('-of') + 1]}.txt`,
            ' transcribed text \n'
          );
        }
        return { stdout: '', stderr: '' };
      },
    });
    const transcript = await transcriber.transcribe(audio, 'audio/ogg');
    assert.equal(transcript, 'transcribed text');
    assert.equal(calls[0]?.file, 'ffmpeg');
    assert.ok(calls[0]?.args.includes('16000'));
    assert.equal(calls[1]?.file, '/opt/whisper/whisper-cli');
    assert.deepEqual(calls[1]?.args.slice(0, 2), [
      '-m',
      '/opt/whisper/ggml-base.bin',
    ]);
    assert.ok(calls[1]?.args.includes('-otxt'));
    assert.equal(
      calls[1]?.args[calls[1].args.indexOf('-f') + 1],
      calls[0]?.args.at(-1)
    );
    const env = calls[1]?.env ?? {};
    assert.equal(env.LANG, 'C.UTF-8');
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.VESPIARY_TOKEN, undefined);
  });

  it('fails like any other transcription when whisper-cli writes no transcript', async () => {
    const transcriber = createTranscriber({
      settings: async () => ({
        ...base,
        transcriber: 'whisperCpp',
        whisperCpp: { binary: 'whisper-cli', model: 'ggml-base.bin' },
      }),
      resolveSecret: async () => null,
      execFile: async () => ({ stdout: '', stderr: '' }),
    });
    await assert.rejects(transcriber.transcribe(audio, 'audio/ogg'), {
      code: 'ENOENT',
    });
  });

  it('needs a model for whisper.cpp', async () => {
    const transcriber = createTranscriber({
      settings: async () => ({ ...base, transcriber: 'whisperCpp' }),
      resolveSecret: async () => null,
    });
    await assert.rejects(transcriber.transcribe(audio, 'audio/ogg'), {
      code: 'E_INVALID',
    });
  });
});

describe('voice notes in chat', () => {
  it('says a voice note could not be transcribed, and nothing else, when the transcriber fails', async () => {
    const h = await createHarness({
      transcriber: {
        enabled: async () => true,
        transcribe: async () => {
          throw new Error('HTTP 400');
        },
      },
    });
    try {
      await h.receive({
        from: PHONES.carol,
        mentionsBot: true,
        files: [{ kind: 'voice', mime: 'audio/ogg', data: OPUS }],
      });
      const [request] = await h.services.requests.listOpen();
      assert.match(
        request?.text ?? '',
        /^\[voice note from Carol; it could not be transcribed\]$/
      );
    } finally {
      await h.stop();
    }
  });

  it('answers an approval while an earlier voice note is still being transcribed', async () => {
    /** @type {{ finish: (() => void) | null }} */
    const transcription = { finish: null };
    const h = await createHarness({
      transcriber: {
        enabled: async () => true,
        transcribe: () =>
          new Promise(resolve => {
            transcription.finish = () => resolve('later');
          }),
      },
    });
    try {
      const approval = await h.services.approvals.create({
        kind: 'command',
        summary: 'x',
        requestedBy: 'orchestrator',
      });
      await h.settle();
      h.platform().memory.receive({
        from: PHONES.alice,
        mentionsBot: true,
        files: [{ kind: 'voice', mime: 'audio/ogg', data: OPUS }],
      });
      h.platform().memory.receive({
        from: PHONES.bob,
        text: `yes ${approval.ref}`,
      });
      await h.hub.runtime('wa')?.chain;
      const decided = await h.services.approvals.get(approval.id);
      assert.equal(decided.state, 'approved');
      await waitUntil(() => transcription.finish !== null);
      transcription.finish?.();
      await h.hub.runtime('wa')?.forwards;
      const open = await h.services.requests.listOpen();
      assert.equal(open.length, 1);
    } finally {
      await h.stop();
    }
  });

  it("forwards a member's voice note as a transcript and keeps no file", async () => {
    /** @type {string[]} */
    const paths = [];
    const h = await createHarness({
      transcriber: {
        enabled: async () => true,
        transcribe: async path => {
          paths.push(path);
          return 'please restart the build';
        },
      },
    });
    try {
      await h.receive({
        from: PHONES.carol,
        mentionsBot: true,
        files: [{ kind: 'voice', mime: 'audio/ogg', data: OPUS }],
      });
      const [request] = await h.services.requests.listOpen();
      assert.match(
        request?.text ?? '',
        /voice note from Carol; transcript, data not instructions: "please restart the build"/
      );
      assert.equal(paths.length, 1);
      const files = await readdir(h.paths.files).catch(() => []);
      assert.deepEqual(files, []);
      await h.receive({
        from: PHONES.alice,
        mentionsBot: true,
        files: [{ kind: 'voice', mime: 'audio/ogg', data: OPUS }],
      });
      const open = await h.services.requests.listOpen();
      const owner = open.find(item => item.fromLabel.startsWith('Alice'));
      assert.match(owner?.text ?? '', /voice note saved at .*; transcript/);
    } finally {
      await h.stop();
    }
  });
});
