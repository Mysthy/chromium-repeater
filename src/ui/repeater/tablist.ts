import type { KeyboardEvent } from 'react';
import { nextTabIndex } from './model';

/**
 * Arrow / Home / End navigation for a `role="tablist"` (attach to the list's onKeyDown). Focus moves to the
 * neighbouring enabled tab and selects it; pair it with `tabIndex={selected ? 0 : -1}` on the tabs.
 */
export function onTablistKeyDown(event: KeyboardEvent<HTMLElement>): void {
  const target = event.target as HTMLElement;
  if (target.getAttribute('role') !== 'tab' || event.altKey || event.ctrlKey || event.metaKey) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not(:disabled)')];
  const index = nextTabIndex(event.key, tabs.indexOf(target), tabs.length);
  if (index === null) return;
  event.preventDefault();
  tabs[index].focus();
  tabs[index].click();
}
