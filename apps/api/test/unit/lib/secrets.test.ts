import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../../../src/config.js';
import {
  decryptSecret,
  encryptSecret,
  isByokEnabled,
  keyLast4,
  masterKeySource,
  parseMasterKey,
  resetMasterKeyCache,
  secretAad,
} from '../../../src/lib/secrets.js';

const saved = {
  key: config.APP_ENCRYPTION_KEY,
  dir: config.DATA_DIR,
  deployment: config.DEPLOYMENT,
  byok: config.BYOK_ENABLED,
};

afterEach(() => {
  config.APP_ENCRYPTION_KEY = saved.key;
  config.DATA_DIR = saved.dir;
  config.DEPLOYMENT = saved.deployment;
  config.BYOK_ENABLED = saved.byok;
  resetMasterKeyCache();
});

describe('AES-256-GCM secrets', () => {
  const key = randomBytes(32);
  const aad = secretAad('11111111-1111-4111-8111-111111111111', 'anthropic');

  it('round-trips and lays out iv(12) || tag(16) || ciphertext', () => {
    const blob = encryptSecret('sk-ant-secret', aad, key);
    expect(blob.length).toBe(12 + 16 + 'sk-ant-secret'.length);
    expect(blob.includes(Buffer.from('sk-ant-secret'))).toBe(false);
    expect(decryptSecret(blob, aad, key)).toBe('sk-ant-secret');
  });

  it('uses a fresh IV every time', () => {
    const a = encryptSecret('same', aad, key);
    const b = encryptSecret('same', aad, key);
    expect(a.subarray(0, 12).equals(b.subarray(0, 12))).toBe(false);
  });

  it('fails with the wrong AAD (row copied to another user/provider), a wrong key, or tampering', () => {
    const blob = encryptSecret('sk-ant-secret', aad, key);
    expect(() => decryptSecret(blob, secretAad('22222222-2222-4222-8222-222222222222', 'anthropic'), key)).toThrow();
    expect(() => decryptSecret(blob, secretAad('11111111-1111-4111-8111-111111111111', 'openai'), key)).toThrow();
    expect(() => decryptSecret(blob, aad, randomBytes(32))).toThrow();
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => decryptSecret(tampered, aad, key)).toThrow();
    expect(() => decryptSecret(blob.subarray(0, 20), aad, key)).toThrow(/too short/);
  });

  it('shows only the last four characters', () => {
    expect(keyLast4('sk-ant-api03-abcdWXYZ')).toBe('WXYZ');
  });
});

describe('master key', () => {
  it('parses 32-byte keys as hex or base64 and rejects anything else', () => {
    const raw = randomBytes(32);
    expect(parseMasterKey(raw.toString('hex'))?.equals(raw)).toBe(true);
    expect(parseMasterKey(raw.toString('base64'))?.equals(raw)).toBe(true);
    expect(parseMasterKey(raw.toString('base64url'))?.equals(raw)).toBe(true);
    expect(parseMasterKey(randomBytes(16).toString('base64'))).toBeNull();
    expect(parseMasterKey('not a key')).toBeNull();
  });

  it('prefers APP_ENCRYPTION_KEY', () => {
    config.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    resetMasterKeyCache();
    expect(isByokEnabled()).toBe(true);
    expect(masterKeySource()).toBe('env');
  });

  it('disables BYOK when APP_ENCRYPTION_KEY is invalid', () => {
    config.APP_ENCRYPTION_KEY = 'too-short';
    resetMasterKeyCache();
    expect(isByokEnabled()).toBe(false);
  });

  it('generates DATA_DIR/encryption.key once with mode 0600 and reuses it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docschat-key-'));
    try {
      config.APP_ENCRYPTION_KEY = undefined;
      config.DATA_DIR = join(dir, 'nested');
      config.DEPLOYMENT = 'docker';
      resetMasterKeyCache();
      expect(isByokEnabled()).toBe(true);
      expect(masterKeySource()).toBe('file');
      const file = join(dir, 'nested', 'encryption.key');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const first = readFileSync(file, 'utf8');
      const blob = encryptSecret('k', 'aad');
      resetMasterKeyCache();
      expect(readFileSync(file, 'utf8')).toBe(first);
      expect(decryptSecret(blob, 'aad')).toBe('k');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never generates a key file on Vercel, and honours BYOK_ENABLED=false', () => {
    config.APP_ENCRYPTION_KEY = undefined;
    config.DEPLOYMENT = 'vercel';
    resetMasterKeyCache();
    expect(isByokEnabled()).toBe(false);
    expect(masterKeySource()).toBe('none');

    config.APP_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    config.BYOK_ENABLED = false;
    resetMasterKeyCache();
    expect(isByokEnabled()).toBe(false);
  });
});
