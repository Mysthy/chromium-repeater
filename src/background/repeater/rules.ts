/** chrome.declarativeNetRequest session-rule plumbing for the Repeater (impure; the pure builders live in dnr.ts). */

export async function installRule(rule: chrome.declarativeNetRequest.Rule): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
}

/**
 * Removal is retried once. When it still fails the error is THROWN: the caller must keep the id reserved and must not
 * treat the rule as gone (it may still be active and rewrite headers of later requests).
 */
export async function removeRule(id: number, isActive = () => true): Promise<void> {
  const dnr = chrome.declarativeNetRequest;
  try {
    await dnr.updateSessionRules({ removeRuleIds: [id] });
  } catch (first) {
    if (!isActive()) throw first;
    try {
      await dnr.updateSessionRules({ removeRuleIds: [id] });
    } catch (second) {
      console.error('repeater: failed to remove session rule ' + id, first, second);
      throw second;
    }
  }
}

/**
 * Removes every session rule except the `keep` ids (rules of sends that are in flight right now). At boot `keep` is
 * empty: no Repeater rule may outlive the service worker that created it. Rejects when Chrome refuses.
 * `keep` is read AFTER the rule list arrives, so pass the live set itself (not a copy): an id reserved while
 * getSessionRules was pending is still kept.
 */
export async function sweepSessionRules(
  keep: ReadonlySet<number> = new Set(),
  isActive = () => true,
  forceRemove: Iterable<number> = [],
): Promise<void> {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr) return;
  const rules = await dnr.getSessionRules();
  if (!isActive()) return;
  const ids = new Set(rules.map(rule => rule.id).filter(id => !keep.has(id)));
  for (const id of forceRemove) {
    if (!keep.has(id)) ids.add(id);
  }
  if (ids.size) await dnr.updateSessionRules({ removeRuleIds: [...ids] });
}
