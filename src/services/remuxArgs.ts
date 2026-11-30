export type RemuxMode = 'audiofix' | 'transcode';
export type RemuxFormat = 'mp4' | 'ts';

export interface RemuxArgsParams {
  ffInputUrl: string;
  mode: RemuxMode;
  outFormat: RemuxFormat;
  startSec: number;
  isLive: boolean;
  audioIndex: number;
  looksLikeHlsInput: boolean;
  deinterlace?: boolean;
  fastStart?: boolean;
}

export interface SubtitleExtractArgsParams {
  ffInputUrl: string;
  subIndex: number;
  startSec?: number;
  looksLikeHlsInput?: boolean;
}

export interface VideoLogCompatibilityResult {
  incompatible: boolean;
  interlaced: boolean;
  seekRequiresTranscode: boolean;
}

const NON_INDEXED_SEEK_CONTAINER_RE =
  /Input #0,\s*[^,\n]*(?:mpegts|avi|flv|asf|mpeg|mpegps|mpegvideo|rm|ogg)/i;

const FFMPEG_CODEC_OR_CONTAINER_ERROR_RE =
  /(?:decoder .* not found|unsupported codec|could not find codec parameters|invalid data found when processing input|moov atom not found|h264.*(?:10|unsupported|non-existing PPS)|non-monotonous DTS|cannot open|muxer does not support)/i;

export function isCodecErrorInFfmpegLog(log: string): boolean {
  return FFMPEG_CODEC_OR_CONTAINER_ERROR_RE.test(log || '');
}

export function inspectVideoLogCompatibility(
  log: string,
  options?: { isSeekingVod?: boolean }
): VideoLogCompatibilityResult {
  const inputSection = log.split(/Output #0/i)[0] || log;
  const seekRequiresTranscode = Boolean(
    options?.isSeekingVod && NON_INDEXED_SEEK_CONTAINER_RE.test(inputSection)
  );
  const videoLineMatches = inputSection.match(/Stream #\d+:\d+[^\n]*Video:\s*([^\n]+)/gi);
  if (!videoLineMatches || videoLineMatches.length === 0) {
    return { incompatible: false, interlaced: false, seekRequiresTranscode };
  }

  for (const line of videoLineMatches) {
    if (/attached pic|mjpeg|png|webp/i.test(line)) continue;
    const m = line.match(/Video:\s*([a-z0-9_]+)/i);
    const codec = (m?.[1] || '').toLowerCase();
    if (!codec) continue;
    const interlaced =
      /top first|bottom first|top coded first|bottom coded first|interlaced/i.test(line);
    if (codec !== 'h264') {
      return { incompatible: true, interlaced, seekRequiresTranscode };
    }
    if (/high 10|main 10|yuv420p10|yuv422p|yuv444p|10le|10be|12le|12be/i.test(line)) {
      return { incompatible: true, interlaced, seekRequiresTranscode };
    }
    if (interlaced) {
      return { incompatible: true, interlaced: true, seekRequiresTranscode };
    }
    return { incompatible: false, interlaced: false, seekRequiresTranscode };
  }

  return { incompatible: false, interlaced: false, seekRequiresTranscode };
}

export function buildRemuxFfmpegArgs(params: RemuxArgsParams): string[] {
  const {
    ffInputUrl,
    mode,
    outFormat,
    startSec,
    isLive,
    audioIndex,
    looksLikeHlsInput,
    deinterlace = false,
    fastStart = false,
  } = params;

  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    mode === 'audiofix' ? 'info' : 'error',
    '-protocol_whitelist',
    'http,https,tcp,tls,crypto',
    '-rw_timeout',
    '15000000',
  ];

  if (looksLikeHlsInput) {
    args.push('-allowed_extensions', 'ALL');
  }

  if (isLive && !looksLikeHlsInput) {
    args.push(
      '-reconnect',
      '1',
      '-reconnect_on_network_error',
      '1',
      '-reconnect_delay_max',
      '3'
    );
  }

  const analyzeSize = isLive ? '2500000' : fastStart ? '1500000' : '3500000';
  args.push(
    '-fflags',
    '+genpts+discardcorrupt',
    '-err_detect',
    'ignore_err',
    '-analyzeduration',
    analyzeSize,
    '-probesize',
    analyzeSize
  );

  if (!isLive && startSec > 0) {
    // In stream-copy video mode (audiofix), -noaccurate_seek aligns both video copy
    // and transcoded AAC audio to the exact same keyframe PTS instead of trimming
    // audio to startSec while leaving video at an earlier keyframe.
    if (mode === 'audiofix') {
      args.push('-noaccurate_seek');
    }
    args.push('-ss', String(startSec));
  }

  args.push('-i', ffInputUrl);
  args.push('-map', '0:V:0?', '-map', `0:a:${audioIndex}?`, '-sn', '-dn');

  if (mode === 'transcode') {
    const vf =
      deinterlace || isLive
        ? 'yadif=0:-1:0,scale=trunc(iw/2)*2:trunc(ih/2)*2'
        : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    args.push('-c:v', 'libx264', '-preset', 'veryfast');
    if (isLive) {
      args.push('-tune', 'zerolatency');
    }
    args.push(
      '-profile:v',
      'main',
      '-level',
      '4.1',
      '-crf',
      '19',
      '-maxrate',
      '12000k',
      '-bufsize',
      '24000k',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '48',
      '-keyint_min',
      '48',
      '-sc_threshold',
      '0',
      '-vf',
      vf
    );
  } else {
    args.push('-c:v', 'copy');
  }

  args.push(
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-ar',
    '48000',
    '-b:a',
    mode === 'transcode' ? '192k' : '192k',
    // Dynamically compensate sample timestamps against PTS across AC3/EAC3/DTS/MP2/AAC
    // and discarded corrupt packets without forcing an artificial zero offset.
    '-af',
    'aresample=async=1:min_comp=0.001:min_hard_comp=0.100000',
    '-avoid_negative_ts',
    'make_zero',
    '-max_interleave_delta',
    '0',
    '-max_muxing_queue_size',
    '2048',
    '-flush_packets',
    '1'
  );

  if (outFormat === 'ts') {
    args.push('-f', 'mpegts', '-mpegts_flags', '+resend_headers', 'pipe:1');
  } else {
    // delay_moov emits moov + edit lists after seeing the first video/audio packets,
    // preventing empty_moov from stretching packet-0 durations on seek offsets.
    args.push('-f', 'mp4', '-movflags', 'frag_keyframe+delay_moov+default_base_moof', 'pipe:1');
  }

  return args;
}

export function buildSubtitleExtractFfmpegArgs(params: SubtitleExtractArgsParams): string[] {
  const {
    ffInputUrl,
    subIndex,
    startSec = 0,
    looksLikeHlsInput = false,
  } = params;

  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-protocol_whitelist',
    'http,https,tcp,tls,crypto',
    '-rw_timeout',
    '15000000',
    '-fflags',
    '+discardcorrupt',
    '-analyzeduration',
    '1500000',
    '-probesize',
    '1500000',
  ];

  if (looksLikeHlsInput) {
    args.push('-allowed_extensions', 'ALL');
  }

  if (startSec > 0) {
    // Jump directly to current playback position while preserving original WebVTT cue timestamps
    args.push('-ss', String(Math.floor(startSec)), '-copyts');
  }

  args.push(
    '-i',
    ffInputUrl,
    '-vn',
    '-an',
    '-dn',
    '-map',
    `0:s:${Math.max(0, Math.floor(subIndex))}`,
    '-c:s',
    'webvtt',
    '-f',
    'webvtt',
    '-flush_packets',
    '1',
    'pipe:1'
  );

  return args;
}
