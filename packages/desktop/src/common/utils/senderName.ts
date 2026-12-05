/**
 * The display name of a mail sender: `"Bob Lee" <bob@x.com>` → `Bob Lee`; an address alone stays as it is.
 * Shared by the main process (notifications) and the desk assistant's page.
 */
export function senderName(from: string): string {
  const text = String(from || '').trim();
  const name = text
    .replace(/<[^>]*>/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  return name || text.replace(/[<>]/g, '');
}
