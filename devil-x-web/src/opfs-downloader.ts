const OPFS_ROOT_DIR = 'devilx-model-cache';
export const PARTIAL_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const CHUNK_BYTES = 16 * 1024 * 1024;

export interface OpfsPartialMeta {
  total: number;
  etag: string;
  complete: boolean;
  bytes?: number;
  updatedAt: number;
}

interface FileSystemSyncAccessHandleLike {
  getSize(): number;
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}

type FileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<FileSystemSyncAccessHandleLike>;
};

export interface PartialModelState {
  bytes: number;
  total: number;
  complete: boolean;
  updatedAt: number;
}

export interface ResumableDownloadOptions {
  url: string;
  modelId: string;
  revision: string;
  fileName: string;
  expectedTotal: number;
  signal?: AbortSignal;
  onProgress?: (loaded: number, total: number) => void;
}

function opfsSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

async function getModelDir(
  modelId: string,
  revision: string,
  create: boolean
): Promise<FileSystemDirectoryHandle | null> {
  if (!opfsSupported()) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const cacheRoot = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create });
    const modelDir = await cacheRoot.getDirectoryHandle(safeSegment(modelId), { create });
    return await modelDir.getDirectoryHandle(safeSegment(revision), { create });
  } catch {
    return null;
  }
}

async function readMeta(dir: FileSystemDirectoryHandle): Promise<OpfsPartialMeta | null> {
  try {
    const handle = await dir.getFileHandle('meta.json');
    const file = await handle.getFile();
    const parsed = JSON.parse(await file.text()) as Partial<OpfsPartialMeta>;
    if (typeof parsed.total !== 'number' || typeof parsed.updatedAt !== 'number') return null;
    return {
      total: parsed.total,
      etag: typeof parsed.etag === 'string' ? parsed.etag : '',
      complete: Boolean(parsed.complete),
      updatedAt: parsed.updatedAt
    };
  } catch {
    return null;
  }
}

async function writeMeta(dir: FileSystemDirectoryHandle, meta: OpfsPartialMeta): Promise<void> {
  const handle = await dir.getFileHandle('meta.json', { create: true });
  const writable = await handle.createWritable();
  await writable.write(JSON.stringify(meta));
  await writable.close();
}

function parseContentRangeTotal(header: string | null): number {
  if (!header) return 0;
  const match = /\/(\d+)$/.exec(header.trim());
  return match ? Number(match[1]) : 0;
}

export async function getPartialModelState(modelId: string, revision: string): Promise<PartialModelState | null> {
  const dir = await getModelDir(modelId, revision, false);
  if (!dir) return null;
  const meta = await readMeta(dir);
  if (!meta) return null;
  try {
    for await (const [name, entry] of (dir as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      if (entry.kind === 'file' && name !== 'meta.json') {
        let bytes = meta.bytes ?? 0;
        try {
          const file = await (entry as FileSystemFileHandle).getFile();
          bytes = file.size;
        } catch {
          // If the worker holds a SyncAccessHandle during download, fall back to meta.bytes.
        }
        return {
          bytes,
          total: meta.total,
          complete: meta.complete && meta.total > 0 && bytes >= meta.total,
          updatedAt: meta.updatedAt
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function removeOpfsModel(modelId: string): Promise<void> {
  if (!opfsSupported()) return;
  try {
    const root = await navigator.storage.getDirectory();
    const cacheRoot = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: false });
    await cacheRoot.removeEntry(safeSegment(modelId), { recursive: true });
  } catch {
    // Ignore if directory does not exist.
  }
}

export async function cleanupExpiredPartialModels(maxAgeMs = PARTIAL_EXPIRY_MS): Promise<string[]> {
  if (!opfsSupported()) return [];
  const removed: string[] = [];
  const cutoff = Date.now() - maxAgeMs;
  try {
    const root = await navigator.storage.getDirectory();
    const cacheRoot = await root.getDirectoryHandle(OPFS_ROOT_DIR, { create: false });
    for await (const [modelName, modelHandle] of (cacheRoot as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
      if (modelHandle.kind !== 'directory') continue;
      let hasActive = false;
      for await (const [, revHandle] of (modelHandle as unknown as AsyncIterable<[string, FileSystemHandle]>)) {
        if (revHandle.kind !== 'directory') continue;
        const meta = await readMeta(revHandle as FileSystemDirectoryHandle);
        if (meta && (meta.complete || meta.updatedAt >= cutoff)) {
          hasActive = true;
        }
      }
      if (!hasActive) {
        await cacheRoot.removeEntry(modelName, { recursive: true });
        removed.push(modelName);
      }
    }
  } catch {
    // Ignore if cache root does not exist yet.
  }
  return removed;
}

async function downloadWithoutOpfs(
  url: string,
  expectedTotal: number,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void
): Promise<Uint8Array> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Download failed (${response.status})`);
  const total = Number(response.headers.get('content-length')) || expectedTotal;
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(loaded, total);
  }
  const result = new Uint8Array(loaded);
  let pos = 0;
  for (const chunk of chunks) {
    result.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return result;
}

const READ_CHUNK_BYTES = 32 * 1024 * 1024;

async function readOpfsFileBytes(fileHandle: FileSystemFileHandle): Promise<Uint8Array> {
  const syncCapable = fileHandle as FileHandleWithSync;
  if (typeof syncCapable.createSyncAccessHandle === 'function') {
    const syncHandle = await syncCapable.createSyncAccessHandle();
    try {
      const size = syncHandle.getSize();
      const result = new Uint8Array(size);
      let pos = 0;
      while (pos < size) {
        const end = Math.min(pos + READ_CHUNK_BYTES, size);
        const read = syncHandle.read(result.subarray(pos, end), { at: pos });
        if (read <= 0) break;
        pos += read;
      }
      return result;
    } finally {
      syncHandle.close();
    }
  }

  const file = await fileHandle.getFile();
  const size = file.size;
  const result = new Uint8Array(size);
  let pos = 0;
  while (pos < size) {
    const end = Math.min(pos + READ_CHUNK_BYTES, size);
    const chunk = new Uint8Array(await file.slice(pos, end).arrayBuffer());
    result.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return result;
}

function writeAllSync(syncHandle: FileSystemSyncAccessHandleLike, data: Uint8Array, at: number): number {
  let written = 0;
  while (written < data.byteLength) {
    const n = syncHandle.write(data.subarray(written), { at: at + written });
    if (n <= 0) throw new Error('Failed to write model chunk to OPFS.');
    written += n;
  }
  return written;
}

export async function downloadResumableFile(options: ResumableDownloadOptions): Promise<Uint8Array> {
  const { url, modelId, revision, fileName, expectedTotal, signal, onProgress } = options;
  const dir = await getModelDir(modelId, revision, true);
  if (!dir) {
    return downloadWithoutOpfs(url, expectedTotal, signal, onProgress);
  }

  const safeFile = safeSegment(fileName);
  const fileHandle = await dir.getFileHandle(safeFile, { create: true });
  const syncCapable = fileHandle as FileHandleWithSync;
  const useSyncHandle = typeof syncCapable.createSyncAccessHandle === 'function';

  const meta = await readMeta(dir);
  let offset: number;
  if (useSyncHandle) {
    const probeHandle = await syncCapable.createSyncAccessHandle!();
    try {
      offset = probeHandle.getSize();
    } finally {
      probeHandle.close();
    }
  } else {
    const existingFile = await fileHandle.getFile();
    offset = existingFile.size;
  }

  if (meta?.complete && meta.total > 0 && offset === meta.total) {
    onProgress?.(meta.total, meta.total);
    return readOpfsFileBytes(fileHandle);
  }

  if (meta && meta.total > 0 && offset > meta.total) {
    offset = 0;
  }

  let total = meta?.total || expectedTotal;
  let etag = meta?.etag || '';

  if (offset > 0 && total > 0) {
    onProgress?.(offset, total);
  }

  const syncHandle = useSyncHandle ? await syncCapable.createSyncAccessHandle!() : null;
  try {
    if (syncHandle && offset === 0) {
      syncHandle.truncate(0);
    }

    while (total === 0 || offset < total) {
      if (signal?.aborted) {
        throw new DOMException('Model setup was cancelled.', 'AbortError');
      }

      const end = total > 0 ? Math.min(offset + CHUNK_BYTES - 1, total - 1) : offset + CHUNK_BYTES - 1;
      const response = await fetch(url, {
        headers: { Range: `bytes=${offset}-${end}` },
        signal
      });

      if (!response.ok && response.status !== 206) {
        throw new Error(`Download failed (${response.status}) for ${fileName}`);
      }

      const respEtag = response.headers.get('etag') || '';
      const isPartial = response.status === 206;
      const rangeTotal = parseContentRangeTotal(response.headers.get('content-range'));
      const contentLength = Number(response.headers.get('content-length')) || 0;

      if (rangeTotal > 0) {
        total = rangeTotal;
      } else if (!isPartial && contentLength > 0) {
        total = contentLength;
      }

      if ((!isPartial && offset > 0) || (etag && respEtag && etag !== respEtag)) {
        offset = 0;
        if (syncHandle) syncHandle.truncate(0);
      }
      if (respEtag) etag = respEtag;

      if (syncHandle) {
        try {
          if (!response.body) {
            const buf = new Uint8Array(await response.arrayBuffer());
            writeAllSync(syncHandle, buf, offset);
            offset += buf.byteLength;
            onProgress?.(offset, total);
          } else {
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              writeAllSync(syncHandle, value, offset);
              offset += value.byteLength;
              onProgress?.(offset, total);
            }
          }
          syncHandle.flush();
          await writeMeta(dir, {
            total,
            etag,
            complete: total > 0 && offset >= total,
            bytes: offset,
            updatedAt: Date.now()
          });
        } catch (error) {
          syncHandle.flush();
          await writeMeta(dir, {
            total,
            etag,
            complete: false,
            bytes: offset,
            updatedAt: Date.now()
          }).catch(() => undefined);
          throw error;
        }
      } else {
        const writable = await fileHandle.createWritable({ keepExistingData: offset > 0 });
        let closed = false;
        try {
          if (offset === 0) {
            await writable.truncate(0);
          } else {
            await writable.seek(offset);
          }

          if (!response.body) {
            const buf = new Uint8Array(await response.arrayBuffer());
            await writable.write(buf);
            offset += buf.byteLength;
            onProgress?.(offset, total);
          } else {
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              await writable.write(value);
              offset += value.byteLength;
              onProgress?.(offset, total);
            }
          }
          await writable.close();
          closed = true;
          await writeMeta(dir, {
            total,
            etag,
            complete: total > 0 && offset >= total,
            bytes: offset,
            updatedAt: Date.now()
          });
        } catch (error) {
          if (!closed) {
            try {
              await writable.close();
            } catch {
              // Ignore close errors during abort.
            }
          }
          await writeMeta(dir, {
            total,
            etag,
            complete: false,
            bytes: offset,
            updatedAt: Date.now()
          }).catch(() => undefined);
          throw error;
        }
      }
    }
  } finally {
    syncHandle?.close();
  }

  return readOpfsFileBytes(fileHandle);
}
