import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";

import { invalid, unavailable } from "../core/errors.js";
import { minimalEnv } from "../core/process.js";
import { oneLine } from "./format.js";

/** @typedef {import('./model.js').MessagingSettings['voice']} VoiceSettings */
/** @typedef {(file: string, args: string[], options: import('node:child_process').ExecFileOptions) => Promise<{ stdout: string | Buffer, stderr: string | Buffer }>} ExecFileFn */

const OPENAI_BASE = "https://api.openai.com/v1";
const OPENAI_TIMEOUT_MS = 120_000;
const WHISPER_TIMEOUT_MS = 300_000;
const MAX_TRANSCRIPT = 4000;
/** Formats whisper.cpp reads by itself; anything else (Opus voice notes) is converted with ffmpeg first. */
const WHISPER_NATIVE = new Set([".wav", ".mp3", ".flac"]);

/**
 * OpenAI takes the audio format from the file name and has no `.opus`: an Ogg Opus voice note goes up as `.ogg`.
 * @param {string} path
 * @param {string} mime
 */
const uploadName = (path, mime) =>
  extname(path).toLowerCase() === ".opus"
    ? { name: `${basename(path, extname(path))}.ogg`, mime: "audio/ogg" }
    : { name: basename(path), mime };

/** Child processes get a minimal environment: never the daemon's secrets. */
const childEnv = () => ({ ...minimalEnv(process.env), LANG: "C.UTF-8" });

/**
 * @typedef {object} TranscriberDeps
 * @property {() => Promise<VoiceSettings>} settings
 * @property {(ref: string | null) => Promise<string | null>} resolveSecret
 * @property {typeof fetch} [fetch]
 * @property {ExecFileFn} [execFile]
 */

/**
 * Speech to text for voice notes: an OpenAI-compatible `/audio/transcriptions` endpoint, or a local `whisper-cli`.
 * @param {TranscriberDeps} deps
 */
export function createTranscriber(deps) {
  const fetchImpl = deps.fetch ?? fetch;
  const exec = deps.execFile ?? /** @type {ExecFileFn} */ (promisify(execFile));

  /**
   * @param {VoiceSettings['openai']} config
   * @param {string} path
   * @param {string} mime
   */
  const viaOpenAi = async (config, path, mime) => {
    const apiKey = await deps.resolveSecret(config.apiKey);
    const data = await readFile(path);
    const form = new FormData();
    form.append("model", config.model);
    form.append("response_format", "json");
    const upload = uploadName(path, mime);
    form.append("file", new Blob([data], { type: upload.mime }), upload.name);
    /** @type {Record<string, string>} */
    const headers = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const url = `${(config.baseUrl ?? OPENAI_BASE).replace(/\/+$/, "")}/audio/transcriptions`;
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
    });
    if (!response.ok) throw unavailable(`transcription failed with HTTP ${response.status}`);
    const body = await response.json();
    const text = /** @type {{ text?: unknown }} */ (body).text;
    return typeof text === "string" ? text : "";
  };

  /**
   * @param {VoiceSettings['whisperCpp']} config
   * @param {string} path
   */
  const viaWhisperCpp = async (config, path) => {
    if (!config.model) throw invalid("messaging.voice.whisperCpp.model is not set");
    const work = await mkdtemp(join(tmpdir(), "vespiary-voice-"));
    try {
      let input = path;
      if (!WHISPER_NATIVE.has(extname(path).toLowerCase())) {
        input = join(work, "audio.wav");
        await exec(
          "ffmpeg",
          ["-nostdin", "-loglevel", "error", "-i", path, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", input],
          { timeout: WHISPER_TIMEOUT_MS, env: childEnv() },
        );
      }
      const output = join(work, "transcript");
      await exec(config.binary, ["-m", config.model, "-f", input, "-l", "auto", "-nt", "-np", "-otxt", "-of", output], {
        timeout: WHISPER_TIMEOUT_MS,
        env: childEnv(),
      });
      return await readFile(`${output}.txt`, "utf8");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };

  return {
    /** @returns {Promise<boolean>} */
    async enabled() {
      const config = await deps.settings();
      return config.transcriber !== "none";
    },

    /**
     * @param {string} path
     * @param {string} mime
     * @returns {Promise<string | null>} null when no transcriber is configured
     */
    async transcribe(path, mime) {
      const config = await deps.settings();
      if (config.transcriber === "none") return null;
      let text;
      if (config.transcriber === "openai") text = await viaOpenAi(config.openai, path, mime);
      else text = await viaWhisperCpp(config.whisperCpp, path);
      return oneLine(text).slice(0, MAX_TRANSCRIPT);
    },
  };
}

/** @typedef {ReturnType<typeof createTranscriber>} Transcriber */
