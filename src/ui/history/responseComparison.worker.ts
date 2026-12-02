import { readResponsePair } from '../../shared/db';
import { compareCapturedResponses, parseComparisonPair, type ResponseComparisonMessage } from './responseComparison';

const worker = globalThis as unknown as {
  postMessage(message: ResponseComparisonMessage): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
};

worker.addEventListener('message', async event => {
  try {
    const pair = parseComparisonPair(event.data);
    if (!pair) {
      console.error('[history-compare] invalid worker request payload');
      worker.postMessage({ type: 'error', reason: 'invalid-request' });
      return;
    }
    const [left, right] = await readResponsePair(pair[0], pair[1]);
    worker.postMessage(left && right
      ? { type: 'ready', result: compareCapturedResponses(left, right) }
      : { type: 'missing' });
  } catch (error) {
    console.error('[history-compare] comparison failed', error);
    worker.postMessage({
      type: 'error',
      reason: error instanceof Error ? error.message : String(error),
    });
  }
});
