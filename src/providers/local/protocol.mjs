import { z } from 'zod';

import { MAX_LISTED_MODELS } from './constants.mjs';

/**
 * The ops a primary asks a node about its local models. A pull asked twice
 * gets the running one, and removing a model that is gone says so instead of
 * failing, so each is safe to send again.
 */
export const MODEL_OPS = /** @type {const} */ ([
  'models.list',
  'models.pull',
  'models.remove',
]);

export const runtimeId = z.enum(['ollama', 'mlx']);

/** An Ollama name (`qwen3:8b`, `user/model:tag`) or a Hugging Face repo. */
export const modelName = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[A-Za-z\d][\w.-]*(?:\/[A-Za-z\d][\w.-]*)?(?::[\w.-]+)?$/,
    'not a model name, such as qwen3:8b or mlx-community/Qwen3-8B-4bit'
  );

export const modelRequest = z.strictObject({
  runtime: runtimeId,
  model: modelName,
});

const pullSchema = z.strictObject({
  runtime: runtimeId,
  model: modelName,
  state: z.enum(['running', 'done', 'failed']),
  status: z.string().max(200),
  completedBytes: z.number().min(0),
  totalBytes: z.number().min(0),
  startedAt: z.number().int().min(0),
  finishedAt: z.number().int().min(0).nullable(),
  error: z.string().max(2000).nullable(),
});

const installedSchema = z.strictObject({
  name: z.string().min(1).max(300),
  sizeBytes: z.number().min(0).nullable(),
  detail: z.string().max(200).nullable(),
  modifiedAt: z.number().int().nullable(),
  loaded: z.boolean(),
});

export const nodeModelsSchema = z.strictObject({
  runtimes: z
    .array(
      z.strictObject({
        runtime: runtimeId,
        url: z.string().max(500),
        supported: z.boolean(),
        running: z.boolean(),
        error: z.string().max(2000).nullable(),
        models: z.array(installedSchema).max(MAX_LISTED_MODELS),
      })
    )
    .max(2),
  pulls: z.array(pullSchema).max(50),
});

/** The parameters of each op, checked on the node before it acts. */
export const MODEL_OP_PARAMS = Object.freeze({
  'models.list': z.strictObject({}),
  'models.pull': modelRequest,
  'models.remove': modelRequest,
});

/** What each op answers, checked on the primary before anyone sees it. */
export const MODEL_OP_RESULTS = Object.freeze({
  'models.list': nodeModelsSchema,
  'models.pull': pullSchema,
  'models.remove': z.strictObject({ removed: z.boolean() }),
});
