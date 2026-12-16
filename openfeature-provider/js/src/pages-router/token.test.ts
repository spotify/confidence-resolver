import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { __resetKeyCacheForTests, openResolveToken, sealResolveToken } from './token';

describe('sealResolveToken / openResolveToken', () => {
  beforeAll(() => {
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
  });

  afterEach(() => {
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
  });

  it('round-trips a typical resolve token', async () => {
    const token = 'abc.def.ghi-some-base64-ish-resolve-token==';
    const sealed = await sealResolveToken(token);
    expect(sealed).not.toContain(token);
    expect(await openResolveToken(sealed)).toBe(token);
  });

  it('round-trips an empty string', async () => {
    const sealed = await sealResolveToken('');
    expect(await openResolveToken(sealed)).toBe('');
  });

  it('produces a different ciphertext each call (random IV)', async () => {
    const token = 'same-input';
    expect(await sealResolveToken(token)).not.toBe(await sealResolveToken(token));
  });

  it('rejects a tampered ciphertext (auth tag mismatch)', async () => {
    const sealed = await sealResolveToken('something');
    // Flip a byte in the ciphertext region.
    const buf = Buffer.from(sealed, 'base64url');
    buf[buf.length - 1] ^= 0x01;
    const tampered = buf.toString('base64url');
    await expect(openResolveToken(tampered)).rejects.toThrow();
  });

  it('rejects a too-short handle', async () => {
    await expect(openResolveToken('AAAA')).rejects.toThrow('Invalid Confidence handle');
  });

  it('rejects a handle sealed with a different key', async () => {
    const sealed = await sealResolveToken('payload');
    process.env.CONFIDENCE_TOKEN_KEY = 'a-different-key';
    __resetKeyCacheForTests();
    await expect(openResolveToken(sealed)).rejects.toThrow();
  });

  it('throws if CONFIDENCE_TOKEN_KEY is unset', async () => {
    delete process.env.CONFIDENCE_TOKEN_KEY;
    __resetKeyCacheForTests();
    await expect(sealResolveToken('x')).rejects.toThrow(/CONFIDENCE_TOKEN_KEY/);
  });
});

describe('compatibility with handles sealed by the previous node:crypto implementation', () => {
  it('opens a handle in the iv | tag | ciphertext layout', async () => {
    const { createCipheriv, createHash, randomBytes } = await import('node:crypto');
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
    const key = createHash('sha256').update('test-key-do-not-use-in-prod').digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update('legacy-token', 'utf8'), cipher.final()]);
    const handle = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
    expect(await openResolveToken(handle)).toBe('legacy-token');
  });
});

describe('key setup failure', () => {
  it('is not cached: the next call retries', async () => {
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
    const importKey = vi.spyOn(crypto.subtle, 'importKey').mockRejectedValueOnce(new Error('boom'));

    await expect(sealResolveToken('x')).rejects.toThrow('boom');
    expect(await openResolveToken(await sealResolveToken('after-retry'))).toBe('after-retry');
    importKey.mockRestore();
  });
});
