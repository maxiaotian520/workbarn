/**
 * Addresses in the Intelligence data come from outside. Only http and https may be opened; anything else
 * (`javascript:`, `file:`, app links, broken text) gives null.
 */
export function safeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
