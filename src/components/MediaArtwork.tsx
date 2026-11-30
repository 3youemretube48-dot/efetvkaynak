import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Clapperboard, Film, Heart, Info, Play, Tv } from 'lucide-react';
import { buildResolvedImageCandidates } from '../services/iptvApi';
import {
  getCachedPosterSync,
  resolvePosterFallback,
  type PosterLookupQuery,
} from '../services/posterResolver';
import { useI18n } from '../i18n/I18nContext';
import { cleanMediaTitle } from '../utils/titleCleaner';

// Bounded in-memory image resolution cache to keep scrolling fast without permanently poisoning transient errors
const MAX_IMAGE_CACHE = 2500;
const OK_TTL_MS = 30 * 60 * 1000;
const ERR_TTL_MS = 45 * 1000;
const imageStatusCache = new Map<string, { status: 'ok' | 'err'; expiresAt: number }>();

function getImageStatus(url?: string): 'ok' | 'err' | undefined {
  if (!url) return undefined;
  const entry = imageStatusCache.get(url);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    imageStatusCache.delete(url);
    return undefined;
  }
  return entry.status;
}

function setImageStatus(url: string, status: 'ok' | 'err') {
  if (imageStatusCache.size >= MAX_IMAGE_CACHE) {
    const oldestKey = imageStatusCache.keys().next().value;
    if (oldestKey) imageStatusCache.delete(oldestKey);
  }
  imageStatusCache.set(url, {
    status,
    expiresAt: Date.now() + (status === 'ok' ? OK_TTL_MS : ERR_TTL_MS),
  });
}

export interface ArtworkLookupMeta extends PosterLookupQuery {
  preferBackdrop?: boolean;
}

interface ResilientImageProps {
  src?: string;
  fallbackSrcs?: Array<string | undefined>;
  alt: string;
  className?: string;
  fallbackTitle?: string;
  fallbackKind?: 'movie' | 'series' | 'channel';
  priority?: boolean;
  lookup?: ArtworkLookupMeta;
}

function findFirstViableIndex(candidates: string[], startIndex = 0): number {
  for (let i = startIndex; i < candidates.length; i += 1) {
    if (getImageStatus(candidates[i]) !== 'err') {
      return i;
    }
  }
  return candidates.length;
}

function resolveMetadataCandidateUrls(
  record: { found: boolean; poster?: string; backdrop?: string } | null | undefined,
  preferBackdrop?: boolean
): string[] {
  if (!record?.found) return [];
  const primary = preferBackdrop ? record.backdrop || record.poster : record.poster || record.backdrop;
  const secondary = preferBackdrop ? record.poster : record.backdrop;
  return buildResolvedImageCandidates(primary, secondary && secondary !== primary ? [secondary] : undefined).filter(
    (u) => getImageStatus(u) !== 'err'
  );
}

export const ResilientImage = memo(function ResilientImage({
  src,
  fallbackSrcs,
  alt,
  className = 'w-full h-full object-cover',
  fallbackTitle,
  fallbackKind = 'movie',
  priority = false,
  lookup,
}: ResilientImageProps) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const candidates = buildResolvedImageCandidates(src, fallbackSrcs);
  const candidatesKey = JSON.stringify(candidates);

  const [candidateIdx, setCandidateIdx] = useState<number>(() =>
    findFirstViableIndex(candidates, 0)
  );
  const candidatesExhausted = candidateIdx >= candidates.length;

  const [fallbackCandidates, setFallbackCandidates] = useState<string[]>(() => {
    if (candidatesExhausted && lookup) {
      const hit = getCachedPosterSync(lookup);
      return resolveMetadataCandidateUrls(hit, lookup.preferBackdrop);
    }
    return [];
  });
  const [fallbackIdx, setFallbackIdx] = useState<number>(0);
  const [isVisible, setIsVisible] = useState<boolean>(() => priority);

  useEffect(() => {
    let nextCandidates: string[] = [];
    try {
      nextCandidates = JSON.parse(candidatesKey) as string[];
    } catch {
      nextCandidates = [];
    }
    const nextIdx = findFirstViableIndex(nextCandidates, 0);
    const nextExhausted = nextIdx >= nextCandidates.length;
    setCandidateIdx(nextIdx);
    setFallbackIdx(0);

    if (nextExhausted && lookup) {
      const hit = getCachedPosterSync(lookup);
      const resolved = resolveMetadataCandidateUrls(hit, lookup.preferBackdrop);
      setFallbackCandidates(resolved);
      return;
    }
    setFallbackCandidates([]);
  }, [
    candidatesKey,
    lookup?.kind,
    lookup?.title,
    lookup?.year,
    lookup?.imdbId,
    lookup?.preferBackdrop,
  ]);

  // Defer off-screen poster lookups until the card approaches the viewport
  useEffect(() => {
    if (priority || isVisible) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '260px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [priority, isVisible, candidatesExhausted, fallbackCandidates.length]);

  // Trigger Cinemeta / TVmaze lookup only when all provider candidates are missing or failed
  useEffect(() => {
    if (
      !isVisible ||
      !candidatesExhausted ||
      !lookup ||
      fallbackCandidates.length > 0
    ) {
      return;
    }
    let cancelled = false;
    resolvePosterFallback(lookup).then((record) => {
      if (cancelled || !record.found) return;
      const resolved = resolveMetadataCandidateUrls(record, lookup.preferBackdrop);
      if (resolved.length > 0) {
        setFallbackIdx(0);
        setFallbackCandidates(resolved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    isVisible,
    candidatesExhausted,
    fallbackCandidates.length,
    lookup?.kind,
    lookup?.title,
    lookup?.year,
    lookup?.imdbId,
    lookup?.preferBackdrop,
  ]);

  const activeSrc = !candidatesExhausted
    ? candidates[candidateIdx]
    : fallbackIdx < fallbackCandidates.length
      ? fallbackCandidates[fallbackIdx]
      : undefined;
  const activeCached = getImageStatus(activeSrc);
  const [loaded, setLoaded] = useState<boolean>(() => activeCached === 'ok');

  useLayoutEffect(() => {
    if (!activeSrc) {
      setLoaded(false);
      return;
    }
    if (getImageStatus(activeSrc) === 'ok') {
      setLoaded(true);
      return;
    }
    const imgEl = imgRef.current;
    if (imgEl && imgEl.complete && imgEl.naturalWidth > 0) {
      setImageStatus(activeSrc, 'ok');
      setLoaded(true);
      return;
    }
    setLoaded(false);
  }, [activeSrc]);

  if (!activeSrc) {
    const label =
      fallbackKind === 'channel'
        ? t('home.fallbackChannel')
        : fallbackKind === 'series'
        ? t('home.fallbackSeries')
        : t('home.fallbackMovie');
    const initials = (fallbackTitle || alt || 'IP')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || '')
      .join('');

    return (
      <div
        ref={containerRef}
        className={`relative flex flex-col items-center justify-center bg-gradient-to-br from-[#1B202D] via-[#12151E] to-[#0A0B10] text-white/65 select-none p-4 text-center overflow-hidden ${className}`}
        aria-label={alt}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-[#E50914]/55 to-transparent"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_28%,rgba(229,9,20,0.09),transparent_65%)]"
        />
        <div className="relative z-10 flex flex-col items-center gap-2 max-w-full">
          <span className="w-10 h-10 rounded-full bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-white/55">
            {fallbackKind === 'channel' ? (
              <Tv className="w-5 h-5" />
            ) : fallbackKind === 'series' ? (
              <Clapperboard className="w-5 h-5" />
            ) : (
              <Film className="w-5 h-5" />
            )}
          </span>
          <span className="font-display font-bold text-sm tracking-tight text-white/88 line-clamp-2 leading-snug">
            {fallbackTitle || initials}
          </span>
          <span className="text-[10px] font-semibold uppercase tracking-[0.2em] text-white/40">
            {label}
          </span>
        </div>
      </div>
    );
  }

  return (
    <img
      ref={imgRef}
      src={activeSrc}
      alt={alt}
      referrerPolicy="no-referrer"
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={priority ? 'high' : 'auto'}
      onLoad={() => {
        setImageStatus(activeSrc, 'ok');
        setLoaded(true);
      }}
      onError={() => {
        setImageStatus(activeSrc, 'err');
        if (!candidatesExhausted && activeSrc === candidates[candidateIdx]) {
          const nextIdx = findFirstViableIndex(candidates, candidateIdx + 1);
          setCandidateIdx(nextIdx);
          if (nextIdx >= candidates.length) {
            setIsVisible(true);
          }
        } else {
          setFallbackIdx((prev) => findFirstViableIndex(fallbackCandidates, prev + 1));
        }
      }}
      className={`${className} transition-opacity duration-300 ${loaded ? 'opacity-100' : 'opacity-0'}`}
    />
  );
});

interface MediaCardProps {
  title: string;
  subtitle?: string;
  year?: string;
  imdbId?: string;
  category?: string;
  rating?: number;
  poster?: string;
  fallbackPoster?: string;
  aspect?: 'poster' | 'landscape';
  progressPct?: number;
  isFavorite?: boolean;
  kind?: 'movie' | 'series' | 'channel';
  onPlay: () => void;
  onDetails?: () => void;
  onToggleFavorite?: () => void;
}

export const MediaCard = memo(function MediaCard({
  title,
  subtitle,
  year,
  imdbId,
  category,
  rating,
  poster,
  fallbackPoster,
  aspect = 'poster',
  progressPct,
  isFavorite,
  kind = 'movie',
  onPlay,
  onDetails,
  onToggleFavorite,
}: MediaCardProps) {
  const { t } = useI18n();
  const displayTitle = cleanMediaTitle(title);
  const metaParts: string[] = [];
  if (year) metaParts.push(year);
  if (rating && rating > 0) metaParts.push(`★ ${rating.toFixed(1)}`);
  if (category) metaParts.push(category);

  const aspectClass = aspect === 'landscape' ? 'aspect-video' : 'aspect-[2/3]';
  const primaryAction = onDetails || onPlay;
  const lookupMeta: ArtworkLookupMeta | undefined =
    kind === 'movie' || kind === 'series'
      ? {
          kind,
          title: displayTitle,
          year,
          imdbId,
          preferBackdrop: aspect === 'landscape',
        }
      : undefined;

  return (
    <article className="ipflix-card-surface group relative flex flex-col rounded-xl bg-[#12141B] border border-white/[0.06] overflow-hidden transition-transform duration-200 ease-out hover:scale-[1.035] hover:z-10 hover:border-white/20 focus-within:scale-[1.035] focus-within:z-20 focus-within:border-[#E50914] focus-within:ring-2 focus-within:ring-[#E50914] focus-within:shadow-[0_14px_34px_-10px_rgba(229,9,20,0.45)] shadow-lg shadow-black/45">
      <div
        role="button"
        tabIndex={0}
        data-focusable="true"
        onClick={primaryAction}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            primaryAction();
          }
        }}
        className={`relative w-full ${aspectClass} overflow-hidden bg-[#181B24] focus:outline-none`}
      >
        <ResilientImage
          src={poster}
          fallbackSrcs={fallbackPoster && fallbackPoster !== poster ? [fallbackPoster] : undefined}
          alt={displayTitle}
          fallbackTitle={displayTitle}
          fallbackKind={kind}
          lookup={lookupMeta}
          className="w-full h-full object-cover transition-transform duration-300 ease-out group-hover:scale-105"
        />

        {/* Subtle bottom scrim on hover/focus with quick action controls */}
        <div className="absolute inset-0 bg-gradient-to-t from-[#08090D]/92 via-[#08090D]/25 to-transparent opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-200 flex items-end justify-between p-3 gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                onPlay();
              }}
              aria-label={`${t('common.play')} ${displayTitle}`}
              className="w-9 h-9 rounded-full bg-[#E50914] hover:bg-[#F6121D] active:scale-95 text-white flex items-center justify-center transition-transform shadow-md"
            >
              <Play className="w-4 h-4 fill-current ml-0.5" />
            </button>
            {onDetails && (
              <button
                type="button"
                tabIndex={-1}
                onClick={(e) => {
                  e.stopPropagation();
                  onDetails();
                }}
                aria-label={`${t('common.details')} ${displayTitle}`}
                className="w-9 h-9 rounded-full bg-black/75 hover:bg-black/95 active:scale-95 border border-white/20 text-white flex items-center justify-center transition-transform"
              >
                <Info className="w-4 h-4" />
              </button>
            )}
          </div>
          {onToggleFavorite && (
            <button
              type="button"
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                onToggleFavorite();
              }}
              aria-label={isFavorite ? t('common.removeFavorite') : t('common.favoriteAdd')}
              className={`w-9 h-9 rounded-full border flex items-center justify-center transition-transform active:scale-95 ${
                isFavorite
                  ? 'bg-[#E50914]/20 border-[#E50914] text-[#E50914]'
                  : 'bg-black/75 border-white/20 text-white/85 hover:text-white'
              }`}
            >
              <Heart className={`w-4 h-4 ${isFavorite ? 'fill-current' : ''}`} />
            </button>
          )}
        </div>

        {/* Watch progress bar */}
        {typeof progressPct === 'number' && progressPct > 1 && (
          <div className="absolute bottom-0 inset-x-0 h-1 bg-white/20">
            <div
              className="h-full bg-[#E50914]"
              style={{ width: `${Math.min(100, Math.max(2, progressPct))}%` }}
            />
          </div>
        )}
      </div>

      {/* Clean unboxed title & metadata */}
      <div
        onClick={primaryAction}
        className="p-3 flex flex-col gap-0.5 min-w-0 cursor-pointer"
      >
        <h3 className="text-[13.5px] font-semibold text-white truncate leading-snug">
          {displayTitle}
        </h3>
        {subtitle ? (
          <p className="text-xs text-[#9CA3B2] truncate tabular-nums">{subtitle}</p>
        ) : metaParts.length > 0 ? (
          <p className="text-xs text-[#9CA3B2] truncate tabular-nums">
            {metaParts.join(' · ')}
          </p>
        ) : null}
      </div>
    </article>
  );
});
