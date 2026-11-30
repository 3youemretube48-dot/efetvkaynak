import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildRemuxFfmpegArgs,
  buildSubtitleExtractFfmpegArgs,
  isCodecErrorInFfmpegLog,
} from '../src/services/remuxArgs.ts';
import { buildEmbeddedSubtitleUrl, buildRemuxUrl } from '../src/services/iptvApi.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function hasBinary(bin) {
  try {
    execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const FFMPEG_AVAILABLE = hasBinary('ffmpeg') && hasBinary('ffprobe');

test('buildSubtitleExtractFfmpegArgs uses seek-before-input (-ss + -copyts), -flush_packets 1, and skips A/V streams', () => {
  const seekArgs = buildSubtitleExtractFfmpegArgs({
    ffInputUrl: 'http://127.0.0.1:3000/api/proxy/stream?url=movie.mkv',
    subIndex: 2,
    startSec: 1842.7,
    looksLikeHlsInput: false,
  });

  const ssIdx = seekArgs.indexOf('-ss');
  const copytsIdx = seekArgs.indexOf('-copyts');
  const inputIdx = seekArgs.indexOf('-i');

  assert.ok(ssIdx > 0, 'Expected -ss for seek-aware subtitle extraction');
  assert.equal(seekArgs[ssIdx + 1], '1842');
  assert.ok(copytsIdx > ssIdx && inputIdx > copytsIdx, '-ss and -copyts must precede -i');
  assert.ok(seekArgs.includes('-vn') && seekArgs.includes('-an') && seekArgs.includes('-dn'));
  assert.equal(seekArgs[seekArgs.indexOf('-map') + 1], '0:s:2');
  assert.equal(seekArgs[seekArgs.indexOf('-c:s') + 1], 'webvtt');
  assert.equal(seekArgs[seekArgs.indexOf('-f') + 1], 'webvtt');
  assert.equal(seekArgs[seekArgs.indexOf('-flush_packets') + 1], '1');
  assert.equal(seekArgs[seekArgs.indexOf('-analyzeduration') + 1], '1500000');

  const startZeroArgs = buildSubtitleExtractFfmpegArgs({
    ffInputUrl: 'http://127.0.0.1:3000/api/proxy/stream?url=movie.mkv',
    subIndex: 0,
    startSec: 0,
  });
  assert.equal(startZeroArgs.includes('-ss'), false);
  assert.equal(startZeroArgs.includes('-copyts'), false);
});

test(
  'Real FFmpeg subtitle extraction with -ss + -copyts starts mid-stream immediately while preserving original cue timestamps',
  { skip: !FFMPEG_AVAILABLE },
  () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-sub-seek-'));
    try {
      const srtPath = path.join(tmpDir, 'subs.srt');
      const mkvPath = path.join(tmpDir, 'sample.mkv');
      fs.writeFileSync(
        srtPath,
        [
          '1',
          '00:00:01,500 --> 00:00:03,500',
          'Early cue before seek',
          '',
          '2',
          '00:00:10,250 --> 00:00:13,000',
          'Target cue after seek',
          '',
          '3',
          '00:00:18,500 --> 00:00:21,000',
          'Final cue near end',
          '',
        ].join('\n'),
        'utf8'
      );

      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=160x120:rate=10:duration=22',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=440:sample_rate=48000:duration=22',
          '-i',
          srtPath,
          '-c:v',
          'libx264',
          '-preset',
          'ultrafast',
          '-g',
          '20',
          '-keyint_min',
          '20',
          '-sc_threshold',
          '0',
          '-c:a',
          'aac',
          '-c:s',
          'srt',
          mkvPath,
        ],
        { stdio: 'pipe' }
      );

      const rawArgs = buildSubtitleExtractFfmpegArgs({
        ffInputUrl: mkvPath,
        subIndex: 0,
        startSec: 8,
      });

      const localArgs = [];
      for (let i = 0; i < rawArgs.length; i += 1) {
        const tok = rawArgs[i];
        if (tok === '-protocol_whitelist' || tok === '-rw_timeout') {
          i += 1;
          continue;
        }
        localArgs.push(tok);
      }

      const vttOutput = execFileSync('ffmpeg', localArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.match(vttOutput, /^WEBVTT/);
      assert.doesNotMatch(vttOutput, /Early cue before seek/);
      assert.match(vttOutput, /00:10\.\d{3}\s*-->\s*00:13\.\d{3}/);
      assert.match(vttOutput, /Target cue after seek/);
      assert.match(vttOutput, /00:18\.\d{3}\s*-->\s*00:21\.\d{3}/);
      assert.match(vttOutput, /Final cue near end/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test('buildRemuxFfmpegArgs speeds up fastStart remux and preserves visual quality when transcode is required', () => {
  const fastAudiofix = buildRemuxFfmpegArgs({
    ffInputUrl: 'http://example.com/movie.mkv',
    mode: 'audiofix',
    outFormat: 'mp4',
    startSec: 600,
    isLive: false,
    audioIndex: 1,
    looksLikeHlsInput: false,
    fastStart: true,
  });

  assert.equal(fastAudiofix[fastAudiofix.indexOf('-analyzeduration') + 1], '1500000');
  assert.equal(fastAudiofix[fastAudiofix.indexOf('-probesize') + 1], '1500000');
  assert.equal(fastAudiofix[fastAudiofix.indexOf('-c:v') + 1], 'copy');
  assert.equal(fastAudiofix[fastAudiofix.indexOf('-b:a') + 1], '192k');

  const vodTranscode = buildRemuxFfmpegArgs({
    ffInputUrl: 'http://example.com/hevc.mkv',
    mode: 'transcode',
    outFormat: 'mp4',
    startSec: 30,
    isLive: false,
    audioIndex: 0,
    looksLikeHlsInput: false,
  });

  assert.equal(vodTranscode[vodTranscode.indexOf('-preset') + 1], 'veryfast');
  assert.equal(vodTranscode[vodTranscode.indexOf('-crf') + 1], '19');
  assert.equal(vodTranscode[vodTranscode.indexOf('-maxrate') + 1], '12000k');
  assert.equal(vodTranscode[vodTranscode.indexOf('-bufsize') + 1], '24000k');
  assert.equal(vodTranscode[vodTranscode.indexOf('-b:a') + 1], '192k');
  assert.equal(vodTranscode.includes('-tune'), false, 'VOD transcode should not use zerolatency tuning that lowers visual quality');

  const liveTranscode = buildRemuxFfmpegArgs({
    ffInputUrl: 'http://example.com/live.ts',
    mode: 'transcode',
    outFormat: 'mp4',
    startSec: 0,
    isLive: true,
    audioIndex: 0,
    looksLikeHlsInput: false,
  });
  assert.equal(liveTranscode[liveTranscode.indexOf('-tune') + 1], 'zerolatency');
});

test('isCodecErrorInFfmpegLog distinguishes real codec/muxer failures from transient network timeouts', () => {
  assert.equal(isCodecErrorInFfmpegLog('Decoder hevc not found for input stream #0:0'), true);
  assert.equal(isCodecErrorInFfmpegLog('Could not find codec parameters for stream 0: unsupported codec'), true);
  assert.equal(isCodecErrorInFfmpegLog('Invalid data found when processing input'), true);
  assert.equal(isCodecErrorInFfmpegLog('moov atom not found'), true);

  assert.equal(isCodecErrorInFfmpegLog('Connection timed out while reading upstream TCP socket'), false);
  assert.equal(isCodecErrorInFfmpegLog('Server returned 503 Service Unavailable'), false);
  assert.equal(isCodecErrorInFfmpegLog('Input/output error'), false);
});

test('buildRemuxUrl and buildEmbeddedSubtitleUrl serialize fastStart, vok, and seek offset params', () => {
  const remuxUrl = buildRemuxUrl('http://provider.test/live/movie.mkv', {
    mode: 'audiofix',
    startSeconds: 425,
    audioIndex: 1,
    fastStart: true,
    videoVerifiedCompatible: true,
  });
  const parsedRemux = new URL(remuxUrl, 'http://127.0.0.1:3000');
  assert.equal(parsedRemux.pathname, '/api/proxy/remux');
  assert.equal(parsedRemux.searchParams.get('mode'), 'audiofix');
  assert.equal(parsedRemux.searchParams.get('start'), '425');
  assert.equal(parsedRemux.searchParams.get('audio'), '1');
  assert.equal(parsedRemux.searchParams.get('fast'), '1');
  assert.equal(parsedRemux.searchParams.get('vok'), '1');

  const subUrl = buildEmbeddedSubtitleUrl('http://provider.test/live/movie.mkv', {
    subIndex: 2,
    startSeconds: 421,
  });
  const parsedSub = new URL(subUrl, 'http://127.0.0.1:3000');
  assert.equal(parsedSub.pathname, '/api/proxy/subtitle');
  assert.equal(parsedSub.searchParams.get('sub'), '2');
  assert.equal(parsedSub.searchParams.get('start'), '421');
});

test('VideoPlayer, server, and Electron wiring protect playback smoothness across track switches', () => {
  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'main.ts'), 'utf8');
  assert.match(mainSrc, /enable-blink-features.*AudioVideoTracks/);

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /buildSubtitleExtractFfmpegArgs/);
  assert.match(serverSrc, /isCodecErrorInFfmpegLog/);
  assert.match(serverSrc, /videoVerifiedCompatible/);

  const playerSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'), 'utf8');
  assert.match(playerSrc, /hasRenderedVideoFrameRef/);
  assert.match(playerSrc, /subExtractAbortRef/);
  assert.match(playerSrc, /hasUserSelectedAudioRef/);
  assert.match(playerSrc, /hlsRef\.current\.nextLoadLevel\s*=\s*hlsRef\.current\.currentLevel/);
  assert.match(playerSrc, /resp\.body\.getReader/);
  assert.match(playerSrc, /coveredFrom/);
});
