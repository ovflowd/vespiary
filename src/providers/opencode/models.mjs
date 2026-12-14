/**
 * Whether a detected OpenCode version is v1 (`opencode-ai`), whose flags and
 * config shape differ from v2.
 *
 * @param {string | undefined} version - The detected version
 * @returns {boolean} True for 0.x and 1.x
 */
export const isOpencodeV1 = version =>
  version !== undefined &&
  (version.startsWith('0.') || version.startsWith('1.'));

/**
 * The provider part of an OpenCode model id.
 *
 * @param {string | null | undefined} model - A `provider/model` id
 * @returns {string | null} The provider, or null when the id has none
 */
export const modelProvider = model =>
  model?.includes('/') ? model.slice(0, model.indexOf('/')) : null;
