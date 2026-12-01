/**
 * PURE builders for the temporary declarativeNetRequest session rule that applies the headers a pentester typed
 * (Cookie, Origin, Referer, User-Agent, ...) to the extension's own fetch. No chrome.* access here.
 */
import type { Header } from '../../core/http/types';
import { canonicalMethod } from './key';

/** Session rule ids owned by the Repeater start here; the boot sweep removes every session rule anyway. */
export const RULE_ID_BASE = 100000;
const RULE_ID_SPAN = 1_000_000;

/** RuleCondition.requestMethods values (lowercase) accepted by declarativeNetRequest. */
export const DNR_REQUEST_METHODS: readonly string[] = ['connect', 'delete', 'get', 'head', 'options', 'patch', 'post', 'put'];
export const isDnrMethod = (method: string): boolean => DNR_REQUEST_METHODS.includes(canonicalMethod(method).toLowerCase());

/** Escapes every RE2 metacharacter so the result matches exactly the given literal text. */
export function escapeRegex(url: string): string {
  return url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildRegexFilter(url: string): string {
  return '^' + escapeRegex(url) + '$';
}

export interface OverrideRuleInput {
  id: number;
  url: string;
  method: string;
  set: Header[];
  remove: string[];
  extensionId: string;
}

/**
 * Chromium checks initiatorDomains against the initiator hostname, including subdomains, across schemes.
 * tabIds: [-1] restricts the override to non-tab requests. The mutex serializes sends for the same method
 * and URL, and the transport installs the rule for the send window and removes it during cleanup.
 */
export const DNR_RULE_SCOPE_NOTE =
  'During the send window the header override can match non-tab requests with the specified method, URL and resource type '
  + 'when the initiator hostname is the extension ID or one of its subdomains, across schemes.';

/** The enum members of chrome.declarativeNetRequest are plain strings at runtime; cast to keep this module chrome-free. */
export function buildOverrideRule({ id, url, method, set, remove, extensionId }: OverrideRuleInput): chrome.declarativeNetRequest.Rule {
  const requestHeaders = [
    ...set.map(h => ({ header: h.name, operation: 'set' as const, value: h.value })),
    ...remove.map(header => ({ header, operation: 'remove' as const })),
  ];
  return {
    id,
    priority: 1,
    action: { type: 'modifyHeaders', requestHeaders },
    condition: {
      regexFilter: buildRegexFilter(url),
      isUrlFilterCaseSensitive: true,
      tabIds: [-1],
      initiatorDomains: [extensionId],
      requestMethods: [canonicalMethod(method).toLowerCase()],
      resourceTypes: ['xmlhttprequest', 'other'],
    },
  } as unknown as chrome.declarativeNetRequest.Rule;
}

/** Hands out unique rule ids from the reserved range; ids of rules that are still installed are never reused. */
export class RuleIdAllocator {
  private cursor = 0;
  private readonly active = new Set<number>();

  acquire(): number {
    for (let tries = 0; tries < RULE_ID_SPAN; tries++) {
      const id = RULE_ID_BASE + (this.cursor++ % RULE_ID_SPAN);
      if (!this.active.has(id)) {
        this.active.add(id);
        return id;
      }
    }
    throw new Error('No free session rule id');
  }

  release(id: number): void {
    this.active.delete(id);
  }
}
