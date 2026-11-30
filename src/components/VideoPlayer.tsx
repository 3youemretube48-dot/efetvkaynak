import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Hls from 'hls.js';
import mpegts from 'mpegts.js';
import * as dashjs from 'dashjs';
import {
  AlertTriangle,
  ArrowLeft,
  AudioLines,
  Captions,
  Check,
  ChevronLeft,
  ChevronRight,
  FastForward,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  Rewind,
  RotateCw,
  Settings2,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  AspectRatioMode,
  PlayerMediaItem,
  StreamEnginePreference,
} from '../types/iptv';
import {
  buildEmbeddedSubtitleUrl,
  buildProxiedStreamUrl,
  buildRemuxUrl,
  convertSrtToVtt,
  formatDuration,
  probeStream,
  type ProbedAudioTrack,
  type ProbedSubtitleTrack,
  type StreamProbeResult,
} from '../services/iptvApi';
import { useI18n } from '../i18n/I18nContext';
import { flushPendingSavesSync } from '../services/storage';
import { cleanDisplaySubtitle, cleanMediaTitle } from '../utils/titleCleaner';
import {
  clampResumeTarget,
  decideResumeFailureRecovery,
  RESUME_SEEK_TIMEOUT_MS,
  shouldDeferProgressPersist,
  shouldResumeFromPosition,
  WAITING_STALL_TIMEOUT_MS,
} from '../services/resumePlayback';
import {
  type KnownDurationSource,
  resolveEffectiveDurationState,
  shouldAcceptProbeDuration,
  shouldShowNextEpisodeButton,
  shouldTriggerNextEpisodeAutoCountdown,
} from '../services/episodeNavigation';
import {
  getAndroidBridge,
  getNextMobileScreenOrientation,
  isAndroidTelevisionDevice,
  isNativeAndroidPhone,
  type MobileScreenOrientationMode,
  setAndroidImmersiveFullscreen,
  setAndroidScreenOrientation,
} from '../services/androidBridge';
import { VideoWatermark } from './VideoWatermark';

// Silence internal mpegts.js debug/error console noise during automatic stream probing & fallbacks
if (mpegts.LoggingControl) {
  mpegts.LoggingControl.enableAll = false;
  mpegts.LoggingControl.enableError = false;
  mpegts.LoggingControl.enableWarn = false;
  mpegts.LoggingControl.enableInfo = false;
  mpegts.LoggingControl.enableDebug = false;
  mpegts.LoggingControl.enableVerbose = false;
}

interface VideoPlayerProps {
  media: PlayerMediaItem;
  settings: AppSettings;
  ffmpegAvailable: boolean;
  onFfmpegDetected?: () => void;
  embedded?: boolean;
  onClose?: () => void;
  onProgressUpdate?: (position: number, duration: number, completed?: boolean) => void;
  onUpdatePlayerPrefs?: (prefs: {
    playerVolume?: number;
    playerMuted?: boolean;
    playerPlaybackRate?: number;
  }) => void;
  onNextItem?: () => void;
  onPrevItem?: () => void;
  nextLabel?: string;
  prevLabel?: string;
  onExpandFullscreenView?: () => void;
  onMarkUnavailable?: () => void;
  fullscreenHostRef?: RefObject<HTMLDivElement | null>;
}

type ActiveEngine =
  | 'hls'
  | 'mpegts'
  | 'dash'
  | 'direct'
  | 'audiofix'
  | 'transcode'
  | 'transcode_ts';

interface QualityOption {
  id: number;
  label: string;
}

interface TrackOption {
  id: number;
  label: string;
}

interface AudioTrackOption extends TrackOption {
  languageName: string;
  languageCode?: string;
  title?: string;
  codec?: string;
  channelInfo?: string;
}

interface SubtitleTrackOption extends TrackOption {
  languageName: string;
  languageCode?: string;
  title?: string;
  format?: string;
  source: 'hls' | 'dash' | 'embedded' | 'local';
  probedIndex?: number;
  supported?: boolean;
}

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const ASPECT_OPTIONS: Array<{ value: AspectRatioMode; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: '16:9', label: '16:9' },
  { value: '4:3', label: '4:3' },
  { value: 'fit', label: 'Fit' },
  { value: 'fill', label: 'Fill' },
];

interface PlaybackStep {
  engine: ActiveEngine;
  url: string;
  useProxy: boolean;
  stageMessage: string;
}

function isPublicOpenSourceDemoUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    return /(^|\.)(commondatastorage\.googleapis\.com|storage\.googleapis\.com|test-streams\.mux\.dev|devstreaming-cdn\.apple\.com|download\.blender\.org)$/i.test(
      u.hostname
    );
  } catch {
    return false;
  }
}

function deriveXtreamBareLiveUrl(urlStr?: string): string | undefined {
  if (!urlStr) return undefined;
  try {
    const u = new URL(urlStr);
    const m = u.pathname.match(/^\/live\/([^/]+)\/([^/]+)\/(\d+)\.(m3u8|ts)$/i);
    if (m) {
      return `${u.origin}/${m[1]}/${m[2]}/${m[3]}`;
    }
  } catch {
    // ignore
  }
  return undefined;
}

function formatQualityBadge(height: number): string | null {
  if (height >= 2000) return '4K UHD';
  if (height >= 1000) return 'Full HD';
  if (height >= 700) return 'HD';
  if (height > 0) return 'SD';
  return null;
}

const STAGE_MESSAGE_TR: Record<string, string> = {
  'Connecting...': 'Yayına bağlanılıyor...',
  'Loading video...': 'Video yükleniyor...',
  'Resuming playback...': 'Kaldığınız yere ilerleniyor...',
  'Retrying resume position...': 'Kaldığınız yer yeniden deneniyor...',
  'Optimizing playback...': 'Oynatma optimize ediliyor...',
  'Optimizing live stream...': 'Canlı yayın optimize ediliyor...',
  'Optimizing live feed...': 'Canlı yayın kaynağı optimize ediliyor...',
  'Optimizing stream format...': 'Yayın formatı uyarlanıyor...',
  'Optimizing audio and video...': 'Ses ve görüntü uyumluluğu hazırlanıyor...',
  'Preparing high-compatibility stream...': 'Yüksek uyumluluk yayını hazırlanıyor...',
  'Preparing high-compatibility playback...': 'Yüksek uyumluluk modu hazırlanıyor...',
  'Switching audio track...': 'Ses dili değiştiriliyor...',
};

function buildFallbackPlan(
  media: PlayerMediaItem,
  preference: StreamEnginePreference,
  ffmpegAvailable: boolean,
  isAndroidNative = false
): PlaybackStep[] {
  if (media.isLocalBlob || media.isOfflineDownload || media.streamUrl.startsWith('blob:')) {
    return [
      {
        engine: 'direct',
        url: media.streamUrl,
        useProxy: false,
        stageMessage: 'Loading video...',
      },
    ];
  }

  const isLive = media.type === 'live';
  const lower = media.streamUrl.toLowerCase().split('?')[0];
  const ext = (media.containerExtension || '').toLowerCase();
  const bareLiveUrl = isLive ? deriveXtreamBareLiveUrl(media.streamUrl) : undefined;
  const steps: PlaybackStep[] = [];

  const pushUnique = (
    engine: ActiveEngine,
    url: string,
    useProxy: boolean,
    stageMessage: string
  ) => {
    if (!url) return;
    if (
      (engine === 'audiofix' || engine === 'transcode' || engine === 'transcode_ts') &&
      !ffmpegAvailable
    ) {
      return;
    }
    if ((engine === 'mpegts' || engine === 'transcode_ts') && !mpegts.isSupported()) {
      return;
    }
    if (!steps.some((s) => s.engine === engine && s.url === url && s.useProxy === useProxy)) {
      steps.push({ engine, url, useProxy, stageMessage });
    }
  };

  // Built-in public open-source HTTPS demo streams (direct first, proxy safety net)
  if (isPublicOpenSourceDemoUrl(media.streamUrl)) {
    if (lower.endsWith('.m3u8')) {
      pushUnique('hls', media.streamUrl, false, 'Connecting...');
      pushUnique('hls', media.streamUrl, true, 'Optimizing playback...');
    } else if (lower.endsWith('.mpd')) {
      pushUnique('dash', media.streamUrl, false, 'Connecting...');
      pushUnique('dash', media.streamUrl, true, 'Optimizing playback...');
    } else {
      pushUnique('direct', media.streamUrl, false, 'Loading video...');
      pushUnique('direct', media.streamUrl, true, 'Optimizing playback...');
    }
    return steps;
  }

  // Manual preference override (e.g. High Compatibility Mode or HLS/MPEG-TS preference)
  if (preference === 'transcode') {
    if (isLive) {
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
      pushUnique('transcode', media.streamUrl, true, 'Optimizing stream format...');
      if (media.altStreamUrl) {
        pushUnique('transcode_ts', media.altStreamUrl, true, 'Optimizing live feed...');
      }
      if (bareLiveUrl) {
        pushUnique('transcode_ts', bareLiveUrl, true, 'Optimizing live feed...');
      }
      if (media.directSourceUrl) {
        pushUnique('transcode_ts', media.directSourceUrl, true, 'Optimizing live feed...');
      }
    } else {
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
      pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
      pushUnique('direct', media.streamUrl, true, 'Loading video...');
    }
    if (steps.length > 0) return steps;
  } else if (preference === 'audiofix') {
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing audio and video...');
    if (isLive) {
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
    }
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
    if (steps.length > 0) return steps;
  } else if (preference === 'hls') {
    const hlsUrl =
      lower.endsWith('.m3u8')
        ? media.streamUrl
        : media.altStreamUrl && media.altStreamUrl.toLowerCase().includes('.m3u8')
        ? media.altStreamUrl
        : media.streamUrl;
    pushUnique('hls', hlsUrl, true, 'Connecting...');
    if (isLive) {
      pushUnique('mpegts', media.streamUrl, true, 'Optimizing playback...');
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
    }
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
    return steps;
  } else if (preference === 'mpegts') {
    const tsUrl =
      lower.endsWith('.ts')
        ? media.streamUrl
        : media.altStreamUrl && media.altStreamUrl.toLowerCase().includes('.ts')
        ? media.altStreamUrl
        : media.streamUrl;
    pushUnique('mpegts', tsUrl, true, 'Connecting...');
    if (media.altStreamUrl) {
      pushUnique('hls', media.altStreamUrl, true, 'Optimizing playback...');
    }
    pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
    return steps;
  }

  // AUTO SMART CASCADE — Always same-origin proxied so CORS, Mixed Content, UA rotation,
  // 188-byte MPEG-TS alignment, M2TS conversion, HTML-block retries, and codec repair work seamlessly.
  const isRemuxFirstVodContainer =
    !isLive &&
    (['mkv', 'avi', 'wmv', 'flv', 'divx', 'mpg', 'mpeg', 'vob', 'ts', 'm2ts'].includes(ext) ||
      /\.(mkv|avi|wmv|flv|divx|mpg|mpeg|vob|ts|m2ts)$/.test(lower));

  if (lower.endsWith('.mpd')) {
    pushUnique('dash', media.streamUrl, true, 'Connecting...');
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
    if (isLive) {
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
    }
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
  } else if (isLive) {
    if (lower.endsWith('.m3u8')) {
      pushUnique('hls', media.streamUrl, true, 'Connecting...');
      if (media.altStreamUrl) {
        pushUnique('mpegts', media.altStreamUrl, true, 'Optimizing live stream...');
      }
      pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
      if (media.altStreamUrl) {
        pushUnique('transcode_ts', media.altStreamUrl, true, 'Preparing high-compatibility stream...');
      }
      if (bareLiveUrl) {
        pushUnique('transcode_ts', bareLiveUrl, true, 'Preparing high-compatibility stream...');
      }
      if (media.directSourceUrl) {
        pushUnique('transcode_ts', media.directSourceUrl, true, 'Preparing high-compatibility stream...');
      }
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility stream...');
    } else if (lower.endsWith('.ts') || lower.endsWith('.m2ts')) {
      pushUnique('mpegts', media.streamUrl, true, 'Connecting...');
      if (media.altStreamUrl) {
        pushUnique('hls', media.altStreamUrl, true, 'Optimizing live stream...');
      }
      pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
      if (media.altStreamUrl) {
        pushUnique('transcode_ts', media.altStreamUrl, true, 'Preparing high-compatibility stream...');
      }
      if (bareLiveUrl) {
        pushUnique('transcode_ts', bareLiveUrl, true, 'Preparing high-compatibility stream...');
      }
      if (media.directSourceUrl) {
        pushUnique('transcode_ts', media.directSourceUrl, true, 'Preparing high-compatibility stream...');
      }
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility stream...');
    } else {
      // Extensionless live URL (e.g. Xtream /user/pass/12345 or tokenized redirect)
      pushUnique('mpegts', media.streamUrl, true, 'Connecting...');
      pushUnique('hls', media.streamUrl, true, 'Optimizing live stream...');
      if (media.altStreamUrl) {
        const altLower = media.altStreamUrl.toLowerCase().split('?')[0];
        pushUnique(
          altLower.endsWith('.m3u8') ? 'hls' : 'mpegts',
          media.altStreamUrl,
          true,
          'Optimizing live stream...'
        );
      }
      pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
      pushUnique('transcode_ts', media.streamUrl, true, 'Preparing high-compatibility stream...');
      if (media.altStreamUrl) {
        pushUnique('transcode_ts', media.altStreamUrl, true, 'Preparing high-compatibility stream...');
      }
      if (media.directSourceUrl) {
        pushUnique('transcode_ts', media.directSourceUrl, true, 'Preparing high-compatibility stream...');
      }
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility stream...');
    }
  } else if (lower.endsWith('.m3u8')) {
    pushUnique('hls', media.streamUrl, true, 'Loading video...');
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
  } else if (isRemuxFirstVodContainer) {
    if (isAndroidNative) {
      // Android devices that natively support AC3/EAC3/DTS/HEVC play directly with zero conversion;
      // devices missing a codec seamlessly escalate or probe-switch into audiofix (-c:v copy, -c:a aac) or transcode.
      pushUnique('direct', media.streamUrl, true, 'Loading video...');
      pushUnique('audiofix', media.streamUrl, true, 'Optimizing audio and video...');
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
    } else {
      // IPTV MKV/AVI/TS movies frequently contain AC-3/DTS/HEVC/10-bit tracks that stall or play silent in Chrome.
      // audiofix copies 8-bit H.264 at 0% CPU + encodes stereo AAC, and auto-upgrades HEVC/10-bit/MPEG-2 to H.264 before flushing!
      pushUnique('audiofix', media.streamUrl, true, 'Loading video...');
      pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
      pushUnique('direct', media.streamUrl, true, 'Loading video...');
    }
  } else if (ext === 'mp4' || ext === 'webm' || ext === 'm4v' || /\.(mp4|webm|m4v)$/.test(lower)) {
    pushUnique('direct', media.streamUrl, true, 'Loading video...');
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
  } else {
    pushUnique('direct', media.streamUrl, true, 'Loading video...');
    pushUnique('hls', media.streamUrl, true, 'Optimizing playback...');
    pushUnique('audiofix', media.streamUrl, true, 'Optimizing playback...');
    pushUnique('transcode', media.streamUrl, true, 'Preparing high-compatibility playback...');
  }

  return steps;
}

const AUDIO_LANGUAGE_MAP: Record<string, { code: string; tr: string; en: string }> = {
  // Turkish
  tr: { code: 'TR', tr: 'Türkçe', en: 'Turkish' },
  tur: { code: 'TR', tr: 'Türkçe', en: 'Turkish' },
  turkish: { code: 'TR', tr: 'Türkçe', en: 'Turkish' },
  turkce: { code: 'TR', tr: 'Türkçe', en: 'Turkish' },
  // English
  en: { code: 'EN', tr: 'İngilizce', en: 'English' },
  eng: { code: 'EN', tr: 'İngilizce', en: 'English' },
  english: { code: 'EN', tr: 'İngilizce', en: 'English' },
  ingilizce: { code: 'EN', tr: 'İngilizce', en: 'English' },
  // German
  de: { code: 'DE', tr: 'Almanca', en: 'German' },
  deu: { code: 'DE', tr: 'Almanca', en: 'German' },
  ger: { code: 'DE', tr: 'Almanca', en: 'German' },
  german: { code: 'DE', tr: 'Almanca', en: 'German' },
  almanca: { code: 'DE', tr: 'Almanca', en: 'German' },
  deutsch: { code: 'DE', tr: 'Almanca', en: 'German' },
  // French
  fr: { code: 'FR', tr: 'Fransızca', en: 'French' },
  fra: { code: 'FR', tr: 'Fransızca', en: 'French' },
  fre: { code: 'FR', tr: 'Fransızca', en: 'French' },
  french: { code: 'FR', tr: 'Fransızca', en: 'French' },
  fransizca: { code: 'FR', tr: 'Fransızca', en: 'French' },
  francais: { code: 'FR', tr: 'Fransızca', en: 'French' },
  // Spanish
  es: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  spa: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  spanish: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  ispanyolca: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  espanol: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  castellano: { code: 'ES', tr: 'İspanyolca', en: 'Spanish' },
  latino: { code: 'ES', tr: 'İspanyolca (Latin)', en: 'Spanish (Latin)' },
  // Italian
  it: { code: 'IT', tr: 'İtalyanca', en: 'Italian' },
  ita: { code: 'IT', tr: 'İtalyanca', en: 'Italian' },
  italian: { code: 'IT', tr: 'İtalyanca', en: 'Italian' },
  italyanca: { code: 'IT', tr: 'İtalyanca', en: 'Italian' },
  italiano: { code: 'IT', tr: 'İtalyanca', en: 'Italian' },
  // Russian
  ru: { code: 'RU', tr: 'Rusça', en: 'Russian' },
  rus: { code: 'RU', tr: 'Rusça', en: 'Russian' },
  russian: { code: 'RU', tr: 'Rusça', en: 'Russian' },
  rusca: { code: 'RU', tr: 'Rusça', en: 'Russian' },
  russkiy: { code: 'RU', tr: 'Rusça', en: 'Russian' },
  // Arabic
  ar: { code: 'AR', tr: 'Arapça', en: 'Arabic' },
  ara: { code: 'AR', tr: 'Arapça', en: 'Arabic' },
  arabic: { code: 'AR', tr: 'Arapça', en: 'Arabic' },
  arapca: { code: 'AR', tr: 'Arapça', en: 'Arabic' },
  // Japanese
  ja: { code: 'JA', tr: 'Japonca', en: 'Japanese' },
  jpn: { code: 'JA', tr: 'Japonca', en: 'Japanese' },
  japanese: { code: 'JA', tr: 'Japonca', en: 'Japanese' },
  japonca: { code: 'JA', tr: 'Japonca', en: 'Japanese' },
  // Korean
  ko: { code: 'KO', tr: 'Korece', en: 'Korean' },
  kor: { code: 'KO', tr: 'Korece', en: 'Korean' },
  korean: { code: 'KO', tr: 'Korece', en: 'Korean' },
  korece: { code: 'KO', tr: 'Korece', en: 'Korean' },
  // Chinese
  zh: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  zho: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  chi: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  chinese: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  cince: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  mandarin: { code: 'ZH', tr: 'Çince', en: 'Chinese' },
  cantonese: { code: 'ZH', tr: 'Çince (Kantonca)', en: 'Chinese (Cantonese)' },
  // Portuguese
  pt: { code: 'PT', tr: 'Portekizce', en: 'Portuguese' },
  por: { code: 'PT', tr: 'Portekizce', en: 'Portuguese' },
  portuguese: { code: 'PT', tr: 'Portekizce', en: 'Portuguese' },
  portekizce: { code: 'PT', tr: 'Portekizce', en: 'Portuguese' },
  portugues: { code: 'PT', tr: 'Portekizce', en: 'Portuguese' },
  // Dutch
  nl: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  nld: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  dut: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  dutch: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  felemenkce: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  hollandaca: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  nederlands: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  vlaams: { code: 'NL', tr: 'Felemenkçe', en: 'Dutch' },
  // Polish
  pl: { code: 'PL', tr: 'Lehçe', en: 'Polish' },
  pol: { code: 'PL', tr: 'Lehçe', en: 'Polish' },
  polish: { code: 'PL', tr: 'Lehçe', en: 'Polish' },
  lehce: { code: 'PL', tr: 'Lehçe', en: 'Polish' },
  polski: { code: 'PL', tr: 'Lehçe', en: 'Polish' },
  // Azerbaijani
  az: { code: 'AZ', tr: 'Azerice', en: 'Azerbaijani' },
  aze: { code: 'AZ', tr: 'Azerice', en: 'Azerbaijani' },
  azerbaijani: { code: 'AZ', tr: 'Azerice', en: 'Azerbaijani' },
  azerice: { code: 'AZ', tr: 'Azerice', en: 'Azerbaijani' },
  azerbaycanca: { code: 'AZ', tr: 'Azerice', en: 'Azerbaijani' },
  // Persian
  fa: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  fas: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  per: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  persian: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  farsi: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  farsca: { code: 'FA', tr: 'Farsça', en: 'Persian' },
  // Hindi
  hi: { code: 'HI', tr: 'Hintçe', en: 'Hindi' },
  hin: { code: 'HI', tr: 'Hintçe', en: 'Hindi' },
  hindi: { code: 'HI', tr: 'Hintçe', en: 'Hindi' },
  hintce: { code: 'HI', tr: 'Hintçe', en: 'Hindi' },
  // Swedish
  sv: { code: 'SV', tr: 'İsveççe', en: 'Swedish' },
  swe: { code: 'SV', tr: 'İsveççe', en: 'Swedish' },
  swedish: { code: 'SV', tr: 'İsveççe', en: 'Swedish' },
  isvecce: { code: 'SV', tr: 'İsveççe', en: 'Swedish' },
  svenska: { code: 'SV', tr: 'İsveççe', en: 'Swedish' },
  // Norwegian
  no: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  nor: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  nob: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  nno: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  norwegian: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  norvecce: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  norsk: { code: 'NO', tr: 'Norveççe', en: 'Norwegian' },
  // Danish
  da: { code: 'DA', tr: 'Danca', en: 'Danish' },
  dan: { code: 'DA', tr: 'Danca', en: 'Danish' },
  danish: { code: 'DA', tr: 'Danca', en: 'Danish' },
  danca: { code: 'DA', tr: 'Danca', en: 'Danish' },
  dansk: { code: 'DA', tr: 'Danca', en: 'Danish' },
  // Finnish
  fi: { code: 'FI', tr: 'Fince', en: 'Finnish' },
  fin: { code: 'FI', tr: 'Fince', en: 'Finnish' },
  finnish: { code: 'FI', tr: 'Fince', en: 'Finnish' },
  fince: { code: 'FI', tr: 'Fince', en: 'Finnish' },
  suomi: { code: 'FI', tr: 'Fince', en: 'Finnish' },
  // Greek
  el: { code: 'EL', tr: 'Yunanca', en: 'Greek' },
  ell: { code: 'EL', tr: 'Yunanca', en: 'Greek' },
  gre: { code: 'EL', tr: 'Yunanca', en: 'Greek' },
  greek: { code: 'EL', tr: 'Yunanca', en: 'Greek' },
  yunanca: { code: 'EL', tr: 'Yunanca', en: 'Greek' },
  // Ukrainian
  uk: { code: 'UK', tr: 'Ukraynaca', en: 'Ukrainian' },
  ukr: { code: 'UK', tr: 'Ukraynaca', en: 'Ukrainian' },
  ukrainian: { code: 'UK', tr: 'Ukraynaca', en: 'Ukrainian' },
  ukraynaca: { code: 'UK', tr: 'Ukraynaca', en: 'Ukrainian' },
  // Romanian
  ro: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  ron: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  rum: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  romanian: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  rumence: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  romana: { code: 'RO', tr: 'Rumence', en: 'Romanian' },
  // Bulgarian
  bg: { code: 'BG', tr: 'Bulgarca', en: 'Bulgarian' },
  bul: { code: 'BG', tr: 'Bulgarca', en: 'Bulgarian' },
  bulgarian: { code: 'BG', tr: 'Bulgarca', en: 'Bulgarian' },
  bulgarca: { code: 'BG', tr: 'Bulgarca', en: 'Bulgarian' },
  // Hungarian
  hu: { code: 'HU', tr: 'Macarca', en: 'Hungarian' },
  hun: { code: 'HU', tr: 'Macarca', en: 'Hungarian' },
  hungarian: { code: 'HU', tr: 'Macarca', en: 'Hungarian' },
  macarca: { code: 'HU', tr: 'Macarca', en: 'Hungarian' },
  magyar: { code: 'HU', tr: 'Macarca', en: 'Hungarian' },
  // Czech
  cs: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  ces: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  cze: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  czech: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  cekce: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  cestina: { code: 'CS', tr: 'Çekçe', en: 'Czech' },
  // Kurdish
  ku: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  kur: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  kmr: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  ckb: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  kurdish: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  kurtce: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  kurdi: { code: 'KU', tr: 'Kürtçe', en: 'Kurdish' },
  // Serbian
  sr: { code: 'SR', tr: 'Sırpça', en: 'Serbian' },
  srp: { code: 'SR', tr: 'Sırpça', en: 'Serbian' },
  serbian: { code: 'SR', tr: 'Sırpça', en: 'Serbian' },
  sirpca: { code: 'SR', tr: 'Sırpça', en: 'Serbian' },
  srpski: { code: 'SR', tr: 'Sırpça', en: 'Serbian' },
  // Croatian
  hr: { code: 'HR', tr: 'Hırvatça', en: 'Croatian' },
  hrv: { code: 'HR', tr: 'Hırvatça', en: 'Croatian' },
  croatian: { code: 'HR', tr: 'Hırvatça', en: 'Croatian' },
  hirvatca: { code: 'HR', tr: 'Hırvatça', en: 'Croatian' },
  hrvatski: { code: 'HR', tr: 'Hırvatça', en: 'Croatian' },
  // Hebrew
  he: { code: 'HE', tr: 'İbranice', en: 'Hebrew' },
  heb: { code: 'HE', tr: 'İbranice', en: 'Hebrew' },
  hebrew: { code: 'HE', tr: 'İbranice', en: 'Hebrew' },
  ibranice: { code: 'HE', tr: 'İbranice', en: 'Hebrew' },
  // Thai
  th: { code: 'TH', tr: 'Tayca', en: 'Thai' },
  tha: { code: 'TH', tr: 'Tayca', en: 'Thai' },
  thai: { code: 'TH', tr: 'Tayca', en: 'Thai' },
  tayca: { code: 'TH', tr: 'Tayca', en: 'Thai' },
  // Vietnamese
  vi: { code: 'VI', tr: 'Vietnamca', en: 'Vietnamese' },
  vie: { code: 'VI', tr: 'Vietnamca', en: 'Vietnamese' },
  vietnamese: { code: 'VI', tr: 'Vietnamca', en: 'Vietnamese' },
  vietnamca: { code: 'VI', tr: 'Vietnamca', en: 'Vietnamese' },
  // Indonesian
  id: { code: 'ID', tr: 'Endonezce', en: 'Indonesian' },
  ind: { code: 'ID', tr: 'Endonezce', en: 'Indonesian' },
  indonesian: { code: 'ID', tr: 'Endonezce', en: 'Indonesian' },
  endonezce: { code: 'ID', tr: 'Endonezce', en: 'Indonesian' },
  // Additional regional languages common in IPTV
  bs: { code: 'BS', tr: 'Boşnakça', en: 'Bosnian' },
  bos: { code: 'BS', tr: 'Boşnakça', en: 'Bosnian' },
  bosnian: { code: 'BS', tr: 'Boşnakça', en: 'Bosnian' },
  bosnakca: { code: 'BS', tr: 'Boşnakça', en: 'Bosnian' },
  bosanski: { code: 'BS', tr: 'Boşnakça', en: 'Bosnian' },
  sq: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  sqi: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  alb: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  albanian: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  arnavutca: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  shqip: { code: 'SQ', tr: 'Arnavutça', en: 'Albanian' },
  ka: { code: 'KA', tr: 'Gürcüce', en: 'Georgian' },
  kat: { code: 'KA', tr: 'Gürcüce', en: 'Georgian' },
  geo: { code: 'KA', tr: 'Gürcüce', en: 'Georgian' },
  georgian: { code: 'KA', tr: 'Gürcüce', en: 'Georgian' },
  gurcuce: { code: 'KA', tr: 'Gürcüce', en: 'Georgian' },
  sk: { code: 'SK', tr: 'Slovakça', en: 'Slovak' },
  slk: { code: 'SK', tr: 'Slovakça', en: 'Slovak' },
  slo: { code: 'SK', tr: 'Slovakça', en: 'Slovak' },
  slovak: { code: 'SK', tr: 'Slovakça', en: 'Slovak' },
  slovakca: { code: 'SK', tr: 'Slovakça', en: 'Slovak' },
  sl: { code: 'SL', tr: 'Slovence', en: 'Slovenian' },
  slv: { code: 'SL', tr: 'Slovence', en: 'Slovenian' },
  slovenian: { code: 'SL', tr: 'Slovence', en: 'Slovenian' },
  slovence: { code: 'SL', tr: 'Slovence', en: 'Slovenian' },
  ur: { code: 'UR', tr: 'Urduca', en: 'Urdu' },
  urd: { code: 'UR', tr: 'Urduca', en: 'Urdu' },
  urdu: { code: 'UR', tr: 'Urduca', en: 'Urdu' },
  urduca: { code: 'UR', tr: 'Urduca', en: 'Urdu' },
  ms: { code: 'MS', tr: 'Malayca', en: 'Malay' },
  msa: { code: 'MS', tr: 'Malayca', en: 'Malay' },
  may: { code: 'MS', tr: 'Malayca', en: 'Malay' },
  malay: { code: 'MS', tr: 'Malayca', en: 'Malay' },
  malayca: { code: 'MS', tr: 'Malayca', en: 'Malay' },
  kk: { code: 'KK', tr: 'Kazakça', en: 'Kazakh' },
  kaz: { code: 'KK', tr: 'Kazakça', en: 'Kazakh' },
  kazakh: { code: 'KK', tr: 'Kazakça', en: 'Kazakh' },
  kazakca: { code: 'KK', tr: 'Kazakça', en: 'Kazakh' },
  uz: { code: 'UZ', tr: 'Özbekçe', en: 'Uzbek' },
  uzb: { code: 'UZ', tr: 'Özbekçe', en: 'Uzbek' },
  uzbek: { code: 'UZ', tr: 'Özbekçe', en: 'Uzbek' },
  ozbekce: { code: 'UZ', tr: 'Özbekçe', en: 'Uzbek' },
};

const NON_LATIN_AUDIO_LANGUAGE_MAP: Array<[string, string]> = [
  ['русский', 'ru'],
  ['українська', 'uk'],
  ['български', 'bg'],
  ['ελληνικά', 'el'],
  ['العربية', 'ar'],
  ['فارسی', 'fa'],
  ['日本語', 'ja'],
  ['한국어', 'ko'],
  ['中文', 'zh'],
  ['हिन्दी', 'hi'],
  ['עברית', 'he'],
  ['ไทย', 'th'],
];

const UPPERCASE_COUNTRY_ALIASES: Record<string, string> = {
  JP: 'ja',
  KR: 'ko',
  CN: 'zh',
  GR: 'el',
  UA: 'uk',
  CZ: 'cs',
};

const SAFE_COMPOUND_LANGUAGE_KEYWORDS = [
  'turkce',
  'ingilizce',
  'almanca',
  'deutsch',
  'fransizca',
  'francais',
  'ispanyolca',
  'espanol',
  'italyanca',
  'italiano',
  'rusca',
  'arapca',
  'japonca',
  'korece',
  'portekizce',
  'portugues',
  'felemenkce',
  'hollandaca',
  'nederlands',
  'azerice',
  'farsca',
  'hintce',
  'isvecce',
  'norvecce',
  'yunanca',
  'ukraynaca',
  'rumence',
  'bulgarca',
  'macarca',
  'kurtce',
  'sirpca',
  'hirvatca',
  'ibranice',
  'vietnamca',
  'endonezce',
  'english',
  'german',
  'french',
  'spanish',
  'italian',
  'russian',
  'arabic',
  'turkish',
];

function foldTurkishAscii(value: string): string {
  return value
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .replace(/ı/g, 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function isGenericAudioTitle(rawTitle: string): boolean {
  const norm = foldTurkishAscii(rawTitle);
  if (!norm) return true;
  if (
    /^(soundhandler|videohandler|audiohandler|gpac iso audio handler|core media audio|iso media|default|main|main audio|stereo|mono|surround|und|undetermined|unknown)$/.test(
      norm
    )
  ) {
    return true;
  }
  if (/^(audio|track|ses|ses izi|stream)\s*#?\d*$/.test(norm)) {
    return true;
  }
  if (/^\d+(\.\d+)?(\s*ch)?$/.test(norm)) {
    return true;
  }
  return false;
}

function resolveAudioLanguageInfo(
  rawLang: string | undefined,
  rawTitle: string | undefined,
  index: number,
  isTr: boolean,
  fallbackKind: 'audio' | 'subtitle' = 'audio'
): { name: string; code?: string; isUntaggedFallback?: boolean } {
  const cleanedLang = foldTurkishAscii(rawLang || '');
  const baseSubtag = cleanedLang.split(/[-_]/)[0];

  if (cleanedLang && cleanedLang !== 'und' && cleanedLang !== 'unk') {
    const mapped = AUDIO_LANGUAGE_MAP[cleanedLang] || AUDIO_LANGUAGE_MAP[baseSubtag];
    if (mapped) {
      return { name: isTr ? mapped.tr : mapped.en, code: mapped.code };
    }
    try {
      const dn = new Intl.DisplayNames([isTr ? 'tr' : 'en'], { type: 'language' });
      const resolved = dn.of(baseSubtag || cleanedLang);
      if (resolved && foldTurkishAscii(resolved) !== cleanedLang) {
        const pretty = resolved.charAt(0).toLocaleUpperCase(isTr ? 'tr-TR' : 'en-US') + resolved.slice(1);
        return { name: pretty, code: baseSubtag.slice(0, 2).toUpperCase() };
      }
    } catch {
      // fallback below
    }
    return {
      name: (rawLang || cleanedLang).trim().toUpperCase(),
      code: baseSubtag.slice(0, 3).toUpperCase(),
    };
  }

  // Infer language from track title when stream lacks ISO language tag
  const trimmedTitle = (rawTitle || '').trim();
  const normTitle = foldTurkishAscii(trimmedTitle);
  if (normTitle) {
    const tokens = normTitle.split(/[^a-z0-9]+/).filter(Boolean);

    // 1. Exact whole-word token match (length >= 3 avoids false positives on short English words)
    for (const tok of tokens) {
      if (tok.length >= 3) {
        const entry = AUDIO_LANGUAGE_MAP[tok];
        if (entry) {
          return { name: isTr ? entry.tr : entry.en, code: entry.code };
        }
      }
    }

    // 2. Non-Latin language names in title
    const loweredRaw = trimmedTitle.toLowerCase();
    for (const [scriptWord, langCode] of NON_LATIN_AUDIO_LANGUAGE_MAP) {
      if (loweredRaw.includes(scriptWord)) {
        const entry = AUDIO_LANGUAGE_MAP[langCode];
        if (entry) return { name: isTr ? entry.tr : entry.en, code: entry.code };
      }
    }

    // 3. Compound keyword match (e.g., "TürkçeDublaj", "AlmancaSes")
    for (const kw of SAFE_COMPOUND_LANGUAGE_KEYWORDS) {
      if (normTitle.includes(kw)) {
        const entry = AUDIO_LANGUAGE_MAP[kw];
        if (entry) {
          return { name: isTr ? entry.tr : entry.en, code: entry.code };
        }
      }
    }

    // 4. Standalone 2-letter code or uppercase ISO tag (e.g., "de", "[DE]", "TR Dublaj", "Audio-FR")
    if (normTitle.length === 2 && AUDIO_LANGUAGE_MAP[normTitle]) {
      const entry = AUDIO_LANGUAGE_MAP[normTitle];
      return { name: isTr ? entry.tr : entry.en, code: entry.code };
    }
    const upperMatches = trimmedTitle.match(/\b([A-Z]{2})\b/g);
    if (upperMatches) {
      for (const code of upperMatches) {
        const mappedKey = UPPERCASE_COUNTRY_ALIASES[code] || code.toLowerCase();
        const entry = AUDIO_LANGUAGE_MAP[mappedKey];
        if (entry) {
          return { name: isTr ? entry.tr : entry.en, code: entry.code };
        }
      }
    }

    // 5. Turkish dubbing / Original cues
    if (tokens.includes('turk') || (fallbackKind === 'audio' && tokens.includes('dublaj'))) {
      return { name: isTr ? 'Türkçe' : 'Turkish', code: 'TR' };
    }
    if (tokens.includes('orijinal') || tokens.includes('original')) {
      return {
        name:
          fallbackKind === 'subtitle'
            ? isTr
              ? 'Orijinal Altyazı'
              : 'Original Subtitles'
            : isTr
              ? 'Orijinal Ses'
              : 'Original Audio',
      };
    }

    // 6. Meaningful custom title (e.g., "Yönetmen Yorumu") instead of generic track number
    if (!isGenericAudioTitle(trimmedTitle)) {
      return { name: trimmedTitle };
    }
  }

  if (fallbackKind === 'subtitle') {
    return {
      name: index === 0 ? (isTr ? 'Varsayılan Altyazı' : 'Default Subtitle') : isTr ? `Altyazı ${index + 1}` : `Subtitle ${index + 1}`,
      isUntaggedFallback: true,
    };
  }

  return {
    name: index === 0 ? (isTr ? 'Varsayılan Ses' : 'Default Audio') : isTr ? `Ses İzi ${index + 1}` : `Audio ${index + 1}`,
    isUntaggedFallback: true,
  };
}

function formatAudioChannelInfo(channels?: number, channelLayout?: string): string | undefined {
  const layout = (channelLayout || '').toLowerCase();
  if (channels === 8 || layout.includes('7.1')) return '7.1 Surround';
  if (channels === 6 || layout.includes('5.1')) return '5.1 Surround';
  if (channels === 2 || layout === 'stereo') return 'Stereo (2.0)';
  if (channels === 1 || layout === 'mono') return 'Mono (1.0)';
  if (typeof channels === 'number' && channels > 0) return `${channels} ch`;
  if (channelLayout && channelLayout.trim()) return channelLayout.trim();
  return undefined;
}

function buildAudioTrackOption(params: {
  id: number;
  language?: string;
  title?: string;
  codec?: string;
  channels?: number;
  channelLayout?: string;
  isTr: boolean;
}): AudioTrackOption {
  const rawTitle = params.title?.trim() || undefined;
  const { name: languageName, code: languageCode, isUntaggedFallback } = resolveAudioLanguageInfo(
    params.language,
    rawTitle,
    params.id,
    params.isTr,
    'audio'
  );

  // Avoid repeating identical language name or generic container noise in secondary subtitle
  const normLangName = foldTurkishAscii(languageName);
  const normRawLang = foldTurkishAscii(params.language || '');
  const normRawTitle = rawTitle ? foldTurkishAscii(rawTitle) : '';
  let cleanTitle =
    rawTitle &&
    !isGenericAudioTitle(rawTitle) &&
    normRawTitle !== normLangName &&
    normRawTitle !== normRawLang
      ? rawTitle
      : undefined;

  if (!cleanTitle && isUntaggedFallback) {
    cleanTitle = params.isTr ? 'Dil etiketi yok' : 'Language untagged';
  }

  const channelInfo = formatAudioChannelInfo(params.channels, params.channelLayout);
  const codec =
    params.codec && params.codec !== 'unknown'
      ? params.codec.replace(/^mp4a\..*$/i, 'AAC').toUpperCase()
      : undefined;

  const tech = [codec, channelInfo].filter(Boolean).join(' · ');
  const label = [languageName, cleanTitle, tech].filter(Boolean).join(' · ');

  return {
    id: params.id,
    languageName,
    languageCode,
    title: cleanTitle,
    codec,
    channelInfo,
    label,
  };
}

function formatAudioTrackOptionLabel(track: ProbedAudioTrack, isTr: boolean): AudioTrackOption {
  return buildAudioTrackOption({
    id: track.index,
    language: track.language,
    title: track.title,
    codec: track.codec,
    channels: track.channels,
    channelLayout: track.channelLayout,
    isTr,
  });
}

function formatSubtitleCodecName(codec?: string): string | undefined {
  if (!codec || codec === 'unknown') return undefined;
  const lower = codec.toLowerCase();
  if (lower === 'subrip' || lower === 'srt') return 'SRT';
  if (lower === 'webvtt' || lower === 'vtt') return 'VTT';
  if (lower === 'mov_text' || lower === 'tx3g') return 'MP4 Text';
  if (lower === 'hdmv_pgs_subtitle') return 'PGS';
  if (lower === 'dvd_subtitle') return 'DVD Sub';
  return codec.toUpperCase();
}

function buildSubtitleTrackOption(params: {
  id: number;
  language?: string;
  title?: string;
  format?: string;
  source: 'hls' | 'dash' | 'embedded' | 'local';
  probedIndex?: number;
  supported?: boolean;
  isForced?: boolean;
  isTr: boolean;
}): SubtitleTrackOption {
  const rawTitle = params.title?.trim() || undefined;
  const displayIndex = params.probedIndex ?? params.id;
  const { name: languageName, code: languageCode, isUntaggedFallback } = resolveAudioLanguageInfo(
    params.language,
    rawTitle,
    displayIndex,
    params.isTr,
    'subtitle'
  );

  const normLangName = foldTurkishAscii(languageName);
  const normRawLang = foldTurkishAscii(params.language || '');
  const normRawTitle = rawTitle ? foldTurkishAscii(rawTitle) : '';
  let cleanTitle =
    rawTitle &&
    !isGenericAudioTitle(rawTitle) &&
    normRawTitle !== normLangName &&
    normRawTitle !== normRawLang
      ? rawTitle
      : undefined;

  if (params.isForced && (!cleanTitle || !/forced|zorunlu/i.test(cleanTitle))) {
    const forcedLabel = params.isTr ? 'Zorunlu' : 'Forced';
    cleanTitle = cleanTitle ? `${cleanTitle} · ${forcedLabel}` : forcedLabel;
  }

  if (!cleanTitle && isUntaggedFallback) {
    cleanTitle = params.isTr ? 'Dil etiketi yok' : 'Language untagged';
  }

  const format = formatSubtitleCodecName(params.format);
  const label = [languageName, cleanTitle, format].filter(Boolean).join(' · ');

  return {
    id: params.id,
    languageName,
    languageCode,
    title: cleanTitle,
    format,
    source: params.source,
    probedIndex: params.probedIndex,
    supported: params.supported ?? true,
    label,
  };
}

function formatSubtitleTrackOptionLabel(track: ProbedSubtitleTrack, isTr: boolean): SubtitleTrackOption {
  return buildSubtitleTrackOption({
    id: 1000 + track.index,
    language: track.language,
    title: track.title,
    format: track.codec,
    source: 'embedded',
    probedIndex: track.index,
    supported: track.supported,
    isForced: track.isForced,
    isTr,
  });
}

function parseVttTimeToSeconds(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    return (Number(parts[0]) || 0) * 3600 + (Number(parts[1]) || 0) * 60 + (Number(parts[2]) || 0);
  }
  if (parts.length === 2) {
    return (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0);
  }
  return 0;
}

function formatSecondsToVttTime(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const totalMs = Math.round(clamped * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function shiftVttTimestamps(vttText: string, offsetSeconds: number): string {
  const normalized = vttText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const safeBase = normalized.startsWith('WEBVTT') ? normalized : `WEBVTT\n\n${normalized}`;
  if (!Number.isFinite(offsetSeconds) || offsetSeconds <= 0.05) {
    return safeBase;
  }

  const blocks = safeBase.split(/\n{2,}/);
  const outBlocks: string[] = [];
  const timeRe = /^((?:\d+:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d+:)?\d{2}:\d{2}[.,]\d{3})(.*)$/;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (i === 0 && block.startsWith('WEBVTT')) {
      outBlocks.push(block);
      continue;
    }
    const lines = block.split('\n');
    const tsIdx = lines.findIndex((l) => timeRe.test(l.trim()));
    if (tsIdx === -1) {
      outBlocks.push(block);
      continue;
    }
    const m = lines[tsIdx].trim().match(timeRe);
    if (!m) continue;
    const startSec = parseVttTimeToSeconds(m[1]);
    const endSec = parseVttTimeToSeconds(m[2]);
    const shiftedEnd = endSec - offsetSeconds;
    if (shiftedEnd <= 0.05) {
      continue;
    }
    const shiftedStart = Math.max(0, startSec - offsetSeconds);
    lines[tsIdx] = `${formatSecondsToVttTime(shiftedStart)} --> ${formatSecondsToVttTime(shiftedEnd)}${m[3] || ''}`;
    outBlocks.push(lines.join('\n'));
  }

  return `${outBlocks.join('\n\n')}\n`;
}

export function VideoPlayer({
  media,
  settings,
  ffmpegAvailable,
  onFfmpegDetected,
  embedded = false,
  onClose,
  onProgressUpdate,
  onUpdatePlayerPrefs,
  onNextItem,
  onPrevItem,
  nextLabel,
  prevLabel,
  onExpandFullscreenView,
  onMarkUnavailable,
  fullscreenHostRef,
}: VideoPlayerProps) {
  const { lang, t } = useI18n();
  const isTr = lang === 'tr';
  const [probeFfmpegAvailable, setProbeFfmpegAvailable] = useState(false);
  const effectiveFfmpegAvailable = ffmpegAvailable || probeFfmpegAvailable;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const mpegtsRef = useRef<mpegts.Player | null>(null);
  const dashRef = useRef<dashjs.MediaPlayerClass | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const watchdogTimerRef = useRef<number | null>(null);
  const resumeSeekTimerRef = useRef<number | null>(null);
  const waitingStallTimerRef = useRef<number | null>(null);
  const pendingRemuxSeekRef = useRef(false);
  const initialResumeTarget = shouldResumeFromPosition(media.type === 'live', media.resumePosition)
    ? Math.floor(media.resumePosition!)
    : 0;
  const pendingResumeTargetRef = useRef(initialResumeTarget);
  const resumeTempMutedRef = useRef(false);
  const resumeRetryCountRef = useRef(0);
  const deferredProbeTriggerRef = useRef<(() => void) | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  // Monotonic mount generation counter: prevents stale async DOM video.onerror or MSE error events
  // from tearing down or skipping the next working fallback engine!
  const mountIdRef = useRef(0);
  const escalatedMountIdRef = useRef(0);
  const hasPlayedCurrentAttemptRef = useRef(false);
  const hasEndedRef = useRef(false);
  const isAdvancingNextRef = useRef(false);
  const advanceResetTimerRef = useRef<number | null>(null);

  const isAndroidRuntime = Boolean(getAndroidBridge());
  const isAndroidRuntimeRef = useRef(isAndroidRuntime);
  isAndroidRuntimeRef.current = isAndroidRuntime;
  const initialPlan = buildFallbackPlan(
    media,
    settings.defaultEngine,
    effectiveFfmpegAvailable,
    isAndroidRuntime
  );
  const initialPlanKey = `${media.id}::${media.streamUrl}::${settings.defaultEngine}`;
  const initializedPlanKeyRef = useRef<string>(initialPlanKey);
  const planRef = useRef<PlaybackStep[]>(initialPlan);
  const stepIndexRef = useRef(0);
  const activeMediaIdRef = useRef(media.id);
  activeMediaIdRef.current = media.id;
  const lastSavedTimeRef = useRef(0);
  const latestPosRef = useRef(
    media.type !== 'live' && media.resumePosition && media.resumePosition >= 2
      ? media.resumePosition
      : 0
  );
  const latestDurRef = useRef(
    media.movie?.durationSeconds || media.episode?.durationSeconds || 0
  );
  const flushMediaProgressRef = useRef<(() => void) | null>(null);
  const onProgressUpdateRef = useRef(onProgressUpdate);
  onProgressUpdateRef.current = onProgressUpdate;
  const onUpdatePlayerPrefsRef = useRef(onUpdatePlayerPrefs);
  onUpdatePlayerPrefsRef.current = onUpdatePlayerPrefs;
  const onFfmpegDetectedRef = useRef(onFfmpegDetected);
  onFfmpegDetectedRef.current = onFfmpegDetected;
  const onNextItemRef = useRef(onNextItem);
  onNextItemRef.current = onNextItem;
  const isTrRef = useRef(isTr);
  isTrRef.current = isTr;
  const tRef = useRef(t);
  tRef.current = t;
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const lastTapRef = useRef<{ time: number; side: 'left' | 'right' } | null>(null);

  const initialStepEngine = initialPlan[0]?.engine || 'direct';
  const [engineOverride, setEngineOverride] = useState<StreamEnginePreference>(settings.defaultEngine);
  const [activeEngine, setActiveEngine] = useState<ActiveEngine>(initialStepEngine);
  const [activeUrl, setActiveUrl] = useState<string>(initialPlan[0]?.url || media.streamUrl);
  const [activeStepUseProxy, setActiveStepUseProxy] = useState<boolean>(
    initialPlan[0]?.useProxy ?? true
  );
  const [geoBlockedDetected, setGeoBlockedDetected] = useState(false);
  const [streamStartOffset, setStreamStartOffset] = useState(
    initialStepEngine === 'audiofix' || initialStepEngine === 'transcode'
      ? initialResumeTarget
      : 0
  );
  const initialMetaDuration =
    media.movie?.durationSeconds || media.episode?.durationSeconds || 0;
  const knownDurationSourceRef = useRef<KnownDurationSource>(
    initialMetaDuration > 0 ? 'metadata' : 'none'
  );
  const rawDurLastRef = useRef(0);
  const rawDurGrowthCountRef = useRef(0);
  const [knownDurationSource, setKnownDurationSource] = useState<KnownDurationSource>(
    initialMetaDuration > 0 ? 'metadata' : 'none'
  );
  const [knownDuration, setKnownDuration] = useState<number>(initialMetaDuration);
  const [durationIsProgressive, setDurationIsProgressive] = useState(false);
  const [isSeeking, setIsSeeking] = useState(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [autoMutedNotice, setAutoMutedNotice] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const autoplayBlockedRef = useRef(false);
  autoplayBlockedRef.current = autoplayBlocked;
  const [statusMessage, setStatusMessage] = useState(initialPlan[0]?.stageMessage || 'Connecting...');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(() =>
    typeof settings.playerVolume === 'number' && Number.isFinite(settings.playerVolume)
      ? Math.max(0, Math.min(1, settings.playerVolume))
      : 1
  );
  const [isMuted, setIsMuted] = useState(() => Boolean(settings.playerMuted));
  const [playbackRate, setPlaybackRate] = useState(() =>
    typeof settings.playerPlaybackRate === 'number' &&
    SPEED_OPTIONS.includes(settings.playerPlaybackRate)
      ? settings.playerPlaybackRate
      : 1
  );
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const isMutedRef = useRef(isMuted);
  isMutedRef.current = isMuted;
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const autoMutedNoticeRef = useRef(autoMutedNotice);
  autoMutedNoticeRef.current = autoMutedNotice;

  // Keep embedded/fullscreen players synchronized with persisted player settings
  useEffect(() => {
    const nextVol =
      typeof settings.playerVolume === 'number' && Number.isFinite(settings.playerVolume)
        ? Math.max(0, Math.min(1, settings.playerVolume))
        : 1;
    const nextMuted = Boolean(settings.playerMuted);
    const nextRate =
      typeof settings.playerPlaybackRate === 'number' &&
      SPEED_OPTIONS.includes(settings.playerPlaybackRate)
        ? settings.playerPlaybackRate
        : 1;

    setVolume(nextVol);
    if (!autoMutedNoticeRef.current) {
      setIsMuted(nextMuted);
    }
    setPlaybackRate(nextRate);

    const v = videoRef.current;
    if (v) {
      v.volume = nextVol;
      if (!autoMutedNoticeRef.current) {
        v.muted = nextMuted;
      }
      if (media.type !== 'live') {
        v.playbackRate = nextRate;
      }
    }
  }, [settings.playerVolume, settings.playerMuted, settings.playerPlaybackRate, media.type]);

  const [aspectRatio, setAspectRatio] = useState<AspectRatioMode>(settings.defaultAspectRatio);
  const [isFullscreen, setIsFullscreen] = useState(() =>
    typeof document !== 'undefined' ? Boolean(document.fullscreenElement) : false
  );
  const [isMobileLandscapeLocked, setIsMobileLandscapeLocked] = useState(false);
  const [mobileScreenOrientation, setMobileScreenOrientation] =
    useState<MobileScreenOrientationMode | null>(null);
  const [isTouchDevice, setIsTouchDevice] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false
  );
  const lastPointerTypeRef = useRef<string>('mouse');
  const revealOnlyTapRef = useRef(false);
  const [controlsVisible, setControlsVisible] = useState(true);

  // Track controls
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [currentQuality, setCurrentQuality] = useState<number>(-1);
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [currentAudioTrack, setCurrentAudioTrack] = useState<number>(0);
  const [selectedAudioIndex, setSelectedAudioIndex] = useState<number>(0);
  const [isAudioProbing, setIsAudioProbing] = useState(false);
  const [audioWarningMessage, setAudioWarningMessage] = useState<string | null>(null);
  const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrackOption[]>([]);
  const [currentSubtitleTrack, setCurrentSubtitleTrack] = useState<number>(-1);
  const [localSubRawVtt, setLocalSubRawVtt] = useState<string | null>(null);
  const [localSubLabel, setLocalSubLabel] = useState<string>('');
  const [embeddedSubRawVtt, setEmbeddedSubRawVtt] = useState<string | null>(null);
  const [activeCustomSubUrl, setActiveCustomSubUrl] = useState<string | null>(null);
  const [isSubtitleLoading, setIsSubtitleLoading] = useState(false);
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const isScrubbingRef = useRef(false);

  const probedCacheRef = useRef<Map<string, StreamProbeResult>>(new Map());
  const embeddedSubCacheRef = useRef<
    Map<string, { vtt: string; coveredFrom: number; complete: boolean }>
  >(new Map());
  const subExtractAbortRef = useRef<AbortController | null>(null);
  const hasUserSelectedAudioRef = useRef(false);
  const hasRenderedVideoFrameRef = useRef(false);
  const silentAudioEscalatedRef = useRef(false);
  const audioFixFailedRef = useRef(false);

  // Menus & Overlays
  const [openMenu, setOpenMenu] = useState<'none' | 'settings' | 'subtitles' | 'audio'>('none');
  const [videoDims, setVideoDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const [hasPlaybackStarted, setHasPlaybackStarted] = useState(false);
  const [hasEnded, setHasEnded] = useState(false);
  const [seekFeedback, setSeekFeedback] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const isLive = media.type === 'live';
  const mediaTypeRef = useRef(media.type);
  mediaTypeRef.current = media.type;
  const isAudioOnlyRadio =
    isLive &&
    (media.channel?.normalizedCategory === 'Music' ||
      /\b(radio|radyo|fm)\b/i.test(media.title));
  const isRemuxSeekingEngine = activeEngine === 'audiofix' || activeEngine === 'transcode';
  const engineOverrideRef = useRef(engineOverride);
  engineOverrideRef.current = engineOverride;
  const effectiveFfmpegRef = useRef(effectiveFfmpegAvailable);
  effectiveFfmpegRef.current = effectiveFfmpegAvailable;
  const probeFfmpegRef = useRef(probeFfmpegAvailable);
  probeFfmpegRef.current = probeFfmpegAvailable;
  const knownDurationRef = useRef(knownDuration);
  knownDurationRef.current = knownDuration;
  const durationIsProgressiveRef = useRef(durationIsProgressive);
  durationIsProgressiveRef.current = durationIsProgressive;
  const streamStartOffsetRef = useRef(streamStartOffset);
  streamStartOffsetRef.current = streamStartOffset;
  const activeEngineRef = useRef(activeEngine);
  activeEngineRef.current = activeEngine;
  const activeUrlRef = useRef(activeUrl);
  activeUrlRef.current = activeUrl;
  const isRemuxSeekingEngineRef = useRef(isRemuxSeekingEngine);
  isRemuxSeekingEngineRef.current = isRemuxSeekingEngine;
  const isAudioOnlyRadioRef = useRef(isAudioOnlyRadio);
  isAudioOnlyRadioRef.current = isAudioOnlyRadio;
  const autoPlayNextEpisodeRef = useRef(settings.autoPlayNextEpisode);
  autoPlayNextEpisodeRef.current = settings.autoPlayNextEpisode;
  const selectedAudioIndexRef = useRef(selectedAudioIndex);
  selectedAudioIndexRef.current = selectedAudioIndex;
  const isCompatibilityModeActive =
    activeEngine === 'transcode' || activeEngine === 'transcode_ts';
  const { effectiveDuration, durationReliable } = resolveEffectiveDurationState({
    isRemuxSeekingEngine,
    knownDuration,
    knownDurationSource,
    videoDuration: duration,
    durationIsProgressive,
  });
  const liveDisplayTime = isRemuxSeekingEngine ? streamStartOffset + currentTime : currentTime;
  const displayTime = scrubTime !== null ? scrubTime : liveDisplayTime;

  const updateKnownDuration = useCallback((dur: number, source: KnownDurationSource) => {
    const normalizedDur = dur > 0 && Number.isFinite(dur) ? dur : 0;
    const nextSource: KnownDurationSource = normalizedDur > 0 ? source : 'none';
    knownDurationSourceRef.current = nextSource;
    knownDurationRef.current = normalizedDur;
    latestDurRef.current = normalizedDur;
    setKnownDurationSource(nextSource);
    setKnownDuration(normalizedDur);
  }, []);

  const detachVideoForRemuxTransition = useCallback(() => {
    mountIdRef.current += 1;
    const v = videoRef.current;
    if (v) {
      v.pause();
      v.removeAttribute('src');
      try {
        v.srcObject = null;
      } catch {
        // ignore
      }
    }
  }, []);

  const clearResumeSeekTimer = useCallback(() => {
    if (resumeSeekTimerRef.current !== null) {
      window.clearTimeout(resumeSeekTimerRef.current);
      resumeSeekTimerRef.current = null;
    }
  }, []);

  const clearWaitingStallTimer = useCallback(() => {
    if (waitingStallTimerRef.current !== null) {
      window.clearTimeout(waitingStallTimerRef.current);
      waitingStallTimerRef.current = null;
    }
  }, []);

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current !== null) {
      window.clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
    clearResumeSeekTimer();
    clearWaitingStallTimer();
  }, [clearResumeSeekTimer, clearWaitingStallTimer]);

  const destroyEngines = useCallback(() => {
    // Bump mount ID BEFORE tearing down media engines so any async error callback from teardown is ignored
    mountIdRef.current += 1;
    clearWatchdog();
    deferredProbeTriggerRef.current = null;
    if (probeAbortRef.current) {
      try {
        probeAbortRef.current.abort();
      } catch {
        // ignore
      }
      probeAbortRef.current = null;
    }
    if (subExtractAbortRef.current) {
      try {
        subExtractAbortRef.current.abort();
      } catch {
        // ignore
      }
      subExtractAbortRef.current = null;
    }

    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        // ignore
      }
      hlsRef.current = null;
    }
    if (mpegtsRef.current) {
      try {
        mpegtsRef.current.pause();
        mpegtsRef.current.unload();
        mpegtsRef.current.detachMediaElement();
        mpegtsRef.current.destroy();
      } catch {
        // ignore
      }
      mpegtsRef.current = null;
    }
    if (dashRef.current) {
      try {
        dashRef.current.reset();
      } catch {
        // ignore
      }
      dashRef.current = null;
    }
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      try {
        video.srcObject = null;
      } catch {
        // ignore
      }
    }
  }, [clearWatchdog]);

  // Reset playback plan only when selected media or global engine default changes (skip redundant initial mount reset)
  useEffect(() => {
    const nextPlanKey = `${media.id}::${media.streamUrl}::${settings.defaultEngine}`;
    if (initializedPlanKeyRef.current === nextPlanKey) {
      return;
    }
    initializedPlanKeyRef.current = nextPlanKey;

    const plan = buildFallbackPlan(
      media,
      settings.defaultEngine,
      effectiveFfmpegRef.current,
      isAndroidRuntimeRef.current
    );
    const initialResume = shouldResumeFromPosition(isLive, media.resumePosition)
      ? Math.floor(media.resumePosition!)
      : 0;
    const firstEngine = plan[0]?.engine || 'direct';
    planRef.current = plan;
    stepIndexRef.current = 0;
    lastSavedTimeRef.current = 0;
    pendingRemuxSeekRef.current = false;
    pendingResumeTargetRef.current = initialResume;
    resumeTempMutedRef.current = false;
    resumeRetryCountRef.current = 0;
    latestPosRef.current = initialResume;
    latestDurRef.current = media.movie?.durationSeconds || media.episode?.durationSeconds || 0;
    hasPlayedCurrentAttemptRef.current = false;
    hasEndedRef.current = false;
    isAdvancingNextRef.current = false;

    setHasPlaybackStarted(false);
    setHasEnded(false);
    setIsSeeking(false);
    setErrorMessage(null);
    setGeoBlockedDetected(false);
    setNextCountdown(null);
    setAutoMutedNotice(false);
    autoplayBlockedRef.current = false;
    setAutoplayBlocked(false);
    setQualities([]);
    setAudioTracks([]);
    setCurrentAudioTrack(0);
    setSelectedAudioIndex(0);
    hasUserSelectedAudioRef.current = false;
    hasRenderedVideoFrameRef.current = false;
    setIsAudioProbing(false);
    setAudioWarningMessage(null);
    silentAudioEscalatedRef.current = false;
    audioFixFailedRef.current = false;
    setSubtitleTracks([]);
    setCurrentQuality(-1);
    setCurrentSubtitleTrack(-1);
    setLocalSubRawVtt(null);
    setLocalSubLabel('');
    setEmbeddedSubRawVtt(null);
    setActiveCustomSubUrl(null);
    setSubtitleError(null);
    setIsSubtitleLoading(false);
    setScrubTime(null);
    isScrubbingRef.current = false;
    setCurrentTime(0);
    setDuration(0);
    setBufferedEnd(0);
    rawDurLastRef.current = 0;
    rawDurGrowthCountRef.current = 0;
    durationIsProgressiveRef.current = false;
    setDurationIsProgressive(false);
    setVideoDims({ w: 0, h: 0 });
    setEngineOverride(settings.defaultEngine);
    setStreamStartOffset(
      firstEngine === 'audiofix' || firstEngine === 'transcode' ? initialResume : 0
    );
    const metaDuration = media.movie?.durationSeconds || media.episode?.durationSeconds || 0;
    updateKnownDuration(metaDuration, metaDuration > 0 ? 'metadata' : 'none');
    setActiveEngine(firstEngine);
    setActiveUrl(plan[0]?.url || media.streamUrl);
    setActiveStepUseProxy(plan[0]?.useProxy ?? true);
    setStatusMessage(plan[0]?.stageMessage || 'Connecting...');
    setReloadNonce((n) => n + 1);
  }, [media, settings.defaultEngine, isLive, updateKnownDuration]);

  // Refresh fallback plan in-place when FFmpeg availability is detected asynchronously without tearing down active playback
  useEffect(() => {
    const updatedPlan = buildFallbackPlan(
      media,
      engineOverride,
      effectiveFfmpegAvailable,
      isAndroidRuntime
    );
    planRef.current = updatedPlan;
    const matchedIdx = updatedPlan.findIndex(
      (step) => step.engine === activeEngineRef.current && step.url === activeUrlRef.current
    );
    if (matchedIdx >= 0) {
      stepIndexRef.current = matchedIdx;
    } else if (stepIndexRef.current >= updatedPlan.length) {
      stepIndexRef.current = Math.max(0, updatedPlan.length - 1);
    }
  }, [effectiveFfmpegAvailable, engineOverride, media, isAndroidRuntime]);

  // Synchronize custom <track> WebVTT blob URL with remux seek offset (never reloads <video>)
  useEffect(() => {
    const rawVtt =
      currentSubtitleTrack === 999
        ? localSubRawVtt
        : currentSubtitleTrack >= 1000
          ? embeddedSubRawVtt
          : null;
    if (!rawVtt) {
      setActiveCustomSubUrl(null);
      return;
    }
    const offset = isRemuxSeekingEngine ? streamStartOffset : 0;
    const shifted = shiftVttTimestamps(rawVtt, offset);
    const blobUrl = URL.createObjectURL(new Blob([shifted], { type: 'text/vtt;charset=utf-8' }));
    setActiveCustomSubUrl(blobUrl);
    return () => {
      URL.revokeObjectURL(blobUrl);
    };
  }, [currentSubtitleTrack, localSubRawVtt, embeddedSubRawVtt, isRemuxSeekingEngine, streamStartOffset]);

  // Ensure Chromium displays active custom <track> when mounted or switched
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const syncTrackModes = () => {
      const tracks = v.textTracks;
      if (!tracks || tracks.length === 0) return;
      for (let i = 0; i < tracks.length; i += 1) {
        const tt = tracks[i];
        if (currentSubtitleTrack === -1) {
          tt.mode = 'hidden';
        } else if (currentSubtitleTrack >= 999) {
          // Custom uploaded/embedded <track> is mounted alone when >= 999
          if (activeCustomSubUrl && (tt.label === activeCustomSubLabel || tracks.length === 1)) {
            tt.mode = 'showing';
          }
        }
      }
    };
    const activeCustomSubLabel =
      currentSubtitleTrack === 999
        ? localSubLabel || 'Loaded Subtitle'
        : subtitleTracks.find((s) => s.id === currentSubtitleTrack)?.label || 'Subtitle';
    syncTrackModes();
    const timer = window.setTimeout(syncTrackModes, 80);
    return () => window.clearTimeout(timer);
  }, [activeCustomSubUrl, currentSubtitleTrack, localSubLabel, subtitleTracks]);

  // Self-healing fallback cascade (advances silently through every compatible stream path before showing an error)
  const escalateFallback = useCallback(
    (reason: string, isGeoError = false) => {
      clearWatchdog();
      resumeTempMutedRef.current = false;
      const curEngine = activeEngineRef.current;
      if (isGeoError || /451|403|456|geo|region|bölge|country/i.test(reason)) {
        setGeoBlockedDetected(true);
      }
      if (curEngine === 'audiofix' || curEngine === 'transcode' || curEngine === 'transcode_ts') {
        audioFixFailedRef.current = true;
      }

      const plan = planRef.current;
      const nextIdx = stepIndexRef.current + 1;

      if (nextIdx < plan.length) {
        const nextStep = plan[nextIdx];
        console.warn('[IPFLIX Player] Escalating playback engine:', {
          from: curEngine,
          to: nextStep.engine,
          reason,
        });
        stepIndexRef.current = nextIdx;
        detachVideoForRemuxTransition();
        hasEndedRef.current = false;
        setHasEnded(false);
        setNextCountdown(null);
        const resumePos = Math.floor(
          Math.max(0, latestPosRef.current, !isLive ? pendingResumeTargetRef.current : 0)
        );
        if (!isLive && resumePos >= 2) {
          pendingResumeTargetRef.current = resumePos;
          latestPosRef.current = resumePos;
          if (nextStep.engine === 'audiofix' || nextStep.engine === 'transcode') {
            setStreamStartOffset(resumePos);
          }
        }
        setCurrentTime(0);
        setBufferedEnd(0);
        setStatusMessage(nextStep.stageMessage || 'Optimizing playback...');
        setActiveUrl(nextStep.url);
        setActiveEngine(nextStep.engine);
        setActiveStepUseProxy(nextStep.useProxy);
        setReloadNonce((n) => n + 1);
        return;
      }

      console.error('[IPFLIX Player] Playback failed with no remaining fallback steps:', {
        engine: curEngine,
        reason,
        audioFixFailed: audioFixFailedRef.current,
      });
      setHasEnded(false);
      setNextCountdown(null);
      setIsBuffering(false);
      setErrorMessage(audioFixFailedRef.current ? tRef.current('player.audioFixFailed') : reason);
    },
    [clearWatchdog, detachVideoForRemuxTransition, isLive]
  );

  const escalateFallbackRef = useRef(escalateFallback);
  useEffect(() => {
    escalateFallbackRef.current = escalateFallback;
  }, [escalateFallback]);

  const triggerEscalationForMount = useCallback(
    (mountId: number, reason: string, isGeoError = false) => {
      if (mountId !== mountIdRef.current || escalatedMountIdRef.current === mountId) {
        return;
      }
      escalatedMountIdRef.current = mountId;
      escalateFallbackRef.current(reason, isGeoError);
    },
    []
  );

  // Main Playback Engine Mount Effect
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    destroyEngines();
    const myMountId = mountIdRef.current;
    hasPlayedCurrentAttemptRef.current = false;
    hasRenderedVideoFrameRef.current = false;
    hasEndedRef.current = false;
    setHasPlaybackStarted(false);
    setHasEnded(false);
    rawDurLastRef.current = 0;
    rawDurGrowthCountRef.current = 0;
    setDurationIsProgressive(false);
    setDuration(0);

    setErrorMessage(null);
    autoplayBlockedRef.current = false;
    setAutoplayBlocked(false);
    setIsBuffering(true);

    const ua = media.userAgent || settings.defaultUserAgent;
    const ref = media.referer;
    const proxiedUrl = buildProxiedStreamUrl(activeUrl, {
      useProxy: activeStepUseProxy,
      userAgent: ua,
      referer: ref,
      isLocalBlob: Boolean(media.isLocalBlob || media.isOfflineDownload),
    });

    const isStale = () => myMountId !== mountIdRef.current;

    const tryAutoPlay = () => {
      if (isStale()) return;
      // Apply persisted volume, mute state, and playback rate before starting playback
      video.volume = Math.max(0, Math.min(1, volumeRef.current));
      video.muted = isMutedRef.current || resumeTempMutedRef.current;
      video.playbackRate = isLive ? 1 : playbackRateRef.current;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err: unknown) => {
          if (isStale()) return;
          const errName = err instanceof Error ? err.name : '';
          if (errName === 'NotAllowedError') {
            // Browser autoplay policy temporarily muted this attempt — do NOT overwrite saved preference
            video.muted = true;
            setIsMuted(true);
            setAutoMutedNotice(true);
            video.play().catch(() => {
              if (isStale()) return;
              setIsPlaying(false);
              setIsBuffering(false);
              autoplayBlockedRef.current = true;
              setAutoplayBlocked(true);
            });
          } else if (errName === 'NotSupportedError') {
            console.warn('[IPFLIX Player] video.play() NotSupportedError; escalating.', err);
            triggerEscalationForMount(myMountId, 'Video format requires compatibility playback.');
          } else if (errName !== 'AbortError') {
            console.warn('[IPFLIX Player] video.play() rejected:', err);
            setIsPlaying(false);
          }
        });
      }
    };

    const restoreTempResumeMute = () => {
      if (resumeTempMutedRef.current) {
        resumeTempMutedRef.current = false;
        if (!autoMutedNoticeRef.current) {
          video.muted = isMutedRef.current;
        }
      }
    };

    // Start the video stream reliably FIRST (for direct/hls/dash), then seek cleanly to saved resume target.
    // Includes bounded timeout + controlled 1x retry + fallback escalation or error state (no infinite spinner).
    let resumeCleanup: (() => void) | null = null;
    const attachDeferredResumeSeek = (seekInvoker: (targetSec: number) => void) => {
      const requestedTarget = !isLive ? pendingResumeTargetRef.current : 0;
      if (requestedTarget < 2) return;

      resumeTempMutedRef.current = true;
      video.muted = true;

      let startupPhaseDone = false;
      let seekAttemptActive = false;
      let activeSeekTarget = requestedTarget;
      let seekableGraceTimer: number | null = null;

      const cleanupListeners = () => {
        if (seekableGraceTimer !== null) {
          window.clearTimeout(seekableGraceTimer);
          seekableGraceTimer = null;
        }
        clearResumeSeekTimer();
        video.removeEventListener('loadeddata', onStreamReady);
        video.removeEventListener('canplay', onStreamReady);
        video.removeEventListener('playing', onStreamReady);
        video.removeEventListener('seeked', onResumeSeeked);
      };

      const finishResumeCleanly = (landedTime?: number) => {
        cleanupListeners();
        pendingResumeTargetRef.current = 0;
        resumeRetryCountRef.current = 0;
        if (typeof landedTime === 'number' && landedTime >= 2) {
          latestPosRef.current = landedTime;
        }
        restoreTempResumeMute();
        hasPlayedCurrentAttemptRef.current = true;
        hasEndedRef.current = false;
        setHasPlaybackStarted(true);
        setHasEnded(false);
        clearWatchdog();
        setIsBuffering(false);
        setErrorMessage(null);
        deferredProbeTriggerRef.current?.();
        if (video.paused && !autoplayBlockedRef.current) {
          tryAutoPlay();
        }
      };

      const handleResumeFailure = (reasonTr: string, reasonEn: string) => {
        if (isStale()) return;
        const action = decideResumeFailureRecovery({
          retryCount: resumeRetryCountRef.current,
          hasMoreFallbackSteps: stepIndexRef.current + 1 < planRef.current.length,
        });

        if (action === 'retry_seek') {
          resumeRetryCountRef.current += 1;
          const retryTarget = Math.max(2, activeSeekTarget - 1);
          activeSeekTarget = retryTarget;
          setStatusMessage('Retrying resume position...');
          armSeekWatchdog();
          try {
            seekInvoker(retryTarget);
          } catch {
            // Let watchdog / next failure escalate
          }
          return;
        }

        cleanupListeners();
        restoreTempResumeMute();
        const localizedReason = isTrRef.current ? reasonTr : reasonEn;
        // Keep pendingResumeTargetRef & latestPosRef intact so saved progress is never wiped
        if (action === 'escalate_fallback') {
          triggerEscalationForMount(myMountId, localizedReason);
        } else {
          console.error('[IPFLIX Player] Resume seek failed without fallback:', localizedReason);
          clearWatchdog();
          setIsBuffering(false);
          setErrorMessage(localizedReason);
        }
      };

      const armSeekWatchdog = () => {
        clearResumeSeekTimer();
        resumeSeekTimerRef.current = window.setTimeout(() => {
          if (isStale() || pendingResumeTargetRef.current < 2) return;
          handleResumeFailure(
            'Kaldığınız konuma ilerlenemedi. Tekrar deneyebilir veya baştan başlatabilirsiniz.',
            'Could not advance to saved resume position.'
          );
        }, RESUME_SEEK_TIMEOUT_MS);
      };

      const executeSeek = () => {
        if (isStale() || seekAttemptActive || pendingResumeTargetRef.current < 2) return;
        seekAttemptActive = true;
        const knownDur = Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : latestDurRef.current;
        const safeTarget = clampResumeTarget(pendingResumeTargetRef.current, knownDur);
        if (safeTarget === null) {
          finishResumeCleanly();
          return;
        }
        activeSeekTarget = safeTarget;
        clearWatchdog();
        setStatusMessage('Resuming playback...');
        setIsBuffering(true);
        armSeekWatchdog();
        try {
          seekInvoker(safeTarget);
        } catch {
          handleResumeFailure(
            'Kaldığınız konuma atlanırken hata oluştu.',
            'Failed to seek to saved resume position.'
          );
        }
      };

      const onStreamReady = () => {
        if (isStale() || startupPhaseDone || pendingResumeTargetRef.current < 2) return;
        if (video.readyState < 2) return;

        const hasSeekable = video.seekable && video.seekable.length > 0 && video.seekable.end(0) > 1;
        if (!hasSeekable && activeEngine === 'direct' && seekableGraceTimer === null) {
          seekableGraceTimer = window.setTimeout(() => {
            seekableGraceTimer = null;
            if (!isStale() && !startupPhaseDone && pendingResumeTargetRef.current >= 2) {
              const seekableAfterGrace =
                video.seekable && video.seekable.length > 0 && video.seekable.end(0) > 1;
              if (!seekableAfterGrace && stepIndexRef.current + 1 < planRef.current.length) {
                console.warn(
                  '[IPFLIX Player] Direct stream reported empty seekable range during resume; escalating.'
                );
                cleanupListeners();
                restoreTempResumeMute();
                triggerEscalationForMount(
                  myMountId,
                  'Stream source does not support direct seeking.'
                );
                return;
              }
              startupPhaseDone = true;
              executeSeek();
            }
          }, 450);
          return;
        }

        startupPhaseDone = true;
        if (seekableGraceTimer !== null) {
          window.clearTimeout(seekableGraceTimer);
          seekableGraceTimer = null;
        }
        executeSeek();
      };

      const onResumeSeeked = () => {
        if (isStale() || !seekAttemptActive || pendingResumeTargetRef.current < 2) return;
        const currentPos = video.currentTime || 0;
        // Guard against providers ignoring HTTP Range and snapping currentTime back to ~0
        if (currentPos < 1.5 && activeSeekTarget >= 10) {
          handleResumeFailure(
            'Yayın kaynağı bu noktaya sarmayı desteklemiyor.',
            'Stream source did not seek to saved position.'
          );
          return;
        }
        finishResumeCleanly(currentPos);
      };

      video.addEventListener('loadeddata', onStreamReady);
      video.addEventListener('canplay', onStreamReady);
      video.addEventListener('playing', onStreamReady);
      video.addEventListener('seeked', onResumeSeeked);
      if (video.readyState >= 2) {
        onStreamReady();
      }
      resumeCleanup = cleanupListeners;
    };

    const watchdogMs =
      activeEngine === 'transcode' || activeEngine === 'transcode_ts'
        ? 22000
        : activeEngine === 'audiofix'
        ? 18000
        : 9500;

    watchdogTimerRef.current = window.setTimeout(() => {
      if (
        isStale() ||
        hasPlayedCurrentAttemptRef.current ||
        autoplayBlockedRef.current ||
        resumeSeekTimerRef.current !== null
      ) {
        return;
      }
      console.warn('[IPFLIX Player] Connection watchdog triggered:', {
        engine: activeEngine,
        readyState: video.readyState,
        networkState: video.networkState,
      });
      triggerEscalationForMount(
        myMountId,
        isTrRef.current ? 'Yayın bağlantısı zaman aşımına uğradı.' : 'Stream timed out while connecting.'
      );
    }, watchdogMs);

    // Deferred non-blocking FFprobe inspection:
    // Waits until the stream connects reliably before launching FFprobe so dual-connection
    // Xtream panels (e.g. max_connections=1) never deadlock during resume/playback startup.
    let probeStarted = false;
    let probeFallbackTimer: number | null = null;
    if (!media.isLocalBlob && !media.isOfflineDownload && !activeUrl.startsWith('blob:')) {
      const applyProbeResult = (res: StreamProbeResult) => {
        if (isStale()) return;
        if (res.ffmpegAvailable) {
          if (!probeFfmpegRef.current) {
            setProbeFfmpegAvailable(true);
          }
          onFfmpegDetectedRef.current?.();
        }
        if (!res.ok || !res.probed) return;
        if (
          res.duration &&
          res.duration > 0 &&
          shouldAcceptProbeDuration(knownDurationSourceRef.current, knownDurationRef.current, res.duration)
        ) {
          updateKnownDuration(res.duration, 'probe');
        }
        if (res.audioTracks && res.audioTracks.length > 0) {
          const hlsNativeTracks = hlsRef.current?.audioTracks?.length || 0;
          const dashNativeTracks = dashRef.current
            ? dashRef.current.getTracksFor('audio')?.length || 0
            : 0;
          if (hlsNativeTracks <= 1 && dashNativeTracks <= 1) {
            const hasDistinctMetadata = res.audioTracks.some(
              (tr) => Boolean(tr.language) || (Boolean(tr.title) && !isGenericAudioTitle(tr.title!))
            );
            // Multi-bitrate HLS master playlists emit 1 audio stream per video quality level in ffprobe;
            // collapse them to a single audio option unless distinct languages/titles are present.
            const effectiveTracks =
              activeEngine === 'hls' && res.audioTracks.length > 1 && !hasDistinctMetadata
                ? [res.audioTracks[0]]
                : res.audioTracks;
            setAudioTracks(
              effectiveTracks.map((tr) => formatAudioTrackOptionLabel(tr, isTrRef.current))
            );
            const activeTrackIdx =
              hasUserSelectedAudioRef.current ||
              activeEngine === 'audiofix' ||
              activeEngine === 'transcode'
                ? selectedAudioIndexRef.current
                : effectiveTracks.find((tr) => tr.isDefault)?.index ?? 0;
            setCurrentAudioTrack(activeTrackIdx);
          }
        }
        if (res.subtitleTracks && res.subtitleTracks.length > 0) {
          const hlsNativeSubs = hlsRef.current?.subtitleTracks?.length || 0;
          const dashNativeSubs = dashRef.current
            ? dashRef.current.getTracksFor('text')?.length || 0
            : 0;
          if (hlsNativeSubs === 0 && dashNativeSubs === 0) {
            setSubtitleTracks(
              res.subtitleTracks.map((tr) => formatSubtitleTrackOptionLabel(tr, isTrRef.current))
            );
          }
        }
        const canUseFfmpeg = effectiveFfmpegRef.current || Boolean(res.ffmpegAvailable);
        if (
          (res.needsAudioFix || res.needsTranscode) &&
          activeEngine !== 'audiofix' &&
          activeEngine !== 'transcode' &&
          activeEngine !== 'transcode_ts'
        ) {
          if (canUseFfmpeg && engineOverrideRef.current === 'auto') {
            const targetEngine: ActiveEngine = res.needsTranscode
              ? isLive
                ? 'transcode_ts'
                : 'transcode'
              : 'audiofix';
            const chosenTrackIdx = hasUserSelectedAudioRef.current
              ? selectedAudioIndexRef.current
              : res.audioTracks?.find((tr) => tr.isDefault)?.index ?? 0;
            const resumePos = Math.floor(
              Math.max(
                0,
                pendingResumeTargetRef.current >= 2 ? pendingResumeTargetRef.current : 0,
                video.currentTime || 0,
                latestPosRef.current
              )
            );
            detachVideoForRemuxTransition();
            hasEndedRef.current = false;
            setHasEnded(false);
            setNextCountdown(null);
            if (!isLive && resumePos >= 5) {
              pendingResumeTargetRef.current = resumePos;
              setStreamStartOffset(resumePos);
              latestPosRef.current = resumePos;
            } else {
              pendingResumeTargetRef.current = 0;
              setStreamStartOffset(0);
              latestPosRef.current = 0;
            }
            const matchingPlanIdx = planRef.current.findIndex(
              (s) => s.engine === targetEngine && s.url === activeUrl
            );
            if (matchingPlanIdx >= 0) {
              stepIndexRef.current = matchingPlanIdx;
            }
            setCurrentTime(0);
            setBufferedEnd(0);
            setSelectedAudioIndex(chosenTrackIdx);
            setCurrentAudioTrack(chosenTrackIdx);
            setActiveEngine(targetEngine);
            setActiveStepUseProxy(true);
            setStatusMessage(
              res.needsTranscode
                ? 'Preparing high-compatibility playback...'
                : 'Optimizing audio and video...'
            );
            setReloadNonce((n) => n + 1);
          } else if (!canUseFfmpeg) {
            setAudioWarningMessage(
              tRef.current('player.audioUnsupportedNoFfmpeg', {
                codec: (res.audioCodec || 'AC3/DTS').toUpperCase(),
              })
            );
          }
        }
      };

      const cachedProbe = probedCacheRef.current.get(activeUrl);
      if (cachedProbe) {
        setIsAudioProbing(false);
        applyProbeResult(cachedProbe);
      } else {
        const triggerProbeNow = () => {
          if (probeStarted || isStale()) return;
          probeStarted = true;
          if (probeFallbackTimer !== null) {
            window.clearTimeout(probeFallbackTimer);
            probeFallbackTimer = null;
          }
          const controller = new AbortController();
          probeAbortRef.current = controller;
          setIsAudioProbing(true);
          void probeStream(activeUrl, ua, ref, controller.signal)
            .then((res) => {
              if (res.ok && res.probed) {
                probedCacheRef.current.set(activeUrl, res);
              }
              applyProbeResult(res);
            })
            .finally(() => {
              if (!isStale()) setIsAudioProbing(false);
            });
        };

        deferredProbeTriggerRef.current = triggerProbeNow;

        // Only allow pre-playback fallback probe when NOT actively resuming and NOT in remux/transcode,
        // so direct streams with incompatible audio still surface warnings if metadata stalls.
        if (
          activeEngine !== 'audiofix' &&
          activeEngine !== 'transcode' &&
          activeEngine !== 'transcode_ts' &&
          pendingResumeTargetRef.current < 2
        ) {
          probeFallbackTimer = window.setTimeout(
            () => {
              if (!isStale() && !probeStarted && video.readyState >= 1) {
                triggerProbeNow();
              }
            },
            isAndroidRuntimeRef.current ? 900 : 2200
          );
        }
      }
    } else {
      setIsAudioProbing(false);
    }

    const cleanupMount = () => {
      if (probeFallbackTimer !== null) {
        window.clearTimeout(probeFallbackTimer);
        probeFallbackTimer = null;
      }
      resumeCleanup?.();
      resumeCleanup = null;
      destroyEngines();
    };

    // 1. Live MPEG-TS H.264/AAC MSE Transcode Mode (continuous auto-cleaning Live TV buffer!)
    if (activeEngine === 'transcode_ts') {
      const remuxTsUrl = buildRemuxUrl(activeUrl, {
        mode: 'transcode',
        format: 'ts',
        userAgent: ua,
        referer: ref,
        isLive: true,
        audioIndex: selectedAudioIndexRef.current,
      });
      if (mpegts.isSupported()) {
        try {
          const player = mpegts.createPlayer(
            {
              type: 'mpegts',
              isLive: true,
              url: remuxTsUrl,
              cors: true,
            },
            {
              enableWorker: false,
              lazyLoad: false,
              enableStashBuffer: true,
              stashInitialSize: settings.lowBandwidthMode ? 128 : 256,
              liveBufferLatencyChasing: false,
              autoCleanupSourceBuffer: true,
            }
          );
          mpegtsRef.current = player;
          player.attachMediaElement(video);
          player.load();

          player.on(mpegts.Events.ERROR, (_type, _detail, info) => {
            if (isStale()) return;
            const code =
              info && typeof info === 'object' && 'code' in info && info.code
                ? Number(info.code)
                : 0;
            const isGeo = code === 451 || code === 403 || code === 456 || code === 401;
            triggerEscalationForMount(myMountId, 'Live compatibility stream interrupted.', isGeo);
          });

          player.on(mpegts.Events.LOADING_COMPLETE, () => {
            if (isStale() || hasPlayedCurrentAttemptRef.current) return;
            triggerEscalationForMount(myMountId, 'Live stream ended before playback started.');
          });

          tryAutoPlay();
        } catch {
          triggerEscalationForMount(myMountId, 'Could not start live compatibility stream.');
        }
      } else {
        triggerEscalationForMount(myMountId, 'Live MSE stream not supported.');
      }

      return cleanupMount;
    }

    // 2. Server-Side FFmpeg Fragmented MP4 Remux / Universal Transcode (VOD & Live fallback)
    if (activeEngine === 'audiofix' || activeEngine === 'transcode') {
      const probedForUrl = probedCacheRef.current.get(activeUrl);
      const isTsUrl = /\.ts(\?|$)/i.test(activeUrl);
      const videoVerifiedCompatible = Boolean(
        activeEngine === 'audiofix' &&
          probedForUrl?.probed &&
          !probedForUrl.needsTranscode &&
          !isTsUrl &&
          !probedForUrl.formatName?.includes('mpegts')
      );
      const remuxUrl = buildRemuxUrl(activeUrl, {
        mode: activeEngine,
        format: 'mp4',
        userAgent: ua,
        referer: ref,
        startSeconds: isLive ? 0 : streamStartOffsetRef.current,
        isLive,
        audioIndex: selectedAudioIndexRef.current,
        fastStart: streamStartOffsetRef.current > 0 || hasUserSelectedAudioRef.current,
        videoVerifiedCompatible,
      });
      video.src = remuxUrl;
      video.load();
      tryAutoPlay();
      return cleanupMount;
    }

    // 3. Adaptive HLS (.m3u8)
    if (activeEngine === 'hls') {
      if (Hls.isSupported()) {
        let mediaRecoveryCount = 0;
        const hls = new Hls({
          enableWorker: false,
          lowLatencyMode: false,
          backBufferLength: isLive ? 30 : 90,
          maxBufferLength: settings.lowBandwidthMode ? 15 : 35,
          maxMaxBufferLength: settings.lowBandwidthMode ? 30 : 60,
          startLevel: settings.lowBandwidthMode ? 0 : -1,
          manifestLoadingMaxRetry: 1,
          levelLoadingMaxRetry: 2,
          fragLoadingMaxRetry: 2,
        });
        hlsRef.current = hls;

        hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
          if (isStale()) return;
          const lvlOpts: QualityOption[] = [
            { id: -1, label: 'Auto' },
            ...data.levels.map((l, idx) => ({
              id: idx,
              label: l.height ? `${l.height}p` : `${Math.round((l.bitrate || 0) / 1000)} kbps`,
            })),
          ];
          setQualities(data.levels.length > 1 ? lvlOpts : []);
          tryAutoPlay();
        });

        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) => {
          if (isStale()) return;
          if (data.audioTracks.length > 0) {
            setAudioTracks(
              data.audioTracks.map((tr, idx) => {
                const rawCh = tr.attrs?.CHANNELS ? parseInt(String(tr.attrs.CHANNELS), 10) : undefined;
                const hlsLang = tr.lang || tr.attrs?.LANGUAGE || undefined;
                const hlsName =
                  tr.name ||
                  tr.attrs?.NAME ||
                  (tr.groupId && !/^(audio|aac|main|default)$/i.test(tr.groupId) ? tr.groupId : undefined);
                return buildAudioTrackOption({
                  id: idx,
                  language: hlsLang,
                  title: hlsName,
                  codec: tr.audioCodec,
                  channels: Number.isFinite(rawCh) ? rawCh : undefined,
                  isTr: isTrRef.current,
                });
              })
            );
            setCurrentAudioTrack(hls.audioTrack >= 0 ? hls.audioTrack : 0);
          }
        });

        hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_e, data) => {
          if (isStale()) return;
          setCurrentAudioTrack(data.id);
        });

        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_e, data) => {
          if (isStale()) return;
          const subs = data.subtitleTracks.map((tr, idx) =>
            buildSubtitleTrackOption({
              id: idx,
              language: tr.lang || tr.attrs?.LANGUAGE || undefined,
              title: tr.name || tr.attrs?.NAME || undefined,
              format: 'HLS',
              source: 'hls',
              isForced: tr.attrs?.FORCED === 'YES',
              isTr: isTrRef.current,
            })
          );
          setSubtitleTracks(subs);
          if (settings.preferredSubtitleLang && settings.preferredSubtitleLang !== 'off') {
            const prefFold = foldTurkishAscii(settings.preferredSubtitleLang);
            const matchIdx = subs.findIndex(
              (s, idx) =>
                foldTurkishAscii(data.subtitleTracks[idx]?.lang || '').startsWith(prefFold) ||
                foldTurkishAscii(s.languageName).includes(prefFold) ||
                (s.languageCode && s.languageCode.toLowerCase() === prefFold)
            );
            if (matchIdx >= 0) {
              hls.subtitleTrack = matchIdx;
              hls.subtitleDisplay = true;
              setCurrentSubtitleTrack(matchIdx);
            }
          }
        });

        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (isStale()) return;
          if (data.fatal) {
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveryCount < 1) {
              mediaRecoveryCount += 1;
              hls.recoverMediaError();
              return;
            }
            const statusCode = data.response?.code || 0;
            const respText = typeof data.response?.text === 'string' ? data.response.text : '';
            const isGeo =
              statusCode === 451 ||
              statusCode === 403 ||
              statusCode === 456 ||
              respText.includes('GEO_BLOCKED') ||
              /bölge|region|geo/i.test(respText);
            triggerEscalationForMount(
              myMountId,
              isGeo ? 'Broadcast restricted in current region.' : 'Live stream interrupted.',
              isGeo
            );
          }
        });

        attachDeferredResumeSeek((targetSec) => {
          video.currentTime = targetSec;
        });
        hls.loadSource(proxiedUrl);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        attachDeferredResumeSeek((targetSec) => {
          video.currentTime = targetSec;
        });
        video.src = proxiedUrl;
        video.load();
        tryAutoPlay();
      } else {
        triggerEscalationForMount(myMountId, 'HLS playback unavailable.');
      }

      return cleanupMount;
    }

    // 4. Sync-Aligned Raw MPEG-TS (.ts) MSE
    if (activeEngine === 'mpegts') {
      if (mpegts.isSupported()) {
        try {
          const player = mpegts.createPlayer(
            {
              type: 'mpegts',
              isLive,
              url: proxiedUrl,
              cors: true,
            },
            {
              enableWorker: false,
              lazyLoad: false,
              enableStashBuffer: true,
              stashInitialSize: settings.lowBandwidthMode ? 128 : 256,
              liveBufferLatencyChasing: false,
              autoCleanupSourceBuffer: true,
            }
          );
          mpegtsRef.current = player;
          player.attachMediaElement(video);
          player.load();

          player.on(mpegts.Events.ERROR, (_type, _detail, info) => {
            if (isStale()) return;
            const code =
              info && typeof info === 'object' && 'code' in info && info.code
                ? Number(info.code)
                : 0;
            const isGeo = code === 451 || code === 403 || code === 456 || code === 401;
            triggerEscalationForMount(
              myMountId,
              isGeo ? 'Broadcast restricted in current region.' : 'Stream format requires optimization.',
              isGeo
            );
          });

          player.on(mpegts.Events.LOADING_COMPLETE, () => {
            if (isStale() || hasPlayedCurrentAttemptRef.current) return;
            if (isLive) {
              triggerEscalationForMount(myMountId, 'Live stream ended before playback started.');
            }
          });

          tryAutoPlay();
        } catch {
          triggerEscalationForMount(myMountId, 'Could not initialize stream player.');
        }
      } else {
        triggerEscalationForMount(myMountId, 'MSE streaming not supported.');
      }

      return cleanupMount;
    }

    // 5. MPEG-DASH (.mpd)
    if (activeEngine === 'dash') {
      try {
        const dashPlayer = dashjs.MediaPlayer().create();
        dashPlayer.updateSettings({ debug: { logLevel: 0 } });
        dashRef.current = dashPlayer;
        attachDeferredResumeSeek((targetSec) => {
          dashPlayer.seek(targetSec);
        });
        dashPlayer.initialize(video, proxiedUrl, true);
        dashPlayer.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, () => {
          if (isStale()) return;
          try {
            const reps = dashPlayer.getRepresentationsByType('video');
            if (reps && reps.length > 1) {
              setQualities([
                { id: -1, label: 'Auto' },
                ...reps.map((rep, idx) => ({
                  id: idx,
                  label: rep.height ? `${rep.height}p` : `${Math.round(rep.bitrateInKbit)} kbps`,
                })),
              ]);
            }
            const dashAudioTracks = dashPlayer.getTracksFor('audio');
            if (dashAudioTracks && dashAudioTracks.length > 0) {
              const currentDashAudio = dashPlayer.getCurrentTrackFor('audio');
              setAudioTracks(
                dashAudioTracks.map((tr, idx) => {
                  const labelText = tr.labels?.[0]?.text || (tr.id && tr.id !== tr.lang ? String(tr.id) : undefined);
                  const chAttr = tr.audioChannelConfiguration?.[0];
                  const parsedCh = chAttr ? parseInt(String(chAttr), 10) : undefined;
                  return buildAudioTrackOption({
                    id: idx,
                    language: tr.lang || undefined,
                    title: labelText,
                    codec: tr.codec || undefined,
                    channels: Number.isFinite(parsedCh) ? parsedCh : undefined,
                    isTr: isTrRef.current,
                  });
                })
              );
              const matchedIdx = currentDashAudio
                ? dashAudioTracks.findIndex((tr) => tr.id === currentDashAudio.id && tr.lang === currentDashAudio.lang)
                : 0;
              setCurrentAudioTrack(matchedIdx >= 0 ? matchedIdx : 0);
            }
            const dashTextTracks = dashPlayer.getTracksFor('text');
            if (dashTextTracks && dashTextTracks.length > 0) {
              const subs = dashTextTracks.map((tr, idx) => {
                const labelText = tr.labels?.[0]?.text || (tr.id && tr.id !== tr.lang ? String(tr.id) : undefined);
                return buildSubtitleTrackOption({
                  id: idx,
                  language: tr.lang || undefined,
                  title: labelText,
                  format: 'DASH',
                  source: 'dash',
                  isTr: isTrRef.current,
                });
              });
              setSubtitleTracks(subs);
            }
          } catch {
            // ignore
          }
        });
        dashPlayer.on(dashjs.MediaPlayer.events.ERROR, () => {
          if (isStale()) return;
          triggerEscalationForMount(myMountId, 'Adaptive stream interrupted.');
        });
      } catch {
        triggerEscalationForMount(myMountId, 'Could not initialize adaptive player.');
      }

      return cleanupMount;
    }

    // 6. Native HTML5 Video (MP4 / WebM / Local Blob)
    attachDeferredResumeSeek((targetSec) => {
      video.currentTime = targetSec;
    });
    video.src = proxiedUrl;
    video.load();
    tryAutoPlay();

    return cleanupMount;
  }, [
    activeEngine,
    activeUrl,
    activeStepUseProxy,
    reloadNonce,
    settings.lowBandwidthMode,
    settings.preferredSubtitleLang,
    settings.defaultUserAgent,
    destroyEngines,
    triggerEscalationForMount,
    isLive,
    media.isLocalBlob,
    media.isOfflineDownload,
    media.referer,
    media.userAgent,
  ]);

  // Video DOM event bindings (kept stable per media session using refs so metadata/progress updates never re-subscribe listeners mid-startup)
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const capturedMediaId = media.id;
    const capturedOnProgress = onProgressUpdateRef.current;

    const computeCompleted = (pos: number, dur: number, explicit?: boolean): boolean => {
      if (explicit !== undefined) return explicit;
      return dur > 0 && pos / dur >= 0.92;
    };

    const markPlaybackReady = () => {
      const curEngine = activeEngineRef.current;
      const isAwaitingDeferredSeek =
        !isLive &&
        pendingResumeTargetRef.current >= 2 &&
        (curEngine === 'direct' || curEngine === 'hls' || curEngine === 'dash');
      // Always clear initial connection watchdog once media data arrives;
      // if deferred resume seek is still transitioning to the saved timestamp, keep buffering spinner visible until seeked completes.
      if (watchdogTimerRef.current !== null) {
        window.clearTimeout(watchdogTimerRef.current);
        watchdogTimerRef.current = null;
      }
      if (isAwaitingDeferredSeek) {
        return;
      }
      if (isRemuxSeekingEngineRef.current) {
        pendingResumeTargetRef.current = 0;
        if (!pendingRemuxSeekRef.current && !video.seeking) {
          setIsSeeking(false);
        }
      } else if (!video.seeking) {
        setIsSeeking(false);
      }
      hasPlayedCurrentAttemptRef.current = true;
      hasEndedRef.current = false;
      setHasPlaybackStarted(true);
      setHasEnded(false);
      clearWaitingStallTimer();
      setIsBuffering(false);
      setErrorMessage(null);
      deferredProbeTriggerRef.current?.();
      if (video.videoWidth > 0) {
        setVideoDims({ w: video.videoWidth, h: video.videoHeight });
      }
    };

    const resolveReliableDuration = (rawVideoDur: number): number => {
      const curKnownDur = knownDurationRef.current;
      if (isRemuxSeekingEngineRef.current) {
        return knownDurationSourceRef.current === 'metadata' ||
          knownDurationSourceRef.current === 'probe'
          ? curKnownDur
          : latestDurRef.current;
      }
      if (durationIsProgressiveRef.current) {
        return knownDurationSourceRef.current === 'metadata' ||
          knownDurationSourceRef.current === 'probe'
          ? curKnownDur
          : latestDurRef.current;
      }
      if (
        (knownDurationSourceRef.current === 'metadata' ||
          knownDurationSourceRef.current === 'probe') &&
        curKnownDur > 0 &&
        (rawVideoDur <= 0 || (curKnownDur >= 60 && rawVideoDur < curKnownDur * 0.5))
      ) {
        return curKnownDur;
      }
      if (rawVideoDur > 0) return rawVideoDur;
      return curKnownDur > 0 ? curKnownDur : latestDurRef.current;
    };

    const inspectRawVideoDuration = (d: number, currentPlaybackTime: number) => {
      if (!(d > 0 && Number.isFinite(d))) return;
      // In remux/audiofix/transcode mode, FFmpeg emits fragmented empty_moov MP4 whose video.duration
      // grows continuously with buffered bytes; never treat it as total episode duration.
      if (isRemuxSeekingEngineRef.current) return;

      const currBufEnd =
        video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0;
      const prevD = rawDurLastRef.current;
      if (prevD > 0 && d > prevD + 0.1) {
        const nearBufferOrPlayhead =
          (currBufEnd > 0 && Math.abs(d - currBufEnd) <= 8) || d <= currentPlaybackTime + 45;
        if (nearBufferOrPlayhead) {
          rawDurGrowthCountRef.current += 1;
        }
      }
      rawDurLastRef.current = d;

      const looksLikeProgressiveBufferDuration =
        currBufEnd > 0 && d < 30 && Math.abs(d - currBufEnd) <= 8;

      if (rawDurGrowthCountRef.current >= 1 || looksLikeProgressiveBufferDuration) {
        if (!durationIsProgressiveRef.current) {
          durationIsProgressiveRef.current = true;
          setDurationIsProgressive(true);
        }
        setDuration(0);
        if (knownDurationSourceRef.current === 'video') {
          updateKnownDuration(0, 'none');
        }
        return;
      }

      setDuration(d);
      if (
        knownDurationSourceRef.current === 'none' &&
        d >= 30 &&
        (d > Math.max(currBufEnd, currentPlaybackTime) + 15 ||
          (activeEngineRef.current === 'direct' && prevD > 0 && Math.abs(d - prevD) < 0.05))
      ) {
        updateKnownDuration(d, 'video');
      }
    };

    const flushProgressNow = (
      forcePosition?: number,
      forceDuration?: number,
      explicitCompleted?: boolean
    ) => {
      if (isLive || !capturedOnProgress || activeMediaIdRef.current !== capturedMediaId) {
        return;
      }
      const rawTime = video.currentTime || 0;
      const rawDur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const pos =
        forcePosition !== undefined
          ? forcePosition
          : rawTime > 0
          ? isRemuxSeekingEngineRef.current
            ? streamStartOffsetRef.current + rawTime
            : rawTime
          : latestPosRef.current;
      const dur =
        forceDuration !== undefined
          ? forceDuration
          : resolveReliableDuration(rawDur);

      const resolvedExplicitCompleted =
        explicitCompleted !== undefined
          ? explicitCompleted
          : hasEndedRef.current || video.ended
            ? true
            : undefined;
      const safeDur =
        resolvedExplicitCompleted && dur <= 0 ? Math.max(pos, latestDurRef.current, 1) : dur;

      if (
        !resolvedExplicitCompleted &&
        forcePosition === undefined &&
        shouldDeferProgressPersist({
          pendingResumeTarget: pendingResumeTargetRef.current,
          reportedPosition: pos,
        })
      ) {
        return;
      }

      if (pos >= 1.5 || resolvedExplicitCompleted) {
        latestPosRef.current = pos;
        if (safeDur > 0) latestDurRef.current = safeDur;
        lastSavedTimeRef.current = pos;
        capturedOnProgress(pos, safeDur, computeCompleted(pos, safeDur, resolvedExplicitCompleted));
      }
    };
    flushMediaProgressRef.current = () => flushProgressNow();

    const onPlay = () => {
      setIsPlaying(true);
      hasEndedRef.current = false;
      setHasEnded(false);
      setNextCountdown(null);
      autoplayBlockedRef.current = false;
      setAutoplayBlocked(false);
      if (video.readyState >= 2) markPlaybackReady();
    };
    const onPause = () => {
      setIsPlaying(false);
      clearWaitingStallTimer();
      flushProgressNow();
    };
    const onSeeking = () => {
      setIsSeeking(true);
      hasEndedRef.current = false;
      setHasEnded(false);
      setNextCountdown(null);
    };
    const onSeeked = () => {
      setIsSeeking(false);
      if (!isLive && Math.abs(video.playbackRate - playbackRateRef.current) > 0.001) {
        video.playbackRate = playbackRateRef.current;
      }
      const currentPlaybackTime = video.currentTime || 0;
      const totalPos = isRemuxSeekingEngineRef.current
        ? streamStartOffsetRef.current + currentPlaybackTime
        : currentPlaybackTime;
      if (
        shouldDeferProgressPersist({
          pendingResumeTarget: pendingResumeTargetRef.current,
          reportedPosition: totalPos,
        })
      ) {
        return;
      }
      if (totalPos >= 0) latestPosRef.current = totalPos;
      flushProgressNow();
    };
    const onWaiting = () => {
      if (video.paused && !video.seeking && pendingResumeTargetRef.current < 2) {
        setIsBuffering(false);
        return;
      }
      setIsBuffering(true);
      if (video.paused || pendingResumeTargetRef.current >= 2) return;
      clearWaitingStallTimer();
      const stallMountId = mountIdRef.current;
      waitingStallTimerRef.current = window.setTimeout(() => {
        if (stallMountId !== mountIdRef.current || video.paused || video.readyState >= 3) return;
        if (!hasPlayedCurrentAttemptRef.current || stepIndexRef.current + 1 < planRef.current.length) {
          triggerEscalationForMount(stallMountId, 'Stream stalled while buffering.');
        } else {
          setIsBuffering(false);
          setErrorMessage(
            isTrRef.current
              ? 'Yayın tamponlaması zaman aşımına uğradı. Lütfen tekrar deneyin.'
              : 'Stream buffering timed out. Please retry.'
          );
        }
      }, WAITING_STALL_TIMEOUT_MS);
    };
    const onLoadedData = () => {
      if (video.readyState >= 2) markPlaybackReady();
    };
    const onCanPlay = () => {
      markPlaybackReady();
    };

    const onDurationChange = () => {
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      inspectRawVideoDuration(d, video.currentTime || 0);
    };

    const onLoadedMetadata = () => {
      video.volume = Math.max(0, Math.min(1, volumeRef.current));
      if (!autoMutedNoticeRef.current && !resumeTempMutedRef.current) {
        video.muted = isMutedRef.current;
      }
      if (!isLive) {
        video.playbackRate = playbackRateRef.current;
      }
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      inspectRawVideoDuration(d, video.currentTime || 0);
      if (video.videoWidth > 0) {
        setVideoDims({ w: video.videoWidth, h: video.videoHeight });
      }
      if (
        isAndroidRuntimeRef.current &&
        pendingResumeTargetRef.current < 2 &&
        !isRemuxSeekingEngineRef.current
      ) {
        deferredProbeTriggerRef.current?.();
      }
      // Populate audio track metadata for native HTML5 playback (e.g., local files when exposed by engine)
      const nativeTracks = (
        video as HTMLVideoElement & {
          audioTracks?: {
            length: number;
            [idx: number]: { language?: string; label?: string; enabled?: boolean };
          };
        }
      ).audioTracks;
      if (nativeTracks && nativeTracks.length > 0) {
        setAudioTracks((prev) => {
          if (prev.length > 0) return prev;
          const mapped: AudioTrackOption[] = [];
          let enabledIdx = 0;
          for (let i = 0; i < nativeTracks.length; i += 1) {
            const tr = nativeTracks[i];
            if (tr.enabled) enabledIdx = i;
            mapped.push(
              buildAudioTrackOption({
                id: i,
                language: tr.language || undefined,
                title: tr.label || undefined,
                isTr: isTrRef.current,
              })
            );
          }
          setCurrentAudioTrack(enabledIdx);
          return mapped;
        });
      }
    };

    const onTimeUpdate = () => {
      // Ignore stray events from a detached video element during remux seek / engine transitions
      if (
        !video.getAttribute('src') &&
        !video.srcObject &&
        !hlsRef.current &&
        !mpegtsRef.current &&
        !dashRef.current
      ) {
        return;
      }
      const currentPlaybackTime = video.currentTime || 0;
      const d = Number.isFinite(video.duration) ? video.duration : 0;
      const curEngine = activeEngineRef.current;
      const curUrl = activeUrlRef.current;
      const canUseFfmpeg = effectiveFfmpegRef.current;
      if (currentPlaybackTime > 0.05) {
        pendingRemuxSeekRef.current = false;
        if (!video.seeking) {
          setIsSeeking(false);
        }
        clearWaitingStallTimer();
      }
      if (currentPlaybackTime > 0.1 && !hasPlayedCurrentAttemptRef.current) {
        markPlaybackReady();
      }
      setCurrentTime(currentPlaybackTime);
      inspectRawVideoDuration(d, currentPlaybackTime);
      if (video.videoWidth > 0) {
        hasRenderedVideoFrameRef.current = true;
        setVideoDims((prev) =>
          prev.w === video.videoWidth && prev.h === video.videoHeight
            ? prev
            : { w: video.videoWidth, h: video.videoHeight }
        );
      }

      // Automatic black-screen HEVC/unsupported-video rescue:
      // Only trigger when video has NEVER rendered any frames during this attempt (prevents false transcode downgrade mid-playback after track switches).
      if (
        !isAudioOnlyRadioRef.current &&
        !hasRenderedVideoFrameRef.current &&
        canUseFfmpeg &&
        currentPlaybackTime > 1.5 &&
        video.videoWidth === 0 &&
        curEngine !== 'transcode' &&
        curEngine !== 'transcode_ts'
      ) {
        triggerEscalationForMount(mountIdRef.current, 'Unsupported video codec detected.');
        return;
      }

      // Automatic silent-audio AC3/EAC3/DTS/TrueHD/MP2 rescue:
      // When video renders but WebView/Chromium decodes 0 audio bytes after >2.2s, switch to AAC audiofix (copying video)
      const webkitAudioBytes = (
        video as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }
      ).webkitAudioDecodedByteCount;
      const probedCached = probedCacheRef.current.get(curUrl);
      const hasAudioOrUnknown =
        !probedCached?.probed || (probedCached.audioTracks?.length ?? 1) > 0;
      if (
        !isAudioOnlyRadioRef.current &&
        !video.muted &&
        video.volume > 0 &&
        pendingResumeTargetRef.current < 2 &&
        !pendingRemuxSeekRef.current &&
        currentPlaybackTime > 2.2 &&
        video.videoWidth > 0 &&
        hasAudioOrUnknown &&
        typeof webkitAudioBytes === 'number' &&
        webkitAudioBytes === 0 &&
        !silentAudioEscalatedRef.current &&
        curEngine !== 'audiofix' &&
        curEngine !== 'transcode' &&
        curEngine !== 'transcode_ts'
      ) {
        silentAudioEscalatedRef.current = true;
        if (canUseFfmpeg && !media.isLocalBlob && !media.isOfflineDownload && !curUrl.startsWith('blob:')) {
          const resumePos = Math.floor(Math.max(0, currentPlaybackTime, latestPosRef.current));
          detachVideoForRemuxTransition();
          hasEndedRef.current = false;
          setHasEnded(false);
          setNextCountdown(null);
          if (!isLive && resumePos >= 5) {
            setStreamStartOffset(resumePos);
            latestPosRef.current = resumePos;
          } else {
            setStreamStartOffset(0);
            latestPosRef.current = 0;
          }
          const audiofixStepIdx = planRef.current.findIndex((s) => s.engine === 'audiofix');
          if (audiofixStepIdx >= 0) {
            stepIndexRef.current = audiofixStepIdx;
          }
          setCurrentTime(0);
          setBufferedEnd(0);
          setActiveEngine('audiofix');
          setActiveStepUseProxy(true);
          setStatusMessage('Optimizing audio and video...');
          setReloadNonce((n) => n + 1);
          return;
        }
        setAudioWarningMessage(
          tRef.current('player.audioUnsupportedNoFfmpeg', {
            codec: (probedCached?.audioCodec || 'AC3/DTS/MP2').toUpperCase(),
          })
        );
      }

      if (video.buffered.length > 0) {
        setBufferedEnd(video.buffered.end(video.buffered.length - 1));
      }

      // Persist watch progress after initial 2s playback and every 5 seconds thereafter
      const totalPos = isRemuxSeekingEngineRef.current
        ? streamStartOffsetRef.current + currentPlaybackTime
        : currentPlaybackTime;
      const totalDur = resolveReliableDuration(d);
      if (
        shouldDeferProgressPersist({
          pendingResumeTarget: pendingResumeTargetRef.current,
          reportedPosition: totalPos,
        })
      ) {
        return;
      }
      if (totalPos > 0) latestPosRef.current = totalPos;
      if (totalDur > 0) latestDurRef.current = totalDur;

      const shouldInitialSave = lastSavedTimeRef.current === 0 && totalPos >= 2;
      if (
        !isLive &&
        capturedOnProgress &&
        activeMediaIdRef.current === capturedMediaId &&
        (shouldInitialSave || Math.abs(totalPos - lastSavedTimeRef.current) >= 5)
      ) {
        lastSavedTimeRef.current = totalPos;
        capturedOnProgress(totalPos, totalDur, computeCompleted(totalPos, totalDur));
      }
    };

    const onEnded = () => {
      if (
        !video.getAttribute('src') &&
        !video.srcObject &&
        !hlsRef.current &&
        !mpegtsRef.current &&
        !dashRef.current
      ) {
        return;
      }
      setIsPlaying(false);
      setIsSeeking(false);
      setOpenMenu('none');
      autoplayBlockedRef.current = false;
      setAutoplayBlocked(false);

      const rawVideoDur =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      const actualEndPos = Math.max(
        0,
        isRemuxSeekingEngineRef.current
          ? streamStartOffsetRef.current + (video.currentTime || 0)
          : video.currentTime || latestPosRef.current || 0
      );
      const authoritativeDur = resolveReliableDuration(rawVideoDur);
      const comparisonDur =
        authoritativeDur > 0 ? authoritativeDur : isRemuxSeekingEngineRef.current ? 0 : rawVideoDur;

      const isPrematureDrop =
        comparisonDur > 30 &&
        actualEndPos < comparisonDur - 90 &&
        actualEndPos / comparisonDur < 0.85;

      if (isPrematureDrop) {
        hasEndedRef.current = false;
        setHasEnded(false);
        if (actualEndPos >= 1.5) {
          flushProgressNow(actualEndPos, comparisonDur, false);
        }
        return;
      }

      hasEndedRef.current = true;
      const finalDur = comparisonDur || actualEndPos || latestDurRef.current || 1;
      flushProgressNow(finalDur, finalDur, true);
      if (mediaTypeRef.current === 'episode' && hasPlayedCurrentAttemptRef.current && onNextItemRef.current) {
        setHasEnded(true);
      }
      if (
        shouldTriggerNextEpisodeAutoCountdown({
          mediaType: mediaTypeRef.current,
          autoPlayNextEpisode: autoPlayNextEpisodeRef.current,
          hasNextEpisode: Boolean(onNextItemRef.current),
          hasPlaybackStarted: hasPlayedCurrentAttemptRef.current,
          hasError: false,
          endedAtTime: actualEndPos > 0 ? actualEndPos : finalDur,
          videoElementDuration: comparisonDur > 0 ? comparisonDur : undefined,
        })
      ) {
        setNextCountdown(10);
      }
    };

    const onVisibilityOrUnload = () => {
      if (document.visibilityState === 'hidden') {
        flushProgressNow();
        flushPendingSavesSync();
      }
    };
    const onPageHide = () => {
      flushProgressNow();
      flushPendingSavesSync();
    };

    const onError = () => {
      const currentMount = mountIdRef.current;
      // Ignore phantom empty-src error events during teardown
      if (
        !video.getAttribute('src') &&
        !video.srcObject &&
        !hlsRef.current &&
        !mpegtsRef.current &&
        !dashRef.current
      ) {
        return;
      }
      const err = video.error;
      console.error('[IPFLIX Player] Video element error:', {
        code: err?.code,
        message: err?.message,
        engine: activeEngineRef.current,
        src: video.currentSrc || video.getAttribute('src'),
      });
      const codeMap: Record<number, string> = {
        1: 'Playback interrupted.',
        2: 'Connection interrupted while loading stream.',
        3: 'Video format requires compatibility playback.',
        4: 'Video format requires compatibility playback.',
      };
      const detail = err ? codeMap[err.code] || 'Stream playback failed.' : 'Stream playback failed.';
      triggerEscalationForMount(currentMount, detail, false);
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('durationchange', onDurationChange);
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('playing', onCanPlay);
    video.addEventListener('timeupdate', onTimeUpdate);
    video.addEventListener('ended', onEnded);
    video.addEventListener('error', onError);
    document.addEventListener('visibilitychange', onVisibilityOrUnload);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);

    return () => {
      flushProgressNow();
      if (flushMediaProgressRef.current) {
        flushMediaProgressRef.current = null;
      }
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('durationchange', onDurationChange);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('playing', onCanPlay);
      video.removeEventListener('timeupdate', onTimeUpdate);
      video.removeEventListener('ended', onEnded);
      video.removeEventListener('error', onError);
      document.removeEventListener('visibilitychange', onVisibilityOrUnload);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
    };
  }, [
    media.id,
    isLive,
    media.isLocalBlob,
    media.isOfflineDownload,
    clearWaitingStallTimer,
    detachVideoForRemuxTransition,
    triggerEscalationForMount,
    updateKnownDuration,
  ]);

  // Next Episode Auto-Play Countdown
  const hasNextEpisodeCallback = Boolean(onNextItem);
  useEffect(() => {
    if (nextCountdown === null) return;
    if (media.type !== 'episode' || !hasNextEpisodeCallback || errorMessage) {
      setNextCountdown(null);
      return;
    }
    if (nextCountdown <= 0) {
      setNextCountdown(null);
      if (!isAdvancingNextRef.current) {
        isAdvancingNextRef.current = true;
        flushMediaProgressRef.current?.();
        onNextItemRef.current?.();
      }
      return;
    }
    const id = window.setTimeout(
      () => setNextCountdown((c) => (c !== null ? c - 1 : null)),
      1000
    );
    return () => window.clearTimeout(id);
  }, [nextCountdown, hasNextEpisodeCallback, media.type, errorMessage]);

  // Fullscreen listener & Android Phone native immersive system bars lifecycle
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    if (isAndroidTelevisionDevice()) return;
    const activeImmersive = !embedded || isFullscreen;
    setAndroidImmersiveFullscreen(activeImmersive);
    return () => {
      setAndroidImmersiveFullscreen(false);
      setAndroidScreenOrientation('unspecified');
    };
  }, [embedded, isFullscreen]);

  // Auto-hide controls
  const pokeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (openMenu === 'none' && isPlaying) {
        setControlsVisible(false);
      }
    }, 3400);
  }, [isPlaying, openMenu]);

  useEffect(() => {
    pokeControls();
    return () => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
  }, [isPlaying, openMenu, pokeControls]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }, []);

  const seekTo = useCallback(
    (targetSeconds: number) => {
      const v = videoRef.current;
      if (!v || isLive) return;
      const clamped = Math.max(
        0,
        effectiveDuration > 0 ? Math.min(effectiveDuration, targetSeconds) : targetSeconds
      );
      pendingResumeTargetRef.current = 0;
      resumeRetryCountRef.current = 0;
      clearResumeSeekTimer();
      if (resumeTempMutedRef.current) {
        resumeTempMutedRef.current = false;
        if (!autoMutedNoticeRef.current) {
          v.muted = isMutedRef.current;
        }
      }
      hasEndedRef.current = false;
      setHasEnded(false);
      setNextCountdown(null);
      setScrubTime(null);
      isScrubbingRef.current = false;
      if (isRemuxSeekingEngine) {
        const floored = Math.floor(clamped);
        pendingRemuxSeekRef.current = true;
        setIsSeeking(true);
        detachVideoForRemuxTransition();
        latestPosRef.current = floored;
        setCurrentTime(0);
        setBufferedEnd(0);
        setStreamStartOffset(floored);
        setReloadNonce((n) => n + 1);
      } else {
        setIsSeeking(true);
        latestPosRef.current = clamped;
        v.currentTime = clamped;
      }
    },
    [
      clearResumeSeekTimer,
      detachVideoForRemuxTransition,
      effectiveDuration,
      isLive,
      isRemuxSeekingEngine,
    ]
  );

  const seekBy = useCallback(
    (delta: number) => {
      if (isLive) return;
      const v = videoRef.current;
      const baseTime =
        scrubTime !== null
          ? scrubTime
          : isRemuxSeekingEngine
            ? pendingRemuxSeekRef.current || currentTime === 0
              ? latestPosRef.current
              : streamStartOffset + currentTime
            : v && v.readyState >= 1 && Number.isFinite(v.currentTime)
              ? v.currentTime
              : displayTime;
      seekTo(baseTime + delta);
      setSeekFeedback(delta > 0 ? `+${delta}s` : `${delta}s`);
      window.setTimeout(() => setSeekFeedback(null), 700);
    },
    [currentTime, displayTime, isLive, isRemuxSeekingEngine, scrubTime, seekTo, streamStartOffset]
  );

  const handleVolumeChange = (val: number) => {
    const clamped = Math.max(0, Math.min(1, Math.round(val * 100) / 100));
    const nextMuted = clamped === 0;
    const v = videoRef.current;
    setVolume(clamped);
    setIsMuted(nextMuted);
    if (!nextMuted) setAutoMutedNotice(false);
    if (v) {
      v.volume = clamped;
      v.muted = nextMuted;
    }
    onUpdatePlayerPrefsRef.current?.({
      playerVolume: clamped,
      playerMuted: nextMuted,
    });
  };

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    const nextMuted = !isMuted;
    let nextVolume = volume;
    v.muted = nextMuted;
    setIsMuted(nextMuted);
    if (!nextMuted) {
      setAutoMutedNotice(false);
      if (volume === 0) {
        nextVolume = 0.7;
        v.volume = nextVolume;
        setVolume(nextVolume);
      }
    }
    onUpdatePlayerPrefsRef.current?.({
      playerVolume: nextVolume,
      playerMuted: nextMuted,
    });
  }, [isMuted, volume]);

  const toggleFullscreen = useCallback(async () => {
    const bridge = getAndroidBridge();
    const isNativePhone = isNativeAndroidPhone(bridge);

    if (isNativePhone && !embedded) {
      const nextLandscape = !isMobileLandscapeLocked && window.innerHeight >= window.innerWidth;
      setAndroidImmersiveFullscreen(true);
      setAndroidScreenOrientation(nextLandscape ? 'landscape' : 'unspecified');
      setIsMobileLandscapeLocked(nextLandscape);
      return;
    }

    const el = fullscreenHostRef?.current || containerRef.current;
    if (!el) return;
    try {
      if (!document.fullscreenElement) {
        await el.requestFullscreen();
        if (isTouchDevice && window.innerHeight > window.innerWidth) {
          const ori = screen.orientation as ScreenOrientation & {
            lock?: (orientation: string) => Promise<void>;
          };
          await ori?.lock?.('landscape').catch(() => {});
        }
      } else {
        await document.exitFullscreen();
        if (isTouchDevice) {
          const ori = screen.orientation as ScreenOrientation & { unlock?: () => void };
          try {
            ori?.unlock?.();
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore if browser blocks
    }
  }, [embedded, fullscreenHostRef, isMobileLandscapeLocked, isTouchDevice]);

  const showMobileRotateButton = isNativeAndroidPhone();

  const toggleMobileOrientation = useCallback(() => {
    if (!isNativeAndroidPhone()) return;
    setMobileScreenOrientation((prev) => {
      const next = getNextMobileScreenOrientation(prev);
      setAndroidScreenOrientation(next);
      return next;
    });
  }, []);

  const togglePiP = useCallback(async () => {
    const v = videoRef.current;
    if (!v || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await v.requestPictureInPicture();
    } catch {
      // ignore
    }
  }, []);

  const changeSpeed = (rate: number) => {
    const v = videoRef.current;
    setPlaybackRate(rate);
    if (v) v.playbackRate = rate;
    onUpdatePlayerPrefsRef.current?.({ playerPlaybackRate: rate });
  };

  const selectQuality = (id: number) => {
    setCurrentQuality(id);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = id;
    } else if (dashRef.current) {
      if (id === -1) {
        dashRef.current.updateSettings({
          streaming: { abr: { autoSwitchBitrate: { video: true } } },
        });
      } else {
        dashRef.current.updateSettings({
          streaming: { abr: { autoSwitchBitrate: { video: false } } },
        });
        dashRef.current.setRepresentationForTypeByIndex('video', id, true);
      }
    }
  };

  const extractEmbeddedSubtitle = useCallback(
    async (
      trackOpt: SubtitleTrackOption,
      anchorSeconds: number,
      options?: { silentBackground?: boolean }
    ) => {
      if (typeof trackOpt.probedIndex !== 'number') return;
      if (trackOpt.supported === false) {
        setSubtitleError(tRef.current('player.subtitleUnsupportedBitmap'));
        return;
      }

      const targetUrl = activeUrlRef.current;
      const cacheKey = `${targetUrl}::${trackOpt.probedIndex}`;
      const cachedEntry = embeddedSubCacheRef.current.get(cacheKey);
      const safeAnchor = Math.max(0, Math.floor(anchorSeconds));

      if (cachedEntry && (cachedEntry.complete || safeAnchor >= cachedEntry.coveredFrom - 1)) {
        setEmbeddedSubRawVtt(cachedEntry.vtt);
        setCurrentSubtitleTrack(trackOpt.id);
        setIsSubtitleLoading(false);
        if (!options?.silentBackground) {
          setOpenMenu('none');
        }
        return;
      }

      if (subExtractAbortRef.current) {
        try {
          subExtractAbortRef.current.abort();
        } catch {
          // ignore
        }
      }
      const controller = new AbortController();
      subExtractAbortRef.current = controller;

      const startSec = !isLive && safeAnchor > 8 ? Math.max(0, safeAnchor - 4) : 0;
      if (!options?.silentBackground) {
        setIsSubtitleLoading(true);
      }

      try {
        const ua = media.userAgent || settings.defaultUserAgent;
        const subUrl = buildEmbeddedSubtitleUrl(targetUrl, {
          subIndex: trackOpt.probedIndex,
          userAgent: ua,
          referer: media.referer,
          startSeconds: startSec,
        });
        const resp = await fetch(subUrl, { signal: controller.signal });
        if (!resp.ok) {
          throw new Error('Failed to extract subtitle');
        }

        let accumulated = '';
        let firstCuePublished = false;
        let lastFlushAt = Date.now();

        if (resp.body && typeof resp.body.getReader === 'function') {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder('utf-8');
          while (true) {
            const { value, done } = await reader.read();
            if (controller.signal.aborted) return;
            if (value) {
              accumulated += decoder.decode(value, { stream: true });
            }
            if (done) {
              accumulated += decoder.decode();
            }

            const hasCue = accumulated.includes('-->');
            const now = Date.now();
            // Publish immediately once first cue arrives so subtitles appear within ~1s instead of waiting for full-movie EOF
            if (!firstCuePublished && hasCue) {
              const lastCueBreak = accumulated.lastIndexOf('\n\n');
              const readyText =
                done || lastCueBreak > 0 ? (done ? accumulated : accumulated.slice(0, lastCueBreak)) : accumulated;
              if (readyText.includes('-->')) {
                firstCuePublished = true;
                lastFlushAt = now;
                setEmbeddedSubRawVtt(readyText);
                setCurrentSubtitleTrack(trackOpt.id);
                setIsSubtitleLoading(false);
                if (!options?.silentBackground) {
                  setOpenMenu('none');
                }
              }
            } else if (firstCuePublished && !done && now - lastFlushAt >= 2500) {
              const lastCueBreak = accumulated.lastIndexOf('\n\n');
              if (lastCueBreak > 0) {
                lastFlushAt = now;
                setEmbeddedSubRawVtt(accumulated.slice(0, lastCueBreak));
              }
            }

            if (done) break;
          }
        } else {
          accumulated = await resp.text();
        }

        if (controller.signal.aborted) return;
        const trimmed = accumulated.trim();
        if (!trimmed) {
          if (!firstCuePublished) {
            throw new Error('Empty subtitle stream');
          }
          return;
        }

        embeddedSubCacheRef.current.set(cacheKey, {
          vtt: accumulated,
          coveredFrom: startSec,
          complete: startSec === 0,
        });
        setEmbeddedSubRawVtt(accumulated);
        setCurrentSubtitleTrack(trackOpt.id);
        setIsSubtitleLoading(false);
        if (!options?.silentBackground) {
          setOpenMenu('none');
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          return;
        }
        setSubtitleError(tRef.current('player.subtitleLoadError'));
      } finally {
        if (subExtractAbortRef.current === controller) {
          subExtractAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setIsSubtitleLoading(false);
        }
      }
    },
    [isLive, media.referer, media.userAgent, settings.defaultUserAgent]
  );

  // If the user started an embedded subtitle mid-movie (partial slice) and rewinds earlier than coveredFrom, fill seamlessly
  useEffect(() => {
    if (isLive || currentSubtitleTrack < 1000) return;
    const trackOpt = subtitleTracks.find((s) => s.id === currentSubtitleTrack);
    if (!trackOpt || trackOpt.source !== 'embedded' || typeof trackOpt.probedIndex !== 'number') {
      return;
    }
    const cacheKey = `${activeUrl}::${trackOpt.probedIndex}`;
    const cachedEntry = embeddedSubCacheRef.current.get(cacheKey);
    if (!cachedEntry || cachedEntry.complete) return;
    if (liveDisplayTime < cachedEntry.coveredFrom - 2) {
      void extractEmbeddedSubtitle(trackOpt, liveDisplayTime, { silentBackground: true });
    }
  }, [activeUrl, currentSubtitleTrack, extractEmbeddedSubtitle, isLive, liveDisplayTime, subtitleTracks]);

  const selectAudioTrack = (id: number) => {
    if (id === currentAudioTrack) {
      setOpenMenu('none');
      return;
    }

    hasUserSelectedAudioRef.current = true;
    clearWaitingStallTimer();

    const v = videoRef.current as
      | (HTMLVideoElement & {
          audioTracks?: { length: number; [idx: number]: { enabled: boolean } };
        })
      | null;
    const rawVTime = v ? v.currentTime || 0 : 0;
    const computedPos = isRemuxSeekingEngine
      ? streamStartOffset + rawVTime
      : rawVTime > 0
        ? rawVTime
        : latestPosRef.current;
    const livePos = Math.floor(Math.max(0, computedPos, displayTime));

    setCurrentAudioTrack(id);

    if (
      hlsRef.current &&
      activeEngine === 'hls' &&
      hlsRef.current.audioTracks &&
      hlsRef.current.audioTracks.length > 1 &&
      id < hlsRef.current.audioTracks.length
    ) {
      const wasPaused = v ? v.paused : false;
      // Preserve current video resolution level so HLS ABR does not downgrade during audio track flush
      if (hlsRef.current.currentLevel >= 0) {
        hlsRef.current.nextLoadLevel = hlsRef.current.currentLevel;
      }
      hlsRef.current.audioTrack = id;
      if (v && !wasPaused && v.paused) {
        v.play().catch(() => {});
      }
      setOpenMenu('none');
      return;
    }
    if (dashRef.current && activeEngine === 'dash') {
      const tracks = dashRef.current.getTracksFor('audio');
      if (tracks[id]) {
        const wasPaused = v ? v.paused : false;
        dashRef.current.setCurrentTrack(tracks[id]);
        if (v && !wasPaused && v.paused) {
          v.play().catch(() => {});
        }
        setOpenMenu('none');
        return;
      }
    }
    if (activeEngine === 'audiofix' || activeEngine === 'transcode' || activeEngine === 'transcode_ts') {
      detachVideoForRemuxTransition();
      hasEndedRef.current = false;
      setHasEnded(false);
      setNextCountdown(null);
      if (!isLive && livePos > 0) {
        setStreamStartOffset(livePos);
        latestPosRef.current = livePos;
      }
      setCurrentTime(0);
      setBufferedEnd(0);
      setSelectedAudioIndex(id);
      setStatusMessage('Switching audio track...');
      setReloadNonce((n) => n + 1);
      setOpenMenu('none');
      return;
    }
    const probedTrack = probedCacheRef.current.get(activeUrl)?.audioTracks?.find(
      (tr) => tr.index === id
    );
    const isTargetCodecBrowserSafe = probedTrack ? probedTrack.browserSupported : true;
    if (v?.audioTracks && v.audioTracks.length > 1 && id < v.audioTracks.length && isTargetCodecBrowserSafe) {
      for (let i = 0; i < v.audioTracks.length; i += 1) {
        v.audioTracks[i].enabled = i === id;
      }
      setOpenMenu('none');
      return;
    }
    if (effectiveFfmpegAvailable && !media.isLocalBlob && !media.isOfflineDownload && !activeUrl.startsWith('blob:')) {
      detachVideoForRemuxTransition();
      hasEndedRef.current = false;
      setHasEnded(false);
      setNextCountdown(null);
      if (!isLive && livePos > 0) {
        setStreamStartOffset(livePos);
        latestPosRef.current = livePos;
      }
      const audiofixIdx = planRef.current.findIndex((s) => s.engine === 'audiofix');
      if (audiofixIdx >= 0) stepIndexRef.current = audiofixIdx;
      setCurrentTime(0);
      setBufferedEnd(0);
      setSelectedAudioIndex(id);
      setActiveEngine('audiofix');
      setActiveStepUseProxy(true);
      setStatusMessage('Switching audio track...');
      setReloadNonce((n) => n + 1);
      setOpenMenu('none');
    } else {
      setAudioWarningMessage(
        t('player.audioUnsupportedNoFfmpeg', { codec: 'MULTI-AUDIO' })
      );
    }
  };

  const selectSubtitleTrack = async (id: number) => {
    setSubtitleError(null);
    const v = videoRef.current;

    if (subExtractAbortRef.current) {
      try {
        subExtractAbortRef.current.abort();
      } catch {
        // ignore
      }
      subExtractAbortRef.current = null;
      setIsSubtitleLoading(false);
    }

    if (id === -1) {
      setCurrentSubtitleTrack(-1);
      setEmbeddedSubRawVtt(null);
      if (hlsRef.current) {
        hlsRef.current.subtitleTrack = -1;
        hlsRef.current.subtitleDisplay = false;
      }
      if (dashRef.current) {
        try {
          dashRef.current.enableText(false);
        } catch {
          // ignore
        }
      }
      if (v && v.textTracks.length > 0) {
        for (let i = 0; i < v.textTracks.length; i += 1) {
          v.textTracks[i].mode = 'hidden';
        }
      }
      setOpenMenu('none');
      return;
    }

    if (id === 999) {
      if (hlsRef.current) {
        hlsRef.current.subtitleTrack = -1;
        hlsRef.current.subtitleDisplay = false;
      }
      if (dashRef.current) {
        try {
          dashRef.current.enableText(false);
        } catch {
          // ignore
        }
      }
      setEmbeddedSubRawVtt(null);
      setCurrentSubtitleTrack(999);
      setOpenMenu('none');
      return;
    }

    const trackOpt = subtitleTracks.find((s) => s.id === id);
    if (!trackOpt) return;

    if (trackOpt.source === 'hls' && hlsRef.current) {
      setEmbeddedSubRawVtt(null);
      hlsRef.current.subtitleTrack = id;
      hlsRef.current.subtitleDisplay = true;
      setCurrentSubtitleTrack(id);
      setOpenMenu('none');
      return;
    }

    if (trackOpt.source === 'dash' && dashRef.current) {
      setEmbeddedSubRawVtt(null);
      try {
        dashRef.current.enableText(true);
        dashRef.current.setTextTrack(id);
      } catch {
        // ignore
      }
      setCurrentSubtitleTrack(id);
      setOpenMenu('none');
      return;
    }

    if (trackOpt.source === 'embedded' && typeof trackOpt.probedIndex === 'number') {
      const anchor = isRemuxSeekingEngine
        ? streamStartOffset + (v?.currentTime || 0)
        : v?.currentTime || latestPosRef.current || 0;
      await extractEmbeddedSubtitle(trackOpt, anchor);
    }
  };

  const handleSubtitleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSubtitleError(null);
    const text = await file.text();
    const vttText = file.name.toLowerCase().endsWith('.srt') ? convertSrtToVtt(text) : text;
    if (hlsRef.current) {
      hlsRef.current.subtitleTrack = -1;
      hlsRef.current.subtitleDisplay = false;
    }
    if (dashRef.current) {
      try {
        dashRef.current.enableText(false);
      } catch {
        // ignore
      }
    }
    setEmbeddedSubRawVtt(null);
    setLocalSubRawVtt(vttText);
    setLocalSubLabel(file.name);
    setCurrentSubtitleTrack(999);
    setOpenMenu('none');
    e.target.value = '';
  };

  const switchCompatibilityMode = (pref: 'auto' | 'transcode') => {
    const plan = buildFallbackPlan(media, pref, effectiveFfmpegAvailable, isAndroidRuntime);
    planRef.current = plan;
    stepIndexRef.current = 0;
    detachVideoForRemuxTransition();
    hasEndedRef.current = false;
    setHasEnded(false);
    setNextCountdown(null);
    audioFixFailedRef.current = false;
    silentAudioEscalatedRef.current = false;
    setAudioWarningMessage(null);
    setEngineOverride(pref);
    const resumePos = Math.floor(Math.max(0, displayTime, latestPosRef.current));
    if (!isLive && resumePos > 2) {
      setStreamStartOffset(resumePos);
      latestPosRef.current = resumePos;
    }
    setCurrentTime(0);
    setBufferedEnd(0);
    setActiveEngine(plan[0]?.engine || 'direct');
    setActiveUrl(plan[0]?.url || media.streamUrl);
    setActiveStepUseProxy(plan[0]?.useProxy ?? true);
    setStatusMessage(plan[0]?.stageMessage || 'Connecting...');
    setGeoBlockedDetected(false);
    setErrorMessage(null);
    setReloadNonce((n) => n + 1);
    setOpenMenu('none');
  };

  const handleRetry = () => {
    const plan = buildFallbackPlan(
      media,
      engineOverride,
      effectiveFfmpegAvailable,
      isAndroidRuntime
    );
    const resumeAnchor = Math.floor(
      Math.max(0, !isLive ? pendingResumeTargetRef.current : 0, latestPosRef.current)
    );
    planRef.current = plan;
    stepIndexRef.current = 0;
    detachVideoForRemuxTransition();
    resumeRetryCountRef.current = 0;
    audioFixFailedRef.current = false;
    silentAudioEscalatedRef.current = false;
    if (!isLive && resumeAnchor >= 2) {
      pendingResumeTargetRef.current = resumeAnchor;
      latestPosRef.current = resumeAnchor;
      if (plan[0]?.engine === 'audiofix' || plan[0]?.engine === 'transcode') {
        setStreamStartOffset(resumeAnchor);
      }
    }
    hasEndedRef.current = false;
    setIsSeeking(false);
    setHasPlaybackStarted(false);
    setHasEnded(false);
    setNextCountdown(null);
    setAudioWarningMessage(null);
    setActiveEngine(plan[0]?.engine || 'direct');
    setActiveUrl(plan[0]?.url || media.streamUrl);
    setActiveStepUseProxy(plan[0]?.useProxy ?? true);
    setStatusMessage(plan[0]?.stageMessage || 'Connecting...');
    setGeoBlockedDetected(false);
    setErrorMessage(null);
    setReloadNonce((n) => n + 1);
  };

  const handleStartFromBeginning = () => {
    const plan = buildFallbackPlan(
      media,
      engineOverride,
      effectiveFfmpegAvailable,
      isAndroidRuntime
    );
    planRef.current = plan;
    stepIndexRef.current = 0;
    detachVideoForRemuxTransition();
    pendingResumeTargetRef.current = 0;
    resumeRetryCountRef.current = 0;
    resumeTempMutedRef.current = false;
    latestPosRef.current = 0;
    audioFixFailedRef.current = false;
    silentAudioEscalatedRef.current = false;
    hasEndedRef.current = false;
    setIsSeeking(false);
    setHasPlaybackStarted(false);
    setHasEnded(false);
    setNextCountdown(null);
    setStreamStartOffset(0);
    setCurrentTime(0);
    setBufferedEnd(0);
    setAudioWarningMessage(null);
    setActiveEngine(plan[0]?.engine || 'direct');
    setActiveUrl(plan[0]?.url || media.streamUrl);
    setActiveStepUseProxy(plan[0]?.useProxy ?? true);
    setStatusMessage(plan[0]?.stageMessage || 'Loading video...');
    setGeoBlockedDetected(false);
    setErrorMessage(null);
    setReloadNonce((n) => n + 1);
  };

  // Keyboard shortcuts (Commercial cinema + Android TV remote controls)
  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(targetEl?.tagName || '')) return;
      pokeControls();
      switch (e.key) {
        case ' ':
          if (targetEl?.closest('button, [role="button"], a[href]')) {
            return;
          }
          e.preventDefault();
          togglePlay();
          break;
        case 'k':
        case 'K':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowRight':
          e.preventDefault();
          if (isLive) onNextItem?.();
          else seekBy(10);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (isLive) onPrevItem?.();
          else seekBy(-10);
          break;
        case 'ArrowUp':
          e.preventDefault();
          if (isLive && onPrevItem) onPrevItem();
          else handleVolumeChange(Math.min(1, volume + 0.1));
          break;
        case 'ArrowDown':
          e.preventDefault();
          if (isLive && onNextItem) onNextItem();
          else handleVolumeChange(Math.max(0, volume - 0.1));
          break;
        case 'm':
        case 'M':
          toggleMute();
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        case 'p':
        case 'P':
          togglePiP();
          break;
        case 'Escape':
          if (openMenu !== 'none') setOpenMenu('none');
          else {
            flushMediaProgressRef.current?.();
            onClose?.();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    embedded,
    isLive,
    onClose,
    onNextItem,
    onPrevItem,
    openMenu,
    pokeControls,
    seekBy,
    toggleFullscreen,
    toggleMute,
    togglePiP,
    togglePlay,
    volume,
  ]);

  const handleVideoSurfaceClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (openMenu !== 'none') {
      setOpenMenu('none');
      return;
    }
    if (revealOnlyTapRef.current) {
      revealOnlyTapRef.current = false;
      pokeControls();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const now = Date.now();
    const side: 'left' | 'right' = relX < 0.5 ? 'left' : 'right';

    if (
      !isLive &&
      lastTapRef.current &&
      now - lastTapRef.current.time < 300 &&
      lastTapRef.current.side === side &&
      (relX < 0.35 || relX > 0.65)
    ) {
      seekBy(side === 'right' ? 10 : -10);
      lastTapRef.current = null;
      return;
    }
    lastTapRef.current = { time: now, side };

    if (lastPointerTypeRef.current === 'touch' && !embedded) {
      if (!isPlaying) {
        togglePlay();
      } else if (controlsVisible) {
        setControlsVisible(false);
      } else {
        pokeControls();
      }
      return;
    }

    togglePlay();
  };

  const aspectStyleClass =
    aspectRatio === 'fill'
      ? 'w-full h-full object-cover object-center'
      : aspectRatio === 'fit'
      ? 'w-full h-full object-contain object-center'
      : aspectRatio === '16:9'
      ? 'max-w-full max-h-full aspect-video object-fill'
      : aspectRatio === '4:3'
      ? 'max-w-full max-h-full aspect-[4/3] object-fill'
      : 'w-full h-full object-contain object-center';

  const videoAspectInlineStyle =
    aspectRatio === '16:9'
      ? { width: embedded ? '100%' : 'min(100%, calc(100dvh * 16 / 9))' }
      : aspectRatio === '4:3'
      ? {
          width: embedded ? 'auto' : 'min(100%, calc(100dvh * 4 / 3))',
          height: embedded ? '100%' : 'auto',
        }
      : undefined;

  const qualityLabel = formatQualityBadge(videoDims.h);

  const showSkipIntro =
    !isLive &&
    typeof media.introStart === 'number' &&
    typeof media.introEnd === 'number' &&
    displayTime >= media.introStart &&
    displayTime < media.introEnd;

  const canShowNextEpisodeButton = shouldShowNextEpisodeButton({
    mediaType: media.type,
    hasNextEpisode: Boolean(onNextItem),
    hasPlaybackStarted,
    isBuffering,
    hasError: Boolean(errorMessage),
    hasEnded,
    currentTime: liveDisplayTime,
    duration: effectiveDuration,
    isSeeking:
      isSeeking ||
      pendingRemuxSeekRef.current ||
      isScrubbingRef.current ||
      scrubTime !== null ||
      pendingResumeTargetRef.current >= 2,
    durationReliable,
  });

  useEffect(() => {
    return () => {
      if (advanceResetTimerRef.current !== null) {
        window.clearTimeout(advanceResetTimerRef.current);
      }
    };
  }, []);

  const triggerNextEpisode = (e?: React.MouseEvent) => {
    e?.preventDefault();
    e?.stopPropagation();
    const nextFn = onNextItem || onNextItemRef.current;
    if (!nextFn || isAdvancingNextRef.current) return;
    isAdvancingNextRef.current = true;
    if (advanceResetTimerRef.current !== null) {
      window.clearTimeout(advanceResetTimerRef.current);
    }
    advanceResetTimerRef.current = window.setTimeout(() => {
      isAdvancingNextRef.current = false;
      advanceResetTimerRef.current = null;
    }, 600);
    setOpenMenu('none');
    setNextCountdown(null);
    flushMediaProgressRef.current?.();
    nextFn();
  };

  const wrapperClass = embedded
    ? 'relative w-full aspect-video bg-black rounded-xl overflow-hidden border border-white/10 select-none'
    : 'fixed inset-0 w-full h-full z-50 bg-black flex items-center justify-center overflow-hidden select-none';

  return (
    <div
      ref={containerRef}
      onMouseMove={pokeControls}
      onPointerDown={(e) => {
        lastPointerTypeRef.current = e.pointerType || 'mouse';
        if (e.pointerType === 'touch') {
          setIsTouchDevice(true);
          if (!controlsVisible) {
            revealOnlyTapRef.current = true;
          }
        }
        pokeControls();
      }}
      onTouchStart={pokeControls}
      className={wrapperClass}
    >
      {/* Hidden subtitle upload input */}
      <input
        ref={subtitleInputRef}
        type="file"
        accept=".vtt,.srt"
        className="hidden"
        onChange={handleSubtitleFileUpload}
      />

      {/* Video Surface */}
      <div
        onClick={handleVideoSurfaceClick}
        className="w-full h-full flex items-center justify-center bg-black relative overflow-hidden"
      >
        <video
          ref={videoRef}
          playsInline
          crossOrigin={activeStepUseProxy && !media.isLocalBlob && !media.isOfflineDownload ? 'anonymous' : undefined}
          className={aspectStyleClass}
          style={videoAspectInlineStyle}
        >
          {activeCustomSubUrl && currentSubtitleTrack >= 999 && (
            <track
              key={`custom-sub-${currentSubtitleTrack}`}
              kind="subtitles"
              src={activeCustomSubUrl}
              label={
                currentSubtitleTrack === 999
                  ? localSubLabel || 'Loaded Subtitle'
                  : subtitleTracks.find((s) => s.id === currentSubtitleTrack)?.label || 'Subtitle'
              }
              srcLang={
                subtitleTracks
                  .find((s) => s.id === currentSubtitleTrack)
                  ?.languageCode?.toLowerCase() || undefined
              }
              default
            />
          )}
        </video>

        {/* Diagonal IPFLIX playback watermark overlay (Movies, Episodes, Live TV) */}
        {!errorMessage && <VideoWatermark embedded={embedded} />}

        {/* Auto-Muted Unmute Prompt (when browser autoplay policy mutes initial playback) */}
        {autoMutedNotice && isMuted && !errorMessage && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleMute();
            }}
            className="absolute top-16 left-4 sm:left-6 z-30 px-3.5 py-2 rounded-lg bg-[#E50914] hover:bg-[#F6121D] text-white text-xs font-semibold inline-flex items-center gap-2 shadow-xl transition-colors"
          >
            <VolumeX className="w-4 h-4" />
            {isTr ? 'Sesi Açmak İçin Dokunun' : 'Tap to Unmute'}
          </button>
        )}

        {/* Unsupported Audio / Missing FFmpeg Non-Crashing Warning */}
        {audioWarningMessage && !errorMessage && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute top-16 right-4 sm:right-6 z-30 max-w-sm rounded-xl bg-[#12141B]/95 border border-amber-500/40 px-3.5 py-2.5 text-xs text-amber-100 shadow-2xl flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed flex-1">{audioWarningMessage}</span>
            <button
              type="button"
              onClick={() => setAudioWarningMessage(null)}
              aria-label={t('common.close')}
              className="text-white/60 hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Explicit Play Trigger if browser blocked even muted autoplay */}
        {autoplayBlocked && !isPlaying && !errorMessage && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const v = videoRef.current;
              if (v) {
                v.muted = false;
                setIsMuted(false);
                setAutoMutedNotice(false);
                setAutoplayBlocked(false);
                v.play().catch(() => {});
              }
            }}
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/50"
            aria-label={t('common.play')}
          >
            <span className="w-16 h-16 rounded-full bg-[#E50914] hover:bg-[#F6121D] text-white flex items-center justify-center shadow-2xl transition-transform hover:scale-105">
              <Play className="w-7 h-7 fill-current ml-1" />
            </span>
          </button>
        )}

        {/* Seek feedback indicator */}
        {seekFeedback && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="px-5 py-2.5 rounded-xl bg-black/75 border border-white/15 text-white font-mono text-lg font-semibold tabular-nums">
              {seekFeedback}
            </div>
          </div>
        )}

        {/* Clean Buffering Spinner */}
        {isBuffering && !errorMessage && !autoplayBlocked && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/45 pointer-events-none gap-3 px-4 text-center">
            <Loader2 className="w-10 h-10 text-[#E50914] animate-spin" />
            <p className="text-sm font-medium text-white/90">
              {isTr ? STAGE_MESSAGE_TR[statusMessage] || statusMessage : statusMessage}
            </p>
          </div>
        )}

        {/* Touch-first center playback controls (visible on mobile touch when HUD is open) */}
        {isTouchDevice &&
          !embedded &&
          controlsVisible &&
          !isBuffering &&
          !errorMessage &&
          !autoplayBlocked &&
          openMenu === 'none' && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute inset-0 z-10 flex items-center justify-center gap-6 sm:gap-10 pointer-events-none"
            >
              {!isLive && (
                <button
                  type="button"
                  onClick={() => {
                    seekBy(-10);
                    pokeControls();
                  }}
                  aria-label={t('player.rewind10')}
                  className="pointer-events-auto w-12 h-12 rounded-full bg-black/55 hover:bg-black/75 active:scale-95 border border-white/20 text-white flex items-center justify-center shadow-lg transition-transform"
                >
                  <Rewind className="w-5 h-5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  togglePlay();
                  pokeControls();
                }}
                aria-label={t('player.playPause')}
                className="pointer-events-auto w-14 h-14 rounded-full bg-black/65 hover:bg-black/80 active:scale-95 border border-white/25 text-white flex items-center justify-center shadow-xl transition-transform"
              >
                {isPlaying ? (
                  <Pause className="w-6 h-6 fill-current" />
                ) : (
                  <Play className="w-6 h-6 fill-current ml-0.5" />
                )}
              </button>
              {!isLive && (
                <button
                  type="button"
                  onClick={() => {
                    seekBy(10);
                    pokeControls();
                  }}
                  aria-label={t('player.forward10')}
                  className="pointer-events-auto w-12 h-12 rounded-full bg-black/55 hover:bg-black/75 active:scale-95 border border-white/20 text-white flex items-center justify-center shadow-lg transition-transform"
                >
                  <FastForward className="w-5 h-5" />
                </button>
              )}
            </div>
          )}

        {/* Clean Commercial Error Overlay */}
        {errorMessage && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-0 flex flex-col items-center justify-center bg-[#08090D]/92 backdrop-blur-sm p-6 text-center z-20"
          >
            <div className="max-w-md w-full bg-[#12141B] border border-white/10 rounded-2xl p-6 flex flex-col items-center gap-4 shadow-2xl">
              <div className="w-12 h-12 rounded-full bg-[#E50914]/15 text-[#E50914] flex items-center justify-center shrink-0">
                <AlertTriangle className="w-6 h-6" />
              </div>

              <div className="space-y-1.5">
                <h3 className="text-base sm:text-lg font-bold text-white">
                  {geoBlockedDetected
                    ? isTr
                      ? 'Mevcut Bölgede Kullanılamıyor'
                      : 'Unavailable in Current Region'
                    : isLive
                    ? isTr
                      ? 'Kanal Şu An Açılamıyor'
                      : 'Channel Temporarily Unavailable'
                    : t('player.errorTitle')}
                </h3>
                <p className="text-xs sm:text-sm text-[#9CA3B2] leading-relaxed">
                  {geoBlockedDetected
                    ? isTr
                      ? 'Bu yayın IPTV sağlayıcınız tarafından mevcut sunucu bölgesi için kısıtlanmış olabilir.'
                      : 'This broadcast is restricted by your IPTV provider for the current server region.'
                    : audioFixFailedRef.current
                    ? t('player.audioFixFailed')
                    : isLive
                    ? isTr
                      ? 'Şu anda bu canlı yayına bağlanılamadı. Tekrar deneyebilir veya başka bir kanala geçebilirsiniz.'
                      : 'We could not connect to this broadcast right now. Please try again or switch to another channel.'
                    : t('player.errorSubtitle')}
                </p>
                {!geoBlockedDetected && audioWarningMessage && (
                  <p className="text-xs text-amber-300/90 leading-relaxed pt-1">
                    {audioWarningMessage}
                  </p>
                )}
                {!geoBlockedDetected && !audioFixFailedRef.current && errorMessage && (
                  <p className="text-[11px] text-[#9CA3B2]/80 leading-relaxed pt-0.5">
                    {errorMessage}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-center gap-2.5 w-full pt-1">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="px-4 py-2.5 rounded-lg bg-[#E50914] hover:bg-[#F6121D] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <RefreshCw className="w-4 h-4" />
                  {t('player.retry')}
                </button>

                {!isLive && (media.resumePosition || 0) >= 2 && (
                  <button
                    type="button"
                    onClick={handleStartFromBeginning}
                    className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <Play className="w-4 h-4" />
                    {t('detail.startFromBeginning')}
                  </button>
                )}

                {effectiveFfmpegAvailable && !media.isLocalBlob && !media.isOfflineDownload && !isCompatibilityModeActive && (
                  <button
                    type="button"
                    onClick={() => switchCompatibilityMode('transcode')}
                    className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    <SlidersHorizontal className="w-4 h-4" />
                    {t('player.tryCompatMode')}
                  </button>
                )}

                {isLive && onNextItem && (
                  <button
                    type="button"
                    onClick={onNextItem}
                    className="px-4 py-2.5 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs sm:text-sm font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
                  >
                    {t('player.nextChannel')}
                    <ChevronRight className="w-4 h-4" />
                  </button>
                )}

                {isLive && onMarkUnavailable && (
                  <button
                    type="button"
                    onClick={onMarkUnavailable}
                    className="px-3.5 py-2.5 rounded-lg border border-white/15 hover:bg-white/5 text-[#9CA3B2] hover:text-white text-xs transition-colors whitespace-nowrap"
                  >
                    {t('live.hideChannel')}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Skip Intro Button */}
      {showSkipIntro && (
        <button
          type="button"
          onClick={() => seekTo(media.introEnd!)}
          className="absolute right-6 bottom-24 z-20 px-4 py-2 rounded-lg bg-black/80 hover:bg-white hover:text-black border border-white/40 text-white text-sm font-semibold transition-colors"
        >
          {t('player.skipIntro')}
        </button>
      )}

      {/* Explicit Next Episode Action (strictly shown in outro / ended state for series episodes with a real next episode) */}
      {canShowNextEpisodeButton && !showSkipIntro && nextCountdown === null && onNextItem && (
        <button
          type="button"
          onClick={triggerNextEpisode}
          title={nextLabel || (isTr ? 'Sonraki Bölüm' : 'Next Episode')}
          aria-label={nextLabel || (isTr ? 'Sonraki Bölüm' : 'Next Episode')}
          className="group absolute right-4 sm:right-6 bottom-32 sm:bottom-36 z-40 px-3 py-2 rounded-xl bg-[#12141B]/92 hover:bg-[#191C26]/95 backdrop-blur-md border border-white/15 hover:border-[#E50914]/65 text-white inline-flex items-center gap-2.5 shadow-[0_14px_32px_-8px_rgba(0,0,0,0.85)] transition-all duration-200 hover:-translate-y-0.5 active:scale-[0.98] cursor-pointer pointer-events-auto"
        >
          <span className="w-7 h-7 rounded-lg bg-[#E50914] group-hover:bg-[#F6121D] text-white flex items-center justify-center shrink-0 transition-colors">
            <SkipForward className="w-3.5 h-3.5 fill-current" />
          </span>
          <span className="flex flex-col items-start text-left min-w-0 max-w-[180px] sm:max-w-[220px]">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#9CA3B2] group-hover:text-white/80 leading-none">
              {isTr ? 'Sonraki Bölüm' : 'Next Episode'}
            </span>
            {nextLabel && (
              <span className="text-xs font-semibold text-white truncate w-full leading-tight mt-0.5">
                {nextLabel}
              </span>
            )}
          </span>
          <ChevronRight className="w-4 h-4 text-white/55 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0" />
        </button>
      )}

      {/* Auto-Play Next Episode Countdown */}
      {media.type === 'episode' && nextCountdown !== null && onNextItem && !errorMessage && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute right-4 sm:right-6 bottom-32 sm:bottom-36 z-40 bg-[#12141B]/95 backdrop-blur-md border border-white/15 rounded-xl p-4 w-72 shadow-2xl pointer-events-auto"
        >
          <button
            type="button"
            onClick={triggerNextEpisode}
            className="w-full text-left group/next-head focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] rounded-md"
          >
            <p className="text-xs text-[#9CA3B2] group-hover/next-head:text-white/85 transition-colors">
              {t('player.nextEpisodeIn', { sec: nextCountdown })}
            </p>
            <p className="text-sm font-semibold text-white truncate mt-0.5">
              {nextLabel || (isTr ? 'Sonraki Bölüm' : 'Next Episode')}
            </p>
          </button>
          <div className="flex items-center gap-2 mt-3">
            <button
              type="button"
              onClick={triggerNextEpisode}
              className="flex-1 py-2 px-3 rounded-lg bg-[#E50914] hover:bg-[#F6121D] text-white text-xs font-semibold transition-colors"
            >
              {t('player.playNextNow')}
            </button>
            <button
              type="button"
              onClick={() => setNextCountdown(null)}
              className="py-2 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-white text-xs font-medium transition-colors"
            >
              {t('player.cancelNext')}
            </button>
          </div>
        </div>
      )}

      {/* TOP BAR HUD */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`absolute top-0 inset-x-0 z-20 pt-[max(0.75rem,var(--ipflix-safe-top,env(safe-area-inset-top,0px)))] pl-[max(0.75rem,var(--ipflix-safe-left,env(safe-area-inset-left,0px)))] pr-[max(0.75rem,var(--ipflix-safe-right,env(safe-area-inset-right,0px)))] sm:px-6 pb-10 bg-gradient-to-b from-black/85 via-black/45 to-transparent flex items-center justify-between gap-3 transition-opacity duration-200 ${
          controlsVisible || !isPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          {!embedded && onClose && (
            <button
              type="button"
              onClick={() => {
                flushMediaProgressRef.current?.();
                onClose();
              }}
              aria-label={t('player.closePlayer')}
              className="w-11 h-11 sm:w-10 sm:h-10 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center shrink-0 transition-colors"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
          )}
          <div className="min-w-0">
            <h2 className="text-sm sm:text-lg font-bold text-white truncate leading-tight">
              {cleanMediaTitle(media.title)}
            </h2>
            {(media.subtitle || qualityLabel) && (
              <p className="text-[11px] sm:text-xs text-white/70 truncate">
                {[
                  media.type === 'episode' && media.subtitle
                    ? cleanDisplaySubtitle(media.subtitle)
                    : media.subtitle,
                  qualityLabel,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!embedded && (
            <button
              type="button"
              onClick={toggleMute}
              aria-label={t('player.mute')}
              className="sm:hidden w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center shrink-0 transition-colors"
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-5 h-5" />
              ) : (
                <Volume2 className="w-5 h-5" />
              )}
            </button>
          )}

          {embedded && onExpandFullscreenView && (
            <button
              type="button"
              onClick={onExpandFullscreenView}
              aria-label={isTr ? 'Tam ekran sinema oynatıcısını aç' : 'Open full cinema player'}
              className="px-3.5 py-1.5 rounded-lg bg-[#E50914] hover:bg-[#F6121D] text-white text-xs font-semibold whitespace-nowrap transition-colors"
            >
              {isTr ? 'Tam Oynatıcı' : 'Full Player'}
            </button>
          )}
        </div>
      </div>

      {/* SETTINGS POPOVER (Aspect Ratio, Speed, Quality, Audio, Compatibility Mode) */}
      {openMenu === 'settings' && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-20 sm:bottom-24 right-3 sm:right-6 z-30 w-[min(20.5rem,calc(100%-1.5rem))] max-h-[calc(100%-6rem)] sm:max-h-[65vh] overflow-y-auto bg-[#12141B]/96 backdrop-blur-md border border-white/15 rounded-xl p-4 shadow-2xl space-y-4 text-xs"
        >
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-white">{t('player.playbackSettings')}</h3>
            <button
              type="button"
              onClick={() => setOpenMenu('none')}
              className="text-[#9CA3B2] hover:text-white p-1 -mr-1 rounded-md"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Mobile Touch Volume Slider */}
          <div className="sm:hidden pb-2 border-b border-white/10">
            <div className="flex items-center justify-between mb-1.5">
              <p className="text-[#9CA3B2] font-medium">{isTr ? 'Ses Düzeyi' : 'Volume'}</p>
              <span className="font-mono tabular-nums text-white/80">
                {Math.round((isMuted ? 0 : volume) * 100)}%
              </span>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={t('player.mute')}
                className="w-9 h-9 rounded-lg bg-white/5 hover:bg-white/15 text-white flex items-center justify-center shrink-0"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-4 h-4" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>
              <input
                type="range"
                aria-label={isTr ? 'Ses Düzeyi' : 'Volume'}
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => handleVolumeChange(Number(e.target.value))}
                className="flex-1 h-7 accent-[#E50914] cursor-pointer touch-none"
              />
            </div>
          </div>

          {/* Aspect Ratio */}
          <div>
            <p className="text-[#9CA3B2] mb-1.5 font-medium">{t('player.aspectRatio')}</p>
            <div className="flex flex-wrap gap-1.5">
              {ASPECT_OPTIONS.map((a) => {
                const label =
                  a.value === 'auto'
                    ? t('player.aspectAuto')
                    : a.value === 'fit'
                    ? t('player.aspectFit')
                    : a.value === 'fill'
                    ? t('player.aspectFill')
                    : a.label;
                return (
                  <button
                    key={a.value}
                    type="button"
                    onClick={() => setAspectRatio(a.value)}
                    className={`px-2.5 py-1.5 rounded-md font-medium transition-colors ${
                      aspectRatio === a.value
                        ? 'bg-[#E50914] text-white'
                        : 'bg-white/5 hover:bg-white/10 text-white/80'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Playback Speed (VOD only) */}
          {!isLive && (
            <div>
              <p className="text-[#9CA3B2] mb-1.5 font-medium">{t('player.playbackSpeed')}</p>
              <div className="grid grid-cols-3 gap-1.5">
                {SPEED_OPTIONS.map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    onClick={() => changeSpeed(sp)}
                    className={`py-1.5 rounded-md font-mono tabular-nums font-medium transition-colors ${
                      playbackRate === sp
                        ? 'bg-[#E50914] text-white'
                        : 'bg-white/5 hover:bg-white/10 text-white/80'
                    }`}
                  >
                    {sp}x
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Quality Selection */}
          {qualities.length > 0 && (
            <div>
              <p className="text-[#9CA3B2] mb-1.5 font-medium">{t('player.quality')}</p>
              <div className="flex flex-wrap gap-1.5">
                {qualities.map((q) => (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => selectQuality(q.id)}
                    className={`px-2.5 py-1.5 rounded-md font-mono tabular-nums transition-colors ${
                      currentQuality === q.id
                        ? 'bg-[#E50914] text-white'
                        : 'bg-white/5 hover:bg-white/10 text-white/80'
                    }`}
                  >
                    {q.id === -1 ? t('player.modeAuto') : q.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Audio Tracks */}
          {audioTracks.length > 0 && (
            <div>
              <p className="text-[#9CA3B2] mb-1.5 font-medium">{t('player.audioTrack')}</p>
              <div className="space-y-1">
                {audioTracks.map((tItem) => (
                  <button
                    key={tItem.id}
                    type="button"
                    onClick={() => selectAudioTrack(tItem.id)}
                    className={`w-full text-left px-2.5 py-1.5 rounded-md flex items-center justify-between gap-2 transition-colors ${
                      currentAudioTrack === tItem.id
                        ? 'bg-[#E50914] text-white'
                        : 'bg-white/5 hover:bg-white/10 text-white/80'
                    }`}
                  >
                    <span className="truncate">{tItem.label}</span>
                    {currentAudioTrack === tItem.id && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Compatibility Mode */}
          {effectiveFfmpegAvailable && !media.isLocalBlob && !media.isOfflineDownload && (
            <div className="pt-2 border-t border-white/10">
              <p className="text-[#9CA3B2] mb-1.5 font-medium">
                {isTr ? 'Oynatma Modu' : 'Playback Mode'}
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => switchCompatibilityMode('auto')}
                  className={`py-1.5 px-2.5 rounded-md font-medium transition-colors ${
                    engineOverride !== 'transcode'
                      ? 'bg-[#E50914] text-white'
                      : 'bg-white/5 hover:bg-white/10 text-white/80'
                  }`}
                >
                  {t('player.modeAuto')}
                </button>
                <button
                  type="button"
                  onClick={() => switchCompatibilityMode('transcode')}
                  className={`py-1.5 px-2.5 rounded-md font-medium transition-colors ${
                    engineOverride === 'transcode'
                      ? 'bg-[#E50914] text-white'
                      : 'bg-white/5 hover:bg-white/10 text-white/80'
                  }`}
                >
                  {t('player.modeTranscode')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* AUDIO LANGUAGE / DUBBING POPOVER */}
      {openMenu === 'audio' && (
        <div
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label={t('player.audioLanguage')}
          className="absolute bottom-20 sm:bottom-24 right-4 sm:right-20 z-30 w-[min(20.5rem,calc(100%-2rem))] max-h-[calc(100%-6rem)] sm:max-h-[65%] overflow-y-auto bg-[#12141B]/96 backdrop-blur-md border border-white/15 rounded-xl p-3.5 sm:p-4 shadow-2xl space-y-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AudioLines className="w-4 h-4 text-[#E50914] shrink-0" />
              <h3 className="text-sm font-bold text-white truncate">
                {t('player.audioLanguage')}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => setOpenMenu('none')}
              aria-label={t('common.close')}
              className="text-[#9CA3B2] hover:text-white p-1 -mr-1 rounded-md transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {audioTracks.length > 0 ? (
            <div className="space-y-1.5">
              {audioTracks.map((tItem) => {
                const isSelected = currentAudioTrack === tItem.id;
                const secondaryParts = [tItem.title, tItem.channelInfo, tItem.codec].filter(Boolean);
                return (
                  <button
                    key={tItem.id}
                    type="button"
                    onClick={() => selectAudioTrack(tItem.id)}
                    className={`w-full text-left px-3 py-2.5 min-h-[44px] rounded-lg flex items-center justify-between gap-3 transition-colors border ${
                      isSelected
                        ? 'bg-[#E50914]/95 border-[#E50914] text-white shadow-sm'
                        : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.06] text-white/90'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs sm:text-[13px] font-semibold truncate">
                          {tItem.languageName}
                        </span>
                        {tItem.languageCode && (
                          <span
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                              isSelected ? 'bg-black/25 text-white' : 'bg-white/10 text-white/75'
                            }`}
                          >
                            {tItem.languageCode}
                          </span>
                        )}
                      </div>
                      {secondaryParts.length > 0 && (
                        <p
                          className={`text-[11px] truncate ${
                            isSelected ? 'text-white/85' : 'text-[#9CA3B2]'
                          }`}
                        >
                          {secondaryParts.join(' · ')}
                        </p>
                      )}
                    </div>
                    {isSelected && <Check className="w-4 h-4 shrink-0 text-white" />}
                  </button>
                );
              })}

              {audioTracks.length === 1 && (
                <p className="text-[11px] text-[#9CA3B2] pt-1 px-0.5 leading-relaxed">
                  {t('player.audioSingleTrackNote')}
                </p>
              )}
            </div>
          ) : isAudioProbing ? (
            <div className="py-4 px-2 flex items-center justify-center gap-2.5 text-[#9CA3B2]">
              <Loader2 className="w-4 h-4 text-[#E50914] animate-spin shrink-0" />
              <span>{t('player.audioProbing')}</span>
            </div>
          ) : (
            <div className="py-3 px-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06] text-[#9CA3B2] leading-relaxed">
              {media.isLocalBlob || media.isOfflineDownload ? t('player.audioNoTracksLocal') : t('player.audioNoTracks')}
            </div>
          )}
        </div>
      )}

      {/* SUBTITLES POPOVER */}
      {openMenu === 'subtitles' && (
        <div
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-label={t('player.subtitles')}
          className="absolute bottom-20 sm:bottom-24 right-4 sm:right-16 z-30 w-[min(20.5rem,calc(100%-2rem))] max-h-[calc(100%-6rem)] sm:max-h-[65%] overflow-y-auto bg-[#12141B]/96 backdrop-blur-md border border-white/15 rounded-xl p-3.5 sm:p-4 shadow-2xl space-y-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Captions className="w-4 h-4 text-[#E50914] shrink-0" />
              <h3 className="text-sm font-bold text-white truncate">{t('player.subtitles')}</h3>
            </div>
            <button
              type="button"
              onClick={() => setOpenMenu('none')}
              aria-label={t('common.close')}
              className="text-[#9CA3B2] hover:text-white p-1 -mr-1 rounded-md transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => void selectSubtitleTrack(-1)}
              className={`w-full text-left px-3 py-2.5 min-h-[42px] rounded-lg flex items-center justify-between gap-3 transition-colors border ${
                currentSubtitleTrack === -1
                  ? 'bg-[#E50914]/95 border-[#E50914] text-white shadow-sm'
                  : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.06] text-white/90'
              }`}
            >
              <span className="text-xs sm:text-[13px] font-semibold">
                {t('player.subtitlesOff')}
              </span>
              {currentSubtitleTrack === -1 && <Check className="w-4 h-4 shrink-0 text-white" />}
            </button>

            {subtitleTracks.map((s) => {
              const isSelected = currentSubtitleTrack === s.id;
              const isUnsupported = s.supported === false;
              const secondaryParts = [s.title, s.format].filter(Boolean);
              return (
                <button
                  key={s.id}
                  type="button"
                  disabled={isSubtitleLoading || isUnsupported}
                  onClick={() => void selectSubtitleTrack(s.id)}
                  className={`w-full text-left px-3 py-2.5 min-h-[44px] rounded-lg flex items-center justify-between gap-3 transition-colors border ${
                    isUnsupported
                      ? 'bg-white/[0.02] border-white/[0.04] text-white/40 cursor-not-allowed'
                      : isSelected
                        ? 'bg-[#E50914]/95 border-[#E50914] text-white shadow-sm'
                        : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.06] text-white/90'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs sm:text-[13px] font-semibold truncate">
                        {s.languageName}
                      </span>
                      {s.languageCode && (
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                            isSelected ? 'bg-black/25 text-white' : 'bg-white/10 text-white/75'
                          }`}
                        >
                          {s.languageCode}
                        </span>
                      )}
                    </div>
                    {secondaryParts.length > 0 && (
                      <p
                        className={`text-[11px] truncate ${
                          isSelected ? 'text-white/85' : 'text-[#9CA3B2]'
                        }`}
                      >
                        {secondaryParts.join(' · ')}
                      </p>
                    )}
                  </div>
                  {isSelected && <Check className="w-4 h-4 shrink-0 text-white" />}
                </button>
              );
            })}

            {localSubRawVtt && (
              <button
                type="button"
                onClick={() => void selectSubtitleTrack(999)}
                className={`w-full text-left px-3 py-2.5 min-h-[44px] rounded-lg flex items-center justify-between gap-3 transition-colors border ${
                  currentSubtitleTrack === 999
                    ? 'bg-[#E50914]/95 border-[#E50914] text-white shadow-sm'
                    : 'bg-white/[0.04] hover:bg-white/[0.1] border-white/[0.06] text-white/90'
                }`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs sm:text-[13px] font-semibold truncate">
                      {localSubLabel || t('player.subtitleDefaultTrack')}
                    </span>
                    <span
                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded shrink-0 ${
                        currentSubtitleTrack === 999
                          ? 'bg-black/25 text-white'
                          : 'bg-white/10 text-white/75'
                      }`}
                    >
                      {t('player.subtitleUploadedBadge')}
                    </span>
                  </div>
                </div>
                {currentSubtitleTrack === 999 && <Check className="w-4 h-4 shrink-0 text-white" />}
              </button>
            )}
          </div>

          {isSubtitleLoading && (
            <div className="py-2 px-2 flex items-center justify-center gap-2 text-[#9CA3B2]">
              <Loader2 className="w-3.5 h-3.5 text-[#E50914] animate-spin shrink-0" />
              <span>{t('player.subtitleLoading')}</span>
            </div>
          )}

          {!isSubtitleLoading && isAudioProbing && subtitleTracks.length === 0 && (
            <div className="py-2 px-2 flex items-center justify-center gap-2 text-[#9CA3B2]">
              <Loader2 className="w-3.5 h-3.5 text-[#E50914] animate-spin shrink-0" />
              <span>{t('player.subtitleProbing')}</span>
            </div>
          )}

          {subtitleError && (
            <div className="py-2 px-2.5 rounded-lg bg-amber-500/15 border border-amber-500/35 text-amber-200 leading-relaxed">
              {subtitleError}
            </div>
          )}

          {!isAudioProbing && !isSubtitleLoading && subtitleTracks.length === 0 && !localSubRawVtt && (
            <div className="py-2.5 px-2.5 rounded-lg bg-white/[0.03] border border-white/[0.06] text-[#9CA3B2] leading-relaxed">
              {t('player.subtitleNoTracks')}
            </div>
          )}

          <button
            type="button"
            onClick={() => subtitleInputRef.current?.click()}
            className="w-full py-2.5 px-3 rounded-lg bg-white/10 hover:bg-white/15 text-white font-medium inline-flex items-center justify-center gap-2 transition-colors"
          >
            <Upload className="w-3.5 h-3.5" />
            {isTr ? '.SRT / .VTT Altyazı Yükle' : 'Load .SRT / .VTT File'}
          </button>
        </div>
      )}

      {/* BOTTOM CONTROLS BAR */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`absolute bottom-0 inset-x-0 z-20 pl-[max(0.75rem,var(--ipflix-safe-left,env(safe-area-inset-left,0px)))] pr-[max(0.75rem,var(--ipflix-safe-right,env(safe-area-inset-right,0px)))] pb-[max(0.875rem,var(--ipflix-safe-bottom,env(safe-area-inset-bottom,0px)))] sm:px-6 sm:pb-4 pt-12 bg-gradient-to-t from-black/92 via-black/60 to-transparent transition-opacity duration-200 ${
          controlsVisible || !isPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Timeline Scrubber (VOD) or Live Indicator */}
        {!isLive ? (
          <div className="mb-2.5 sm:mb-3 flex items-center gap-2.5 sm:gap-3">
            <span className="text-[11px] sm:text-xs font-mono tabular-nums text-white/90 min-w-[46px] sm:min-w-[54px] shrink-0">
              {formatDuration(displayTime)}
            </span>
            <div className="relative flex-1 h-9 sm:h-6 flex items-center group/scrub">
              <div className="w-full h-1.5 rounded-full bg-white/20 overflow-hidden">
                {effectiveDuration > 0 && (
                  <div
                    className="h-full bg-white/35"
                    style={{
                      width: `${Math.max(
                        0,
                        Math.min(
                          100,
                          ((isRemuxSeekingEngine ? streamStartOffset + bufferedEnd : bufferedEnd) /
                            effectiveDuration) *
                            100
                        )
                      )}%`,
                    }}
                  />
                )}
              </div>
              <div
                className="absolute left-0 h-1.5 rounded-full bg-[#E50914] pointer-events-none"
                style={{
                  width:
                    effectiveDuration > 0
                      ? `${Math.max(0, Math.min(100, (displayTime / effectiveDuration) * 100))}%`
                      : '0%',
                }}
              />
              {effectiveDuration > 0 && (
                <div
                  className="absolute w-3.5 h-3.5 rounded-full bg-white border-2 border-[#E50914] shadow pointer-events-none -translate-x-1/2 transition-transform group-hover/scrub:scale-110"
                  style={{
                    left: `${Math.max(0, Math.min(100, (displayTime / effectiveDuration) * 100))}%`,
                  }}
                />
              )}
              <input
                type="range"
                aria-label="Seek timeline"
                disabled={effectiveDuration <= 0}
                min={0}
                max={effectiveDuration > 0 ? effectiveDuration : 100}
                step={1}
                value={effectiveDuration > 0 ? Math.max(0, Math.min(effectiveDuration, displayTime)) : 0}
                onPointerDown={() => {
                  if (effectiveDuration <= 0) return;
                  isScrubbingRef.current = true;
                }}
                onTouchStart={() => {
                  if (effectiveDuration <= 0) return;
                  isScrubbingRef.current = true;
                }}
                onChange={(e) => {
                  if (effectiveDuration <= 0) return;
                  const val = Number(e.target.value);
                  if (isScrubbingRef.current) {
                    setScrubTime(val);
                  } else {
                    seekTo(val);
                  }
                }}
                onPointerUp={(e) => {
                  if (isScrubbingRef.current) {
                    isScrubbingRef.current = false;
                    const finalVal = scrubTime !== null ? scrubTime : Number(e.currentTarget.value);
                    seekTo(finalVal);
                  }
                }}
                onTouchEnd={(e) => {
                  if (isScrubbingRef.current) {
                    isScrubbingRef.current = false;
                    const finalVal = scrubTime !== null ? scrubTime : Number(e.currentTarget.value);
                    seekTo(finalVal);
                  }
                }}
                onBlur={() => {
                  if (isScrubbingRef.current && scrubTime !== null) {
                    isScrubbingRef.current = false;
                    seekTo(scrubTime);
                  }
                }}
                className={`absolute inset-0 w-full h-full opacity-0 touch-none ${effectiveDuration > 0 ? 'cursor-pointer' : 'cursor-default'}`}
              />
            </div>
            <span className="text-[11px] sm:text-xs font-mono tabular-nums text-white/70 min-w-[46px] sm:min-w-[54px] shrink-0 text-right">
              {effectiveDuration > 0 ? formatDuration(effectiveDuration) : '--:--'}
            </span>
          </div>
        ) : (
          <div className="mb-3 flex items-center justify-between">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-white">
              <span className="w-2 h-2 rounded-full bg-[#E50914]" />
              <span>{t('player.liveBadge')}</span>
            </div>
            <button
              type="button"
              onClick={handleRetry}
              className="text-xs text-white/75 hover:text-white inline-flex items-center gap-1 transition-colors"
            >
              <RefreshCw className="w-3 h-3" />
              {isTr ? 'Yayını Yenile' : 'Sync Live'}
            </button>
          </div>
        )}

        {/* Controls Row */}
        <div className="flex items-center justify-between gap-1 sm:gap-2">
          {/* Left Controls */}
          <div className="flex items-center gap-0.5 sm:gap-2 min-w-0">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={t('player.playPause')}
              className="w-10 h-10 rounded-full bg-white text-black hover:bg-white/90 flex items-center justify-center shrink-0 transition-colors"
            >
              {isPlaying ? (
                <Pause className="w-5 h-5 fill-current" />
              ) : (
                <Play className="w-5 h-5 fill-current ml-0.5" />
              )}
            </button>

            {!isLive && (
              <>
                <button
                  type="button"
                  onClick={() => seekBy(-10)}
                  aria-label={t('player.rewind10')}
                  className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center shrink-0 transition-colors"
                >
                  <Rewind className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={() => seekBy(10)}
                  aria-label={t('player.forward10')}
                  className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center shrink-0 transition-colors"
                >
                  <FastForward className="w-4 h-4" />
                </button>
              </>
            )}

            {onPrevItem && (isLive || media.type === 'episode') && (
              <button
                type="button"
                onClick={onPrevItem}
                title={prevLabel || (isLive ? t('player.prevChannel') : isTr ? 'Önceki Bölüm' : 'Previous Episode')}
                aria-label={prevLabel || t('player.prevChannel')}
                className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center shrink-0 transition-colors"
              >
                {isLive ? <ChevronLeft className="w-5 h-5" /> : <SkipBack className="w-4 h-4" />}
              </button>
            )}

            {isLive && onNextItem && (
              <button
                type="button"
                onClick={onNextItem}
                title={nextLabel || t('player.nextChannel')}
                aria-label={nextLabel || t('player.nextChannel')}
                className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center shrink-0 transition-colors"
              >
                <ChevronRight className="w-5 h-5" />
              </button>
            )}

            {canShowNextEpisodeButton && onNextItem && (
              <button
                type="button"
                onClick={triggerNextEpisode}
                title={nextLabel || (isTr ? 'Sonraki Bölüm' : 'Next Episode')}
                aria-label={nextLabel || (isTr ? 'Sonraki Bölüm' : 'Next Episode')}
                className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center shrink-0 transition-colors"
              >
                <SkipForward className="w-4 h-4" />
              </button>
            )}

            {/* Volume */}
            <div className="hidden sm:flex items-center gap-2 ml-1">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={t('player.mute')}
                className="w-9 h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center transition-colors"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-4 h-4" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>
              <input
                type="range"
                aria-label={isTr ? 'Ses Düzeyi' : 'Volume'}
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => handleVolumeChange(Number(e.target.value))}
                className="w-20 accent-[#E50914] cursor-pointer"
              />
            </div>
          </div>

          {/* Right Controls */}
          <div className="flex items-center gap-0.5 sm:gap-1.5 shrink-0">
            {(() => {
              const activeAudio = audioTracks.find((tr) => tr.id === currentAudioTrack);
              return (
                <button
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === 'audio' ? 'none' : 'audio'))}
                  aria-label={t('player.audioLanguage')}
                  title={t('player.audioLanguage')}
                  className={`h-10 sm:h-9 rounded-lg flex items-center justify-center gap-1.5 transition-colors ${
                    activeAudio?.languageCode ? 'w-9 sm:w-auto sm:px-2.5' : 'w-9'
                  } ${
                    openMenu === 'audio'
                      ? 'bg-[#E50914] text-white'
                      : 'hover:bg-white/15 text-white'
                  }`}
                >
                  <AudioLines className="w-4 h-4 shrink-0" />
                  {activeAudio?.languageCode && (
                    <span className="hidden sm:inline text-[11px] font-mono font-semibold tracking-wide">
                      {activeAudio.languageCode}
                    </span>
                  )}
                </button>
              );
            })()}

            {(() => {
              const activeSub = subtitleTracks.find((tr) => tr.id === currentSubtitleTrack);
              const subBadge =
                currentSubtitleTrack === 999
                  ? t('player.subtitleUploadedBadge')
                  : activeSub?.languageCode;
              return (
                <button
                  type="button"
                  onClick={() => setOpenMenu((m) => (m === 'subtitles' ? 'none' : 'subtitles'))}
                  aria-label={t('player.subtitles')}
                  title={t('player.subtitles')}
                  className={`h-10 sm:h-9 rounded-lg flex items-center justify-center gap-1.5 transition-colors ${
                    subBadge ? 'w-9 sm:w-auto sm:px-2.5' : 'w-9'
                  } ${
                    openMenu === 'subtitles' || currentSubtitleTrack >= 0
                      ? 'bg-[#E50914] text-white'
                      : 'hover:bg-white/15 text-white'
                  }`}
                >
                  <Captions className="w-4 h-4 shrink-0" />
                  {subBadge && (
                    <span className="hidden sm:inline text-[11px] font-mono font-semibold tracking-wide">
                      {subBadge}
                    </span>
                  )}
                </button>
              );
            })()}

            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'settings' ? 'none' : 'settings'))}
              aria-label={t('player.playbackSettings')}
              className={`w-9 h-10 sm:h-9 rounded-lg flex items-center justify-center transition-colors ${
                openMenu === 'settings' ? 'bg-[#E50914] text-white' : 'hover:bg-white/15 text-white'
              }`}
            >
              <Settings2 className="w-4 h-4" />
            </button>

            {typeof document !== 'undefined' && document.pictureInPictureEnabled && (
              <button
                type="button"
                onClick={togglePiP}
                aria-label={t('player.pip')}
                className="hidden sm:flex w-9 h-9 rounded-lg hover:bg-white/15 text-white items-center justify-center transition-colors"
              >
                <PictureInPicture2 className="w-4 h-4" />
              </button>
            )}

            {showMobileRotateButton && (
              <button
                type="button"
                onClick={() => {
                  pokeControls();
                  toggleMobileOrientation();
                }}
                aria-label={t('player.rotateScreen')}
                title={t('player.rotateScreen')}
                data-testid="mobile-rotate-screen-button"
                className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center transition-colors"
              >
                <RotateCw className="w-4 h-4" />
              </button>
            )}

            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={t('player.fullscreen')}
              className="w-9 h-10 sm:h-9 rounded-lg hover:bg-white/15 text-white flex items-center justify-center transition-colors"
            >
              {isFullscreen || isMobileLandscapeLocked ? (
                <Minimize className="w-4 h-4" />
              ) : (
                <Maximize className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
