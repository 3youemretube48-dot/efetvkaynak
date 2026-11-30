import { useMemo } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clapperboard,
  Download,
  Film,
  HardDrive,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import type {
  NavSection,
  OfflineDownloadItem,
  OfflineStorageInfo,
  WatchProgress,
} from '../types/iptv';
import { formatBytes } from '../services/downloadService';
import { useI18n } from '../i18n/I18nContext';
import { ResilientImage } from './MediaArtwork';
import { cleanMediaTitle } from '../utils/titleCleaner';

interface DownloadsViewProps {
  downloads: OfflineDownloadItem[];
  storageInfo: OfflineStorageInfo | null;
  isOnline: boolean;
  watchProgress: Record<string, WatchProgress>;
  onPlayOffline: (item: OfflineDownloadItem) => void;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onDelete: (id: string) => void;
  onRetry: (item: OfflineDownloadItem) => void;
  onNavigate: (section: NavSection) => void;
}

export function DownloadsView({
  downloads,
  storageInfo,
  isOnline,
  watchProgress,
  onPlayOffline,
  onPause,
  onResume,
  onCancel,
  onDelete,
  onRetry,
  onNavigate,
}: DownloadsViewProps) {
  const { t } = useI18n();

  const { queueItems, completedMovies, seriesGroups } = useMemo(() => {
    const queue = downloads.filter((d) => d.status !== 'completed' && d.status !== 'canceled');
    const done = downloads.filter((d) => d.status === 'completed');

    const movies = done.filter((d) => d.mediaType === 'movie');
    const episodes = done.filter((d) => d.mediaType === 'episode');

    const groupsMap = new Map<
      string,
      {
        key: string;
        seriesTitle: string;
        poster?: string;
        episodes: OfflineDownloadItem[];
      }
    >();

    for (const ep of episodes) {
      const key = ep.seriesId || ep.seriesName || ep.title;
      const existing = groupsMap.get(key);
      if (existing) {
        existing.episodes.push(ep);
        if (!existing.poster && (ep.poster || ep.backdrop)) {
          existing.poster = ep.poster || ep.backdrop;
        }
      } else {
        groupsMap.set(key, {
          key,
          seriesTitle: cleanMediaTitle(ep.seriesName || ep.title),
          poster: ep.poster || ep.backdrop,
          episodes: [ep],
        });
      }
    }

    const groups = Array.from(groupsMap.values()).map((g) => ({
      ...g,
      episodes: [...g.episodes].sort((a, b) => {
        const sDiff = (a.seasonNumber || 0) - (b.seasonNumber || 0);
        if (sDiff !== 0) return sDiff;
        return (a.episodeNumber || 0) - (b.episodeNumber || 0);
      }),
    }));

    return {
      queueItems: queue,
      completedMovies: movies,
      seriesGroups: groups,
    };
  }, [downloads]);

  const completedTotal = completedMovies.length + seriesGroups.reduce((sum, g) => sum + g.episodes.length, 0);

  const backendLabel = useMemo(() => {
    const backend = storageInfo?.storageBackend;
    if (backend === 'android_internal') return t('downloads.backendAndroid');
    if (backend === 'desktop_filesystem') return t('downloads.backendDesktop');
    return t('downloads.backendBrowser');
  }, [storageInfo?.storageBackend, t]);

  const statusLabel = (item: OfflineDownloadItem) => {
    switch (item.status) {
      case 'queued':
        return t('downloads.statusQueued');
      case 'downloading':
        return t('downloads.statusDownloading');
      case 'transcoding':
        return t('downloads.statusTranscoding');
      case 'paused':
        return t('downloads.statusPaused');
      case 'completed':
        return t('downloads.statusCompleted');
      case 'failed':
      case 'canceled':
        return t('downloads.statusFailed');
    }
  };

  const getQualityBadge = (preset: OfflineDownloadItem['quality']) => {
    switch (preset) {
      case 'source':
        return t('downloads.qualitySource');
      case '1080p':
        return '1080p';
      case '720p':
        return '720p';
      case '480p':
        return '480p';
    }
  };

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-8 lg:px-12 xl:px-14 py-6 sm:py-9 space-y-7 sm:space-y-9">
      {/* Header & Storage Summary */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 border-b border-white/[0.08] pb-6">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-semibold text-emerald-300">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {t('downloads.unlimitedBadge')}
            </span>
            {completedTotal > 0 && (
              <span className="text-xs font-medium text-[#9CA3B2] tabular-nums">
                {t('downloads.completedCount', { count: completedTotal })}
              </span>
            )}
            {queueItems.length > 0 && (
              <span className="text-xs font-semibold text-[#E50914] tabular-nums">
                {t('downloads.queueCount', { count: queueItems.length })}
              </span>
            )}
          </div>
          <h1 className="font-display text-2xl sm:text-3xl lg:text-4xl font-extrabold tracking-tight text-white">
            {t('downloads.title')}
          </h1>
          <p className="text-xs sm:text-sm text-[#9CA3B2] max-w-2xl">
            {t('downloads.subtitle')}
          </p>
        </div>

        {/* Device Storage Card */}
        <div className="rounded-xl bg-[#11131B] border border-white/[0.09] px-4 py-3 flex items-center gap-3.5 shrink-0 min-w-[260px]">
          <div className="w-10 h-10 rounded-lg bg-white/[0.06] flex items-center justify-center shrink-0">
            <HardDrive className="w-5 h-5 text-[#E50914]" />
          </div>
          <div className="min-w-0 space-y-0.5 text-xs">
            <p className="font-semibold text-white truncate">{backendLabel}</p>
            <div className="flex items-center gap-3 text-[#9CA3B2] tabular-nums flex-wrap">
              <span>
                {t('downloads.storageUsedByDownloads', {
                  size: formatBytes(storageInfo?.usedBytes || 0),
                })}
              </span>
              {typeof storageInfo?.freeBytes === 'number' && storageInfo.freeBytes > 0 && (
                <span>
                  {t('downloads.storageFreeDevice', {
                    size: formatBytes(storageInfo.freeBytes),
                  })}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Offline Banner when device has no internet */}
      {!isOnline && (
        <div className="rounded-xl bg-amber-500/12 border border-amber-400/30 px-4 py-3.5 flex items-center gap-3 text-xs sm:text-sm text-amber-100">
          <WifiOff className="w-5 h-5 text-amber-400 shrink-0" />
          <div className="space-y-0.5">
            <p className="font-semibold text-white">{t('downloads.offlineBannerTitle')}</p>
            <p className="text-xs text-amber-100/85">{t('downloads.offlineBannerDesc')}</p>
          </div>
        </div>
      )}

      {/* Empty State */}
      {downloads.length === 0 && (
        <div className="rounded-2xl bg-[#11131B] border border-white/[0.08] px-6 py-14 sm:py-20 text-center space-y-5">
          <div className="w-16 h-16 rounded-2xl bg-white/[0.05] border border-white/10 mx-auto flex items-center justify-center">
            <Download className="w-8 h-8 text-[#E50914]" />
          </div>
          <div className="space-y-1.5 max-w-md mx-auto">
            <h2 className="font-display text-lg sm:text-xl font-bold text-white">
              {t('downloads.emptyTitle')}
            </h2>
            <p className="text-xs sm:text-sm text-[#9CA3B2] leading-relaxed">
              {t('downloads.emptyDesc')}
            </p>
          </div>
          {isOnline && (
            <div className="flex items-center justify-center gap-3 flex-wrap pt-1">
              <button
                type="button"
                data-focusable="true"
                onClick={() => onNavigate('movies')}
                className="min-h-[44px] px-5 rounded-xl bg-[#E50914] hover:bg-[#F6121D] text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Film className="w-4 h-4 shrink-0" />
                <span>{t('downloads.browseMovies')}</span>
              </button>
              <button
                type="button"
                data-focusable="true"
                onClick={() => onNavigate('series')}
                className="min-h-[44px] px-5 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] border border-white/12 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
              >
                <Clapperboard className="w-4 h-4 shrink-0" />
                <span>{t('downloads.browseSeries')}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Active Queue / Paused / Failed */}
      {queueItems.length > 0 && (
        <section className="space-y-3.5">
          <h2 className="font-display text-lg sm:text-xl font-bold text-white tracking-tight">
            {t('downloads.activeQueueTitle')}
          </h2>

          <div className="space-y-3">
            {queueItems.map((item) => {
              const pct =
                item.progress > 0
                  ? Math.min(100, Math.round(item.progress))
                  : item.totalBytes > 0
                  ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100))
                  : 0;
              const isBusy = item.status === 'downloading' || item.status === 'transcoding';
              const isPaused = item.status === 'paused';
              const isFailed = item.status === 'failed';
              const isQueued = item.status === 'queued';

              return (
                <div
                  key={item.id}
                  className="rounded-xl bg-[#12141B] border border-white/[0.09] p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-4"
                >
                  <div className="flex items-center gap-3.5 flex-1 min-w-0">
                    <div className="w-12 h-16 rounded-lg overflow-hidden bg-[#181B24] border border-white/10 shrink-0">
                      <ResilientImage
                        src={item.poster || item.backdrop}
                        alt={item.title}
                        fallbackTitle={item.title}
                        fallbackKind={item.mediaType === 'episode' ? 'series' : 'movie'}
                        className="w-full h-full object-cover"
                      />
                    </div>

                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-sm font-semibold text-white truncate">
                          {cleanMediaTitle(item.title)}
                        </h3>
                        <span className="px-2 py-0.5 rounded bg-white/[0.08] text-[10px] font-semibold text-[#CFD4E0]">
                          {getQualityBadge(item.quality)}
                        </span>
                      </div>

                      {item.subtitle && (
                        <p className="text-xs text-[#9CA3B2] truncate">{item.subtitle}</p>
                      )}

                      {/* Progress Bar */}
                      <div className="h-1.5 w-full rounded-full bg-white/[0.1] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${
                            isFailed
                              ? 'bg-red-500'
                              : isPaused
                              ? 'bg-amber-400'
                              : item.status === 'transcoding' && pct === 0
                              ? 'bg-[#E50914] w-1/3 animate-pulse'
                              : 'bg-[#E50914]'
                          }`}
                          style={
                            item.status === 'transcoding' && pct === 0
                              ? undefined
                              : { width: `${Math.max(isQueued ? 0 : 4, pct)}%` }
                          }
                        />
                      </div>

                      {/* Telemetry line */}
                      <div className="flex items-center gap-2.5 flex-wrap text-[11px] text-[#9CA3B2] tabular-nums">
                        <span
                          className={`font-semibold inline-flex items-center gap-1 ${
                            isFailed
                              ? 'text-red-400'
                              : isPaused
                              ? 'text-amber-300'
                              : isBusy
                              ? 'text-emerald-300'
                              : 'text-[#C4C9D6]'
                          }`}
                        >
                          {isBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                          {isFailed && <AlertCircle className="w-3 h-3" />}
                          {statusLabel(item)}
                        </span>

                        {item.downloadedBytes > 0 && (
                          <span>
                            {formatBytes(item.downloadedBytes)}
                            {item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : ''}
                          </span>
                        )}

                        {pct > 0 && <span>%{pct}</span>}

                        {item.speedBytesPerSec && item.speedBytesPerSec > 0 && isBusy ? (
                          <span>{formatBytes(item.speedBytesPerSec)}/s</span>
                        ) : null}

                        {isFailed && item.error && (
                          <span className="text-red-300 truncate max-w-sm">
                            {item.error}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Queue Controls */}
                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    {(item.status === 'downloading' || item.status === 'queued') && (
                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => onPause(item.id)}
                        className="min-h-[40px] px-3.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.15] border border-white/10 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        <span>{t('downloads.pauseBtn')}</span>
                      </button>
                    )}

                    {isPaused && (
                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => onResume(item.id)}
                        className="min-h-[40px] px-3.5 rounded-xl bg-[#E50914] hover:bg-[#F6121D] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        <span>{t('downloads.resumeBtn')}</span>
                      </button>
                    )}

                    {isFailed && (
                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => onRetry(item)}
                        className="min-h-[40px] px-3.5 rounded-xl bg-[#E50914] hover:bg-[#F6121D] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{t('downloads.retryBtn')}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-focusable="true"
                      onClick={() => onCancel(item.id)}
                      aria-label={t('downloads.cancelBtn')}
                      className="min-h-[40px] min-w-[40px] px-3 rounded-xl bg-white/[0.05] hover:bg-red-500/20 border border-white/10 hover:border-red-400/40 text-xs font-semibold text-[#CFD4E0] hover:text-red-200 inline-flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
                    >
                      <X className="w-4 h-4" />
                      <span className="hidden sm:inline">{t('downloads.cancelBtn')}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Completed Movies */}
      {completedMovies.length > 0 && (
        <section className="space-y-4">
          <h2 className="font-display text-lg sm:text-xl font-bold text-white tracking-tight">
            {t('downloads.completedMoviesTitle')}
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {completedMovies.map((item) => {
              const prog = watchProgress[item.itemId];
              const pct =
                prog && prog.duration > 0
                  ? Math.min(100, Math.round((prog.position / prog.duration) * 100))
                  : 0;
              return (
                <div
                  key={item.id}
                  className="rounded-2xl bg-[#12141B] border border-white/[0.08] p-3.5 flex gap-3.5 hover:border-white/20 transition-colors"
                >
                  <div className="relative w-20 h-28 rounded-xl overflow-hidden bg-[#181B24] border border-white/10 shrink-0">
                    <ResilientImage
                      src={item.poster || item.backdrop}
                      alt={item.title}
                      fallbackTitle={item.title}
                      fallbackKind="movie"
                      className="w-full h-full object-cover"
                    />
                    {pct > 2 && (
                      <div className="absolute bottom-0 inset-x-0 h-1 bg-white/25">
                        <div className="h-full bg-[#E50914]" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>

                  <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-[10px] font-semibold text-emerald-300">
                          {t('downloads.offlineReadyBadge')}
                        </span>
                        <span className="px-1.5 py-0.5 rounded bg-white/[0.08] text-[10px] font-semibold text-[#CFD4E0]">
                          {getQualityBadge(item.quality)}
                        </span>
                      </div>
                      <h3 className="text-sm font-bold text-white line-clamp-2 leading-snug">
                        {cleanMediaTitle(item.title)}
                      </h3>
                      <p className="text-[11px] text-[#9CA3B2] tabular-nums">
                        {formatBytes(item.totalBytes || item.downloadedBytes)}
                        {item.subtitle ? ` · ${item.subtitle}` : ''}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => onPlayOffline(item)}
                        className="flex-1 min-h-[40px] px-3 rounded-xl bg-[#E50914] hover:bg-[#F6121D] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                      >
                        <Play className="w-3.5 h-3.5 fill-current shrink-0" />
                        <span className="truncate">{t('downloads.playOfflineBtn')}</span>
                      </button>

                      <button
                        type="button"
                        data-focusable="true"
                        onClick={() => onDelete(item.id)}
                        aria-label={t('downloads.deleteBtn')}
                        title={t('downloads.deleteBtn')}
                        className="min-h-[40px] min-w-[40px] px-2.5 rounded-xl bg-white/[0.06] hover:bg-red-500/20 border border-white/10 hover:border-red-400/40 text-[#CFD4E0] hover:text-red-200 inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Completed Series (Grouped by Series) */}
      {seriesGroups.length > 0 && (
        <section className="space-y-4">
          <h2 className="font-display text-lg sm:text-xl font-bold text-white tracking-tight">
            {t('downloads.completedSeriesTitle')}
          </h2>

          <div className="space-y-4">
            {seriesGroups.map((group) => (
              <div
                key={group.key}
                className="rounded-2xl bg-[#12141B] border border-white/[0.08] overflow-hidden"
              >
                <div className="px-4 py-3.5 border-b border-white/[0.07] flex items-center gap-3.5 bg-white/[0.02]">
                  <div className="w-10 h-14 rounded-lg overflow-hidden bg-[#181B24] border border-white/10 shrink-0">
                    <ResilientImage
                      src={group.poster}
                      alt={group.seriesTitle}
                      fallbackTitle={group.seriesTitle}
                      fallbackKind="series"
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="min-w-0">
                    <h3 className="font-display text-base font-bold text-white truncate">
                      {group.seriesTitle}
                    </h3>
                    <p className="text-xs text-[#9CA3B2] tabular-nums">
                      {t('detail.episodesCount', { count: group.episodes.length })}
                    </p>
                  </div>
                </div>

                <div className="divide-y divide-white/[0.06]">
                  {group.episodes.map((ep) => {
                    const prog = watchProgress[ep.itemId];
                    const pct =
                      prog && prog.duration > 0
                        ? Math.min(100, Math.round((prog.position / prog.duration) * 100))
                        : 0;
                    const epTag =
                      ep.seasonNumber !== undefined && ep.episodeNumber !== undefined
                        ? `S${ep.seasonNumber} E${ep.episodeNumber}`
                        : undefined;
                    return (
                      <div
                        key={ep.id}
                        className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            {epTag && (
                              <span className="px-2 py-0.5 rounded bg-white/[0.08] font-mono text-[11px] font-bold text-white tabular-nums">
                                {epTag}
                              </span>
                            )}
                            <span className="text-sm font-semibold text-white truncate">
                              {cleanMediaTitle(ep.subtitle || ep.title)}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-[10px] font-semibold text-emerald-300">
                              {getQualityBadge(ep.quality)}
                            </span>
                          </div>
                          <div className="flex items-center gap-3 text-[11px] text-[#9CA3B2] tabular-nums">
                            <span>{formatBytes(ep.totalBytes || ep.downloadedBytes)}</span>
                            {pct > 2 && <span>%{pct}</span>}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                          <button
                            type="button"
                            data-focusable="true"
                            onClick={() => onPlayOffline(ep)}
                            className="min-h-[40px] px-4 rounded-xl bg-[#E50914] hover:bg-[#F6121D] text-white text-xs font-bold inline-flex items-center gap-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                          >
                            <Play className="w-3.5 h-3.5 fill-current" />
                            <span>{t('downloads.playOfflineBtn')}</span>
                          </button>
                          <button
                            type="button"
                            data-focusable="true"
                            onClick={() => onDelete(ep.id)}
                            aria-label={t('downloads.deleteBtn')}
                            title={t('downloads.deleteBtn')}
                            className="min-h-[40px] min-w-[40px] px-2.5 rounded-xl bg-white/[0.06] hover:bg-red-500/20 border border-white/10 hover:border-red-400/40 text-[#CFD4E0] hover:text-red-200 inline-flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
