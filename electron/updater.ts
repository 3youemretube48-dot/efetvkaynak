import { app } from 'electron';
import { autoUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {
  APP_VERSION,
  APP_VERSION_CODE,
  compareSemver,
  GITHUB_RELEASES_API,
  GITHUB_RELEASES_PAGE,
  GITHUB_REPO,
  GITHUB_OWNER,
  normalizeSemver,
} from '../src/config/appVersion';
import {
  buildUpdateCheckResultFromRelease,
  cleanChangelogText,
  deriveVersionCode,
  findChecksumAssetUrls,
  isAllowedGitHubUrl,
  isValidSha256Hex,
  parseChecksumTextForAsset,
  parseManifestFromReleaseBody,
  selectReleaseForChannel,
  type GitHubReleaseRecord,
  type ParsedReleaseManifest,
} from '../src/services/releaseParser';
import type { UpdateCheckResult, UpdateDownloadProgressEvent } from '../src/types/iptv';
import type { ElectronStorageManager } from './storageManager';

const CACHE_TTL_MS = 30 * 60 * 1000;
const REPO_KEY = `${GITHUB_OWNER}/${GITHUB_REPO}:windows_electron:v3`;
const ELECTRON_UPDATER_PREFIX = '__electron_updater__:';
const GITHUB_RELEASES_ATOM = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases.atom`;

export interface ElectronUpdaterOptions {
  storageManager: ElectronStorageManager;
  currentVersion?: string;
  updatesTempDir?: string;
  releasesApiUrl?: string;
  allowLocalHttpForTests?: boolean;
  useElectronUpdater?: boolean;
  onProgress?: (event: UpdateDownloadProgressEvent) => void;
  onBeforeInstall?: () => Promise<void> | void;
  onQuitForInstaller?: () => void;
}

interface HttpTextResponse {
  statusCode: number;
  etag: string | null;
  text: string;
}

function sanitizeSafeInstallerFileName(rawName: string): string | null {
  const base = path.basename(rawName || '').trim();
  if (!base || !/^[a-zA-Z0-9._-]+$/.test(base)) return null;
  if (!/\.exe$/i.test(base)) return null;
  return base;
}

function extractReleaseNotesText(releaseNotes: UpdateInfo['releaseNotes']): string {
  if (!releaseNotes) return '';
  if (typeof releaseNotes === 'string') {
    return releaseNotes.replace(/<[^>]+>/g, ' ').replace(/\s+\n/g, '\n').trim();
  }
  if (Array.isArray(releaseNotes)) {
    return releaseNotes
      .map((item) => {
        const note = typeof item?.note === 'string' ? item.note : '';
        return note.replace(/<[^>]+>/g, ' ').trim();
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

async function renameFileWithRetry(srcPath: string, destPath: string): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      if (fs.existsSync(destPath)) {
        fs.unlinkSync(destPath);
      }
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
        continue;
      }
      break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Kurulum dosyası hedef konuma taşınamadı.');
}

function extractReleaseTagVersionFromUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const match = parsed.pathname.match(/\/releases\/download\/([^/]+)\//i);
    if (!match) return null;
    const normalized = normalizeSemver(decodeURIComponent(match[1]));
    return normalized === '0.0.0' ? null : normalized;
  } catch {
    return null;
  }
}

export class ElectronUpdaterService {
  private readonly storageManager: ElectronStorageManager;
  private readonly currentVersion: string;
  private readonly updatesDir: string;
  private readonly releasesApiUrl: string;
  private readonly allowLocalHttpForTests: boolean;
  private readonly useElectronUpdater: boolean;
  private readonly onProgress?: (event: UpdateDownloadProgressEvent) => void;
  private readonly onBeforeInstall?: () => Promise<void> | void;
  private readonly onQuitForInstaller?: () => void;
  private readonly verifiedInstallers = new Map<string, string>();
  private downloadInFlight = false;
  private electronUpdaterConfigured = false;
  private electronUpdaterPendingInfo: UpdateInfo | null = null;
  private electronUpdaterDownloadedPath: string | null = null;

  constructor(options: ElectronUpdaterOptions) {
    this.storageManager = options.storageManager;
    this.currentVersion = normalizeSemver(options.currentVersion || app?.getVersion?.() || APP_VERSION);
    this.updatesDir = path.resolve(
      options.updatesTempDir || path.join(app.getPath('temp'), 'ipflix-updates')
    );
    this.releasesApiUrl = options.releasesApiUrl || GITHUB_RELEASES_API;
    this.allowLocalHttpForTests = Boolean(options.allowLocalHttpForTests);
    this.useElectronUpdater =
      options.useElectronUpdater !== undefined
        ? options.useElectronUpdater
        : Boolean(app?.isPackaged && process.platform === 'win32' && !options.releasesApiUrl);
    this.onProgress = options.onProgress;
    this.onBeforeInstall = options.onBeforeInstall;
    this.onQuitForInstaller = options.onQuitForInstaller;
  }

  private ensureElectronUpdaterConfigured(): void {
    if (this.electronUpdaterConfigured) return;
    this.electronUpdaterConfigured = true;

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = false;
    autoUpdater.disableDifferentialDownload = false;
    autoUpdater.disableWebInstaller = true;

    // Prevent unhandled EventEmitter 'error' crashes in Electron main process
    autoUpdater.on('error', () => {
      // Errors are surfaced cleanly via returned { ok: false, error } payloads
    });
  }

  private resolveWindowsGenericFeedUrl(release: GitHubReleaseRecord | null): string | null {
    if (!release) return null;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const latestYmlAsset = assets.find(
      (a) => a && typeof a.name === 'string' && /^latest\.yml$/i.test(a.name) && this.isAllowedUrl(a.browser_download_url)
    );
    if (latestYmlAsset) {
      return latestYmlAsset.browser_download_url.replace(/\/latest\.yml(?:\?.*)?$/i, '');
    }
    return null;
  }

  private configureWindowsGenericFeed(feedBaseUrl: string): boolean {
    if (!feedBaseUrl || !this.isAllowedUrl(feedBaseUrl)) return false;
    this.ensureElectronUpdaterConfigured();
    try {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: feedBaseUrl,
      });
      return true;
    } catch {
      return false;
    }
  }

  private emitProgress(evt: UpdateDownloadProgressEvent): void {
    try {
      this.onProgress?.(evt);
    } catch {
      // ignore listener errors
    }
  }

  private isAllowedUrl(rawUrl: string): boolean {
    if (this.allowLocalHttpForTests) {
      try {
        const u = new URL(rawUrl);
        if (
          (u.protocol === 'http:' || u.protocol === 'https:') &&
          (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
        ) {
          return true;
        }
      } catch {
        return false;
      }
    }
    return isAllowedGitHubUrl(rawUrl);
  }

  private fetchHttpsText(
    rawUrl: string,
    etag?: string | null,
    redirectsLeft = 5
  ): Promise<HttpTextResponse> {
    if (!this.isAllowedUrl(rawUrl)) {
      return Promise.reject(new Error('Engellenmiş veya geçersiz güncelleme adresi.'));
    }

    return new Promise((resolve, reject) => {
      const parsed = new URL(rawUrl);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      const headers: Record<string, string> = {
        'User-Agent': `IPFlix-Desktop/${this.currentVersion}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (etag) {
        headers['If-None-Match'] = etag;
      }

      const req = transport.get(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          headers,
          timeout: 15000,
          ...(isHttps ? { rejectUnauthorized: true } : {}),
        },
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            let nextUrl: string;
            try {
              nextUrl = new URL(res.headers.location, rawUrl).toString();
            } catch {
              reject(new Error('Geçersiz yönlendirme adresi.'));
              return;
            }
            this.fetchHttpsText(nextUrl, etag, redirectsLeft - 1).then(resolve).catch(reject);
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          const maxBytes = 4 * 1024 * 1024;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              req.destroy();
              reject(new Error('GitHub yanıt boyutu sınırı aşıldı.'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const respEtag =
              typeof res.headers.etag === 'string' ? res.headers.etag : null;
            resolve({
              statusCode: status,
              etag: respEtag,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );

      req.on('timeout', () => req.destroy(new Error('GitHub güncelleme kontrolü zaman aşımına uğradı.')));
      req.on('error', reject);
    });
  }

  private streamDownloadWithSha256(
    rawUrl: string,
    destPartPath: string,
    redirectsLeft = 8
  ): Promise<{ totalBytes: number; sha256: string }> {
    if (!this.isAllowedUrl(rawUrl)) {
      return Promise.reject(new Error('Engellenmiş indirme bağlantısı.'));
    }

    return new Promise((resolve, reject) => {
      const parsed = new URL(rawUrl);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      let settled = false;

      const failOnce = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const succeedOnce = (resVal: { totalBytes: number; sha256: string }) => {
        if (settled) return;
        settled = true;
        resolve(resVal);
      };

      const req = transport.get(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          headers: {
            'User-Agent': `IPFlix-Desktop/${this.currentVersion}`,
            Accept: 'application/octet-stream',
          },
          timeout: 30000,
          ...(isHttps ? { rejectUnauthorized: true } : {}),
        },
        (res) => {
          const status = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirectsLeft > 0) {
            res.resume();
            let nextUrl: string;
            try {
              nextUrl = new URL(res.headers.location, rawUrl).toString();
            } catch {
              failOnce(new Error('Geçersiz indirme yönlendirmesi.'));
              return;
            }
            this.streamDownloadWithSha256(nextUrl, destPartPath, redirectsLeft - 1)
              .then(succeedOnce)
              .catch((err) => failOnce(err instanceof Error ? err : new Error(String(err))));
            return;
          }

          if (status < 200 || status >= 300) {
            res.resume();
            failOnce(new Error(`Kurulum dosyası indirilemedi (HTTP ${status}).`));
            return;
          }

          const totalBytes = Number(res.headers['content-length'] || 0) || 0;
          const hash = crypto.createHash('sha256');
          const outStream = fs.createWriteStream(destPartPath, { mode: 0o600 });
          let receivedBytes = 0;
          let lastEmit = 0;

          res.on('data', (chunk: Buffer) => {
            receivedBytes += chunk.length;
            hash.update(chunk);
            const now = Date.now();
            if (now - lastEmit >= 120 || (totalBytes > 0 && receivedBytes >= totalBytes)) {
              lastEmit = now;
              const percent =
                totalBytes > 0
                  ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100))
                  : 0;
              this.emitProgress({
                stage: 'downloading',
                percent,
                receivedBytes,
                totalBytes,
              });
            }
          });

          res.on('aborted', () => {
            outStream.destroy();
            failOnce(new Error('Güncelleme indirme bağlantısı tamamlanmadan kesildi.'));
          });

          res.on('error', (err) => {
            outStream.destroy();
            failOnce(err instanceof Error ? err : new Error(String(err)));
          });

          outStream.on('error', (err) => {
            req.destroy();
            failOnce(err instanceof Error ? err : new Error(String(err)));
          });

          outStream.on('finish', () => {
            if (!res.complete || (totalBytes > 0 && receivedBytes !== totalBytes)) {
              failOnce(new Error('Kurulum dosyası eksik indirildi; lütfen tekrar deneyin.'));
              return;
            }
            succeedOnce({
              totalBytes: receivedBytes,
              sha256: hash.digest('hex').toLowerCase(),
            });
          });

          res.pipe(outStream);
        }
      );

      req.on('timeout', () => {
        const err = new Error('Güncelleme indirme bağlantısı zaman aşımına uğradı.');
        req.destroy(err);
        failOnce(err);
      });
      req.on('error', (err) => failOnce(err instanceof Error ? err : new Error(String(err))));
    });
  }

  private async fetchReleaseChecksumsAndManifest(releases: GitHubReleaseRecord[]): Promise<{
    manifest: ParsedReleaseManifest | null;
    checksumText: string | null;
  }> {
    let manifest: ParsedReleaseManifest | null = null;
    let checksumText: string | null = null;
    const { release: targetRelease, pickedAsset } = selectReleaseForChannel(
      releases,
      'windows_electron'
    );

    if (targetRelease && Array.isArray(targetRelease.assets)) {
      const { manifestUrl, checksumUrls } = findChecksumAssetUrls(
        targetRelease.assets,
        pickedAsset?.name || null
      );
      if (manifestUrl) {
        try {
          const mRes = await this.fetchHttpsText(manifestUrl);
          if (mRes.statusCode >= 200 && mRes.statusCode < 300) {
            manifest = JSON.parse(mRes.text) as ParsedReleaseManifest;
          }
        } catch {
          // Optional manifest fetch failure does not break update check
        }
      }
      for (const cUrl of checksumUrls) {
        try {
          const cRes = await this.fetchHttpsText(cUrl);
          if (cRes.statusCode >= 200 && cRes.statusCode < 300 && cRes.text.trim()) {
            checksumText = (checksumText ? `${checksumText}\n` : '') + cRes.text.trim();
          }
        } catch {
          // Try next checksum asset
        }
      }
    }

    return { manifest, checksumText };
  }

  private async fetchGitHubReleaseMetadata(): Promise<{
    releases: GitHubReleaseRecord[];
    manifest: ParsedReleaseManifest | null;
    checksumText: string | null;
    etag: string | null;
  } | null> {
    try {
      const apiResp = await this.fetchHttpsText(this.releasesApiUrl, null);
      if (apiResp.statusCode < 200 || apiResp.statusCode >= 300) {
        return null;
      }
      const rawParsed = JSON.parse(apiResp.text) as GitHubReleaseRecord | GitHubReleaseRecord[];
      const releases = Array.isArray(rawParsed) ? rawParsed : rawParsed ? [rawParsed] : [];
      const { manifest, checksumText } = await this.fetchReleaseChecksumsAndManifest(releases);
      return { releases, manifest, checksumText, etag: apiResp.etag };
    } catch {
      return null;
    }
  }

  private async discoverLatestWindowsTagViaAtom(): Promise<{
    tag: string;
    feedBaseUrl: string;
    latestYmlText: string;
  } | null> {
    const atomUrl = GITHUB_RELEASES_ATOM;
    if (!this.isAllowedUrl(atomUrl)) return null;

    try {
      const atomResp = await this.fetchHttpsText(atomUrl, null);
      if (atomResp.statusCode < 200 || atomResp.statusCode >= 300 || !atomResp.text) {
        return null;
      }

      const tagsSet = new Set<string>();
      const tagRegex = /\/releases\/tag\/([^"<\s/?#]+)/gi;
      let m: RegExpExecArray | null;
      while ((m = tagRegex.exec(atomResp.text)) !== null) {
        try {
          const decoded = decodeURIComponent(m[1]).trim();
          if (/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i.test(decoded)) {
            tagsSet.add(decoded);
          }
        } catch {
          // ignore malformed tag URI
        }
      }

      const sortedTags = Array.from(tagsSet)
        .sort((a, b) => compareSemver(b, a))
        .slice(0, 15);

      for (const tag of sortedTags) {
        const feedBaseUrl = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/${encodeURIComponent(tag)}`;
        const latestYmlUrl = `${feedBaseUrl}/latest.yml`;
        if (!this.isAllowedUrl(latestYmlUrl)) continue;
        try {
          const ymlRes = await this.fetchHttpsText(latestYmlUrl, null);
          if (ymlRes.statusCode >= 200 && ymlRes.statusCode < 300 && /\.exe/i.test(ymlRes.text)) {
            return { tag, feedBaseUrl, latestYmlText: ymlRes.text };
          }
        } catch {
          // Skip Android-only tags (404 on latest.yml)
        }
      }
    } catch {
      // Ignore Atom discovery failure
    }
    return null;
  }

  private async checkViaElectronUpdater(now: number): Promise<UpdateCheckResult | null> {
    this.ensureElectronUpdaterConfigured();
    this.electronUpdaterPendingInfo = null;
    this.electronUpdaterDownloadedPath = null;

    // Never query /releases/latest directly via GitHubProvider (Android-only releases break latest.yml).
    // Instead discover the newest Windows tag from releases.atom that actually ships latest.yml.
    const winTagInfo = await this.discoverLatestWindowsTagViaAtom();
    if (!winTagInfo || !this.configureWindowsGenericFeed(winTagInfo.feedBaseUrl)) {
      return null;
    }

    const checkResult = await autoUpdater.checkForUpdates();
    const info = checkResult?.updateInfo;
    if (!info || !info.version) {
      return null;
    }

    const remoteVersion = normalizeSemver(info.version);
    const currentVersionCode = deriveVersionCode(this.currentVersion, APP_VERSION_CODE);
    const isNewer = compareSemver(remoteVersion, this.currentVersion) > 0;

    const primaryFile = info.files?.[0];
    const rawFilePath = primaryFile?.url || info.path || 'IPFlix-Windows-Setup.exe';
    const assetName = path.basename(rawFilePath.split('?')[0]) || 'IPFlix-Windows-Setup.exe';
    if (!/\.exe$/i.test(assetName)) {
      return null;
    }

    const tag = winTagInfo.tag || `v${remoteVersion}`;
    const releaseHtmlUrl = `${GITHUB_RELEASES_PAGE}/tag/${encodeURIComponent(tag)}`;
    const downloadUrl = `${winTagInfo.feedBaseUrl}/${encodeURIComponent(assetName)}`;
    const parsedNotes = extractReleaseNotesText(info.releaseNotes);
    const bodyMeta = parseManifestFromReleaseBody(parsedNotes);

    let sha256: string | null = bodyMeta.sha256 || null;
    let sha256Source: 'none' | 'asset' | 'manifest' | 'body' = sha256 ? 'body' : 'none';
    try {
      const shaRes = await this.fetchHttpsText(`${downloadUrl}.sha256`, null);
      if (shaRes.statusCode >= 200 && shaRes.statusCode < 300) {
        const parsedSha = parseChecksumTextForAsset(shaRes.text, assetName);
        if (parsedSha) {
          sha256 = parsedSha;
          sha256Source = 'asset';
        }
      }
    } catch {
      // Optional checksum file lookup
    }

    const minimumSupportedVersion = normalizeSemver(bodyMeta.minimumSupportedVersion || '0.0.0');
    const belowMin =
      minimumSupportedVersion !== '0.0.0' &&
      compareSemver(this.currentVersion, minimumSupportedVersion) < 0;

    if (!isNewer) {
      return {
        status: 'up_to_date',
        channel: 'windows_electron',
        currentVersion: this.currentVersion,
        currentVersionCode,
        checkedAt: now,
        cached: false,
        updateAvailable: false,
        isExternalApkAllowed: true,
        latest: {
          version: remoteVersion,
          versionCode: deriveVersionCode(remoteVersion),
          tagName: tag,
          releaseName: info.releaseName || `IPFLIX ${tag}`,
          releaseDate: info.releaseDate || new Date(now).toISOString(),
          changelog: cleanChangelogText(parsedNotes),
          downloadUrl,
          assetName,
          assetSizeBytes: primaryFile?.size || null,
          sha256,
          sha256Source,
          minimumSupportedVersion,
          mandatoryUpdate: Boolean(bodyMeta.mandatoryUpdate) || belowMin,
          releaseHtmlUrl,
        },
      };
    }

    this.electronUpdaterPendingInfo = info;
    return {
      status: 'update_available',
      channel: 'windows_electron',
      currentVersion: this.currentVersion,
      currentVersionCode,
      checkedAt: now,
      cached: false,
      updateAvailable: true,
      isExternalApkAllowed: true,
      latest: {
        version: remoteVersion,
        versionCode: deriveVersionCode(remoteVersion),
        tagName: tag,
        releaseName: info.releaseName || `IPFLIX ${tag}`,
        releaseDate: info.releaseDate || new Date(now).toISOString(),
        changelog: cleanChangelogText(parsedNotes),
        downloadUrl,
        assetName,
        assetSizeBytes: primaryFile?.size || null,
        sha256,
        sha256Source,
        minimumSupportedVersion,
        mandatoryUpdate: Boolean(bodyMeta.mandatoryUpdate) || belowMin,
        releaseHtmlUrl,
      },
    };
  }

  private async armElectronUpdaterForRelease(
    targetRelease: GitHubReleaseRecord | null,
    targetVersion?: string | null
  ): Promise<void> {
    if (!this.useElectronUpdater || !targetRelease || !targetVersion) {
      this.electronUpdaterPendingInfo = null;
      return;
    }
    const feedBaseUrl = this.resolveWindowsGenericFeedUrl(targetRelease);
    if (!feedBaseUrl || !this.configureWindowsGenericFeed(feedBaseUrl)) {
      this.electronUpdaterPendingInfo = null;
      return;
    }
    try {
      const res = await autoUpdater.checkForUpdates();
      const info = res?.updateInfo;
      if (
        info?.version &&
        normalizeSemver(info.version) === normalizeSemver(targetVersion) &&
        compareSemver(info.version, this.currentVersion) > 0
      ) {
        this.electronUpdaterPendingInfo = info;
      } else {
        this.electronUpdaterPendingInfo = null;
      }
    } catch {
      this.electronUpdaterPendingInfo = null;
    }
  }

  async checkForUpdates(force = false): Promise<UpdateCheckResult> {
    const sqlite = this.storageManager.getSqliteStore();
    const cachedRow = sqlite.isAvailable() ? sqlite.getUpdateCache(REPO_KEY) : null;
    const now = Date.now();
    const currentVersionCode = deriveVersionCode(this.currentVersion, APP_VERSION_CODE);

    if (!force && cachedRow && now - cachedRow.checkedAt < CACHE_TTL_MS) {
      try {
        const cachedPayload = JSON.parse(cachedRow.payloadJson) as {
          releases: GitHubReleaseRecord[];
          manifest: ParsedReleaseManifest | null;
          checksumText: string | null;
        };
        const cachedResult = buildUpdateCheckResultFromRelease({
          releases: cachedPayload.releases,
          channel: 'windows_electron',
          currentVersion: this.currentVersion,
          currentVersionCode,
          manifestOverride: cachedPayload.manifest,
          checksumTextOverride: cachedPayload.checksumText,
          cached: true,
          checkedAt: cachedRow.checkedAt,
        });
        if (cachedResult.updateAvailable && this.useElectronUpdater && !this.electronUpdaterPendingInfo) {
          const { release: winRelease } = selectReleaseForChannel(
            cachedPayload.releases,
            'windows_electron'
          );
          void this.armElectronUpdaterForRelease(winRelease, cachedResult.latest?.version);
        }
        return cachedResult;
      } catch {
        // Re-fetch cleanly if cached JSON was corrupt
      }
    }

    try {
      const apiResp = await this.fetchHttpsText(
        this.releasesApiUrl,
        force ? null : cachedRow?.etag
      );

      if (apiResp.statusCode === 304 && cachedRow) {
        sqlite.saveUpdateCache(REPO_KEY, cachedRow.etag, cachedRow.payloadJson, now);
        const cachedPayload = JSON.parse(cachedRow.payloadJson) as {
          releases: GitHubReleaseRecord[];
          manifest: ParsedReleaseManifest | null;
          checksumText: string | null;
        };
        const res304 = buildUpdateCheckResultFromRelease({
          releases: cachedPayload.releases,
          channel: 'windows_electron',
          currentVersion: this.currentVersion,
          currentVersionCode,
          manifestOverride: cachedPayload.manifest,
          checksumTextOverride: cachedPayload.checksumText,
          cached: true,
          checkedAt: now,
        });
        if (res304.updateAvailable && this.useElectronUpdater && !this.electronUpdaterPendingInfo) {
          const { release: winRelease } = selectReleaseForChannel(
            cachedPayload.releases,
            'windows_electron'
          );
          void this.armElectronUpdaterForRelease(winRelease, res304.latest?.version);
        }
        return res304;
      }

      if (apiResp.statusCode === 404) {
        return buildUpdateCheckResultFromRelease({
          releases: [],
          channel: 'windows_electron',
          currentVersion: this.currentVersion,
          currentVersionCode,
          checkedAt: now,
        });
      }

      if (apiResp.statusCode === 403 || apiResp.statusCode === 429) {
        if (cachedRow) {
          const cachedPayload = JSON.parse(cachedRow.payloadJson) as {
            releases: GitHubReleaseRecord[];
            manifest: ParsedReleaseManifest | null;
            checksumText: string | null;
          };
          return buildUpdateCheckResultFromRelease({
            releases: cachedPayload.releases,
            channel: 'windows_electron',
            currentVersion: this.currentVersion,
            currentVersionCode,
            manifestOverride: cachedPayload.manifest,
            checksumTextOverride: cachedPayload.checksumText,
            cached: true,
            checkedAt: cachedRow.checkedAt,
          });
        }
        if (this.useElectronUpdater) {
          try {
            const nativeRes = await this.checkViaElectronUpdater(now);
            if (nativeRes) return nativeRes;
          } catch {
            // Fall through to rate-limit error if Atom/latest.yml fallback also unavailable
          }
        }
        return {
          status: 'error',
          channel: 'windows_electron',
          currentVersion: this.currentVersion,
          currentVersionCode,
          checkedAt: now,
          cached: false,
          updateAvailable: false,
          isExternalApkAllowed: true,
          error: 'GitHub API istek limiti doldu. Lütfen biraz sonra tekrar deneyin.',
        };
      }

      if (apiResp.statusCode < 200 || apiResp.statusCode >= 300) {
        if (this.useElectronUpdater) {
          try {
            const nativeRes = await this.checkViaElectronUpdater(now);
            if (nativeRes) return nativeRes;
          } catch {
            // Ignore and return API status error
          }
        }
        return {
          status: 'error',
          channel: 'windows_electron',
          currentVersion: this.currentVersion,
          currentVersionCode,
          checkedAt: now,
          cached: false,
          updateAvailable: false,
          isExternalApkAllowed: true,
          error: `GitHub Releases yanıt hatası (HTTP ${apiResp.statusCode}).`,
        };
      }

      const rawParsed = JSON.parse(apiResp.text) as GitHubReleaseRecord | GitHubReleaseRecord[];
      const releases = Array.isArray(rawParsed) ? rawParsed : rawParsed ? [rawParsed] : [];
      const { manifest, checksumText } = await this.fetchReleaseChecksumsAndManifest(releases);

      if (sqlite.isAvailable()) {
        sqlite.saveUpdateCache(
          REPO_KEY,
          apiResp.etag,
          JSON.stringify({ releases, manifest, checksumText }),
          now
        );
      }

      const result = buildUpdateCheckResultFromRelease({
        releases,
        channel: 'windows_electron',
        currentVersion: this.currentVersion,
        currentVersionCode,
        manifestOverride: manifest,
        checksumTextOverride: checksumText,
        cached: false,
        checkedAt: now,
      });

      if (result.updateAvailable && this.useElectronUpdater) {
        const { release: winRelease } = selectReleaseForChannel(releases, 'windows_electron');
        void this.armElectronUpdaterForRelease(winRelease, result.latest?.version);
      } else {
        this.electronUpdaterPendingInfo = null;
      }

      return result;
    } catch (err) {
      if (this.useElectronUpdater) {
        try {
          const nativeRes = await this.checkViaElectronUpdater(now);
          if (nativeRes) return nativeRes;
        } catch {
          // Ignore fallback failure and surface original error
        }
      }
      return {
        status: 'error',
        channel: 'windows_electron',
        currentVersion: this.currentVersion,
        currentVersionCode,
        checkedAt: now,
        cached: false,
        updateAvailable: false,
        isExternalApkAllowed: true,
        error: err instanceof Error ? err.message : 'Güncelleme kontrolü başarısız oldu.',
      };
    }
  }

  private async downloadViaElectronUpdater(
    expectedSha256?: string,
    suppressErrorEmit = false
  ): Promise<{ ok: boolean; filePath?: string; sha256?: string; error?: string }> {
    this.ensureElectronUpdaterConfigured();

    if (!this.electronUpdaterPendingInfo) {
      return {
        ok: false,
        error: 'Güncelleme paketi bilgisi doğrulanamadı; doğrudan indirme kullanılacak.',
      };
    }

    let lastBytes = 0;
    const onDownloadProgress = (info: ProgressInfo) => {
      lastBytes = info.total || lastBytes;
      this.emitProgress({
        stage: 'downloading',
        percent: Math.min(99, Math.max(1, Math.round(info.percent || 0))),
        receivedBytes: info.transferred || 0,
        totalBytes: info.total || 0,
      });
    };

    let downloadedFilePath = '';
    const onUpdateDownloaded = (evt: { downloadedFile?: string }) => {
      if (evt?.downloadedFile) {
        downloadedFilePath = evt.downloadedFile;
      }
    };

    autoUpdater.on('download-progress', onDownloadProgress);
    autoUpdater.on('update-downloaded', onUpdateDownloaded);

    try {
      this.emitProgress({ stage: 'downloading', percent: 1, receivedBytes: 0, totalBytes: 0 });
      const downloadedPaths = await autoUpdater.downloadUpdate();
      const targetFile =
        downloadedFilePath ||
        (Array.isArray(downloadedPaths) ? downloadedPaths[0] : '') ||
        '';

      if (!targetFile || !fs.existsSync(targetFile)) {
        throw new Error('İndirilen güncelleme dosyası doğrulanamadı.');
      }

      const stat = fs.statSync(targetFile);
      this.emitProgress({
        stage: 'verifying_sha256',
        percent: 100,
        receivedBytes: stat.size,
        totalBytes: stat.size,
      });

      const actualSha256 = await computeFileSha256(targetFile);
      if (isValidSha256Hex(expectedSha256) && actualSha256 !== expectedSha256.trim().toLowerCase()) {
        try {
          fs.unlinkSync(targetFile);
        } catch {
          // ignore cleanup failure
        }
        const errMsg =
          'SHA-256 güvenlik doğrulaması başarısız! Güncelleme dosyası bozulmuş olabilir; mevcut sürüm korundu.';
        if (!suppressErrorEmit) {
          this.emitProgress({
            stage: 'error',
            percent: 0,
            receivedBytes: 0,
            totalBytes: 0,
            error: errMsg,
          });
        }
        return { ok: false, error: errMsg };
      }

      this.electronUpdaterDownloadedPath = targetFile;
      this.verifiedInstallers.set(targetFile, actualSha256);

      const tokenPath = `${ELECTRON_UPDATER_PREFIX}${targetFile}`;
      this.emitProgress({
        stage: 'verified',
        percent: 100,
        receivedBytes: stat.size,
        totalBytes: stat.size,
        filePath: tokenPath,
        sha256: actualSha256,
      });

      return { ok: true, filePath: tokenPath, sha256: actualSha256 };
    } catch (err) {
      this.electronUpdaterDownloadedPath = null;
      const msg =
        err instanceof Error
          ? err.message
          : 'Güncelleme indirilirken veya doğrulanırken hata oluştu; mevcut sürüm korundu.';
      if (!suppressErrorEmit) {
        this.emitProgress({
          stage: 'error',
          percent: 0,
          receivedBytes: 0,
          totalBytes: 0,
          error: msg,
        });
      }
      return { ok: false, error: msg };
    } finally {
      autoUpdater.removeListener('download-progress', onDownloadProgress);
      autoUpdater.removeListener('update-downloaded', onUpdateDownloaded);
    }
  }

  async downloadAndVerifyInstaller(params: {
    downloadUrl: string;
    expectedSha256: string;
    assetName: string;
  }): Promise<{ ok: boolean; filePath?: string; sha256?: string; error?: string }> {
    if (this.downloadInFlight) {
      return { ok: false, error: 'Halihazırda devam eden bir güncelleme indirmesi var.' };
    }

    if (!this.isAllowedUrl(params.downloadUrl)) {
      return { ok: false, error: 'İndirme bağlantısı güvenilir GitHub sunucularına ait değil.' };
    }

    const safeFileName = sanitizeSafeInstallerFileName(params.assetName);
    if (!safeFileName) {
      return { ok: false, error: 'Geçersiz Windows kurulum dosyası adı (.exe bekleniyor).' };
    }

    const resolvedBase = path.resolve(this.updatesDir);
    const destPath = path.resolve(resolvedBase, safeFileName);
    const partPath = path.resolve(resolvedBase, `${safeFileName}.part.${Date.now()}`);

    if (!destPath.startsWith(resolvedBase + path.sep) || !partPath.startsWith(resolvedBase + path.sep)) {
      return { ok: false, error: 'Güvenlik sınırı: Geçersiz hedef dosya yolu.' };
    }

    this.downloadInFlight = true;
    try {
      let expectedSha256 = (params.expectedSha256 || '').trim().toLowerCase();
      if (!isValidSha256Hex(expectedSha256)) {
        const companionShaUrl = `${params.downloadUrl}.sha256`;
        if (this.isAllowedUrl(companionShaUrl)) {
          try {
            const shaResp = await this.fetchHttpsText(companionShaUrl);
            if (shaResp.statusCode >= 200 && shaResp.statusCode < 300) {
              const parsedSha = parseChecksumTextForAsset(shaResp.text, safeFileName);
              if (parsedSha) {
                expectedSha256 = parsedSha;
              }
            }
          } catch {
            // Handled cleanly by strict SHA-256 check below
          }
        }
      }

      // Fast-path: use electron-updater ONLY when it already matched the exact same Windows release version,
      // and automatically fall back to direct verified HTTPS download if differential/latest.yml fails.
      if (this.useElectronUpdater && this.electronUpdaterPendingInfo) {
        const targetTagVersion = extractReleaseTagVersionFromUrl(params.downloadUrl);
        const pendingVersion = normalizeSemver(this.electronUpdaterPendingInfo.version);
        if (!targetTagVersion || targetTagVersion === pendingVersion) {
          const nativeRes = await this.downloadViaElectronUpdater(expectedSha256, true);
          if (nativeRes.ok) {
            return nativeRes;
          }
          this.electronUpdaterPendingInfo = null;
          this.electronUpdaterDownloadedPath = null;
        }
      }

      if (!isValidSha256Hex(expectedSha256)) {
        return {
          ok: false,
          error:
            'Güvenlik gereği SHA-256 doğrulama özeti olmayan kurulum paketleri otomatik indirilip çalıştırılmaz.',
        };
      }

      fs.mkdirSync(resolvedBase, { recursive: true });
      this.emitProgress({ stage: 'downloading', percent: 0, receivedBytes: 0, totalBytes: 0 });

      const downloaded = await this.streamDownloadWithSha256(params.downloadUrl, partPath);

      this.emitProgress({
        stage: 'verifying_sha256',
        percent: 100,
        receivedBytes: downloaded.totalBytes,
        totalBytes: downloaded.totalBytes,
      });

      if (downloaded.sha256 !== expectedSha256) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore cleanup error
        }
        const errMsg =
          'SHA-256 güvenlik doğrulaması başarısız! İndirilen kurulum dosyası bozulmuş veya değiştirilmiş olabilir; mevcut sürüm korundu.';
        this.emitProgress({
          stage: 'error',
          percent: 0,
          receivedBytes: 0,
          totalBytes: 0,
          error: errMsg,
        });
        return { ok: false, error: errMsg };
      }

      await renameFileWithRetry(partPath, destPath);
      this.verifiedInstallers.set(destPath, downloaded.sha256);

      this.emitProgress({
        stage: 'verified',
        percent: 100,
        receivedBytes: downloaded.totalBytes,
        totalBytes: downloaded.totalBytes,
        filePath: destPath,
        sha256: downloaded.sha256,
      });

      return { ok: true, filePath: destPath, sha256: downloaded.sha256 };
    } catch (err) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore cleanup error
      }
      const msg = err instanceof Error ? err.message : 'Güncelleme indirilemedi.';
      this.emitProgress({ stage: 'error', percent: 0, receivedBytes: 0, totalBytes: 0, error: msg });
      return { ok: false, error: msg };
    } finally {
      this.downloadInFlight = false;
    }
  }

  async installVerifiedInstaller(filePath: string): Promise<{ ok: boolean; error?: string }> {
    const rawTarget = String(filePath || '');
    const isElectronUpdaterToken = rawTarget.startsWith(ELECTRON_UPDATER_PREFIX);

    if (isElectronUpdaterToken) {
      const actualPath = rawTarget.slice(ELECTRON_UPDATER_PREFIX.length);
      if (
        !this.useElectronUpdater ||
        !this.electronUpdaterDownloadedPath ||
        path.resolve(actualPath) !== path.resolve(this.electronUpdaterDownloadedPath) ||
        !fs.existsSync(actualPath)
      ) {
        return { ok: false, error: 'Doğrulanmış electron-updater paketi bulunamadı.' };
      }

      const expectedSha256 = this.verifiedInstallers.get(actualPath);
      if (!expectedSha256) {
        return { ok: false, error: 'Kurulum paketi bütünlük doğrulamasından geçmemiş.' };
      }

      const actualSha256 = await computeFileSha256(actualPath);
      if (actualSha256 !== expectedSha256) {
        this.verifiedInstallers.delete(actualPath);
        this.electronUpdaterDownloadedPath = null;
        return { ok: false, error: 'Kurulum dosyası çalıştırılmadan önce bütünlüğünü kaybetti.' };
      }

      this.emitProgress({
        stage: 'installing',
        percent: 100,
        receivedBytes: 0,
        totalBytes: 0,
        filePath: rawTarget,
        sha256: actualSha256,
      });

      await this.storageManager.flush();
      await this.onBeforeInstall?.();

      setImmediate(() => {
        try {
          autoUpdater.quitAndInstall(true, true);
        } catch {
          this.onQuitForInstaller?.();
        }
      });

      return { ok: true };
    }

    const resolvedBase = path.resolve(this.updatesDir);
    const resolvedTarget = path.resolve(rawTarget);

    if (
      !resolvedTarget.startsWith(resolvedBase + path.sep) ||
      !/\.exe$/i.test(resolvedTarget) ||
      !fs.existsSync(resolvedTarget)
    ) {
      return { ok: false, error: 'Doğrulanmış kurulum dosyası bulunamadı.' };
    }

    const expectedSha256 = this.verifiedInstallers.get(resolvedTarget);
    if (!expectedSha256) {
      return { ok: false, error: 'Bu dosya SHA-256 doğrulamasından geçmemiş.' };
    }

    // Re-hash directly from disk immediately prior to spawning
    const actualSha256 = await computeFileSha256(resolvedTarget);
    if (actualSha256 !== expectedSha256) {
      try {
        fs.unlinkSync(resolvedTarget);
      } catch {
        // ignore
      }
      this.verifiedInstallers.delete(resolvedTarget);
      return { ok: false, error: 'Kurulum dosyası çalıştırılmadan önce bütünlüğünü kaybetti.' };
    }

    this.emitProgress({
      stage: 'installing',
      percent: 100,
      receivedBytes: 0,
      totalBytes: 0,
      filePath: resolvedTarget,
      sha256: actualSha256,
    });

    // Flush SQLite WAL + DPAPI vault and stop backend before launching installer over current app
    await this.storageManager.flush();
    await this.onBeforeInstall?.();

    if (process.platform === 'win32') {
      const child = spawn(resolvedTarget, ['--updated', '/S', '--force-run'], {
        detached: true,
        shell: false,
        stdio: 'ignore',
      });
      child.on('error', () => {
        // Prevent uncaught EventEmitter error if Windows blocks process creation
      });
      child.unref();
      setTimeout(() => {
        this.onQuitForInstaller?.();
      }, 350);
    }

    return { ok: true };
  }
}
