import { inspectStructure, parseStructureRequest, type StructureWorkerMessage } from './structure';

const worker = globalThis as unknown as {
  postMessage(message: StructureWorkerMessage): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
};

worker.addEventListener('message', event => {
  try {
    const request = parseStructureRequest(event.data);
    if (!request) {
      console.error('[history-structure] invalid worker request payload');
      worker.postMessage({ type: 'error', reason: 'invalid-request' });
      return;
    }
    worker.postMessage({ type: 'ready', result: inspectStructure(request.bytes, request.mime, request.truncated) });
  } catch (error) {
    console.error('[history-structure] inspection failed', error);
    worker.postMessage({ type: 'error', reason: error instanceof Error ? error.message : String(error) });
  }
});
