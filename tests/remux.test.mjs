import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildRemuxFfmpegArgs,
  inspectVideoLogCompatibility,
} from '../src/services/remuxArgs.ts';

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

test('buildRemuxFfmpegArgs configures -noaccurate_seek in audiofix seek mode and frame-accurate seek in transcode', () => {
  const audiofixSeek = buildRemuxFfmpegArgs({
    ffInputUrl: 'http://127.0.0.1:34710/api/proxy/stream?url=test.mkv',
    mode: 'audiofix',
    outFormat: 'mp4',
    startSec: 120,
    isLive: false,
    audioIndex: 1,
    looksLikeHlsInput: false,
  });

  const noAccIdx = audiofixSeek.indexOf('-noaccurate_seek');
  const ssIdx = audiofixSeek.indexOf('-ss');
  const inputIdx = audiofixSeek.indexOf('-i');
  assert.ok(noAccIdx > 0, 'Expected -noaccurate_seek in audiofix seek mode');
  assert.ok(ssIdx > noAccIdx && inputIdx > ssIdx, '-noaccurate_seek and -ss must precede -i');
  assert.equal(audiofixSeek[audiofixSeek.indexOf('-af') + 1], 'aresample=async=1:min_comp=0.001:min_hard_comp=0.100000');
  assert.equal(
    audiofixSeek[audiofixSeek.indexOf('-movflags') + 1],
    'frag_keyframe+delay_moov+default_base_moof'
  );
  assert.ok(audiofixSeek.includes('0:a:1?'));

  const transcodeSeek = buildRemuxFfmpegArgs({
    ffInputUrl: 'http://127.0.0.1:34710/api/proxy/stream?url=test.mkv',
    mode: 'transcode',
    outFormat: 'mp4',
    startSec: 120,
    isLive: false,
    audioIndex: 0,
    looksLikeHlsInput: false,
  });
  assert.equal(transcodeSeek.includes('-noaccurate_seek'), false, 'transcode should use accurate frame seek');
  assert.ok(transcodeSeek.indexOf('-ss') < transcodeSeek.indexOf('-i'));
});

test('inspectVideoLogCompatibility detects non-indexed container seek desync and incompatible codecs', () => {
  const mpegtsH264Log = `
Input #0, mpegts, from 'http://127.0.0.1:34710/stream.ts':
  Stream #0:0[0x100]: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 25 fps
  Stream #0:1[0x101]: Audio: ac3, 48000 Hz, stereo
Output #0, mp4, to 'pipe:1':
`;
  const tsAtStart = inspectVideoLogCompatibility(mpegtsH264Log, { isSeekingVod: false });
  assert.equal(tsAtStart.incompatible, false);
  assert.equal(tsAtStart.seekRequiresTranscode, false);

  const tsSeek = inspectVideoLogCompatibility(mpegtsH264Log, { isSeekingVod: true });
  assert.equal(tsSeek.seekRequiresTranscode, true, 'MPEG-TS VOD seek must upgrade to transcode to prevent IDR wait desync');

  const mkvH264Log = `
Input #0, matroska,webm, from 'http://127.0.0.1:34710/movie.mkv':
  Stream #0:0: Video: h264 (High), yuv420p(progressive), 1920x1080, 24 fps
  Stream #0:1: Audio: dts (DCA), 48000 Hz, 5.1(side)
Output #0, mp4, to 'pipe:1':
`;
  const mkvSeek = inspectVideoLogCompatibility(mkvH264Log, { isSeekingVod: true });
  assert.equal(mkvSeek.incompatible, false);
  assert.equal(mkvSeek.seekRequiresTranscode, false);

  const hevcLog = `
Input #0, matroska,webm, from 'http://127.0.0.1:34710/movie.mkv':
  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv), 3840x2160
`;
  const hevcRes = inspectVideoLogCompatibility(hevcLog, { isSeekingVod: false });
  assert.equal(hevcRes.incompatible, true);
});

test('Windows build & runtime plumbing keep bundled FFmpeg path, tar.exe ZIP extraction, and fail-fast assertions intact', () => {
  const builderYml = fs.readFileSync(path.join(ROOT_DIR, 'electron-builder.yml'), 'utf8');
  assert.match(builderYml, /from:\s*dist-electron\/bin[\s\S]*to:\s*bin/);

  const buildScript = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'build-electron.mjs'), 'utf8');
  assert.match(buildScript, /IPFLIX_REQUIRE_FFMPEG/);
  assert.match(buildScript, /verifyExecutableRuns/);
  assert.match(buildScript, /MIN_MEDIA_BINARY_BYTES\s*=\s*10_000_000/);
  assert.match(buildScript, /isValidZipArchive/);
  assert.match(buildScript, /tar\.exe/);
  assert.match(buildScript, /spawnSync\(tarBin,\s*\['-xf',\s*zipPath,\s*'-C',\s*extractDir\]/);
  assert.match(buildScript, /result\.status\s*!==\s*0/);
  assert.doesNotMatch(buildScript, /Expand-Archive/i);
  assert.doesNotMatch(buildScript, /ExtractToDirectory/i);

  const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'electron', 'main.ts'), 'utf8');
  assert.match(mainSrc, /exeResourcesDir/);
  assert.match(mainSrc, /IPFLIX_FFMPEG_PATH/);

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /ensureFfmpegAvailable/);
  assert.match(serverSrc, /ensureFfprobeAvailable/);
  assert.match(serverSrc, /buildRemuxFfmpegArgs/);
});

function probeAvTiming(filePath) {
  const raw = execFileSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_packets', filePath],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  );
  const parsed = JSON.parse(raw);
  const vStream = parsed.streams.find((s) => s.codec_type === 'video');
  const aStream = parsed.streams.find((s) => s.codec_type === 'audio');
  assert.ok(vStream && aStream, `Expected both video and audio streams in ${filePath}`);

  const vPkts = parsed.packets
    .filter((p) => p.stream_index === vStream.index && p.pts_time !== undefined)
    .map((p) => Number(p.pts_time));
  const aPkts = parsed.packets
    .filter((p) => p.stream_index === aStream.index && p.pts_time !== undefined)
    .map((p) => Number(p.pts_time));

  assert.ok(vPkts.length > 5 && aPkts.length > 5, `Insufficient A/V packets in ${filePath}`);

  const aSorted = [...aPkts].sort((x, y) => x - y);
  let maxAudioGap = 0;
  for (let i = 1; i < aSorted.length; i += 1) {
    maxAudioGap = Math.max(maxAudioGap, aSorted[i] - aSorted[i - 1]);
  }

  return {
    vStart: Math.min(...vPkts),
    aStart: Math.min(...aPkts),
    startDiff: Math.abs(Math.min(...vPkts) - Math.min(...aPkts)),
    maxAudioGap,
    vDur: Number(vStream.duration || 0),
    aDur: Number(aStream.duration || 0),
  };
}

test(
  'Real FFmpeg forward, jump & backward seek PTS sync across AC3, E-AC3 (+350ms offset), DTS, MP2 and offset MPEG-TS',
  { skip: !FFMPEG_AVAILABLE },
  () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-pts-test-'));
    try {
      const ac3Mkv = path.join(tmpDir, 'ac3.mkv');
      const eac3OffsetMkv = path.join(tmpDir, 'eac3_offset.mkv');
      const dtsMkv = path.join(tmpDir, 'dts.mkv');
      const mp2Mp4 = path.join(tmpDir, 'mp2.mp4');
      const offsetTs = path.join(tmpDir, 'offset.ts');

      // Generate synthetic 30s samples with burned timestamps/keyframes every 2s
      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=30',
          '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=30',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
          '-c:a', 'ac3', '-b:a', '192k', ac3Mkv,
        ],
        { stdio: 'pipe' }
      );

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=30',
          '-itsoffset', '0.35', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=30',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '48', '-keyint_min', '48', '-sc_threshold', '0',
          '-c:a', 'eac3', '-b:a', '192k', '-shortest', eac3OffsetMkv,
        ],
        { stdio: 'pipe' }
      );

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=30',
          '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=30',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
          '-strict', '-2', '-c:a', 'dts', '-b:a', '384k', dtsMkv,
        ],
        { stdio: 'pipe' }
      );

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=30',
          '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=30',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
          '-c:a', 'mp2', '-b:a', '192k', mp2Mp4,
        ],
        { stdio: 'pipe' }
      );

      execFileSync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=30',
          '-f', 'lavfi', '-i', 'sine=frequency=700:sample_rate=48000:duration=30',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0',
          '-c:a', 'ac3', '-b:a', '192k', '-output_ts_offset', '3600', offsetTs,
        ],
        { stdio: 'pipe' }
      );

      const scenarios = [
        { name: 'ac3_mkv', file: ac3Mkv, mode: 'audiofix', seek: 9 },
        { name: 'ac3_mkv_jump', file: ac3Mkv, mode: 'audiofix', seek: 21 },
        { name: 'ac3_mkv_back', file: ac3Mkv, mode: 'audiofix', seek: 5 },
        { name: 'eac3_offset_mkv', file: eac3OffsetMkv, mode: 'audiofix', seek: 11 },
        { name: 'dts_mkv', file: dtsMkv, mode: 'audiofix', seek: 13 },
        { name: 'mp2_mp4', file: mp2Mp4, mode: 'audiofix', seek: 9 },
        { name: 'mpegts_offset', file: offsetTs, mode: 'transcode', seek: 11 },
      ];

      for (const sc of scenarios) {
        const rawArgs = buildRemuxFfmpegArgs({
          ffInputUrl: sc.file,
          mode: sc.mode,
          outFormat: 'mp4',
          startSec: sc.seek,
          isLive: false,
          audioIndex: 0,
          looksLikeHlsInput: false,
        });

        // Strip network-only protocol flags for local file testing and capture pipe:1 into an mp4
        const filteredArgs = ['-y'];
        for (let i = 0; i < rawArgs.length; i += 1) {
          const tok = rawArgs[i];
          if (tok === '-protocol_whitelist' || tok === '-rw_timeout') {
            i += 1;
            continue;
          }
          if (tok === 'pipe:1') break;
          filteredArgs.push(tok);
        }
        const outMp4 = path.join(tmpDir, `${sc.name}_${sc.seek}.mp4`);
        filteredArgs.push(outMp4);

        execFileSync('ffmpeg', filteredArgs, { stdio: 'pipe' });
        const stats = probeAvTiming(outMp4);

        assert.ok(
          stats.startDiff < 0.08,
          `${sc.name}: expected A/V start PTS within 80ms, got ${(stats.startDiff * 1000).toFixed(1)}ms (v=${stats.vStart}, a=${stats.aStart})`
        );
        assert.ok(
          stats.maxAudioGap < 0.1,
          `${sc.name}: detected audio PTS hole (${stats.maxAudioGap.toFixed(3)}s)`
        );
        assert.ok(
          Math.abs(stats.vDur - stats.aDur) < 0.15,
          `${sc.name}: A/V duration drift too large (v=${stats.vDur}, a=${stats.aDur})`
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
