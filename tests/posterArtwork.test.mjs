import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildProxiedImageUrl,
  buildResolvedImageCandidates,
  cleanMediaImageCandidate,
} from '../src/services/iptvApi.ts';
import {
  extractStartYear,
  foldTurkishToAscii,
  normalizeTitleForMatch,
  sanitizePosterImageUrl,
  scorePosterCandidate,
} from '../src/services/posterMetadata.ts';
import { preparePosterQuery } from '../src/services/posterResolver.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('Turkish dotless ı / dotted İ title matching & ASCII folding preserve poster hits', () => {
  assert.equal(foldTurkishToAscii('Kızılcık Şerbeti'), 'Kizilcik Serbeti');
  assert.equal(foldTurkishToAscii('İstanbullu Gelin & Ölümsüz Çağrı'), 'Istanbullu Gelin & Olumsuz Cagri');

  assert.equal(normalizeTitleForMatch('Kızılcık Şerbeti'), 'kizilcik serbeti');
  assert.equal(normalizeTitleForMatch('İNCİ TANELERİ'), 'inci taneleri');

  const exactScore = scorePosterCandidate('Kızılcık Şerbeti', 2022, 'Kizilcik Serbeti', 2022);
  assert.ok(exactScore > 1.1, `Expected strong Turkish match score, got ${exactScore}`);

  const articleScore = scorePosterCandidate('Godfather', 1972, 'The Godfather', 1972);
  assert.ok(articleScore > 1.0, `Expected article-stripped match score, got ${articleScore}`);

  assert.equal(scorePosterCandidate('Inception', 2010, 'Inception', 2020), 0);
  assert.equal(extractStartYear('2022–2025'), 2022);
});

test('sanitizePosterImageUrl upgrades http, allows IMDB/Cinemeta/TVmaze hosts, and blocks untrusted URLs', () => {
  assert.equal(
    sanitizePosterImageUrl('http://images.metahub.space/poster/medium/tt1375666/img'),
    'https://images.metahub.space/poster/medium/tt1375666/img'
  );
  assert.equal(
    sanitizePosterImageUrl('http://ia.media-imdb.com/images/M/MV5B.jpg'),
    'https://ia.media-imdb.com/images/M/MV5B.jpg'
  );
  assert.equal(
    sanitizePosterImageUrl('https://m.media-amazon.com/images/M/test.jpg'),
    'https://m.media-amazon.com/images/M/test.jpg'
  );
  assert.equal(
    sanitizePosterImageUrl('https://static.tvmaze.com/uploads/images/medium_portrait/1/2.jpg'),
    'https://static.tvmaze.com/uploads/images/medium_portrait/1/2.jpg'
  );
  assert.equal(sanitizePosterImageUrl('https://evil.example.com/poster.jpg'), undefined);
  assert.equal(sanitizePosterImageUrl('javascript:alert(1)'), undefined);
});

test('preparePosterQuery strips stacked IPTV tags, season suffixes, and years cleanly', () => {
  const movieQuery = preparePosterQuery({
    kind: 'movie',
    title: 'TR | Inception [4K] [Türkçe Dublaj] (2010)',
  });
  assert.equal(movieQuery.title, 'Inception');
  assert.equal(movieQuery.year, '2010');

  const seriesQuery = preparePosterQuery({
    kind: 'series',
    title: 'Kızılcık Şerbeti Sezon 2 [1080p] - 2022',
  });
  assert.equal(seriesQuery.title, 'Kızılcık Şerbeti');
  assert.equal(seriesQuery.year, '2022');
});

test('cleanMediaImageCandidate resolves relative URLs, strips escaped slashes, and filters placeholders', () => {
  const baseUrl = 'http://provider.example.com:8080';

  assert.equal(cleanMediaImageCandidate('null', baseUrl), undefined);
  assert.equal(cleanMediaImageCandidate('(null)', baseUrl), undefined);
  assert.equal(cleanMediaImageCandidate('empty', baseUrl), undefined);
  assert.equal(cleanMediaImageCandidate('NaN', baseUrl), undefined);
  assert.equal(cleanMediaImageCandidate('N/A', baseUrl), undefined);
  assert.equal(cleanMediaImageCandidate('false', baseUrl), undefined);

  assert.equal(
    cleanMediaImageCandidate('images/poster_1.jpg', baseUrl),
    'http://provider.example.com:8080/images/poster_1.jpg'
  );
  assert.equal(
    cleanMediaImageCandidate('/images/poster_2.jpg', baseUrl),
    'http://provider.example.com:8080/images/poster_2.jpg'
  );
  assert.equal(
    cleanMediaImageCandidate('https:\\/\\/cdn.example.com\\/poster_3.jpg', baseUrl),
    'https://cdn.example.com/poster_3.jpg'
  );
});

test('buildProxiedImageUrl and buildResolvedImageCandidates provide HTTPS direct + proxy fallback chain', () => {
  assert.equal(buildProxiedImageUrl('"(null)"'), undefined);
  assert.equal(
    buildProxiedImageUrl('http://panel.example.com:8080/posters/1.jpg'),
    '/api/proxy/image?url=http%3A%2F%2Fpanel.example.com%3A8080%2Fposters%2F1.jpg'
  );

  const candidates = buildResolvedImageCandidates('https://cdn.example.com/poster.jpg', [
    'http://panel.example.com:8080/backdrop.jpg',
    'https://cdn.example.com/poster.jpg',
  ]);
  assert.deepEqual(candidates, [
    'https://cdn.example.com/poster.jpg',
    '/api/proxy/image?url=https%3A%2F%2Fcdn.example.com%2Fposter.jpg',
    '/api/proxy/image?url=http%3A%2F%2Fpanel.example.com%3A8080%2Fbackdrop.jpg',
  ]);
});

test('MediaArtwork, posterResolver, and server protect against Chromium cache opacity bug and error poisoning', () => {
  const artworkSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'components', 'MediaArtwork.tsx'), 'utf8');
  assert.match(artworkSrc, /useLayoutEffect/);
  assert.match(artworkSrc, /imgEl\.complete && imgEl\.naturalWidth > 0/);
  assert.match(artworkSrc, /JSON\.stringify\(candidates\)/);
  assert.match(artworkSrc, /ERR_TTL_MS/);

  const resolverSrc = fs.readFileSync(path.join(ROOT_DIR, 'src', 'services', 'posterResolver.ts'), 'utf8');
  assert.match(resolverSrc, /if \(record\.found \|\| !data\.transientError\)/);

  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.ts'), 'utf8');
  assert.match(serverSrc, /originReferer = `\$\{parsedTarget\.protocol\}\/\/\$\{parsedTarget\.host\}\/`/);
  assert.match(serverSrc, /isInvalidImagePayload\(/);
  assert.match(serverSrc, /res\.sendStatus\(404\)/);
  assert.match(serverSrc, /transientError:\s*true/);
});
