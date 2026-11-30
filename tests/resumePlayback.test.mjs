import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clampResumeTarget,
  decideResumeFailureRecovery,
  isStreamReadyForDeferredSeek,
  RESUME_SEEK_TIMEOUT_MS,
  shouldDeferProgressPersist,
  shouldResumeFromPosition,
  WAITING_STALL_TIMEOUT_MS,
} from '../src/services/resumePlayback.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('shouldResumeFromPosition respects live streams and minimum threshold', () => {
  assert.equal(shouldResumeFromPosition(true, 300), false);
  assert.equal(shouldResumeFromPosition(false, undefined), false);
  assert.equal(shouldResumeFromPosition(false, 1.4), false);
  assert.equal(shouldResumeFromPosition(false, 2), true);
  assert.equal(shouldResumeFromPosition(false, 1845.7), true);
});

test('clampResumeTarget guards against seeking past EOF while preserving valid positions', () => {
  assert.equal(clampResumeTarget(1.5, 3600), null);
  assert.equal(clampResumeTarget(1845.9, 3600), 1845);
  assert.equal(clampResumeTarget(3599, 3600), 3595);
  assert.equal(clampResumeTarget(8, 12), null);
  assert.equal(clampResumeTarget(420, 0), 420);
});

test('shouldDeferProgressPersist protects saved resume position while stream starts from 0 before seek lands', () => {
  assert.equal(
    shouldDeferProgressPersist({ pendingResumeTarget: 1845, reportedPosition: 0 }),
    true
  );
  assert.equal(
    shouldDeferProgressPersist({ pendingResumeTarget: 1845, reportedPosition: 2.4 }),
    true
  );
  assert.equal(
    shouldDeferProgressPersist({ pendingResumeTarget: 1845, reportedPosition: 1838 }),
    false
  );
  assert.equal(
    shouldDeferProgressPersist({ pendingResumeTarget: 0, reportedPosition: 2.4 }),
    false
  );
});

test('isStreamReadyForDeferredSeek waits until stream has loaded playable data (readyState >= 2)', () => {
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'direct', readyState: 0 }), false);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'direct', readyState: 1 }), false);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'direct', readyState: 2 }), true);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'hls', readyState: 1 }), false);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'hls', readyState: 3 }), true);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'dash', readyState: 2 }), true);
  assert.equal(isStreamReadyForDeferredSeek({ engine: 'audiofix', readyState: 3 }), false);
});

test('decideResumeFailureRecovery runs controlled retry -> fallback escalation -> clear error state', () => {
  assert.equal(
    decideResumeFailureRecovery({ retryCount: 0, hasMoreFallbackSteps: true }),
    'retry_seek'
  );
  assert.equal(
    decideResumeFailureRecovery({ retryCount: 1, hasMoreFallbackSteps: true }),
    'escalate_fallback'
  );
  assert.equal(
    decideResumeFailureRecovery({ retryCount: 1, hasMoreFallbackSteps: false }),
    'show_error'
  );
  assert.ok(RESUME_SEEK_TIMEOUT_MS > 0 && RESUME_SEEK_TIMEOUT_MS <= 15000);
  assert.ok(WAITING_STALL_TIMEOUT_MS > 0 && WAITING_STALL_TIMEOUT_MS <= 20000);
});

test('VideoPlayer and server integrate deferred probe, bounded resume timeouts, and Start-From-Beginning recovery', () => {
  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /attachDeferredResumeSeek/);
  assert.match(playerSrc, /deferredProbeTriggerRef/);
  assert.match(playerSrc, /shouldDeferProgressPersist/);
  assert.match(playerSrc, /waitingStallTimerRef/);
  assert.match(playerSrc, /handleStartFromBeginning/);

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /REMUX_STARTUP_TIMEOUT/);
  assert.match(serverSrc, /passthroughIgnoredRange/);
});

test('v1.0.2 playback freeze regression fixes stay intact across App.tsx, VideoPlayer.tsx, and server.ts', () => {
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /const handleFfmpegDetected = useCallback\(/);
  assert.match(appSrc, /onFfmpegDetected=\{handleFfmpegDetected\}/);
  assert.doesNotMatch(appSrc, /onFfmpegDetected=\{\(\)\s*=>\s*setFfmpegAvailable\(true\)\}/);

  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  // Prevents double-mount on initial playback startup and keeps effectiveFfmpegAvailable updates in-place
  assert.match(playerSrc, /initializedPlanKeyRef/);
  assert.match(playerSrc, /initialStepEngine === 'audiofix' \|\| initialStepEngine === 'transcode'\s*\?\s*initialResumeTarget\s*:\s*0/);

  // Main playback effect dependency array must not include unstable inline callbacks or reactive FFmpeg/probe flags
  const mainMountMatch = playerSrc.match(/\/\/ Main Playback Engine Mount Effect[\s\S]*?return cleanupMount;\s*\},\s*\[([\s\S]*?)\]\);/);
  assert.ok(mainMountMatch, 'Expected Main Playback Engine Mount Effect');
  const mainMountDeps = mainMountMatch[1];
  assert.doesNotMatch(mainMountDeps, /\bonFfmpegDetected\b/);
  assert.doesNotMatch(mainMountDeps, /\bprobeFfmpegAvailable\b/);
  assert.doesNotMatch(mainMountDeps, /\beffectiveFfmpegAvailable\b/);
  assert.doesNotMatch(mainMountDeps, /\bengineOverride\b/);
  assert.doesNotMatch(mainMountDeps, /\bmedia\.resumePosition\b/);
  assert.doesNotMatch(mainMountDeps, /\bisTr\b/);

  // Video DOM bindings must stay bound per media.id without churning listeners on knownDuration or activeEngine changes
  const domBindMatch = playerSrc.match(/\/\/ Video DOM event bindings[\s\S]*?\},\s*\[([\s\S]*?)\]\);/);
  assert.ok(domBindMatch, 'Expected Video DOM event bindings effect');
  const domBindDeps = domBindMatch[1];
  assert.doesNotMatch(domBindDeps, /\bknownDuration\b/);
  assert.doesNotMatch(domBindDeps, /\bstreamStartOffset\b/);
  assert.doesNotMatch(domBindDeps, /\bactiveEngine\b/);

  // Watchdog must escalate even when readyState >= 2 if playback never started
  assert.doesNotMatch(playerSrc, /if\s*\(video\.readyState\s*<\s*2\)\s*\{\s*triggerEscalationForMount/);
  assert.match(playerSrc, /hasPlayedCurrentAttemptRef\.current\s*\|\|\s*autoplayBlockedRef\.current\s*\|\|\s*resumeSeekTimerRef\.current\s*!==\s*null/);
  assert.match(playerSrc, /Direct stream reported empty seekable range during resume; escalating\./);
  assert.match(playerSrc, /!geoBlockedDetected && !audioFixFailedRef\.current && errorMessage/);

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /ffmpegAvailable:\s*ffOk,/);
  assert.match(serverSrc, /app\.options\('\/api\/proxy\/remux'/);
  assert.match(serverSrc, /pendingBytes\s*>\s*0\s*\|\|\s*\/Stream #/);
});

