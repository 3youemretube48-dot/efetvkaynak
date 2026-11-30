import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('VideoWatermark renders centered diagonal repeated EFE HDTV marks with transparent brand styling', () => {
  const watermarkSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'VideoWatermark.tsx'),
    'utf8'
  );
  assert.match(watermarkSrc, /WATERMARK_ROWS = \[-2, -1, 0, 1, 2\]/);
  assert.match(watermarkSrc, /WATERMARK_COLS = \[-3, -2, -1, 0, 1, 2, 3\]/);
  assert.match(watermarkSrc, /aria-hidden="true"/);
  assert.match(watermarkSrc, /data-testid="ipflix-video-watermark"/);
  assert.match(watermarkSrc, />\s*EFE HDTV\s*</);

  const cssSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'index.css'), 'utf8');
  const wmBlockMatch = cssSrc.match(/\.ipflix-video-watermark\s*\{[\s\S]*?\}/);
  assert.ok(wmBlockMatch, '.ipflix-video-watermark CSS block must exist');
  assert.match(wmBlockMatch[0], /pointer-events:\s*none;/);
  assert.match(wmBlockMatch[0], /user-select:\s*none;/);
  assert.match(wmBlockMatch[0], /background:\s*transparent;/);
  assert.match(wmBlockMatch[0], /z-index:\s*5;/);
  assert.match(wmBlockMatch[0], /container-type:\s*size;/);
  assert.match(wmBlockMatch[0], /mask-image:\s*linear-gradient/);

  const stageMatch = cssSrc.match(/\.ipflix-video-watermark-stage\s*\{[\s\S]*?\}/);
  assert.ok(stageMatch, '.ipflix-video-watermark-stage CSS block must exist');
  assert.match(stageMatch[0], /transform:\s*rotate\(-30deg\);/);
  assert.match(stageMatch[0], /background:\s*transparent;/);
  assert.match(stageMatch[0], /color:\s*var\(--color-amber-gold,\s*#FFB800\);/);

  const opacityMatch = stageMatch[0].match(/opacity:\s*([0-9.]+);/);
  assert.ok(opacityMatch, 'Watermark stage must define explicit opacity');
  const opacity = Number(opacityMatch[1]);
  assert.ok(opacity >= 0.15 && opacity <= 0.25, `Opacity ${opacity} must stay within 15%-25%`);

  assert.match(cssSrc, /\.ipflix-video-watermark--embedded\s+\.ipflix-video-watermark-stage/);
});

test('VideoWatermark is mounted exclusively inside VideoPlayer over the video surface for Movie, Episode, and Live TV playback', () => {
  const playerSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'VideoPlayer.tsx'),
    'utf8'
  );
  assert.match(playerSrc, /import \{ VideoWatermark \} from '\.\/VideoWatermark';/);
  assert.match(
    playerSrc,
    /<\/video>\s*\n\s*\{\/\* Diagonal EFE HDTV playback watermark overlay \(Movies, Episodes, Live TV\) \*\/\}\s*\n\s*\{!errorMessage && <VideoWatermark embedded=\{embedded\} \/>\}/
  );

  // Confirm Movie/Episode/Fullscreen Live TV use VideoPlayer via App.tsx and Live TV embedded uses VideoPlayer via LiveTVView.tsx
  const appSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'App.tsx'), 'utf8');
  assert.match(appSrc, /<VideoPlayer[\s\S]*?media=\{playerMedia\}/);

  const liveTvSrc = fs.readFileSync(
    path.join(ROOT_DIR, 'src', 'components', 'LiveTVView.tsx'),
    'utf8'
  );
  assert.match(liveTvSrc, /<VideoPlayer[\s\S]*?embedded/);

  // Confirm non-playback views never import or render VideoWatermark
  for (const nonPlayerFile of [
    'HomeView.tsx',
    'LibraryViews.tsx',
    'MovieDetailPage.tsx',
    'SeriesDetailPage.tsx',
    'SettingsView.tsx',
    'HeroShowcase.tsx',
    'TrailerModal.tsx',
  ]) {
    const content = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'components', nonPlayerFile),
      'utf8'
    );
    assert.doesNotMatch(
      content,
      /VideoWatermark/,
      `${nonPlayerFile} must not render VideoWatermark outside active playback`
    );
  }

  // Confirm MainActivity keeps hardware-accelerated WebView composition without FLAG_SECURE bypasses
  const mainActivity = fs.readFileSync(
    path.join(ROOT_DIR, 'android', 'app', 'src', 'main', 'java', 'com', 'ipflix', 'app', 'MainActivity.kt'),
    'utf8'
  );
  assert.doesNotMatch(mainActivity, /FLAG_SECURE/);
});
