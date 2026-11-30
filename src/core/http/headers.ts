import type { Header } from './types';

export function getHeader(headers: Header[], name: string): string | undefined {
  const key = name.toLowerCase();
  return headers.find(h => h.name.toLowerCase() === key)?.value;
}
export function getHeaders(headers: Header[], name: string): string[] {
  const key = name.toLowerCase();
  return headers.filter(h => h.name.toLowerCase() === key).map(h => h.value);
}
export function removeHeader(headers: Header[], name: string): Header[] {
  const key = name.toLowerCase();
  return headers.filter(h => h.name.toLowerCase() !== key);
}
export function setHeader(headers: Header[], name: string, value: string): Header[] {
  const index = headers.findIndex(h => h.name.toLowerCase() === name.toLowerCase());
  const result = removeHeader(headers, name);
  result.splice(index < 0 ? result.length : index, 0, { name, value });
  return result;
}
