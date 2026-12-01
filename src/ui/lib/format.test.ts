import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { toSummary } from '../../shared/model';
import { exchange } from '../../test/exchange';
import {
  formatGapBandLabel,
  formatGapRangeDateTime,
  formatTime,
  getGapInfo,
  getWireStatus,
} from './format';

describe('format gap and wireStatus helpers', () => {
  test('uses summary.gap reason, from, and to; renders ongoing only when to is absent', () => {
    const fromTs = new Date(2026, 0, 15, 10, 20, 30, 123).getTime();
    const toTs = new Date(2026, 0, 15, 10, 21, 45, 456).getTime();

    const closedGap = toSummary(exchange({
      id: 'gap:r:1',
      kind: 'capture-gap',
      startedAt: fromTs - 5000,
      gap: { reason: 'service worker restarted', from: fromTs, to: toTs },
    }));

    const closedInfo = getGapInfo(closedGap);
    assert.deepEqual(closedInfo, {
      reason: 'service worker restarted',
      from: fromTs,
      to: toTs,
    });
    const closedBand = formatGapBandLabel(closedGap);
    assert.equal(closedBand, `Capture gap: service worker restarted ${formatTime(fromTs)}-${formatTime(toTs)}`);
    assert.ok(!closedBand.includes('ongoing'));
    assert.ok(!formatGapRangeDateTime(closedInfo).includes('ongoing'));

    const ongoingGap = toSummary(exchange({
      id: 'gap:r:2',
      kind: 'capture-gap',
      startedAt: fromTs,
      gap: { reason: 'debugger detached', from: fromTs },
    }));

    const ongoingInfo = getGapInfo(ongoingGap);
    assert.equal(ongoingInfo.to, undefined);
    const ongoingBand = formatGapBandLabel(ongoingGap);
    assert.equal(ongoingBand, `Capture gap: debugger detached ${formatTime(fromTs)}-ongoing`);
    assert.ok(formatGapRangeDateTime(ongoingInfo).endsWith(' - ongoing'));
  });

  test('reads wireStatus directly from ExchangeSummary', () => {
    const summary = toSummary(exchange({
      status: 200,
      wireStatus: 304,
      flags: ['not-modified'],
    }));
    assert.equal(getWireStatus(summary), 304);

    const normal = toSummary(exchange({ status: 200 }));
    assert.equal(getWireStatus(normal), undefined);
  });
});
