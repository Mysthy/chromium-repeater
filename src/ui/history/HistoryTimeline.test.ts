import { expect, test } from 'vitest';
import { toSummary, type ExchangeFlag } from '../../shared/model';
import { exchange } from '../../test/exchange';
import { observedEnd, timelineGroups } from './HistoryTimeline';

test('groups redirect steps only within the same recording and target', () => {
  const step = (id: string, tabId: number, hop: number, flags: ExchangeFlag[], sessionId?: string) =>
    toSummary(exchange({ id, tabId, sessionId, redirectHop: hop, flags, startedAt: 1 + hop }));
  const rows = [
    step('a', 1, 0, ['redirect']),
    step('b', 1, 1, []),
    step('c', 2, 1, []),
    step('d', 1, 1, [], 'child'),
  ];
  expect(timelineGroups(rows).map(group => group.map(row => row.id))).toEqual([['a', 'b'], ['c'], ['d']]);
  expect(observedEnd(toSummary(exchange({ flags: ['incomplete'] })))).toBeUndefined();
});
