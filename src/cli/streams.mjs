/**
 * The handler for errors on stdout and stderr. When the reader of the output
 * went away (`vespiary jobs ls | head`) the process ends quietly: nothing is
 * left to write to, and pending writes would fail too.
 *
 * @param {(code: number) => void} exit - Ends the process at once
 * @returns {(error: NodeJS.ErrnoException) => void} The `error` listener
 */
const createStreamErrorHandler = exit => {
  /**
   * Exits on EPIPE and rethrows anything else.
   *
   * @param {NodeJS.ErrnoException} error - The stream error
   * @returns {void}
   */
  const onStreamError = error => {
    if (error.code !== 'EPIPE') {
      throw error;
    }

    exit(0);
  };

  return onStreamError;
};

/**
 * Handles errors on this process's stdout and stderr.
 *
 * @param {(code: number) => void} exit - Ends the process at once
 * @returns {void}
 */
export const handleStreamErrors = exit => {
  const onStreamError = createStreamErrorHandler(exit);

  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', onStreamError);
  }
};
