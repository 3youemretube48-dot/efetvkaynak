export const RESUME_MIN_SECONDS = 2;
export const RESUME_EOF_GUARD_SECONDS = 5;
export const RESUME_SEEK_TIMEOUT_MS = 10000;
export const WAITING_STALL_TIMEOUT_MS = 16000;
export const MAX_RESUME_RETRIES = 1;

export type ResumeFailureAction = 'retry_seek' | 'escalate_fallback' | 'show_error';

export function shouldResumeFromPosition(isLive: boolean, resumePosition?: number): boolean {
  return !isLive && typeof resumePosition === 'number' && Number.isFinite(resumePosition) && resumePosition >= RESUME_MIN_SECONDS;
}

export function clampResumeTarget(target: number, duration?: number): number | null {
  if (!Number.isFinite(target) || target < RESUME_MIN_SECONDS) {
    return null;
  }
  const floored = Math.floor(target);
  if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
    if (floored >= duration - RESUME_EOF_GUARD_SECONDS) {
      if (duration <= 15) {
        return null;
      }
      const adjusted = Math.max(RESUME_MIN_SECONDS, Math.floor(duration - RESUME_EOF_GUARD_SECONDS));
      return adjusted >= RESUME_MIN_SECONDS ? adjusted : null;
    }
  }
  return floored;
}

export function shouldDeferProgressPersist(params: {
  pendingResumeTarget: number;
  reportedPosition: number;
}): boolean {
  const { pendingResumeTarget, reportedPosition } = params;
  if (!Number.isFinite(pendingResumeTarget) || pendingResumeTarget < RESUME_MIN_SECONDS) {
    return false;
  }
  if (!Number.isFinite(reportedPosition) || reportedPosition <= 0) {
    return true;
  }
  const settledFloor = Math.max(RESUME_MIN_SECONDS, pendingResumeTarget - 15);
  return reportedPosition < settledFloor;
}

export function isStreamReadyForDeferredSeek(params: {
  engine: 'direct' | 'hls' | 'dash' | 'mpegts' | 'audiofix' | 'transcode' | 'transcode_ts';
  readyState: number;
}): boolean {
  if (
    params.engine === 'direct' ||
    params.engine === 'hls' ||
    params.engine === 'dash'
  ) {
    return params.readyState >= 2;
  }
  return false;
}

export function decideResumeFailureRecovery(params: {
  retryCount: number;
  hasMoreFallbackSteps: boolean;
}): ResumeFailureAction {
  if (params.retryCount < MAX_RESUME_RETRIES) {
    return 'retry_seek';
  }
  if (params.hasMoreFallbackSteps) {
    return 'escalate_fallback';
  }
  return 'show_error';
}
