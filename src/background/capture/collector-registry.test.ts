import { describe, expect, it } from 'vitest';
import { CollectorRegistry } from './collector-registry';

describe('CollectorRegistry', () => {
  it('a tab without a collector admits nothing', () => {
    const r = new CollectorRegistry();
    expect(r.currentMode(1)).toBe('off');
    expect(r.claim('cdp', 1, 'a', 10)).toBe(false);
    expect(r.admit('cdp', 1, 'a', 10)).toBe('drop');
    expect(r.admit('webRequest', 1, 'a', 10)).toBe('drop');
  });

  it('a request belongs to the collector active at its start', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 100);
    expect(r.claim('cdp', 1, 'x', 150)).toBe(true);
    expect(r.claim('webRequest', 1, 'x', 150)).toBe(false);
    expect(r.admit('cdp', 1, 'x', 160)).toBe('owned');
  });

  it('modeAt follows the timeline, including events that arrive late', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 100);
    r.setMode(1, 'webRequest', 200);
    r.setMode(1, 'off', 300);
    expect(r.modeAt(1, 50)).toBe('off');
    expect(r.modeAt(1, 150)).toBe('cdp');
    expect(r.modeAt(1, 250)).toBe('webRequest');
    expect(r.modeAt(1, 350)).toBe('off');
    expect(r.claim('cdp', 1, 'late', 150)).toBe(true);
  });

  it('after a switch, the old collector keeps ONLY the requests it owns; unknown events are orphans for the new one', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 100);
    r.claim('cdp', 1, 'started-under-cdp', 110);
    r.setMode(1, 'webRequest', 200);
    // cdp still finishes what it owns...
    expect(r.admit('cdp', 1, 'started-under-cdp', 210)).toBe('owned');
    // ...but cdp events for anything it did not start are dropped now
    expect(r.admit('cdp', 1, 'other', 210)).toBe('drop');
    // webRequest saw the middle of a request that began under cdp: separate, flagged row (orphan), no merge
    expect(r.admit('webRequest', 1, 'wr-id-of-same-request', 210)).toBe('orphan');
    expect(r.owns('webRequest', 1, 'wr-id-of-same-request')).toBe(false);
    // webRequest starts its own request normally
    expect(r.claim('webRequest', 1, 'new', 220)).toBe(true);
    expect(r.admit('webRequest', 1, 'new', 230)).toBe('owned');
  });

  it('webRequest events for a tab in cdp mode are ignored unless owned', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'webRequest', 100);
    r.claim('webRequest', 1, 'w1', 110);
    r.setMode(1, 'cdp', 200);
    expect(r.admit('webRequest', 1, 'w1', 210)).toBe('owned');
    expect(r.admit('webRequest', 1, 'w2', 210)).toBe('drop');
    expect(r.claim('webRequest', 1, 'w3', 210)).toBe(false);
  });

  it('ids are scoped per tab and per collector', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 0);
    r.setMode(2, 'cdp', 0);
    r.claim('cdp', 1, 'same', 1);
    expect(r.owns('cdp', 1, 'same')).toBe(true);
    expect(r.owns('cdp', 2, 'same')).toBe(false);
    expect(r.owns('webRequest', 1, 'same')).toBe(false);
  });

  it('release and forgetTab drop claims', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 0);
    r.setMode(2, 'cdp', 0);
    r.claim('cdp', 1, 'a', 1);
    r.claim('cdp', 1, 'b', 1);
    r.claim('cdp', 2, 'a', 1);
    r.release('cdp', 1, 'a');
    expect(r.owns('cdp', 1, 'a')).toBe(false);
    r.forgetTab(1);
    expect(r.owns('cdp', 1, 'b')).toBe(false);
    expect(r.owns('cdp', 2, 'a')).toBe(true);
    expect(r.currentMode(1)).toBe('off');
  });

  it('releaseTab drops only the claims of one collector on one tab and keeps the timeline', () => {
    const r = new CollectorRegistry();
    r.setMode(1, 'cdp', 0);
    r.setMode(2, 'cdp', 0);
    r.claim('cdp', 1, 'a', 1);
    r.claim('cdp', 1, 'b', 1);
    r.claim('cdp', 2, 'a', 1);
    r.releaseTab('cdp', 1);
    expect(r.owns('cdp', 1, 'a')).toBe(false);
    expect(r.owns('cdp', 1, 'b')).toBe(false);
    expect(r.owns('cdp', 2, 'a')).toBe(true);
    expect(r.claimCount).toBe(1);
    expect(r.currentMode(1)).toBe('cdp');
    expect(r.knows(1)).toBe(true);
    r.forgetTab(1);
    expect(r.knows(1)).toBe(false);
  });
});
