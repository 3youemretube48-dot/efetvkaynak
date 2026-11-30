import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Request, Response } from 'express';
import type {
  DownloadQualityPreset,
  OfflineDownloadItem,
  OfflineStorageInfo,
} from '../types/iptv';

export interface OfflineDownloadServerOptions {
  downloadsDir: string;
  ffmpegBin: string;
  ffprobeBin: string;
  assertSafeUrl?: (rawUrl: string) => void;
}

const DEFAULT_UA = 'IPTVSmartersPro';

const insecureHttpsAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: false,
  secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
});

const freshHttpAgent = new http.Agent({
  keepAlive: false,
});

export function resolveDefaultDownloadsDir(): string {
  const explicit = process.env.IPFLIX_DOWNLOADS_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'IPFLIX', 'downloads');
  }
  return path.resolve(process.cwd(), '.ipflix-data', 'downloads');
}

export function normalizeQualityPreset(raw?: string | null): DownloadQualityPreset {
  const val = String(raw || '').trim().toLowerCase();
  if (val === '1080p' || val === '720p' || val === '480p') return val;
  return 'source';
}

export function sanitizeDownloadId(raw?: string | null): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  return cleaned || `dl_${Date.now()}`;
}

export function parseContentRangeTotal(header?: string | string[] | null): number {
  const text = Array.isArray(header) ? header[0] : header;
  if (!text) return 0;
  const slash = text.lastIndexOf('/');
  if (slash < 0 || slash + 1 >= text.length) return 0;
  const parsed = Number(text.slice(slash + 1).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function mimeForVideoExtension(ext?: string): string {
  switch ((ext || '').toLowerCase()) {
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    case 'ts':
      return 'video/mp2t';
    case 'mov':
      return 'video/quicktime';
    default:
      return 'video/mp4';
  }
}

export function buildDownloadFfmpegArgs(params: {
  inputSource: string;
  outputPath: string;
  quality: DownloadQualityPreset;
  userAgent?: string;
  referer?: string;
}): string[] {
  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-progress', 'pipe:2', '-nostats'];
  const isRemote = /^https?:\/\//i.test(params.inputSource);
  if (isRemote && params.userAgent) {
    args.push('-user_agent', params.userAgent);
  }
  if (isRemote && params.referer) {
    args.push('-headers', `Referer: ${params.referer}\r\n`);
  }
  args.push('-y', '-i', params.inputSource, '-map', '0:v:0?', '-map', '0:a:0?');

  const targetHeight =
    params.quality === '1080p'
      ? 1080
      : params.quality === '720p'
      ? 720
      : params.quality === '480p'
      ? 480
      : 0;

  if (targetHeight === 0) {
    args.push(
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ac',
      '2',
      '-bsf:a',
      'aac_adtstoasc',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      params.outputPath
    );
  } else {
    args.push(
      '-vf',
      `scale=-2:'min(${targetHeight},ih)'`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      params.outputPath
    );
  }

  return args;
}

export class OfflineDownloadServerManager {
  private readonly downloadsDir: string;
  private readonly indexFile: string;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly assertSafeUrl?: (rawUrl: string) => void;
  private readonly items = new Map<string, OfflineDownloadItem>();
  private workerRunning = false;
  private activeId: string | null = null;
  private activeAbortReason: 'paused' | 'canceled' | 'shutdown' | null = null;
  private activeRequest: http.ClientRequest | null = null;
  private activeFfmpegProc: ChildProcess | null = null;

  constructor(options: OfflineDownloadServerOptions) {
    this.downloadsDir = path.resolve(options.downloadsDir);
    this.indexFile = path.join(this.downloadsDir, 'index.json');
    this.ffmpegBin = options.ffmpegBin;
    this.ffprobeBin = options.ffprobeBin;
    this.assertSafeUrl = options.assertSafeUrl;
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    this.loadIndex();
  }

  private loadIndex(): void {
    this.items.clear();
    if (!fs.existsSync(this.indexFile)) return;
    try {
      const raw = fs.readFileSync(this.indexFile, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      let recovered = false;
      for (const entry of parsed) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as OfflineDownloadItem;
        if (!item.id) continue;
        const cleanId = sanitizeDownloadId(item.id);
        if (item.status === 'downloading' || item.status === 'transcoding') {
          item.status = 'paused';
          item.speedBytesPerSec = 0;
          recovered = true;
        }
        this.items.set(cleanId, { ...item, id: cleanId });
      }
      if (recovered) this.saveIndex();
    } catch {
      // ignore corrupted index fallback
    }
  }

  private saveIndex(): void {
    fs.mkdirSync(this.downloadsDir, { recursive: true });
    const tmp = `${this.indexFile}.tmp`;
    const list = Array.from(this.items.values());
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, this.indexFile);
  }

  public getDownloadsDir(): string {
    return this.downloadsDir;
  }

  public listItems(): OfflineDownloadItem[] {
    return Array.from(this.items.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  public getStorageInfo(): OfflineStorageInfo {
    let usedBytes = 0;
    try {
      for (const entry of fs.readdirSync(this.downloadsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (entry.name === 'index.json' || entry.name === 'index.json.tmp') continue;
        try {
          usedBytes += fs.statSync(path.join(this.downloadsDir, entry.name)).size;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }

    let freeBytes = 0;
    let totalBytes = 0;
    try {
      if (typeof fs.statfsSync === 'function') {
        const stat = fs.statfsSync(this.downloadsDir);
        freeBytes = Number(stat.bavail) * Number(stat.bsize);
        totalBytes = Number(stat.blocks) * Number(stat.bsize);
      }
    } catch {
      // ignore on unsupported platforms
    }

    let completedCount = 0;
    let activeCount = 0;
    for (const item of this.items.values()) {
      if (item.status === 'completed') completedCount++;
      if (
        item.status === 'queued' ||
        item.status === 'downloading' ||
        item.status === 'transcoding'
      ) {
        activeCount++;
      }
    }

    return {
      usedBytes,
      freeBytes,
      totalBytes,
      completedCount,
      activeCount,
      storageBackend: 'desktop_filesystem',
    };
  }

  public getCompletedFilePath(id: string): { filePath: string; mimeType: string; size: number } | null {
    const cleanId = sanitizeDownloadId(id);
    const item = this.items.get(cleanId);
    if (!item || item.status !== 'completed' || !item.fileName) return null;
    const baseName = path.basename(item.fileName);
    if (baseName !== item.fileName) return null;
    const target = path.join(this.downloadsDir, baseName);
    try {
      const stat = fs.statSync(target);
      if (!stat.isFile() || stat.size <= 0) return null;
      return {
        filePath: target,
        mimeType: item.mimeType || mimeForVideoExtension(item.containerExtension),
        size: stat.size,
      };
    } catch {
      return null;
    }
  }

  public enqueue(payload: Partial<OfflineDownloadItem> & { sourceUrl?: string }): OfflineDownloadItem {
    const rawUrl = String(payload.sourceUrl || '').trim();
    const httpsUrl = String(payload.httpsStreamUrl || '').trim();
    const effectiveUrl = rawUrl || httpsUrl;
    if (!effectiveUrl) {
      throw new Error('İndirilecek medya adresi eksik.');
    }
    this.assertSafeUrl?.(effectiveUrl);

    const quality = normalizeQualityPreset(payload.quality);
    const mediaType = payload.mediaType === 'episode' ? 'episode' : 'movie';
    const itemId = String(payload.itemId || effectiveUrl).trim();
    const id = sanitizeDownloadId(payload.id || `${mediaType}_${itemId}_${quality}`);
    const now = Date.now();

    const existing = this.items.get(id);
    if (existing) {
      if (existing.status === 'completed' && this.getCompletedFilePath(id)) {
        return existing;
      }
      if (
        existing.status === 'queued' ||
        existing.status === 'downloading' ||
        existing.status === 'transcoding'
      ) {
        return existing;
      }
      if (
        existing.status === 'paused' ||
        existing.status === 'failed' ||
        existing.status === 'canceled'
      ) {
        existing.sourceUrl = effectiveUrl;
        if (httpsUrl) existing.httpsStreamUrl = httpsUrl;
        existing.status = 'queued';
        existing.error = undefined;
        existing.speedBytesPerSec = 0;
        existing.updatedAt = now;
        this.saveIndex();
        this.kickWorker();
        return existing;
      }
    }

    const item: OfflineDownloadItem = {
      id,
      mediaType,
      itemId,
      seriesId: payload.seriesId,
      seriesName: payload.seriesName,
      seasonNumber: payload.seasonNumber,
      episodeNumber: payload.episodeNumber,
      title: String(payload.title || 'IPFLIX Video').trim() || 'IPFLIX Video',
      subtitle: payload.subtitle,
      category: payload.category,
      year: payload.year,
      poster: payload.poster,
      backdrop: payload.backdrop,
      plot: payload.plot,
      duration: payload.duration,
      durationSeconds: payload.durationSeconds,
      containerExtension: String(payload.containerExtension || 'mp4')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '') || 'mp4',
      sourceUrl: effectiveUrl,
      httpsStreamUrl: httpsUrl || undefined,
      userAgent: payload.userAgent,
      referer: payload.referer,
      quality,
      status: 'queued',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      supportsRangeResume: false,
      storageBackend: 'desktop_filesystem',
      createdAt: now,
      updatedAt: now,
    };

    this.items.set(id, item);
    this.saveIndex();
    this.kickWorker();
    return item;
  }

  public pause(id: string): boolean {
    const cleanId = sanitizeDownloadId(id);
    const item = this.items.get(cleanId);
    if (!item) return false;
    if (this.activeId === cleanId) {
      this.activeAbortReason = 'paused';
      this.abortActiveProcess();
    }
    if (
      item.status === 'queued' ||
      item.status === 'downloading' ||
      item.status === 'transcoding'
    ) {
      item.status = 'paused';
      item.speedBytesPerSec = 0;
      item.updatedAt = Date.now();
      this.saveIndex();
    }
    return true;
  }

  public resume(id: string): boolean {
    const cleanId = sanitizeDownloadId(id);
    const item = this.items.get(cleanId);
    if (!item) return false;
    if (item.status === 'paused' || item.status === 'failed' || item.status === 'canceled') {
      item.status = 'queued';
      item.error = undefined;
      item.speedBytesPerSec = 0;
      item.updatedAt = Date.now();
      this.saveIndex();
      this.kickWorker();
    }
    return true;
  }

  public cancelAndDelete(id: string): boolean {
    const cleanId = sanitizeDownloadId(id);
    if (this.activeId === cleanId) {
      this.activeAbortReason = 'canceled';
      this.abortActiveProcess();
    }
    const existing = this.items.get(cleanId);
    if (!existing) return false;
    this.items.delete(cleanId);
    this.cleanupItemFiles(cleanId, existing.fileName);
    this.saveIndex();
    return true;
  }

  public shutdown(): void {
    this.activeAbortReason = 'shutdown';
    this.abortActiveProcess();
    let changed = false;
    for (const item of this.items.values()) {
      if (item.status === 'downloading' || item.status === 'transcoding') {
        item.status = 'paused';
        item.speedBytesPerSec = 0;
        item.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      try {
        this.saveIndex();
      } catch {
        // ignore on exit
      }
    }
  }

  private abortActiveProcess(): void {
    if (this.activeRequest) {
      try {
        this.activeRequest.destroy();
      } catch {
        // ignore
      }
      this.activeRequest = null;
    }
    if (this.activeFfmpegProc) {
      try {
        this.activeFfmpegProc.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
      } catch {
        // ignore
      }
      this.activeFfmpegProc = null;
    }
  }

  private kickWorker(): void {
    if (this.workerRunning) return;
    this.workerRunning = true;
    void this.runQueueLoop().finally(() => {
      this.workerRunning = false;
      const hasMore = Array.from(this.items.values()).some((x) => x.status === 'queued');
      if (hasMore && this.activeAbortReason !== 'shutdown') {
        this.kickWorker();
      }
    });
  }

  private async runQueueLoop(): Promise<void> {
    while (this.activeAbortReason !== 'shutdown') {
      const next = Array.from(this.items.values())
        .filter((x) => x.status === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!next) break;
      await this.processSingleItem(next.id);
    }
  }

  private async processSingleItem(id: string): Promise<void> {
    const item = this.items.get(id);
    if (!item) return;

    this.activeId = id;
    this.activeAbortReason = null;
    this.activeRequest = null;
    this.activeFfmpegProc = null;

    const targetUrl =
      item.httpsStreamUrl && item.httpsStreamUrl.startsWith('https://')
        ? item.httpsStreamUrl
        : item.sourceUrl;
    const isHls = targetUrl.toLowerCase().includes('.m3u8');

    try {
      item.status = 'downloading';
      item.error = undefined;
      item.updatedAt = Date.now();
      this.saveIndex();

      if (isHls) {
        const partMp4 = path.join(this.downloadsDir, `${id}.hls.part.mp4`);
        const finalName = `${id}.mp4`;
        const finalPath = path.join(this.downloadsDir, finalName);
        if (fs.existsSync(partMp4)) fs.rmSync(partMp4, { force: true });

        await this.runFfmpegJob(item, targetUrl, partMp4, item.quality, item.durationSeconds || 0);
        if (this.activeAbortReason) {
          fs.rmSync(partMp4, { force: true });
          this.handleAbortState(id);
          return;
        }
        fs.renameSync(partMp4, finalPath);
        const finalSize = fs.statSync(finalPath).size;
        item.status = 'completed';
        item.progress = 100;
        item.downloadedBytes = finalSize;
        item.totalBytes = finalSize;
        item.speedBytesPerSec = 0;
        item.fileName = finalName;
        item.containerExtension = 'mp4';
        item.mimeType = 'video/mp4';
        item.completedAt = Date.now();
        item.updatedAt = Date.now();
        this.saveIndex();
        return;
      }

      const partFile = path.join(this.downloadsDir, `${id}.source.part`);
      await this.downloadHttpWithResume(
        item,
        targetUrl,
        item.sourceUrl !== targetUrl ? item.sourceUrl : undefined,
        partFile
      );

      if (this.activeAbortReason) {
        this.handleAbortState(id);
        return;
      }

      if (item.quality === 'source') {
        const safeExt = ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'ts'].includes(
          item.containerExtension || ''
        )
          ? item.containerExtension!
          : 'mp4';
        const finalName = `${id}.${safeExt}`;
        const finalPath = path.join(this.downloadsDir, finalName);
        if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
        fs.renameSync(partFile, finalPath);
        const finalSize = fs.statSync(finalPath).size;
        item.status = 'completed';
        item.progress = 100;
        item.downloadedBytes = finalSize;
        item.totalBytes = finalSize;
        item.speedBytesPerSec = 0;
        item.fileName = finalName;
        item.containerExtension = safeExt;
        item.mimeType = mimeForVideoExtension(safeExt);
        item.completedAt = Date.now();
        item.updatedAt = Date.now();
        this.saveIndex();
      } else {
        item.status = 'transcoding';
        item.progress = 0;
        item.speedBytesPerSec = 0;
        item.updatedAt = Date.now();
        this.saveIndex();

        const tempMp4 = path.join(this.downloadsDir, `${id}.encode.part.mp4`);
        const finalName = `${id}.mp4`;
        const finalPath = path.join(this.downloadsDir, finalName);
        if (fs.existsSync(tempMp4)) fs.rmSync(tempMp4, { force: true });

        const durationSec = (await this.probeDurationSeconds(partFile)) || item.durationSeconds || 0;
        await this.runFfmpegJob(item, partFile, tempMp4, item.quality, durationSec);

        if (this.activeAbortReason) {
          fs.rmSync(tempMp4, { force: true });
          this.handleAbortState(id);
          return;
        }

        fs.rmSync(partFile, { force: true });
        if (fs.existsSync(finalPath)) fs.rmSync(finalPath, { force: true });
        fs.renameSync(tempMp4, finalPath);
        const finalSize = fs.statSync(finalPath).size;
        item.status = 'completed';
        item.progress = 100;
        item.downloadedBytes = finalSize;
        item.totalBytes = finalSize;
        item.speedBytesPerSec = 0;
        item.fileName = finalName;
        item.containerExtension = 'mp4';
        item.mimeType = 'video/mp4';
        item.completedAt = Date.now();
        item.updatedAt = Date.now();
        this.saveIndex();
      }
    } catch (err) {
      if (this.activeAbortReason) {
        this.handleAbortState(id);
      } else {
        item.status = 'failed';
        item.speedBytesPerSec = 0;
        item.error = err instanceof Error ? err.message : 'İndirme başarısız.';
        item.updatedAt = Date.now();
        this.saveIndex();
      }
    } finally {
      this.activeId = null;
      this.activeRequest = null;
      this.activeFfmpegProc = null;
      this.activeAbortReason = null;
    }
  }

  private handleAbortState(id: string): void {
    const item = this.items.get(id);
    if (this.activeAbortReason === 'canceled') {
      if (item) {
        this.items.delete(id);
        this.cleanupItemFiles(id, item.fileName);
        this.saveIndex();
      }
      return;
    }
    if (
      item &&
      (item.status === 'downloading' || item.status === 'transcoding') &&
      (this.activeAbortReason === 'paused' || this.activeAbortReason === 'shutdown')
    ) {
      item.status = 'paused';
      item.speedBytesPerSec = 0;
      item.updatedAt = Date.now();
      this.saveIndex();
    }
  }

  private async downloadHttpWithResume(
    item: OfflineDownloadItem,
    primaryUrl: string,
    fallbackUrl: string | undefined,
    partFilePath: string
  ): Promise<void> {
    const candidates = Array.from(new Set([primaryUrl, fallbackUrl].filter(Boolean) as string[]));
    let lastErr: Error | null = null;

    for (const candidate of candidates) {
      for (let attempt = 0; attempt < 3 && !this.activeAbortReason; attempt++) {
        try {
          await this.singleHttpTransferAttempt(item, candidate, partFilePath);
          return;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (this.activeAbortReason) return;
          await new Promise((r) => setTimeout(r, 900));
        }
      }
    }

    if (lastErr && !this.activeAbortReason) {
      throw lastErr;
    }
  }

  private singleHttpTransferAttempt(
    item: OfflineDownloadItem,
    startUrl: string,
    partFilePath: string
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const existingBytes = fs.existsSync(partFilePath) ? fs.statSync(partFilePath).size : 0;
      let redirects = 0;
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const requestUrl = (targetUrl: string) => {
        try {
          this.assertSafeUrl?.(targetUrl);
        } catch (e) {
          finish(e instanceof Error ? e : new Error(String(e)));
          return;
        }

        const parsed = new URL(targetUrl);
        const isHttps = parsed.protocol === 'https:';
        const client = isHttps ? https : http;
        const headers: Record<string, string> = {
          'User-Agent': item.userAgent || DEFAULT_UA,
        };
        if (item.referer) headers.Referer = item.referer;
        if (existingBytes > 0) headers.Range = `bytes=${existingBytes}-`;

        const req = client.request(
          parsed,
          {
            method: 'GET',
            headers,
            agent: isHttps ? insecureHttpsAgent : freshHttpAgent,
            timeout: 30_000,
          },
          (res) => {
            const status = res.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects < 6) {
              res.resume();
              redirects++;
              const nextUrl = new URL(res.headers.location, parsed).toString();
              requestUrl(nextUrl);
              return;
            }

            if (status === 416 && existingBytes > 0) {
              res.resume();
              finish();
              return;
            }

            if (status < 200 || (status >= 300 && status !== 206)) {
              res.resume();
              finish(new Error(`HTTP ${status}`));
              return;
            }

            const isAppend = status === 206 && existingBytes > 0;
            const acceptRanges =
              String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes') ||
              status === 206;
            const contentLength = Number(res.headers['content-length'] || 0);
            const totalFromRange = parseContentRangeTotal(res.headers['content-range']);
            const totalBytes =
              totalFromRange > 0
                ? totalFromRange
                : isAppend && contentLength > 0
                ? existingBytes + contentLength
                : contentLength > 0
                ? contentLength
                : 0;

            let written = isAppend ? existingBytes : 0;
            item.supportsRangeResume = acceptRanges;
            item.downloadedBytes = written;
            if (totalBytes > 0) item.totalBytes = totalBytes;

            const ws = fs.createWriteStream(partFilePath, { flags: isAppend ? 'a' : 'w' });
            let winBytes = 0;
            let winStart = Date.now();
            let lastPersist = Date.now();
            let streamEndedCleanly = false;

            res.on('data', (chunk: Buffer) => {
              written += chunk.length;
              winBytes += chunk.length;
              const now = Date.now();
              const dt = now - winStart;
              if (dt >= 700) {
                item.speedBytesPerSec = Math.round((winBytes * 1000) / Math.max(dt, 1));
                winBytes = 0;
                winStart = now;
              }
              item.downloadedBytes = written;
              if (totalBytes > 0) {
                item.totalBytes = totalBytes;
                item.progress = Math.min(99.9, Math.max(0, (written / totalBytes) * 100));
              }
              item.updatedAt = now;
              if (now - lastPersist >= 900) {
                lastPersist = now;
                try {
                  this.saveIndex();
                } catch {
                  // ignore transient save error
                }
              }
            });

            res.on('end', () => {
              streamEndedCleanly = true;
            });

            res.pipe(ws);

            const finalizeAbortedStream = (reason?: string) => {
              if (settled || streamEndedCleanly) return;
              try {
                res.unpipe(ws);
              } catch {
                // ignore
              }
              if (!ws.writableEnded) {
                ws.end(() => {
                  try {
                    if (fs.existsSync(partFilePath)) {
                      item.downloadedBytes = fs.statSync(partFilePath).size;
                      this.saveIndex();
                    }
                  } catch {
                    // ignore
                  }
                  finish(this.activeAbortReason ? undefined : new Error(reason || 'İndirme bağlantısı kesildi.'));
                });
              } else {
                finish(this.activeAbortReason ? undefined : new Error(reason || 'İndirme bağlantısı kesildi.'));
              }
            };

            res.on('aborted', () => finalizeAbortedStream('İndirme bağlantısı kesildi.'));
            res.on('close', () => {
              if (!streamEndedCleanly && !settled) {
                finalizeAbortedStream('İndirme bağlantısı kapandı.');
              }
            });

            ws.on('finish', () => {
              if (this.activeAbortReason) {
                finish();
                return;
              }
              if (!streamEndedCleanly || (totalBytes > 0 && written < totalBytes)) {
                finish(new Error(`İndirme yarıda kesildi (${written}/${totalBytes})`));
                return;
              }
              if (written <= 0) {
                finish(new Error('Boş medya yanıtı alındı.'));
                return;
              }
              try {
                this.saveIndex();
              } catch {
                // ignore
              }
              finish();
            });

            ws.on('error', (err) => {
              res.destroy();
              finish(err);
            });
            res.on('error', (err) => {
              try {
                res.unpipe(ws);
              } catch {
                // ignore
              }
              ws.destroy();
              finish(this.activeAbortReason ? undefined : err);
            });
          }
        );

        this.activeRequest = req;
        req.on('timeout', () => {
          req.destroy(new Error('İndirme bağlantısı zaman aşımına uğradı.'));
        });
        req.on('error', (err) => {
          finish(this.activeAbortReason ? undefined : err);
        });
        req.on('close', () => {
          if (this.activeAbortReason && !settled) {
            finish();
          }
        });
        req.end();
      };

      requestUrl(startUrl);
    });
  }

  private probeDurationSeconds(filePath: string): Promise<number> {
    return new Promise((resolve) => {
      execFile(
        this.ffprobeBin,
        ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
        { timeout: 15_000, windowsHide: true },
        (err, stdout) => {
          if (err) {
            resolve(0);
            return;
          }
          const val = Number(String(stdout || '').trim());
          resolve(Number.isFinite(val) && val > 0 ? val : 0);
        }
      );
    });
  }

  private runFfmpegJob(
    item: OfflineDownloadItem,
    inputSource: string,
    outputPath: string,
    quality: DownloadQualityPreset,
    durationSec: number
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const args = buildDownloadFfmpegArgs({
        inputSource,
        outputPath,
        quality,
        userAgent: item.userAgent,
        referer: item.referer,
      });

      const proc = spawn(this.ffmpegBin, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      this.activeFfmpegProc = proc;

      let errTail = '';
      let lastPersist = Date.now();

      proc.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        errTail = (errTail + text).slice(-1200);
        const match = /out_time_ms=(\d+)/.exec(text);
        if (match && durationSec > 0) {
          const outSec = Number(match[1]) / 1_000_000;
          item.progress = Math.min(99.5, Math.max(0, (outSec / durationSec) * 100));
        }
        try {
          if (fs.existsSync(outputPath)) {
            item.downloadedBytes = fs.statSync(outputPath).size;
          }
        } catch {
          // ignore
        }
        const now = Date.now();
        item.updatedAt = now;
        if (now - lastPersist >= 900) {
          lastPersist = now;
          try {
            this.saveIndex();
          } catch {
            // ignore
          }
        }
      });

      proc.on('error', (err) => {
        reject(err);
      });

      proc.on('close', (code) => {
        this.activeFfmpegProc = null;
        if (this.activeAbortReason) {
          resolve();
          return;
        }
        if (code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0) {
          resolve();
          return;
        }
        reject(new Error(errTail.trim() || `FFmpeg çıkış kodu ${code ?? 'unknown'}`));
      });
    });
  }

  private cleanupItemFiles(id: string, fileName?: string): void {
    if (fileName) {
      const safe = path.basename(fileName);
      if (safe === fileName) {
        fs.rmSync(path.join(this.downloadsDir, safe), { force: true });
      }
    }
    try {
      for (const entry of fs.readdirSync(this.downloadsDir)) {
        if (entry.startsWith(`${id}.`)) {
          fs.rmSync(path.join(this.downloadsDir, entry), { force: true });
        }
      }
    } catch {
      // ignore
    }
  }

  public serveStream(req: Request, res: Response, id: string): void {
    const info = this.getCompletedFilePath(id);
    if (!info) {
      res.status(404).json({ ok: false, error: 'İndirilen dosya bulunamadı.' });
      return;
    }

    const totalLen = info.size;
    const rangeHeader = req.headers.range;
    res.setHeader('Content-Type', info.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');

    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${totalLen}`).end();
        return;
      }
      let start = 0;
      let end = totalLen - 1;
      if (!match[1] && match[2]) {
        const suffix = Number(match[2]);
        start = Math.max(0, totalLen - suffix);
      } else {
        start = Number(match[1] || 0);
        end = match[2] ? Math.min(totalLen - 1, Number(match[2])) : totalLen - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= totalLen) {
        res.status(416).setHeader('Content-Range', `bytes */${totalLen}`).end();
        return;
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLen}`);
      res.setHeader('Content-Length', String(chunkSize));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(info.filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalLen));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(info.filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    stream.pipe(res);
  }
}
