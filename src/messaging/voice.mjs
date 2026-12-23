import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';

import { invalid, unavailable } from '#core/errors.mjs';
import { execFileAsync, minimalEnv } from '#core/process.mjs';
import { collapseWhitespace } from '#core/text.mjs';

import {
  MAX_TRANSCRIPT,
  VOICE_OPENAI_BASE,
  VOICE_OPENAI_TIMEOUT_MS,
  VOICE_WHISPER_TIMEOUT_MS,
  WHISPER_NATIVE_FORMATS,
} from './constants.mjs';

/** @import { ExecFileOptions } from 'node:child_process' */
/** @import { MessagingSettings } from './types.d.ts' */
/** @typedef {MessagingSettings['voice']} VoiceSettings */

/** @typedef {(file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string | Buffer, stderr: string | Buffer }>} ExecFileFn */

/**
 * @typedef {object} TranscriberDeps
 * @property {() => Promise<VoiceSettings>} settings - Current voice settings
 * @property {(ref: string | null) => Promise<string | null>} resolveSecret
 * - Resolves a secret reference
 * @property {typeof fetch} [fetch] - HTTP client (tests inject one)
 * @property {ExecFileFn} [execFile] - Process runner (tests inject one)
 */

/**
 * @typedef {object} Transcriber
 * @property {() => Promise<boolean>} enabled - Whether a transcriber is
 * configured
 * @property {(path: string, mime: string) => Promise<string | null>} transcribe
 * - Speech to text; null without one
 */

/**
 * The file name and type an audio file is uploaded as. OpenAI takes the audio
 * format from the file name and has no `.opus`: an Ogg Opus voice note goes up
 * as `.ogg`.
 *
 * @param {string} path - Stored audio file
 * @param {string} mime - Its detected type
 * @returns {{ name: string, mime: string }} Upload name and type
 */
const uploadName = (path, mime) =>
  extname(path).toLowerCase() === '.opus'
    ? { name: `${basename(path, extname(path))}.ogg`, mime: 'audio/ogg' }
    : { name: basename(path), mime };

/**
 * The environment child processes get: a minimal one, never the daemon's
 * secrets.
 *
 * @returns {NodeJS.ProcessEnv} The environment
 */
const childEnv = () => ({ ...minimalEnv(process.env), LANG: 'C.UTF-8' });

/**
 * Transcribes through an OpenAI-compatible `/audio/transcriptions` endpoint.
 *
 * @param {TranscriberDeps & { fetch: typeof fetch }} deps - Secrets and the
 * HTTP client
 * @param {VoiceSettings['openai']} config - Endpoint, model and key reference
 * @param {{ path: string, mime: string }} audio - The audio file
 * @returns {Promise<string>} The transcript
 */
const viaOpenAi = async (deps, config, { path, mime }) => {
  const apiKey = await deps.resolveSecret(config.apiKey);
  const data = await readFile(path);
  const upload = uploadName(path, mime);
  const form = new FormData();

  form.append('model', config.model);
  form.append('response_format', 'json');
  form.append('file', new Blob([data], { type: upload.mime }), upload.name);

  const base = (config.baseUrl ?? VOICE_OPENAI_BASE).replace(/\/+$/, '');
  const response = await deps.fetch(`${base}/audio/transcriptions`, {
    redirect: 'error',
    method: 'POST',
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    body: form,
    signal: AbortSignal.timeout(VOICE_OPENAI_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw unavailable(`transcription failed with HTTP ${response.status}`);
  }

  const body = await response.json();
  const { text } = /** @type {{ text?: unknown }} */ (body);

  return typeof text === 'string' ? text : '';
};

/**
 * Converts audio to the 16 kHz mono WAV whisper.cpp reads.
 *
 * @param {ExecFileFn} exec - Process runner
 * @param {string} input - Source audio
 * @param {string} output - WAV file to write
 * @returns {Promise<void>}
 */
const toWav = async (exec, input, output) => {
  await exec(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-i',
      input,
      '-ar',
      '16000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      output,
    ],
    { timeout: VOICE_WHISPER_TIMEOUT_MS, env: childEnv() }
  );
};

/**
 * Transcribes with a local `whisper-cli`, converting the audio first when it
 * cannot read the format.
 *
 * @param {ExecFileFn} exec - Process runner
 * @param {VoiceSettings['whisperCpp']} config - Binary and model
 * @param {string} path - The audio file
 * @returns {Promise<string>} The transcript
 */
const viaWhisperCpp = async (exec, config, path) => {
  if (!config.model) {
    throw invalid('messaging.voice.whisperCpp.model is not set');
  }

  await using work = await mkdtempDisposable(join(tmpdir(), 'vespiary-voice-'));
  const native = WHISPER_NATIVE_FORMATS.has(extname(path).toLowerCase());
  const input = native ? path : join(work.path, 'audio.wav');
  const output = join(work.path, 'transcript');

  if (!native) {
    await toWav(exec, path, input);
  }

  await exec(
    config.binary,
    [
      '-m',
      config.model,
      '-f',
      input,
      '-l',
      'auto',
      '-nt',
      '-np',
      '-otxt',
      '-of',
      output,
    ],
    { timeout: VOICE_WHISPER_TIMEOUT_MS, env: childEnv() }
  );

  // Awaited before the folder goes: nobody handles a failure meanwhile, and
  // Node ends the process on one that nobody handles.
  const transcript = await readFile(`${output}.txt`, 'utf8');

  return transcript;
};

/**
 * Creates the speech to text service for voice notes: an OpenAI-compatible
 * `/audio/transcriptions` endpoint, or a local `whisper-cli`.
 *
 * @param {TranscriberDeps} deps - Settings, secrets and the injectable I/O
 * @returns {Transcriber} The transcriber
 */
export const createTranscriber = deps => {
  const withFetch = { ...deps, fetch: deps.fetch ?? fetch };
  const exec = deps.execFile ?? /** @type {ExecFileFn} */ (execFileAsync);

  return {
    /**
     * Tells whether a transcriber is configured.
     *
     * @returns {Promise<boolean>} False when `transcriber` is `none`
     */
    async enabled() {
      const config = await deps.settings();

      return config.transcriber !== 'none';
    },

    /**
     * Turns a voice note into one line of text.
     *
     * @param {string} path - The stored audio file
     * @param {string} mime - Its detected type
     * @returns {Promise<string | null>} The transcript, or null when no
     * transcriber is configured
     */
    async transcribe(path, mime) {
      const config = await deps.settings();

      if (config.transcriber === 'none') {
        return null;
      }

      const pending =
        config.transcriber === 'openai'
          ? viaOpenAi(withFetch, config.openai, { path, mime })
          : viaWhisperCpp(exec, config.whisperCpp, path);
      const transcript = await pending;

      return collapseWhitespace(transcript).slice(0, MAX_TRANSCRIPT);
    },
  };
};
