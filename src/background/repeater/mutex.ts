import { requestKey } from './key';

/** Independent FIFO queues keyed by the canonical (method, url). A failed operation releases the next waiter. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(method: string, url: string, operation: () => Promise<T>): Promise<T> {
    const key = requestKey(method, url);
    const previous = this.tails.get(key);
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.tails.set(key, tail);
    try {
      await previous;
      return await operation();
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key);
      release();
    }
  }
}
