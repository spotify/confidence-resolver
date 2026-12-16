// AES-256-GCM. The resolve token carries the full evaluation context and the
// resolved variants — never let the client see it. We seal it with a server
// key so the client can only round-trip an opaque handle through the apply API
// route. Mirrors what App Router gets for free via encrypted server actions.
//
// Web Crypto only (no node:crypto) so this runs on Node 20+, Bun and Deno.
// Wire format: base64url(iv | tag | ciphertext). Web Crypto emits ciphertext|tag,
// so we reorder to stay compatible with handles sealed by the old node:crypto code.

const IV_LEN = 12;
const TAG_LEN = 16;

let cachedKey: Promise<CryptoKey> | null = null;
function getKey(): Promise<CryptoKey> {
  if (cachedKey) return cachedKey;
  const raw = process.env.CONFIDENCE_TOKEN_KEY;
  if (!raw) {
    throw new Error(
      'CONFIDENCE_TOKEN_KEY is not set. Generate one with: openssl rand -hex 32 — and set it in the server environment.',
    );
  }
  cachedKey = crypto.subtle
    .digest('SHA-256', new TextEncoder().encode(raw))
    .then(hash => crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']))
    .catch((error: unknown) => {
      cachedKey = null; // don't cache a failure: the next call retries
      throw error;
    });
  return cachedKey;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

export async function sealResolveToken(token: string): Promise<string> {
  const key = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token)),
  );
  const ciphertext = sealed.subarray(0, sealed.length - TAG_LEN);
  const tag = sealed.subarray(sealed.length - TAG_LEN);
  const out = new Uint8Array(IV_LEN + TAG_LEN + ciphertext.length);
  out.set(iv, 0);
  out.set(tag, IV_LEN);
  out.set(ciphertext, IV_LEN + TAG_LEN);
  return toBase64Url(out);
}

export async function openResolveToken(handle: string): Promise<string> {
  let buf: Uint8Array<ArrayBuffer>;
  try {
    buf = fromBase64Url(handle);
  } catch {
    throw new Error('Invalid Confidence handle');
  }
  if (buf.length < IV_LEN + TAG_LEN) {
    throw new Error('Invalid Confidence handle');
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const ciphertext = buf.subarray(IV_LEN + TAG_LEN);
  const sealed = new Uint8Array(ciphertext.length + TAG_LEN);
  sealed.set(ciphertext, 0);
  sealed.set(tag, ciphertext.length);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await getKey(), sealed);
  return new TextDecoder().decode(plain);
}

/** @internal Test-only: clear the cached key so a fresh env var is picked up. */
export function __resetKeyCacheForTests(): void {
  cachedKey = null;
}
