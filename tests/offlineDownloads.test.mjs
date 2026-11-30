import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  OfflineDownloadServerManager,
  buildDownloadFfmpegArgs,
  mimeForVideoExtension,
  normalizeQualityPreset,
  parseContentRangeTotal,
  resolveDefaultDownloadsDir,
  sanitizeDownloadId,
} from '../src/services/offlineDownloadServer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'dist-electron' ||
      entry.name === 'release' ||
      entry.name === 'build' ||
      entry.name === '.gradle'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('Monetization, Google Play Billing, AdMob, IMA/VAST, and Firebase billing are completely removed', () => {
  const codeRoots = [
    path.join(ROOT_DIR, 'src'),
    path.join(ROOT_DIR, 'server.ts'),
    path.join(ROOT_DIR, 'android'),
    path.join(ROOT_DIR, '.env.example'),
    path.join(ROOT_DIR, 'package.json'),
    path.join(ROOT_DIR, 'firestore.rules'),
  ];

  const files = [];
  for (const target of codeRoots) {
    if (!fs.existsSync(target)) continue;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) walkFiles(target, files);
    else files.push(target);
  }

  const forbiddenPattern =
    /admob|playbilling|billingclient|interactivemedia|ipflix_premium|rtdn|firebaseClient|premiumService|adMobService|google_play_billing/i;

  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      content,
      forbiddenPattern,
      `Forbidden monetization/billing reference found in ${path.relative(ROOT_DIR, file)}`
    );
  }

  for (const deletedFile of [
    'src/services/premiumService.ts',
    'src/services/adMobService.ts',
    'src/services/firebaseClient.ts',
    'android/app/src/main/java/com/ipflix/app/billing/PlayBillingManager.kt',
    'android/app/src/main/java/com/ipflix/app/ads/AdMobManager.kt',
    'android/app/src/main/java/com/ipflix/app/ads/TvVastAdOverlay.kt',
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT_DIR, deletedFile)),
      false,
      `${deletedFile} should remain deleted`
    );
  }
});

test('Offline download helpers normalize quality presets, extensions, ranges, and FFmpeg args cleanly', () => {
  assert.equal(normalizeQualityPreset('1080p'), '1080p');
  assert.equal(normalizeQualityPreset('720P'), '720p');
  assert.equal(normalizeQualityPreset('480p'), '480p');
  assert.equal(normalizeQualityPreset('anything-else'), 'source');

  assert.equal(sanitizeDownloadId('movie:12/test*file'), 'movie_12_test_file');
  assert.equal(parseContentRangeTotal('bytes 100-199/2048'), 2048);
  assert.equal(parseContentRangeTotal(undefined), 0);

  assert.equal(mimeForVideoExtension('mkv'), 'video/x-matroska');
  assert.equal(mimeForVideoExtension('webm'), 'video/webm');
  assert.equal(mimeForVideoExtension('ts'), 'video/mp2t');
  assert.equal(mimeForVideoExtension('mp4'), 'video/mp4');

  const sourceArgs = buildDownloadFfmpegArgs({
    inputSource: 'https://cdn.example.com/master.m3u8',
    outputPath: '/tmp/out.mp4',
    quality: 'source',
    userAgent: 'CustomAgent',
    referer: 'https://ref.example.com',
  });
  assert.ok(sourceArgs.includes('-c:v') && sourceArgs.includes('copy'));
  assert.ok(sourceArgs.includes('-user_agent') && sourceArgs.includes('CustomAgent'));

  const args720 = buildDownloadFfmpegArgs({
    inputSource: '/tmp/in.mkv',
    outputPath: '/tmp/out720.mp4',
    quality: '720p',
  });
  const vfIdx = args720.indexOf('-vf');
  assert.ok(vfIdx >= 0);
  assert.match(args720[vfIdx + 1], /720/);

  const args480 = buildDownloadFfmpegArgs({
    inputSource: '/tmp/in.mkv',
    outputPath: '/tmp/out480.mp4',
    quality: '480p',
  });
  const vf480Idx = args480.indexOf('-vf');
  assert.ok(vf480Idx >= 0);
  assert.match(args480[vf480Idx + 1], /480/);

  assert.ok(resolveDefaultDownloadsDir().length > 0);
});

test('OfflineDownloadServerManager supports unlimited queue, HTTP Range 206 pause/resume, exact SHA-256 verification, and 200/206/416 playback streaming', async (t) => {
  const payload = crypto.randomBytes(512 * 1024); // 512 KB synthetic media bytes
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

  let rangeRequestsSeen = 0;
  let throttleChunks = true;

  const sourceServer = http.createServer((req, res) => {
    const urlPath = req.url || '/';
    if (!urlPath.startsWith('/video/')) {
      res.statusCode = 404;
      res.end();
      return;
    }

    const total = payload.length;
    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      rangeRequestsSeen += 1;
      const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader);
      const start = match ? Number(match[1]) : 0;
      const end = match && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      });
      res.end(payload.subarray(start, end + 1));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
    });

    if (!throttleChunks) {
      res.end(payload);
      return;
    }

    // Stream in timed chunks so pause can interrupt cleanly mid-download
    let offset = 0;
    const chunkSize = 32 * 1024;
    const timer = setInterval(() => {
      if (res.destroyed || offset >= total) {
        clearInterval(timer);
        if (!res.writableEnded) res.end();
        return;
      }
      const slice = payload.subarray(offset, Math.min(total, offset + chunkSize));
      offset += slice.length;
      res.write(slice);
      if (offset >= total) {
        clearInterval(timer);
        res.end();
      }
    }, 35);
    req.on('close', () => clearInterval(timer));
  });

  await new Promise((resolve) => sourceServer.listen(0, '127.0.0.1', resolve));
  const { port: srcPort } = sourceServer.address();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipflix-dl-test-'));
  const manager = new OfflineDownloadServerManager({
    downloadsDir: tempDir,
    ffmpegBin: 'ffmpeg',
    ffprobeBin: 'ffprobe',
  });

  t.after(async () => {
    manager.shutdown();
    await new Promise((resolve) => sourceServer.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1. Enqueue downloadable movie without any auth/premium/quota checks
  const item = manager.enqueue({
    id: 'movie_range_test',
    mediaType: 'movie',
    itemId: 'm_100',
    title: 'Test Film',
    containerExtension: 'mp4',
    sourceUrl: `http://127.0.0.1:${srcPort}/video/test.mp4`,
    quality: 'source',
  });

  const getItem = (id) => manager.listItems().find((x) => x.id === id);

  // Wait for partial bytes to arrive then pause mid-transfer
  await waitForCondition(() => {
    const cur = getItem(item.id);
    return cur && cur.status === 'downloading' && cur.downloadedBytes >= 32 * 1024;
  });
  assert.equal(manager.pause(item.id), true);

  await waitForCondition(() => {
    const cur = getItem(item.id);
    return cur && cur.status === 'paused';
  });
  const pausedSnap = getItem(item.id);
  assert.ok(pausedSnap.downloadedBytes > 0 && pausedSnap.downloadedBytes < payload.length);

  // Resume download and verify HTTP Range 206 completes seamlessly with intact bytes
  assert.equal(manager.resume(item.id), true);
  await waitForCondition(() => getItem(item.id)?.status === 'completed');

  assert.ok(rangeRequestsSeen >= 1, 'Expected HTTP Range request after pause/resume');
  const completedInfo = manager.getCompletedFilePath(item.id);
  assert.ok(completedInfo, 'Completed file must exist on disk');
  const downloadedHash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(completedInfo.filePath))
    .digest('hex');
  assert.equal(downloadedHash, expectedHash, 'Resumed offline video bytes must match source SHA-256');

  // 2. Verify unlimited queueing (>12 items queued with zero cap errors)
  throttleChunks = false;
  const extraIds = [];
  for (let i = 1; i <= 12; i += 1) {
    const extra = manager.enqueue({
      id: `unlimited_ep_${i}`,
      mediaType: 'episode',
      itemId: `ep_${i}`,
      seriesId: 'ser_unlimited',
      seriesName: 'Unlimited Series',
      seasonNumber: 1,
      episodeNumber: i,
      title: `Episode ${i}`,
      containerExtension: 'mp4',
      sourceUrl: `http://127.0.0.1:${srcPort}/video/ep_${i}.mp4`,
      quality: 'source',
    });
    extraIds.push(extra.id);
  }
  assert.equal(manager.listItems().length, 13);

  // Wait for HTTP playback verification against Express serveStream
  const streamApp = express();
  streamApp.use('/api/downloads/stream/:id', (req, res) =>
    manager.serveStream(req, res, req.params.id)
  );
  const streamServer = http.createServer(streamApp);
  await new Promise((resolve) => streamServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => streamServer.close(resolve)));
  const { port: playPort } = streamServer.address();

  // Verify full GET (200), HEAD, partial Range GET (206), and invalid Range (416)
  const fullRes = await fetch(`http://127.0.0.1:${playPort}/api/downloads/stream/${item.id}`);
  assert.equal(fullRes.status, 200);
  const fullBuf = Buffer.from(await fullRes.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(fullBuf).digest('hex'), expectedHash);

  const headRes = await fetch(`http://127.0.0.1:${playPort}/api/downloads/stream/${item.id}`, {
    method: 'HEAD',
  });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(Number(headRes.headers.get('content-length')), payload.length);

  const rangeRes = await fetch(`http://127.0.0.1:${playPort}/api/downloads/stream/${item.id}`, {
    headers: { Range: 'bytes=1024-2047' },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 1024-2047/${payload.length}`);
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeBuf, payload.subarray(1024, 2048));

  const badRangeRes = await fetch(`http://127.0.0.1:${playPort}/api/downloads/stream/${item.id}`, {
    headers: { Range: `bytes=${payload.length + 500}-${payload.length + 600}` },
  });
  assert.equal(badRangeRes.status, 416);

  // Cancel & Delete removes index entry and disk file completely
  for (const extraId of extraIds) {
    manager.cancelAndDelete(extraId);
  }
  assert.equal(manager.cancelAndDelete(item.id), true);
  assert.equal(manager.getCompletedFilePath(item.id), null);
  assert.equal(manager.listItems().length, 0);
});

test('Android 15/16 ForegroundService, OfflineDownloadManager, LocalApiServer, and Single Play AAB rules remain intact', () => {
  const manifest = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'),
    'utf8'
  );
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_DATA_SYNC/);
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /android:name="\.downloads\.OfflineDownloadService"/);
  assert.match(manifest, /android:foregroundServiceType="dataSync"/);
  assert.doesNotMatch(manifest, /REQUEST_INSTALL_PACKAGES/);

  const serviceKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'downloads', 'OfflineDownloadService.kt'),
    'utf8'
  );
  assert.match(serviceKt, /FOREGROUND_SERVICE_TYPE_DATA_SYNC/);
  assert.match(serviceKt, /override fun onTimeout\(/);
  assert.match(serviceKt, /handleServiceTimeout\(\)/);

  const managerKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'downloads', 'OfflineDownloadManager.kt'),
    'utf8'
  );
  assert.match(managerKt, /File\(appContext\.filesDir,\s*"downloads"\)/);
  assert.match(managerKt, /Range/);
  assert.match(managerKt, /FFmpegKit/);

  const localApiKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'proxy', 'LocalApiServer.kt'),
    'utf8'
  );
  assert.match(localApiKt, /\/api\/downloads\/stream/);
  assert.match(localApiKt, /206 Partial Content/);

  const bridgeKt = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'updates', 'IPFlixNativeBridge.kt'),
    'utf8'
  );
  for (const methodName of [
    'enqueueOfflineDownload',
    'pauseOfflineDownload',
    'resumeOfflineDownload',
    'cancelOfflineDownload',
    'deleteOfflineDownload',
    'getOfflineDownloadsState',
    'getOfflineStorageInfo',
  ]) {
    assert.match(bridgeKt, new RegExp(`fun ${methodName}\\(`));
  }
});

test('Downloads UI, Quality Picker, VideoPlayer offline bypass, and VideoWatermark integration are wired properly', () => {
  const playerSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'),
    'utf8'
  );
  assert.match(
    playerSrc,
    /if \(media\.isLocalBlob \|\| media\.isOfflineDownload \|\| media\.streamUrl\.startsWith\('blob:'\)\)/
  );
  assert.match(playerSrc, /<VideoWatermark embedded=\{embedded\} \/>/);

  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /DownloadsView/);
  assert.match(appSrc, /DownloadQualityModal/);
  assert.match(appSrc, /openDownloadedPlayer/);
  assert.match(appSrc, /isOfflineDownload:\s*true/);

  const movieDetailSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'MovieDetailPage.tsx'),
    'utf8'
  );
  assert.match(movieDetailSrc, /onRequestDownload/);
  assert.match(movieDetailSrc, /onPlayOffline/);

  const seriesDetailSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'SeriesDetailPage.tsx'),
    'utf8'
  );
  assert.match(seriesDetailSrc, /onRequestEpisodeDownload/);
  assert.match(seriesDetailSrc, /onPlayOfflineDownload/);
});
