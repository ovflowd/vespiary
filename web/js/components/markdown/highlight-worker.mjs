import { highlight } from './highlight.mjs';

const worker =
  /** @type {{ addEventListener: (type: 'message', handle: (event: MessageEvent) => void) => void, postMessage: (value: any) => void }} */ (
    /** @type {unknown} */ (globalThis)
  );

worker.addEventListener('message', async event => {
  const { text, language } = event.data;
  const tokens = await highlight(text, language).catch(() => null);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  worker.postMessage(tokens);
});
