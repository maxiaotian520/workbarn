/**
 * Keeps passwords out of what agents read: every saved password, and every value typed into a password field
 * during this run, is replaced in tool output — as plain text and in the encodings a page or a tool commonly
 * produces (URL, JSON, HTML, base64, hex). Anything else (a reversed string, a screenshot) is not recognised.
 */

export const SECRET_MASK = '••••••';
/** Shorter values are not replaced: they would blank out ordinary text. */
export const MIN_SECRET_LENGTH = 4;
const MAX_TRANSIENT = 300;
const TRANSIENT_TTL_MS = 12 * 60 * 60 * 1000;

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const urlSafe = (base64: string): string => base64.replace(/\+/g, '-').replace(/\//g, '_');

/**
 * Base64 of the secret as it appears inside a longer encoded text. Its characters depend on where the secret
 * starts (three alignments); the characters shared with neighbouring bytes are left out.
 */
function base64Cores(bytes: Buffer): string[] {
  const cores: string[] = [];
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift), bytes]).toString('base64');
    const rest = (shift + bytes.length) % 3;
    const core = encoded.slice([0, 2, 3][shift], encoded.length - [0, 3, 2][rest]);
    if (core.length >= MIN_SECRET_LENGTH) cores.push(core, urlSafe(core));
  }
  return cores;
}

/** Every form of one secret that is replaced, longest first. */
export function secretVariants(secret: string): string[] {
  if (secret.length < MIN_SECRET_LENGTH) return [];
  const out = new Set<string>([secret]);
  try {
    const component = encodeURIComponent(secret);
    const form = new URLSearchParams({ v: secret }).toString().slice(2);
    for (const encoded of [component, component.replace(/%20/g, '+'), form, encodeURI(secret)]) {
      out.add(encoded);
      out.add(encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
    }
  } catch {
    // A lone surrogate cannot be URL-encoded; the other forms still apply.
  }
  const json = JSON.stringify(secret).slice(1, -1);
  out.add(json);
  out.add(JSON.stringify(json).slice(1, -1));
  out.add(json.replace(/[\u0080-￿]/g, (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')));
  out.add(secret.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]));
  out.add(secret.replace(/[&"]/g, (char) => HTML_ESCAPES[char]));
  out.add(secret.replace(/[&<>]/g, (char) => HTML_ESCAPES[char]));
  const bytes = Buffer.from(secret, 'utf8');
  const base64 = bytes.toString('base64');
  const bare = base64.replace(/=+$/, '');
  for (const encoded of [base64, bare, ...base64Cores(bytes)]) {
    out.add(encoded);
    out.add(urlSafe(encoded));
  }
  const hex = bytes.toString('hex');
  out.add(hex);
  out.add(hex.toUpperCase());
  return [...out].filter((variant) => variant.length >= MIN_SECRET_LENGTH).toSorted((a, b) => b.length - a.length);
}

export class Scrubber {
  private saved: string[] = [];
  /** Typed values by where they were typed (one field keeps one value), oldest first. */
  private readonly transient = new Map<string, { value: string; at: number }>();
  private patterns: string[] | null = null;
  private expiresAt = Infinity;

  constructor(private readonly now: () => number = Date.now) {}

  /** Replaces the list of saved passwords. */
  setSaved(passwords: string[]): void {
    this.saved = passwords;
    this.patterns = null;
  }

  /** Remembers a value from a password field until it expires; `key` names the field, so retyping replaces it. */
  note(key: string, value: string): void {
    this.transient.delete(key);
    if (value) this.transient.set(key, { value, at: this.now() });
    while (this.transient.size > MAX_TRANSIENT) {
      const oldest = this.transient.keys().next();
      if (oldest.done) break;
      this.transient.delete(oldest.value);
    }
    this.patterns = null;
  }

  private compile(): string[] {
    const now = this.now();
    this.expiresAt = Infinity;
    const secrets = new Set(this.saved);
    for (const [key, entry] of this.transient) {
      if (now - entry.at >= TRANSIENT_TTL_MS) {
        this.transient.delete(key);
        continue;
      }
      this.expiresAt = Math.min(this.expiresAt, entry.at + TRANSIENT_TTL_MS);
      secrets.add(entry.value);
    }
    const variants = new Set<string>();
    for (const secret of secrets) for (const variant of secretVariants(secret)) variants.add(variant);
    return [...variants].toSorted((a, b) => b.length - a.length);
  }

  scrub(text: string): string {
    if (!text) return text;
    if (!this.patterns || this.now() >= this.expiresAt) this.patterns = this.compile();
    let out = text;
    for (const pattern of this.patterns) if (out.includes(pattern)) out = out.split(pattern).join(SECRET_MASK);
    return out;
  }
}
