import type {
  DownloadQualityPreset,
  EpisodeItem,
  MovieItem,
  OfflineDownloadItem,
  OfflineStorageInfo,
  SeriesItem,
} from '../types/iptv';
import {
  getAndroidBridge,
  parseBridgeJson,
  resolveApiUrl,
} from './androidBridge';

export interface EnqueueDownloadRequest {
  id?: string;
  mediaType: 'movie' | 'episode';
  itemId: string;
  seriesId?: string;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  title: string;
  subtitle?: string;
  category?: string;
  year?: string;
  poster?: string;
  backdrop?: string;
  plot?: string;
  duration?: string;
  durationSeconds?: number;
  containerExtension?: string;
  sourceUrl: string;
  httpsStreamUrl?: string;
  userAgent?: string;
  referer?: string;
  quality: DownloadQualityPreset;
}

export interface DownloadsSnapshot {
  items: OfflineDownloadItem[];
  storage: OfflineStorageInfo;
}

export const DOWNLOAD_QUALITY_OPTIONS: Array<{
  id: DownloadQualityPreset;
  heightHint?: number;
}> = [
  { id: 'source' },
  { id: '1080p', heightHint: 1080 },
  { id: '720p', heightHint: 720 },
  { id: '480p', heightHint: 480 },
];

type DownloadListener = (snapshot: DownloadsSnapshot) => void;

const EMPTY_STORAGE: OfflineStorageInfo = {
  usedBytes: 0,
  freeBytes: 0,
  totalBytes: 0,
  completedCount: 0,
  activeCount: 0,
  storageBackend: 'browser_idb',
};

const IDB_NAME = 'ipflix_offline_downloads_v1';
const IDB_META_STORE = 'meta';
const IDB_BLOB_STORE = 'blobs';

class UnifiedOfflineDownloadService {
  private listeners = new Set<DownloadListener>();
  private snapshot: DownloadsSnapshot = { items: [], storage: EMPTY_STORAGE };
  private pollTimer: number | null = null;
  private nativeEventBound = false;
  private backendMode: 'android' | 'server' | 'browser' | null = null;
  private browserActiveControllers = new Map<string, AbortController>();
  private browserBlobUrlCache = new Map<string, string>();
  private browserWorkerRunning = false;

  public async refresh(): Promise<DownloadsSnapshot> {
    const mode = await this.detectBackendMode();
    if (mode === 'android') {
      const bridge = getAndroidBridge();
      if (bridge?.getOfflineDownloadsState) {
        try {
          const parsed = parseBridgeJson<{
            ok?: boolean;
            items?: OfflineDownloadItem[];
            storage?: OfflineStorageInfo;
          }>(bridge.getOfflineDownloadsState());
          this.updateSnapshot({
            items: Array.isArray(parsed.items) ? parsed.items : [],
            storage: parsed.storage || {
              ...EMPTY_STORAGE,
              storageBackend: 'android_internal',
            },
          });
          return this.snapshot;
        } catch {
          // ignore
        }
      }
    }

    if (mode === 'server') {
      try {
        const res = await fetch('/api/downloads/list', { cache: 'no-store' });
        if (res.ok) {
          const data = (await res.json()) as {
            ok?: boolean;
            items?: OfflineDownloadItem[];
            storage?: OfflineStorageInfo;
          };
          if (data.ok) {
            this.updateSnapshot({
              items: Array.isArray(data.items) ? data.items : [],
              storage: data.storage || {
                ...EMPTY_STORAGE,
                storageBackend: 'desktop_filesystem',
              },
            });
            return this.snapshot;
          }
        }
      } catch {
        // Fallback smoothly if server unreachable while offline
      }
    }

    // Pure browser IndexedDB fallback
    const browserSnap = await this.loadBrowserSnapshot();
    this.updateSnapshot(browserSnap);
    return this.snapshot;
  }

  public getSnapshot(): DownloadsSnapshot {
    return this.snapshot;
  }

  public subscribe(listener: DownloadListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    this.ensureListenersAndPolling();
    void this.refresh();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.pollTimer !== null) {
        window.clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    };
  }

  public async enqueue(req: EnqueueDownloadRequest): Promise<{
    ok: boolean;
    item?: OfflineDownloadItem;
    error?: string;
  }> {
    const mode = await this.detectBackendMode();
    const id = sanitizeClientDownloadId(
      req.id || `${req.mediaType}_${req.itemId}_${req.quality}`
    );
    const payload: EnqueueDownloadRequest = { ...req, id };

    if (mode === 'android') {
      const bridge = getAndroidBridge();
      if (bridge?.enqueueOfflineDownload) {
        const raw = bridge.enqueueOfflineDownload(JSON.stringify(payload));
        const parsed = parseBridgeJson<{
          ok?: boolean;
          item?: OfflineDownloadItem;
          error?: string;
        }>(raw);
        await this.refresh();
        return {
          ok: Boolean(parsed.ok),
          item: parsed.item,
          error: parsed.error,
        };
      }
    }

    if (mode === 'server') {
      try {
        const res = await fetch('/api/downloads/enqueue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          item?: OfflineDownloadItem;
          error?: string;
        };
        await this.refresh();
        return { ok: Boolean(data.ok), item: data.item, error: data.error };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'İndirme sıraya alınamadı.',
        };
      }
    }

    // Browser IndexedDB download fallback (free, unlimited)
    const now = Date.now();
    const item: OfflineDownloadItem = {
      id,
      mediaType: payload.mediaType,
      itemId: payload.itemId,
      seriesId: payload.seriesId,
      seriesName: payload.seriesName,
      seasonNumber: payload.seasonNumber,
      episodeNumber: payload.episodeNumber,
      title: payload.title,
      subtitle: payload.subtitle,
      category: payload.category,
      year: payload.year,
      poster: payload.poster,
      backdrop: payload.backdrop,
      plot: payload.plot,
      duration: payload.duration,
      durationSeconds: payload.durationSeconds,
      containerExtension: payload.containerExtension || 'mp4',
      sourceUrl: payload.sourceUrl,
      httpsStreamUrl: payload.httpsStreamUrl,
      userAgent: payload.userAgent,
      referer: payload.referer,
      quality: payload.quality,
      status: 'queued',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      supportsRangeResume: false,
      storageBackend: 'browser_idb',
      createdAt: now,
      updatedAt: now,
    };
    await idbPutMeta(item);
    await this.refresh();
    void this.kickBrowserWorker();
    return { ok: true, item };
  }

  public async pause(id: string): Promise<void> {
    const mode = await this.detectBackendMode();
    if (mode === 'android') {
      getAndroidBridge()?.pauseOfflineDownload?.(id);
      await this.refresh();
      return;
    }
    if (mode === 'server') {
      await fetch('/api/downloads/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }).catch(() => {});
      await this.refresh();
      return;
    }

    const ctrl = this.browserActiveControllers.get(id);
    if (ctrl) ctrl.abort('paused');
    const existing = await idbGetMeta(id);
    if (existing && (existing.status === 'queued' || existing.status === 'downloading')) {
      existing.status = 'paused';
      existing.speedBytesPerSec = 0;
      existing.updatedAt = Date.now();
      await idbPutMeta(existing);
    }
    await this.refresh();
  }

  public async resume(id: string): Promise<void> {
    const mode = await this.detectBackendMode();
    if (mode === 'android') {
      getAndroidBridge()?.resumeOfflineDownload?.(id);
      await this.refresh();
      return;
    }
    if (mode === 'server') {
      await fetch('/api/downloads/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }).catch(() => {});
      await this.refresh();
      return;
    }

    const existing = await idbGetMeta(id);
    if (existing && (existing.status === 'paused' || existing.status === 'failed' || existing.status === 'canceled')) {
      existing.status = 'queued';
      existing.error = undefined;
      existing.updatedAt = Date.now();
      await idbPutMeta(existing);
    }
    await this.refresh();
    void this.kickBrowserWorker();
  }

  public async cancel(id: string): Promise<void> {
    const mode = await this.detectBackendMode();
    if (mode === 'android') {
      getAndroidBridge()?.cancelOfflineDownload?.(id);
      await this.refresh();
      return;
    }
    if (mode === 'server') {
      await fetch('/api/downloads/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      }).catch(() => {});
      await this.refresh();
      return;
    }
    await this.deleteBrowserItem(id);
    await this.refresh();
  }

  public async delete(id: string): Promise<void> {
    const mode = await this.detectBackendMode();
    if (mode === 'android') {
      getAndroidBridge()?.deleteOfflineDownload?.(id);
      await this.refresh();
      return;
    }
    if (mode === 'server') {
      await fetch(`/api/downloads/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }).catch(() => {});
      await this.refresh();
      return;
    }
    await this.deleteBrowserItem(id);
    await this.refresh();
  }

  public async resolveOfflinePlaybackUrl(item: OfflineDownloadItem): Promise<string | null> {
    if (item.status !== 'completed') return null;

    if (item.storageBackend === 'android_internal') {
      return resolveApiUrl(`/api/downloads/stream?id=${encodeURIComponent(item.id)}`);
    }

    if (item.storageBackend === 'desktop_filesystem') {
      return `/api/downloads/stream/${encodeURIComponent(item.id)}`;
    }

    const cached = this.browserBlobUrlCache.get(item.id);
    if (cached) return cached;
    const blob = await idbGetBlob(item.id);
    if (!blob) return null;
    const objUrl = URL.createObjectURL(blob);
    this.browserBlobUrlCache.set(item.id, objUrl);
    return objUrl;
  }

  public findBestCompletedForMedia(
    mediaType: 'movie' | 'episode',
    itemId: string
  ): OfflineDownloadItem | undefined {
    return this.snapshot.items.find(
      (d) =>
        d.mediaType === mediaType &&
        d.itemId === itemId &&
        d.status === 'completed'
    );
  }

  public findLatestForMedia(
    mediaType: 'movie' | 'episode',
    itemId: string
  ): OfflineDownloadItem | undefined {
    const completed = this.findBestCompletedForMedia(mediaType, itemId);
    if (completed) return completed;
    return this.snapshot.items.find(
      (d) => d.mediaType === mediaType && d.itemId === itemId
    );
  }

  public buildMovieEnqueueRequest(
    movie: MovieItem,
    quality: DownloadQualityPreset,
    userAgent?: string
  ): EnqueueDownloadRequest {
    return {
      mediaType: 'movie',
      itemId: movie.id,
      title: movie.name,
      subtitle: [movie.year, movie.category].filter(Boolean).join(' · '),
      category: movie.category,
      year: movie.year,
      poster: movie.poster,
      backdrop: movie.backdrop,
      plot: movie.plot,
      duration: movie.duration,
      durationSeconds: movie.durationSeconds,
      containerExtension: movie.containerExtension || 'mp4',
      sourceUrl: movie.streamUrl,
      httpsStreamUrl: movie.httpsStreamUrl,
      userAgent: movie.customUserAgent || userAgent,
      referer: movie.customReferer,
      quality,
    };
  }

  public buildEpisodeEnqueueRequest(
    series: SeriesItem,
    episode: EpisodeItem,
    quality: DownloadQualityPreset,
    userAgent?: string
  ): EnqueueDownloadRequest {
    const matchingSeason = series.seasons.find(
      (s) => s.seasonNumber === episode.seasonNumber
    );
    return {
      mediaType: 'episode',
      itemId: episode.id,
      seriesId: series.id,
      seriesName: series.name,
      seasonNumber: episode.seasonNumber,
      episodeNumber: episode.episodeNumber,
      title: episode.title,
      subtitle: `S${episode.seasonNumber} E${episode.episodeNumber} · ${series.name}`,
      category: series.category,
      year: series.year,
      poster: episode.thumbnail || matchingSeason?.cover || series.poster,
      backdrop: series.backdrop,
      plot: episode.plot || series.plot,
      duration: episode.duration,
      durationSeconds: episode.durationSeconds,
      containerExtension: episode.containerExtension || 'mp4',
      sourceUrl: episode.streamUrl,
      httpsStreamUrl: episode.httpsStreamUrl,
      userAgent: episode.customUserAgent || userAgent,
      referer: episode.customReferer,
      quality,
    };
  }

  private async detectBackendMode(): Promise<'android' | 'server' | 'browser'> {
    if (getAndroidBridge()?.enqueueOfflineDownload) {
      this.backendMode = 'android';
      return 'android';
    }
    if (this.backendMode) return this.backendMode;

    try {
      const controller = new AbortController();
      const t = window.setTimeout(() => controller.abort(), 1600);
      const res = await fetch('/api/downloads/storage', {
        cache: 'no-store',
        signal: controller.signal,
      });
      window.clearTimeout(t);
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean };
        if (data.ok) {
          this.backendMode = 'server';
          return 'server';
        }
      }
    } catch {
      // ignore -> browser IndexedDB fallback
    }
    this.backendMode = 'browser';
    return 'browser';
  }

  private ensureListenersAndPolling(): void {
    if (typeof window === 'undefined') return;
    if (!this.nativeEventBound) {
      this.nativeEventBound = true;
      window.addEventListener('ipflix:native-downloads', ((ev: Event) => {
        const detail = (ev as CustomEvent<{
          ok?: boolean;
          items?: OfflineDownloadItem[];
          storage?: OfflineStorageInfo;
        }>).detail;
        if (detail && Array.isArray(detail.items)) {
          this.updateSnapshot({
            items: detail.items,
            storage: detail.storage || {
              ...EMPTY_STORAGE,
              storageBackend: 'android_internal',
            },
          });
        }
      }) as EventListener);
    }

    if (this.pollTimer === null) {
      this.pollTimer = window.setInterval(() => {
        const hasActive = this.snapshot.items.some(
          (i) =>
            i.status === 'queued' ||
            i.status === 'downloading' ||
            i.status === 'transcoding'
        );
        if (hasActive) {
          void this.refresh();
        }
      }, 1000);
    }
  }

  private updateSnapshot(next: DownloadsSnapshot): void {
    this.snapshot = next;
    for (const listener of this.listeners) {
      try {
        listener(next);
      } catch {
        // ignore
      }
    }
  }

  private async loadBrowserSnapshot(): Promise<DownloadsSnapshot> {
    const items = await idbListMeta();
    items.sort((a, b) => b.createdAt - a.createdAt);
    let usedBytes = 0;
    let completedCount = 0;
    let activeCount = 0;
    for (const item of items) {
      usedBytes += item.downloadedBytes || 0;
      if (item.status === 'completed') completedCount++;
      if (
        item.status === 'queued' ||
        item.status === 'downloading' ||
        item.status === 'transcoding'
      ) {
        activeCount++;
      }
    }

    let freeBytes = 0;
    let totalBytes = 0;
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        if (typeof est.quota === 'number') {
          totalBytes = est.quota;
          freeBytes = Math.max(0, est.quota - (est.usage || 0));
        }
      }
    } catch {
      // ignore
    }

    return {
      items,
      storage: {
        usedBytes,
        freeBytes,
        totalBytes,
        completedCount,
        activeCount,
        storageBackend: 'browser_idb',
      },
    };
  }

  private async deleteBrowserItem(id: string): Promise<void> {
    const ctrl = this.browserActiveControllers.get(id);
    if (ctrl) ctrl.abort('canceled');
    const url = this.browserBlobUrlCache.get(id);
    if (url) {
      URL.revokeObjectURL(url);
      this.browserBlobUrlCache.delete(id);
    }
    await idbDeleteMeta(id);
    await idbDeleteBlob(id);
  }

  private async kickBrowserWorker(): Promise<void> {
    if (this.browserWorkerRunning) return;
    this.browserWorkerRunning = true;
    try {
      while (true) {
        const all = await idbListMeta();
        const next = all
          .filter((x) => x.status === 'queued')
          .sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!next) break;
        await this.processBrowserDownload(next);
      }
    } finally {
      this.browserWorkerRunning = false;
    }
  }

  private async processBrowserDownload(item: OfflineDownloadItem): Promise<void> {
    const controller = new AbortController();
    this.browserActiveControllers.set(item.id, controller);
    const targetUrl =
      item.httpsStreamUrl && item.httpsStreamUrl.startsWith('https://')
        ? item.httpsStreamUrl
        : item.sourceUrl;

    try {
      item.status = 'downloading';
      item.error = undefined;
      item.updatedAt = Date.now();
      await idbPutMeta(item);
      await this.refresh();

      const existingBlob = await idbGetBlob(item.id);
      const existingBytes = existingBlob ? existingBlob.size : 0;
      const headers: Record<string, string> = {};
      if (existingBytes > 0) {
        headers.Range = `bytes=${existingBytes}-`;
      }

      const res = await fetch(targetUrl, {
        headers,
        signal: controller.signal,
      });

      if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
      }

      const isAppend = res.status === 206 && existingBytes > 0 && existingBlob;
      const contentLen = Number(res.headers.get('content-length') || 0);
      const totalBytes =
        isAppend && contentLen > 0
          ? existingBytes + contentLen
          : contentLen > 0
          ? contentLen
          : 0;

      const reader = res.body?.getReader();
      const chunks: BlobPart[] = isAppend ? [existingBlob] : [];
      let received = isAppend ? existingBytes : 0;
      let winBytes = 0;
      let winStart = Date.now();
      let lastSave = Date.now();

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            received += value.byteLength;
            winBytes += value.byteLength;
            const now = Date.now();
            const dt = now - winStart;
            if (dt >= 700) {
              item.speedBytesPerSec = Math.round((winBytes * 1000) / Math.max(dt, 1));
              winBytes = 0;
              winStart = now;
            }
            item.downloadedBytes = received;
            item.totalBytes = totalBytes;
            item.progress =
              totalBytes > 0 ? Math.min(99.9, (received / totalBytes) * 100) : 0;
            item.updatedAt = now;
            if (now - lastSave >= 900) {
              lastSave = now;
              await idbPutMeta(item);
              this.updateSnapshot(await this.loadBrowserSnapshot());
            }
          }
        }
      } else {
        const buf = await res.arrayBuffer();
        chunks.push(buf);
        received += buf.byteLength;
      }

      const mime =
        res.headers.get('content-type')?.split(';')[0]?.trim() || 'video/mp4';
      const finalBlob = new Blob(chunks, { type: mime });
      await idbPutBlob(item.id, finalBlob);

      item.status = 'completed';
      item.progress = 100;
      item.downloadedBytes = finalBlob.size;
      item.totalBytes = finalBlob.size;
      item.speedBytesPerSec = 0;
      item.mimeType = mime;
      item.completedAt = Date.now();
      item.updatedAt = Date.now();
      await idbPutMeta(item);
      await this.refresh();
    } catch (err) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        if (reason === 'canceled') {
          await idbDeleteMeta(item.id);
          await idbDeleteBlob(item.id);
        } else {
          item.status = 'paused';
          item.speedBytesPerSec = 0;
          item.updatedAt = Date.now();
          await idbPutMeta(item);
        }
      } else {
        item.status = 'failed';
        item.speedBytesPerSec = 0;
        item.error = err instanceof Error ? err.message : 'İndirme başarısız.';
        item.updatedAt = Date.now();
        await idbPutMeta(item);
      }
      await this.refresh();
    } finally {
      this.browserActiveControllers.delete(item.id);
    }
  }
}

export function sanitizeClientDownloadId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || `dl_${Date.now()}`;
}

export function formatBytes(bytes?: number): string {
  const val = Number(bytes || 0);
  if (!Number.isFinite(val) || val <= 0) return '0 B';
  if (val < 1024) return `${val} B`;
  if (val < 1024 * 1024) return `${(val / 1024).toFixed(1)} KB`;
  if (val < 1024 * 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(1)} MB`;
  return `${(val / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function openDownloadsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_META_STORE)) {
        db.createObjectStore(IDB_META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_BLOB_STORE)) {
        db.createObjectStore(IDB_BLOB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open downloads DB'));
  });
}

async function idbPutMeta(item: OfflineDownloadItem): Promise<void> {
  const db = await openDownloadsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_META_STORE, 'readwrite');
    tx.objectStore(IDB_META_STORE).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbGetMeta(id: string): Promise<OfflineDownloadItem | undefined> {
  const db = await openDownloadsDb();
  const out = await new Promise<OfflineDownloadItem | undefined>((resolve, reject) => {
    const tx = db.transaction(IDB_META_STORE, 'readonly');
    const req = tx.objectStore(IDB_META_STORE).get(id);
    req.onsuccess = () => resolve(req.result as OfflineDownloadItem | undefined);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return out;
}

async function idbListMeta(): Promise<OfflineDownloadItem[]> {
  try {
    const db = await openDownloadsDb();
    const out = await new Promise<OfflineDownloadItem[]>((resolve, reject) => {
      const tx = db.transaction(IDB_META_STORE, 'readonly');
      const req = tx.objectStore(IDB_META_STORE).getAll();
      req.onsuccess = () => resolve((req.result as OfflineDownloadItem[]) || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return out;
  } catch {
    return [];
  }
}

async function idbDeleteMeta(id: string): Promise<void> {
  const db = await openDownloadsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_META_STORE, 'readwrite');
    tx.objectStore(IDB_META_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbPutBlob(id: string, blob: Blob): Promise<void> {
  const db = await openDownloadsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_BLOB_STORE, 'readwrite');
    tx.objectStore(IDB_BLOB_STORE).put(blob, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbGetBlob(id: string): Promise<Blob | undefined> {
  const db = await openDownloadsDb();
  const out = await new Promise<Blob | undefined>((resolve, reject) => {
    const tx = db.transaction(IDB_BLOB_STORE, 'readonly');
    const req = tx.objectStore(IDB_BLOB_STORE).get(id);
    req.onsuccess = () => resolve(req.result as Blob | undefined);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return out;
}

async function idbDeleteBlob(id: string): Promise<void> {
  const db = await openDownloadsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_BLOB_STORE, 'readwrite');
    tx.objectStore(IDB_BLOB_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export const downloadService = new UnifiedOfflineDownloadService();
