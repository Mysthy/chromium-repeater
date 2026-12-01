import { expect, it } from 'vitest';
import { KeyedMutex } from './mutex';

it('serializes a method and URL in arrival order, including after an error', async () => {
  const mutex = new KeyedMutex();
  const order: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = mutex.run('GET', '/a', async () => {
    order.push(1);
    await gate;
    throw new Error('interrupted');
  });
  const rejected = expect(first).rejects.toThrow('interrupted');
  const second = mutex.run('GET', '/a', async () => order.push(2));
  const third = mutex.run('GET', '/a', async () => order.push(3));
  await Promise.all([
    mutex.run('POST', '/a', async () => {}), mutex.run('GET', '/b', async () => {}),
  ]);
  expect(order).toEqual([1]);
  release();
  await Promise.all([rejected, second, third]);
  expect(order).toEqual([1, 2, 3]);
});

it('uses one canonical key: method case, URL host case, default port and fragment do not create parallel queues', async () => {
  const mutex = new KeyedMutex();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = mutex.run('GET', 'https://host.test/a?x=1', async () => { order.push('first'); await gate; });
  const second = mutex.run('get', 'https://HOST.test:443/a?x=1#frag', async () => { order.push('second'); });
  const other = mutex.run('post', 'https://host.test/a?x=1', async () => { order.push('other'); });
  await other;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(order).toEqual(['first', 'other']);
  release();
  await Promise.all([first, second]);
  expect(order).toEqual(['first', 'other', 'second']);
});
