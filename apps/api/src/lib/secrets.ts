import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import { logger } from '../logger.js';

/**
 * Encryption for users' own API keys (bring-your-own-key).
 *
 * AES-256-GCM with a fresh 12-byte IV per encryption. The additional authenticated data binds a
 * ciphertext to `${userId}:${provider}`, so a blob copied into another user's (or provider's) row
 * fails to decrypt. Stored layout: iv(12) || tag(16) || ciphertext.
 *
 * Master key: APP_ENCRYPTION_KEY (32 bytes, base64 or hex) or a key generated once into
 * DATA_DIR/encryption.key (mode 0600). When neither is possible (e.g. Vercel without the env var)
 * BYOK is disabled and the settings screen says so. Key material is never logged.
 */

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_FILE = 'encryption.key';

export type MasterKeySource = 'env' | 'file' | 'none';

interface MasterKeyState {
  key: Buffer | null;
  source: MasterKeySource;
}

let cached: MasterKeyState | null = null;

/** Parses a 32-byte key written as hex (64 chars) or base64/base64url. Returns null when invalid. */
export function parseMasterKey(raw: string): Buffer | null {
  const text = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const buf = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (buf.length === KEY_BYTES) return buf;
  }
  return null;
}

function readOrCreateKeyFile(dir: string): Buffer | null {
  const file = join(dir, KEY_FILE);
  try {
    const existing = parseMasterKey(readFileSync(file, 'utf8'));
    if (existing) return existing;
    logger.error('encryption key file is not a valid 32-byte key; BYOK disabled');
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({ code: (err as NodeJS.ErrnoException).code }, 'cannot read encryption key file; BYOK disabled');
      return null;
    }
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = randomBytes(KEY_BYTES);
    // 'wx' = create exclusively: if the API and the worker race on first boot, one wins and the
    // other falls through to reading the winner's key.
    writeFileSync(file, key.toString('base64'), { mode: 0o600, flag: 'wx' });
    logger.info('generated a new encryption key for bring-your-own API keys');
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        return parseMasterKey(readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    }
    logger.warn({ code: (err as NodeJS.ErrnoException).code }, 'cannot create encryption key file; BYOK disabled');
    return null;
  }
}

function resolveMasterKey(): MasterKeyState {
  const fromEnv = config.APP_ENCRYPTION_KEY;
  if (fromEnv) {
    const key = parseMasterKey(fromEnv);
    if (key) return { key, source: 'env' };
    logger.error('APP_ENCRYPTION_KEY must be 32 bytes (base64 or hex); BYOK disabled');
    return { key: null, source: 'none' };
  }
  // A generated key on a serverless filesystem would be lost (or differ) between instances.
  if (config.DEPLOYMENT === 'vercel') return { key: null, source: 'none' };
  const key = readOrCreateKeyFile(config.DATA_DIR);
  return key ? { key, source: 'file' } : { key: null, source: 'none' };
}

function masterKey(): MasterKeyState {
  cached ??= resolveMasterKey();
  return cached;
}

/** Forget the cached master key (tests change config between cases). */
export function resetMasterKeyCache(): void {
  cached = null;
}

/** True when users may store their own keys on this server. */
export function isByokEnabled(): boolean {
  return config.BYOK_ENABLED && masterKey().key !== null;
}

export function masterKeySource(): MasterKeySource {
  return masterKey().source;
}

/** AAD that binds a ciphertext to one user and one provider. */
export function secretAad(userId: string, provider: string): string {
  return `${userId}:${provider}`;
}

function requireKey(): Buffer {
  const { key } = masterKey();
  if (!key) throw new Error('BYOK encryption key is not configured');
  return key;
}

export function encryptSecret(plaintext: string, aad: string, key: Buffer = requireKey()): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

/** Throws when the blob was tampered with, the AAD differs, or the master key changed. */
export function decryptSecret(blob: Buffer, aad: string, key: Buffer = requireKey()): string {
  if (blob.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short');
  const iv = blob.subarray(0, IV_BYTES);
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = blob.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** Last four characters of a key for display ("…a1B2"); never more. */
export function keyLast4(apiKey: string): string {
  return apiKey.slice(-4);
}
