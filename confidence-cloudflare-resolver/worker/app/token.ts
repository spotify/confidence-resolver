// Resolve tokens leave the worker encrypted and authenticated: AES-128-GCM under
// RESOLVE_TOKEN_ENCRYPTION_KEY (16 bytes, base64), as `nonce(12) || ciphertext || tag(16)`. The
// module's token is unencrypted and carries the targeting key, variants, rules and segments, so a
// client must neither read nor alter it: a tampered token fails to decrypt instead of applying
// altered exposures.

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 16;

export class InvalidTokenError extends Error {
  constructor(message = 'invalid resolve token') {
    super(message);
    this.name = 'InvalidTokenError';
  }
}

/** Imports the base64 key; throws if it isn't 16 bytes. */
export async function importTokenKey(base64: string): Promise<CryptoKey> {
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(base64.trim()), c => c.charCodeAt(0));
  } catch {
    throw new Error('RESOLVE_TOKEN_ENCRYPTION_KEY is not valid base64');
  }
  if (raw.length !== KEY_BYTES) throw new Error(`RESOLVE_TOKEN_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes`);
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptToken(key: CryptoKey, token: Uint8Array): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, token));
  const out = new Uint8Array(NONCE_BYTES + sealed.length);
  out.set(nonce);
  out.set(sealed, NONCE_BYTES);
  return out;
}

/** Decrypts a token from `encryptToken`; throws InvalidTokenError if it was altered or isn't ours. */
export async function decryptToken(key: CryptoKey, token: Uint8Array): Promise<Uint8Array> {
  if (token.length < NONCE_BYTES + TAG_BYTES) throw new InvalidTokenError();
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: token.subarray(0, NONCE_BYTES) },
      key,
      token.subarray(NONCE_BYTES),
    );
    return new Uint8Array(plain);
  } catch {
    throw new InvalidTokenError();
  }
}
