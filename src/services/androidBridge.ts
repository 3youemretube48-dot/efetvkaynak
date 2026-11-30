export type AndroidBridgeChannel =
  | 'android_apk'
  | 'google_play'
  | 'android_tv_apk'
  | 'android_tv_play';

export interface PlayStoreUpdateCheckResponse {
  available: boolean;
  updateAvailability?: number;
  availableVersionCode?: number;
  isImmediateAllowed?: boolean;
  isFlexibleAllowed?: boolean;
  installStatus?: number;
  downloadedReadyToInstall?: boolean;
  clientVersionStalenessDays?: number;
}

export interface AndroidApkInstallResult {
  ok: boolean;
  requiresInstallPermission?: boolean;
  sha256?: string;
  error?: string;
}

/**
 * Native JavaScript <-> Kotlin WebView/Capacitor bridge (`window.ipflixAndroid`).
 * Implemented natively inside `android/app/src/main/java/com/ipflix/app/updates/IPFlixNativeBridge.kt`
 * when compiled as an Android APK, Android TV APK, or Google Play Store AAB.
 */
export interface IpflixAndroidBridge {
  getDistributionChannel?: () => AndroidBridgeChannel;
  getVersionName?: () => string;
  getVersionCode?: () => number;
  /** Returns true when running on Android TV / Leanback hardware */
  isTelevision?: () => boolean;
  /** Optional local loopback proxy URL when running standalone inside Android WebView APK */
  getLocalApiBaseUrl?: () => string;
  /** Returns JSON array of audio codecs natively supported by this Android device */
  getSupportedAudioCodecs?: () => string;
  /** Toggle Android Phone edge-to-edge immersive system bars for fullscreen video player */
  setImmersiveFullscreen?: (enabled: boolean) => void;
  /** Request screen orientation on Android Phone ('auto' | 'unspecified' | 'landscape' | 'portrait') */
  setScreenOrientation?: (mode: string) => void;

  // Android APK / Android TV APK (GitHub Releases sideload channel ONLY)
  canRequestPackageInstalls?: () => Promise<boolean> | boolean;
  openInstallPermissionSettings?: () => Promise<void> | void;
  downloadAndInstallApk?: (
    downloadUrl: string,
    expectedSha256: string,
    fileName: string
  ) => Promise<AndroidApkInstallResult | string> | AndroidApkInstallResult | string;

  // Google Play Store / Android TV Play Store (AppUpdateManager channel ONLY)
  checkPlayStoreUpdate?: () =>
    | Promise<PlayStoreUpdateCheckResponse | string>
    | PlayStoreUpdateCheckResponse
    | string;
  startPlayStoreUpdate?: (
    mode: 'flexible' | 'immediate'
  ) => Promise<{ ok: boolean; error?: string } | string> | { ok: boolean; error?: string } | string;
  completePlayStoreFlexibleUpdate?: () =>
    | Promise<{ ok: boolean; error?: string } | string>
    | { ok: boolean; error?: string }
    | string;

  // Free, unlimited internal-storage offline downloads (Phone & Android TV)
  enqueueOfflineDownload?: (payloadJson: string) => string;
  pauseOfflineDownload?: (id: string) => string;
  resumeOfflineDownload?: (id: string) => string;
  cancelOfflineDownload?: (id: string) => string;
  deleteOfflineDownload?: (id: string) => string;
  getOfflineDownloadsState?: () => string;
  getOfflineStorageInfo?: () => string;
}

export function getAndroidBridge(): IpflixAndroidBridge | null {
  if (typeof window === 'undefined') return null;
  return window.ipflixAndroid || null;
}

/**
 * Resolves `/api/...` paths transparently across all runtimes:
 * - Web / LAN browser / Windows Electron: keeps relative `/api/...` (or current origin) unchanged.
 * - Standalone Android / Android TV APK: routes `/api/...` to the app's loopback 127.0.0.1 proxy
 *   while preserving the immutable `https://appassets.androidplatform.net` WebView origin so IndexedDB survives restarts/updates.
 */
export function resolveApiUrl(path: string): string {
  if (!path || /^https?:\/\//i.test(path)) return path;
  const bridge = getAndroidBridge();
  const base = bridge?.getLocalApiBaseUrl?.();
  if (base && path.startsWith('/api/')) {
    return `${base.replace(/\/+$/, '')}${path}`;
  }
  return path;
}

export function parseBridgeJson<T>(raw: T | string): T {
  if (typeof raw === 'string') {
    return JSON.parse(raw) as T;
  }
  return raw;
}

export async function canAndroidInstallPackages(): Promise<boolean> {
  const bridge = getAndroidBridge();
  if (!bridge?.canRequestPackageInstalls) return false;
  try {
    return Boolean(await bridge.canRequestPackageInstalls());
  } catch {
    return false;
  }
}

export async function openAndroidInstallPermissionSettings(): Promise<boolean> {
  const bridge = getAndroidBridge();
  if (!bridge?.openInstallPermissionSettings) return false;
  try {
    await bridge.openInstallPermissionSettings();
    return true;
  } catch {
    return false;
  }
}

export function isAndroidTelevisionDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = getAndroidBridge();
  try {
    const nativeIsTv = bridge?.isTelevision?.();
    if (typeof nativeIsTv === 'boolean') {
      return nativeIsTv;
    }
  } catch {
    // ignore bridge errors
  }

  const channel = bridge?.getDistributionChannel?.();
  if (channel === 'android_tv_apk' || channel === 'android_tv_play') {
    return true;
  }
  if (channel === 'android_apk') {
    return false;
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  return (
    /Android/i.test(ua) &&
    /Android TV|GoogleTV|SMART-TV|BRAVIA|AFT|Shield Android TV|MiBox|MIBOX/i.test(ua)
  );
}

export function isNativeAndroidPhone(
  bridge: IpflixAndroidBridge | null = getAndroidBridge()
): boolean {
  if (!bridge) return false;
  const nativeChannel = bridge.getDistributionChannel?.();
  if (nativeChannel !== 'android_apk' && nativeChannel !== 'google_play') {
    return false;
  }
  return !isAndroidTelevisionDevice();
}

export function resolveTvRemoteModeForDevice(
  storedTvRemoteMode: boolean | undefined,
  tvRemoteModeOverridden: boolean | undefined,
  isTvDevice: boolean = isAndroidTelevisionDevice()
): boolean {
  if (tvRemoteModeOverridden) {
    return Boolean(storedTvRemoteMode);
  }
  if (isTvDevice) {
    return true;
  }
  return Boolean(storedTvRemoteMode);
}

export function setAndroidImmersiveFullscreen(enabled: boolean): void {
  const bridge = getAndroidBridge();
  try {
    bridge?.setImmersiveFullscreen?.(enabled);
  } catch {
    // ignore if unavailable
  }
}

export type MobileScreenOrientationMode = 'landscape' | 'portrait';

export function getNextMobileScreenOrientation(
  current: MobileScreenOrientationMode | null | undefined
): MobileScreenOrientationMode {
  return current === 'landscape' ? 'portrait' : 'landscape';
}

export function setAndroidScreenOrientation(
  mode: 'auto' | 'unspecified' | 'landscape' | 'portrait'
): void {
  const bridge = getAndroidBridge();
  try {
    bridge?.setScreenOrientation?.(mode);
  } catch {
    // ignore if unavailable
  }
}
