import type { EpisodeItem, PlayerMediaItem, SeriesItem } from '../types/iptv';

export const NEXT_EPISODE_OUTRO_MAX_SECONDS = 90;
export const NEXT_EPISODE_OUTRO_RATIO = 0.15;
export const NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS = 30;

export type KnownDurationSource = 'none' | 'metadata' | 'probe' | 'video';

export function isAuthoritativeDurationSource(source: KnownDurationSource): boolean {
  return source === 'metadata' || source === 'probe';
}

export function shouldAcceptProbeDuration(
  currentSource: KnownDurationSource,
  currentKnownDuration: number,
  probedDuration?: number
): boolean {
  if (typeof probedDuration !== 'number' || !Number.isFinite(probedDuration) || probedDuration <= 0) {
    return false;
  }
  if (currentSource === 'none' || currentSource === 'video') {
    return true;
  }
  if (currentSource === 'metadata') {
    if (currentKnownDuration <= 0) return true;
    // Xtream panel metadata durations are frequently truncated/wrong; trust FFprobe when it reports >= 30s
    // or a longer duration than panel metadata.
    return probedDuration >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS || probedDuration > currentKnownDuration;
  }
  return false;
}

export function resolveEffectiveDurationState(params: {
  isRemuxSeekingEngine: boolean;
  knownDuration: number;
  knownDurationSource: KnownDurationSource;
  videoDuration: number;
  durationIsProgressive: boolean;
}): { effectiveDuration: number; durationReliable: boolean } {
  const knownDur =
    typeof params.knownDuration === 'number' && Number.isFinite(params.knownDuration) && params.knownDuration > 0
      ? params.knownDuration
      : 0;
  const videoDur =
    typeof params.videoDuration === 'number' && Number.isFinite(params.videoDuration) && params.videoDuration > 0
      ? params.videoDuration
      : 0;
  const hasAuthoritative = knownDur > 0 && isAuthoritativeDurationSource(params.knownDurationSource);

  if (params.isRemuxSeekingEngine) {
    return {
      effectiveDuration: hasAuthoritative ? knownDur : 0,
      durationReliable: hasAuthoritative && knownDur >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS,
    };
  }

  if (params.durationIsProgressive) {
    return {
      effectiveDuration: hasAuthoritative ? knownDur : 0,
      durationReliable: hasAuthoritative && knownDur >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS,
    };
  }

  if (
    hasAuthoritative &&
    (videoDur <= 0 || (knownDur >= 60 && videoDur < knownDur * 0.5))
  ) {
    return {
      effectiveDuration: knownDur,
      durationReliable: knownDur >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS,
    };
  }

  if (videoDur > 0) {
    return {
      effectiveDuration: videoDur,
      durationReliable: videoDur >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS,
    };
  }

  return {
    effectiveDuration: knownDur,
    durationReliable: hasAuthoritative && knownDur >= NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS,
  };
}

export function isPlayableEpisode(ep?: EpisodeItem | null): ep is EpisodeItem {
  return Boolean(ep && typeof ep.id === 'string' && ep.id.trim().length > 0 && typeof ep.streamUrl === 'string' && ep.streamUrl.trim().length > 0);
}

/**
 * Returns a canonically ordered, deduplicated list of playable episodes for a series:
 * numbered seasons ascending (Season 1..N) followed by Specials (Season 0),
 * with episodes ordered ascending by episodeNumber within each season.
 */
export function getCanonicalSeriesEpisodes(series?: SeriesItem | null): EpisodeItem[] {
  if (!series || !Array.isArray(series.seasons) || series.seasons.length === 0) {
    return [];
  }

  const orderedSeasons = [...series.seasons].sort((a, b) => {
    const aNum = Number.isFinite(a.seasonNumber) ? a.seasonNumber : 0;
    const bNum = Number.isFinite(b.seasonNumber) ? b.seasonNumber : 0;
    if (aNum === 0 && bNum !== 0) return 1;
    if (bNum === 0 && aNum !== 0) return -1;
    return aNum - bNum;
  });

  const seenIds = new Set<string>();
  const result: EpisodeItem[] = [];

  for (const season of orderedSeasons) {
    const eps = Array.isArray(season.episodes) ? [...season.episodes] : [];
    eps.sort((a, b) => (a.episodeNumber || 0) - (b.episodeNumber || 0));
    for (const ep of eps) {
      if (!isPlayableEpisode(ep)) continue;
      if (seenIds.has(ep.id)) continue;
      seenIds.add(ep.id);
      result.push(ep);
    }
  }

  return result;
}

export function resolveSeriesAdjacentEpisodes(
  series?: SeriesItem | null,
  currentEpisode?: EpisodeItem | null
): {
  orderedEpisodes: EpisodeItem[];
  prevEpisode?: EpisodeItem;
  nextEpisode?: EpisodeItem;
} {
  const orderedEpisodes = getCanonicalSeriesEpisodes(series);
  if (!currentEpisode || orderedEpisodes.length === 0) {
    return { orderedEpisodes };
  }

  let idx = orderedEpisodes.findIndex((ep) => ep.id === currentEpisode.id);
  if (idx === -1) {
    idx = orderedEpisodes.findIndex(
      (ep) =>
        ep.seasonNumber === currentEpisode.seasonNumber &&
        ep.episodeNumber === currentEpisode.episodeNumber
    );
  }

  if (idx < 0) {
    return { orderedEpisodes };
  }

  const prevCandidate = idx > 0 ? orderedEpisodes[idx - 1] : undefined;
  const nextCandidate = idx < orderedEpisodes.length - 1 ? orderedEpisodes[idx + 1] : undefined;

  return {
    orderedEpisodes,
    prevEpisode: prevCandidate && prevCandidate.id !== currentEpisode.id ? prevCandidate : undefined,
    nextEpisode: nextCandidate && nextCandidate.id !== currentEpisode.id ? nextCandidate : undefined,
  };
}

export function shouldShowNextEpisodeButton(params: {
  mediaType: PlayerMediaItem['type'];
  hasNextEpisode: boolean;
  hasPlaybackStarted: boolean;
  isBuffering: boolean;
  hasError: boolean;
  hasEnded: boolean;
  currentTime: number;
  duration: number;
  isSeeking?: boolean;
  durationReliable?: boolean;
}): boolean {
  if (params.mediaType !== 'episode') return false;
  if (!params.hasNextEpisode) return false;
  if (params.hasError) return false;
  if (params.isSeeking) return false;

  if (params.hasEnded) {
    return true;
  }

  if (!params.hasPlaybackStarted) return false;
  if (params.durationReliable === false) return false;
  if (params.isBuffering && params.currentTime <= 0) return false;
  if (
    !Number.isFinite(params.duration) ||
    params.duration < NEXT_EPISODE_MIN_RELIABLE_DURATION_SECONDS
  ) {
    return false;
  }
  if (!Number.isFinite(params.currentTime) || params.currentTime <= 0) return false;

  // Guard against stale/underestimated duration when playback continues cleanly past duration without `ended`
  if (params.currentTime > params.duration + 5) {
    return false;
  }

  const remaining = params.duration - params.currentTime;
  const outroWindow = Math.min(
    NEXT_EPISODE_OUTRO_MAX_SECONDS,
    params.duration * NEXT_EPISODE_OUTRO_RATIO
  );

  return remaining <= outroWindow;
}

export function shouldTriggerNextEpisodeAutoCountdown(params: {
  mediaType: PlayerMediaItem['type'];
  autoPlayNextEpisode: boolean;
  hasNextEpisode: boolean;
  hasPlaybackStarted: boolean;
  hasError: boolean;
  endedAtTime: number;
  videoElementDuration?: number;
}): boolean {
  if (params.mediaType !== 'episode') return false;
  if (!params.autoPlayNextEpisode) return false;
  if (!params.hasNextEpisode) return false;
  if (!params.hasPlaybackStarted) return false;
  if (params.hasError) return false;

  const rawDur = params.videoElementDuration;
  if (typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 30) {
    const remaining = rawDur - params.endedAtTime;
    const progress = rawDur > 0 ? params.endedAtTime / rawDur : 0;
    // Guard against premature upstream connection drops firing HTML5 `ended` early mid-episode
    if (remaining > 90 && progress < 0.85) {
      return false;
    }
  }

  return true;
}
