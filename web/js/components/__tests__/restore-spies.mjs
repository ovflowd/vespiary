/**
 * Restores a story's spies in the order they were supplied.
 * @param {{mockRestore:()=>void}[]} spies - Spies installed by the story
 * @returns {() => void} Cleanup for the story
 */
export const restoreSpies =
  (...spies) =>
  () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
  };
