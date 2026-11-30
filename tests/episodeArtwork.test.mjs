import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cleanMediaImageCandidate,
  parseXtreamSeriesResponse,
  resolveEpisodeImageCandidates,
} from '../src/services/iptvApi.ts';

const SAMPLE_SOURCE = {
  id: 'xt_1',
  name: 'Test IPTV',
  type: 'xtream',
  serverUrl: 'http://provider.example.com:8080',
  username: 'demo',
  password: 'secret',
};

const SAMPLE_SERIES = {
  id: 'xt_1_ser_99',
  seriesId: '99',
  name: 'Test Series',
  poster: 'http://provider.example.com:8080/images/series_poster.jpg',
  backdrop: 'http://provider.example.com:8080/images/series_backdrop.jpg',
  category: 'Drama',
  seasons: [],
  seasonsLoaded: false,
};

test('parseXtreamSeriesResponse preserves distinct per-episode movie_image/cover_big and separates season cover', () => {
  const payload = {
    info: {
      cover: 'http://provider.example.com:8080/images/series_cover.jpg',
      backdrop_path: ['http://provider.example.com:8080/images/series_backdrop.jpg'],
    },
    seasons: [
      {
        season_number: 1,
        name: 'Sezon 1',
        cover_big: 'http://provider.example.com:8080/images/season1_big.jpg',
      },
      {
        season_number: 2,
        name: 'Sezon 2',
        cover: '/images/season2_rel.jpg',
      },
    ],
    episodes: {
      '1': [
        {
          id: '1001',
          episode_num: 1,
          title: 'Episode 1',
          container_extension: 'mp4',
          info: {
            movie_image: 'http://provider.example.com:8080/images/s1e1.jpg',
          },
        },
        {
          id: '1002',
          episode_num: 2,
          title: 'Episode 2',
          container_extension: 'mkv',
          info: JSON.stringify({
            cover_big: 'https://cdn.example.com/images/s1e2_big.jpg',
          }),
        },
        {
          id: '1003',
          episode_num: 3,
          title: 'Episode 3 (No image)',
          container_extension: 'mp4',
          info: {
            movie_image: 'null',
            cover_big: 'N/A',
          },
        },
      ],
      '2': [
        {
          id: '2001',
          episode_num: 1,
          title: 'S2 Episode 1',
          container_extension: 'mp4',
          info: {
            movie_image: '//cdn.example.com/images/s2e1.jpg',
          },
        },
      ],
    },
  };

  const parsed = parseXtreamSeriesResponse(payload, SAMPLE_SOURCE, SAMPLE_SERIES);
  assert.equal(parsed.seasonsLoaded, true);
  assert.equal(parsed.seasons?.length, 2);

  const s1 = parsed.seasons[0];
  assert.equal(s1.cover, 'http://provider.example.com:8080/images/season1_big.jpg');
  assert.equal(s1.episodes[0].thumbnail, 'http://provider.example.com:8080/images/s1e1.jpg');
  assert.equal(s1.episodes[1].thumbnail, 'https://cdn.example.com/images/s1e2_big.jpg');
  assert.equal(s1.episodes[2].thumbnail, undefined, 'Invalid placeholder strings must yield undefined, not reuse sibling/backdrop');

  const s2 = parsed.seasons[1];
  assert.equal(s2.cover, 'http://provider.example.com:8080/images/season2_rel.jpg');
  assert.equal(s2.episodes[0].thumbnail, 'https://cdn.example.com/images/s2e1.jpg');

  // Strict fallback chain verification: episode -> season cover -> series poster
  assert.deepEqual(
    resolveEpisodeImageCandidates({
      episodeThumbnail: s1.episodes[0].thumbnail,
      seasonCover: s1.cover,
      seriesPoster: parsed.poster,
    }),
    [
      'http://provider.example.com:8080/images/s1e1.jpg',
      'http://provider.example.com:8080/images/season1_big.jpg',
      'http://provider.example.com:8080/images/series_cover.jpg',
    ]
  );

  // When episode has no own image, cascades to season cover -> series poster
  assert.deepEqual(
    resolveEpisodeImageCandidates({
      episodeThumbnail: s1.episodes[2].thumbnail,
      seasonCover: s1.cover,
      seriesPoster: parsed.poster,
    }),
    [
      'http://provider.example.com:8080/images/season1_big.jpg',
      'http://provider.example.com:8080/images/series_cover.jpg',
    ]
  );

  // When neither episode nor season has cover, cascades to series poster
  assert.deepEqual(
    resolveEpisodeImageCandidates({
      episodeThumbnail: undefined,
      seasonCover: undefined,
      seriesPoster: parsed.poster,
    }),
    ['http://provider.example.com:8080/images/series_cover.jpg']
  );
});

test('cleanMediaImageCandidate filters invalid placeholder strings cleanly', () => {
  assert.equal(cleanMediaImageCandidate('null'), undefined);
  assert.equal(cleanMediaImageCandidate('undefined'), undefined);
  assert.equal(cleanMediaImageCandidate('false'), undefined);
  assert.equal(cleanMediaImageCandidate('N/A'), undefined);
  assert.equal(cleanMediaImageCandidate('   '), undefined);
  assert.equal(cleanMediaImageCandidate('https://img.example.com/ep1.jpg'), 'https://img.example.com/ep1.jpg');
});
