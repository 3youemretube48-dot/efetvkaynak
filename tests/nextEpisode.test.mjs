import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  getCanonicalSeriesEpisodes,
  resolveEffectiveDurationState,
  resolveSeriesAdjacentEpisodes,
  shouldAcceptProbeDuration,
  shouldShowNextEpisodeButton,
  shouldTriggerNextEpisodeAutoCountdown,
} from '../src/services/episodeNavigation.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function makeSeriesFixture() {
  return {
    id: 'ser_1',
    name: 'Test Dizi',
    poster: 'https://cdn.example.com/poster.jpg',
    category: 'Drama',
    seasonsLoaded: true,
    seasons: [
      {
        seasonNumber: 0,
        name: 'Specials',
        episodes: [
          {
            id: 'ep_s0_1',
            episodeNumber: 1,
            seasonNumber: 0,
            title: 'Special 1',
            streamUrl: 'http://panel.example.com/s0e1.mp4',
          },
        ],
      },
      {
        seasonNumber: 2,
        name: 'Sezon 2',
        episodes: [
          {
            id: 'ep_s2_2',
            episodeNumber: 2,
            seasonNumber: 2,
            title: 'S2E2',
            streamUrl: 'http://panel.example.com/s2e2.mp4',
          },
          {
            id: 'ep_s2_1',
            episodeNumber: 1,
            seasonNumber: 2,
            title: 'S2E1',
            streamUrl: 'http://panel.example.com/s2e1.mp4',
          },
          {
            id: 'ep_s2_broken',
            episodeNumber: 3,
            seasonNumber: 2,
            title: 'S2E3 No Stream',
            streamUrl: '   ',
          },
        ],
      },
      {
        seasonNumber: 1,
        name: 'Sezon 1',
        episodes: [
          {
            id: 'ep_s1_1',
            episodeNumber: 1,
            seasonNumber: 1,
            title: 'S1E1',
            streamUrl: 'http://panel.example.com/s1e1.mp4',
          },
          {
            id: 'ep_s1_1',
            episodeNumber: 1,
            seasonNumber: 1,
            title: 'S1E1 Duplicate',
            streamUrl: 'http://panel.example.com/s1e1.mp4',
          },
          {
            id: 'ep_s1_2',
            episodeNumber: 2,
            seasonNumber: 1,
            title: 'S1E2',
            streamUrl: 'http://panel.example.com/s1e2.mp4',
          },
        ],
      },
    ],
  };
}

test('getCanonicalSeriesEpisodes orders numbered seasons 1..N before Specials (0), sorts episodes, and filters invalid streams', () => {
  const series = makeSeriesFixture();
  const ordered = getCanonicalSeriesEpisodes(series);
  assert.deepEqual(
    ordered.map((e) => e.id),
    ['ep_s1_1', 'ep_s1_2', 'ep_s2_1', 'ep_s2_2', 'ep_s0_1']
  );
});

test('resolveSeriesAdjacentEpisodes handles first, cross-season, last episode, and non-matching episodes cleanly', () => {
  const series = makeSeriesFixture();

  const first = resolveSeriesAdjacentEpisodes(series, {
    id: 'ep_s1_1',
    episodeNumber: 1,
    seasonNumber: 1,
    title: 'S1E1',
    streamUrl: 'http://panel.example.com/s1e1.mp4',
  });
  assert.equal(first.prevEpisode, undefined);
  assert.equal(first.nextEpisode?.id, 'ep_s1_2');

  const crossSeason = resolveSeriesAdjacentEpisodes(series, {
    id: 'ep_s1_2',
    episodeNumber: 2,
    seasonNumber: 1,
    title: 'S1E2',
    streamUrl: 'http://panel.example.com/s1e2.mp4',
  });
  assert.equal(crossSeason.prevEpisode?.id, 'ep_s1_1');
  assert.equal(crossSeason.nextEpisode?.id, 'ep_s2_1');

  const last = resolveSeriesAdjacentEpisodes(series, {
    id: 'ep_s0_1',
    episodeNumber: 1,
    seasonNumber: 0,
    title: 'Special 1',
    streamUrl: 'http://panel.example.com/s0e1.mp4',
  });
  assert.equal(last.prevEpisode?.id, 'ep_s2_2');
  assert.equal(last.nextEpisode, undefined);
});

test('shouldShowNextEpisodeButton strictly guards against movies, missing next episodes, and early/mid-episode display', () => {
  // Never shown for movies, live channels, or local files even near end
  for (const mediaType of ['movie', 'live', 'local']) {
    assert.equal(
      shouldShowNextEpisodeButton({
        mediaType,
        hasNextEpisode: true,
        hasPlaybackStarted: true,
        isBuffering: false,
        hasError: false,
        hasEnded: true,
        currentTime: 2690,
        duration: 2700,
      }),
      false
    );
  }

  // Never shown when no next episode exists
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: false,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 2650,
      duration: 2700,
    }),
    false
  );

  // Never shown before playback starts or at 0:00 loading
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: false,
      isBuffering: true,
      hasError: false,
      hasEnded: false,
      currentTime: 0,
      duration: 2700,
    }),
    false
  );

  // Never shown mid-episode (45-min episode at 15:00)
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 900,
      duration: 2700,
    }),
    false
  );

  // Shown inside 90s outro window of 45-min episode
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 2620,
      duration: 2700,
    }),
    true
  );

  // Short 200s clip uses 15% (30s) outro window rather than showing immediately at 110s remaining
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 120,
      duration: 200,
    }),
    false
  );
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 175,
      duration: 200,
    }),
    true
  );

  // Shown when episode ended cleanly even while hasError is false
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: true,
      currentTime: 2700,
      duration: 2700,
    }),
    true
  );

  // Hidden on playback error
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: true,
      hasEnded: true,
      currentTime: 2700,
      duration: 2700,
    }),
    false
  );
});

test('shouldTriggerNextEpisodeAutoCountdown blocks truncated early EOF and non-episode items', () => {
  assert.equal(
    shouldTriggerNextEpisodeAutoCountdown({
      mediaType: 'episode',
      autoPlayNextEpisode: true,
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      hasError: false,
      endedAtTime: 120,
      videoElementDuration: 2700,
    }),
    false
  );

  assert.equal(
    shouldTriggerNextEpisodeAutoCountdown({
      mediaType: 'episode',
      autoPlayNextEpisode: true,
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      hasError: false,
      endedAtTime: 2660,
      videoElementDuration: 2700,
    }),
    true
  );

  assert.equal(
    shouldTriggerNextEpisodeAutoCountdown({
      mediaType: 'movie',
      autoPlayNextEpisode: true,
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      hasError: false,
      endedAtTime: 2660,
      videoElementDuration: 2700,
    }),
    false
  );
});

test('VideoPlayer.tsx and App.tsx wire canonical episode navigation and gated Next Episode button rendering', () => {
  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /canShowNextEpisodeButton = shouldShowNextEpisodeButton\(/);
  assert.match(playerSrc, /\{canShowNextEpisodeButton && !showSkipIntro && nextCountdown === null && onNextItem && \(/);
  assert.match(playerSrc, /\{canShowNextEpisodeButton && onNextItem && \(/);

  // Clickability & z-index guard: floating Next Episode button & countdown card must sit in z-40 above bottom controls bar (z-20)
  // and settings/audio/subtitle popovers (z-30), and clear the timeline scrubber height so clicks are never intercepted.
  assert.match(
    playerSrc,
    /const triggerNextEpisode = \(e\?: React\.MouseEvent\) => \{[\s\S]*e\?\.stopPropagation\(\);[\s\S]*const nextFn = onNextItem \|\| onNextItemRef\.current;[\s\S]*setOpenMenu\('none'\);[\s\S]*setNextCountdown\(null\);[\s\S]*flushMediaProgressRef\.current\?\.\(\);[\s\S]*nextFn\(\);/
  );
  assert.match(
    playerSrc,
    /\{canShowNextEpisodeButton && !showSkipIntro && nextCountdown === null && onNextItem && \(\s*<button[\s\S]*onClick=\{triggerNextEpisode\}[\s\S]*bottom-32 sm:bottom-36 z-40[\s\S]*bg-\[#12141B\]\/92[\s\S]*pointer-events-auto/
  );
  assert.match(
    playerSrc,
    /\{media\.type === 'episode' && nextCountdown !== null && onNextItem && !errorMessage && \(\s*<div[\s\S]*bottom-32 sm:bottom-36 z-40[\s\S]*<button[\s\S]*onClick=\{triggerNextEpisode\}[\s\S]*t\('player\.playNextNow'\)/
  );
  assert.match(
    playerSrc,
    /\{canShowNextEpisodeButton && onNextItem && \(\s*<button[\s\S]*onClick=\{triggerNextEpisode\}/
  );

  // Completion preservation & Spacebar button activation guards
  assert.match(playerSrc, /hasEndedRef\.current \|\| video\.ended/);
  assert.match(playerSrc, /case ' ':\s*if \(targetEl\?\.closest\('button, \[role="button"\], a\[href\]'\)\) \{\s*return;\s*\}/);

  // Duration reliability, FFprobe override, seek guards & remux detach
  assert.match(playerSrc, /detachVideoForRemuxTransition/);
  assert.match(playerSrc, /shouldAcceptProbeDuration/);
  assert.match(playerSrc, /resolveEffectiveDurationState/);
  assert.match(playerSrc, /isSeeking:/);
  assert.match(playerSrc, /durationReliable,/);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /resolveSeriesAdjacentEpisodes/);
  assert.match(appSrc, /getCanonicalSeriesEpisodes/);
  assert.match(appSrc, /playerFullscreenHostRef/);
  assert.match(appSrc, /watchProgressRef/);
  assert.match(appSrc, /key=\{`\$\{playerMedia\.id\}::\$\{playerMedia\.streamUrl\}`\}/);
});

test('shouldShowNextEpisodeButton blocks progressive/short durations, seeking races, and stale duration overshoots', () => {
  // Progressive/unverified duration (< 30s or durationReliable === false) must never show Next Episode
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 18,
      duration: 20,
    }),
    false
  );

  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 2650,
      duration: 2700,
      durationReliable: false,
    }),
    false
  );

  // Active seek (forward/backward or remux restart) must hide button while settling
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 2650,
      duration: 2700,
      isSeeking: true,
      durationReliable: true,
    }),
    false
  );

  // Stale short duration overshoot mid-episode (currentTime > duration + 5 while not ended)
  assert.equal(
    shouldShowNextEpisodeButton({
      mediaType: 'episode',
      hasNextEpisode: true,
      hasPlaybackStarted: true,
      isBuffering: false,
      hasError: false,
      hasEnded: false,
      currentTime: 650,
      duration: 120,
      durationReliable: true,
    }),
    false
  );
});

test('shouldAcceptProbeDuration overrides truncated Xtream metadata and resolveEffectiveDurationState isolates remux/progressive buffer durations', () => {
  // Truncated/stale Xtream metadata (e.g. 60s) must be overridden by real 45-min FFprobe duration
  assert.equal(shouldAcceptProbeDuration('metadata', 60, 2700), true);
  assert.equal(shouldAcceptProbeDuration('metadata', 2700, 2680), true);
  assert.equal(shouldAcceptProbeDuration('probe', 2700, 2680), false);
  assert.equal(shouldAcceptProbeDuration('none', 0, 2700), true);

  // Remux seeking mode (audiofix/transcode) rejects raw <video> buffered duration unless authoritative metadata/probe exists
  assert.deepEqual(
    resolveEffectiveDurationState({
      isRemuxSeekingEngine: true,
      knownDuration: 25,
      knownDurationSource: 'video',
      videoDuration: 25,
      durationIsProgressive: false,
    }),
    { effectiveDuration: 0, durationReliable: false }
  );

  assert.deepEqual(
    resolveEffectiveDurationState({
      isRemuxSeekingEngine: true,
      knownDuration: 2700,
      knownDurationSource: 'probe',
      videoDuration: 15,
      durationIsProgressive: true,
    }),
    { effectiveDuration: 2700, durationReliable: true }
  );

  // Progressive buffer growth on direct/mpegts never leaks buffered length as episode duration
  assert.deepEqual(
    resolveEffectiveDurationState({
      isRemuxSeekingEngine: false,
      knownDuration: 18,
      knownDurationSource: 'video',
      videoDuration: 18,
      durationIsProgressive: true,
    }),
    { effectiveDuration: 0, durationReliable: false }
  );
});

