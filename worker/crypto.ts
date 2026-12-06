const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function base64UrlToBytes(b64u: string): Uint8Array {
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4);
  return base64ToBytes(padded);
}

export function randomTokenHex(byteLen = 24): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const iterations = 100000;
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return `{pbkdf2}${iterations}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith("{pbkdf2}")) return false;
  const parts = storedHash.slice("{pbkdf2}".length).split("$");
  if (parts.length !== 3) return false;
  const iterations = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(iterations) || iterations < 1000 || iterations > 500000) return false;

  const salt = base64ToBytes(parts[1]);
  const expected = base64ToBytes(parts[2]);
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    expected.length * 8
  );
  return constantTimeEqual(new Uint8Array(bits), expected);
}

async function deriveAesKey(rawKey?: string): Promise<CryptoKey | null> {
  const trimmed = (rawKey ?? "").trim();
  if (!trimmed) return null;

  let keyBytes: Uint8Array | null = null;
  try {
    const decoded = base64ToBytes(trimmed);
    if (decoded.length === 16 || decoded.length === 24 || decoded.length === 32) {
      keyBytes = decoded;
    }
  } catch {
    // Fallback to SHA-256 of UTF-8 key
  }
  if (!keyBytes) {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(trimmed));
    keyBytes = new Uint8Array(digest);
  }
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function encryptField(
  plaintext: string | null | undefined,
  rawKey?: string
): Promise<string | null> {
  if (plaintext == null) return null;
  if (plaintext.startsWith("enc:")) return plaintext;
  const aesKey = await deriveAesKey(rawKey);
  if (!aesKey) return plaintext;

  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoder.encode(plaintext)
  );
  const combined = new Uint8Array(iv.length + cipherBuf.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipherBuf), iv.length);
  return `enc:${bytesToBase64(combined)}`;
}

export async function decryptField(
  ciphertext: string | null | undefined,
  rawKey?: string
): Promise<string | null> {
  if (ciphertext == null) return null;
  if (!ciphertext.startsWith("enc:")) return ciphertext;
  const aesKey = await deriveAesKey(rawKey);
  if (!aesKey) return ciphertext;

  try {
    const combined = base64ToBytes(ciphertext.slice(4));
    if (combined.length <= 12) return ciphertext;
    const iv = combined.subarray(0, 12);
    const data = combined.subarray(12);
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, data);
    return decoder.decode(plainBuf);
  } catch {
    return ciphertext;
  }
}
