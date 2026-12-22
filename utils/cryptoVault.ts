// =============================================================================
//  AES-256-GCM CRYPTO VAULT FOR ADMIN-MANAGED API CREDENTIALS
//  utils/cryptoVault.ts
//
//  Design Decisions:
//  - Uses Node.js native `crypto` (AES-256-GCM with random 12-byte IV + 16-byte
//    authentication tag). Zero external dependencies.
//  - Derives a 32-byte encryption key from SETTINGS_ENCRYPTION_KEY (or falls
//    back to SECRET_KEY so existing deployments work immediately).
//  - Provides safe key masking so plaintext secrets are NEVER returned to clients.
// =============================================================================

import crypto from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

function getMasterKeyBuffer(): Buffer {
  const rawSecret = (
    process.env.SETTINGS_ENCRYPTION_KEY ||
    process.env.SECRET_KEY ||
    ""
  ).trim();

  if (!rawSecret) {
    throw new Error(
      "Missing SETTINGS_ENCRYPTION_KEY (or SECRET_KEY) in server environment. Cannot encrypt/decrypt credentials."
    );
  }

  return crypto.createHash("sha256").update(rawSecret, "utf8").digest();
}

export interface EncryptedSecret {
  encryptedKey: string;
  iv: string;
  authTag: string;
}

export function encryptSecret(plaintext: string): EncryptedSecret {
  const key = getMasterKeyBuffer();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return {
    encryptedKey: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

export function decryptSecret(payload: EncryptedSecret): string {
  const key = getMasterKeyBuffer();
  const iv = Buffer.from(payload.iv, "base64");
  const authTag = Buffer.from(payload.authTag, "base64");
  const encrypted = Buffer.from(payload.encryptedKey, "base64");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

/**
 * Produces a non-reversible display mask (e.g. "sk-ant-••••••4f9a").
 */
export function maskApiKey(rawKey: string): string {
  const clean = (rawKey || "").trim();
  if (!clean) return "";
  if (clean.length <= 8) {
    return `${"•".repeat(Math.max(4, clean.length - 2))}${clean.slice(-2)}`;
  }
  const prefix = clean.slice(0, 6);
  const suffix = clean.slice(-4);
  return `${prefix}••••••••${suffix}`;
}
