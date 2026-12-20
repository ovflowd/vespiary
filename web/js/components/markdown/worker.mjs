import { parseMarkdown } from './parse.mjs';

const worker =
  /** @type {{ addEventListener: (type: 'message', handle: (event: MessageEvent) => void) => void, postMessage: (value: any) => void }} */ (
    /** @type {unknown} */ (globalThis)
  );

worker.addEventListener('message', event => {
  const { source, mode } = event.data;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  worker.postMessage(parseMarkdown(source, mode));
});
