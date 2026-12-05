const KEY_DB = 'devilx.keystore';
const KEY_STORE = 'keys';
const KEY_ID = 'history-aes-gcm';

let cachedKey: CryptoKey | null = null;

function openKeyStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEY_DB, 1);
    req.onerror = () => reject(req.error ?? new Error('KeyStore open failed'));
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(KEY_STORE)) {
        req.result.createObjectStore(KEY_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
  });
}

async function getOrCreateKey(): Promise<CryptoKey | null> {
  if (cachedKey) return cachedKey;
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) return null;

  try {
    const db = await openKeyStore();
    const existing = await new Promise<CryptoKey | undefined>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, 'readonly');
      const req = tx.objectStore(KEY_STORE).get(KEY_ID);
      req.onsuccess = () => resolve(req.result as CryptoKey | undefined);
      req.onerror = () => reject(req.error);
    });
    if (existing) {
      db.close();
      cachedKey = existing;
      return existing;
    }

    // Generate a non-extractable AES-GCM 256-bit key bound to this browser origin
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).put(key, KEY_ID);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    cachedKey = key;
    return key;
  } catch {
    return null;
  }
}

export async function encryptPayload(plainText: string): Promise<string> {
  const key = await getOrCreateKey();
  if (!key) return plainText;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plainText);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const combined = new Uint8Array(iv.byteLength + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.byteLength);
  let binary = '';
  for (let i = 0; i < combined.length; i += 1) binary += String.fromCharCode(combined[i]!);
  return `dxenc:${btoa(binary)}`;
}

export async function decryptPayload(payload: string): Promise<string> {
  if (!payload.startsWith('dxenc:')) return payload;
  const key = await getOrCreateKey();
  if (!key) return payload;
  try {
    const binary = atob(payload.slice(6));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const iv = bytes.slice(0, 12);
    const cipher = bytes.slice(12);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    return '';
  }
}
