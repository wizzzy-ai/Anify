import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import express from 'express';
import mongoose from 'mongoose';
import Anime from '../models/Anime.js';
import TMDBCache from '../models/TMDBCache.js';
import tmdbRoutes from '../routes/tmdbRoutes.js';
import {
  TMDBError,
  discoverAnime,
  getArtwork,
  getEpisodeDetails,
  getMovieDetails,
  getSeasonDetails,
  getTVDetails,
  getTmdbConfigurationStatus,
  getTmdbImageUrl,
  resolveTmdbMatches,
  searchAnime,
} from '../services/tmdbService.js';

const ACCESS_TOKEN = 'test-tmdb-access-token';
const API_KEY = 'test-tmdb-api-key';

function setTmdbEnvironment(t, { accessToken = ACCESS_TOKEN, apiKey = API_KEY } = {}) {
  const original = {
    accessToken: process.env.TMDB_ACCESS_TOKEN,
    apiKey: process.env.TMDB_API_KEY,
  };
  if (accessToken === null) delete process.env.TMDB_ACCESS_TOKEN;
  else process.env.TMDB_ACCESS_TOKEN = accessToken;
  if (apiKey === null) delete process.env.TMDB_API_KEY;
  else process.env.TMDB_API_KEY = apiKey;
  t.after(() => {
    if (original.accessToken === undefined) delete process.env.TMDB_ACCESS_TOKEN;
    else process.env.TMDB_ACCESS_TOKEN = original.accessToken;
    if (original.apiKey === undefined) delete process.env.TMDB_API_KEY;
    else process.env.TMDB_API_KEY = original.apiKey;
  });
}

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function tvSearchItem(overrides = {}) {
  return {
    id: 101,
    name: 'Test Anime',
    original_name: 'テストアニメ',
    overview: 'A verified animated series.',
    poster_path: '/test-poster.jpg',
    backdrop_path: '/test-backdrop.jpg',
    genre_ids: [16, 18],
    original_language: 'ja',
    origin_country: ['JP'],
    first_air_date: '2024-04-01',
    vote_average: 8.5,
    popularity: 42,
    ...overrides,
  };
}

function tvDetails(overrides = {}) {
  return {
    ...tvSearchItem(overrides),
    genres: [{ id: 16, name: 'Animation' }, { id: 18, name: 'Drama' }],
    episode_run_time: [23, 25],
    number_of_seasons: 2,
    number_of_episodes: 25,
    seasons: [{
      season_number: 1,
      name: 'Season 1',
      overview: 'First season',
      episode_count: 12,
      air_date: '2024-04-01',
      poster_path: '/season-poster.jpg',
    }],
  };
}

function movieSearchItem(overrides = {}) {
  return {
    id: 201,
    title: 'Test Anime Movie',
    original_title: 'テストアニメ映画',
    overview: 'A verified animated movie.',
    poster_path: '/movie-poster.jpg',
    backdrop_path: '/movie-backdrop.jpg',
    genre_ids: [16, 12],
    original_language: 'ja',
    origin_country: ['JP'],
    release_date: '2023-07-14',
    vote_average: 8.1,
    popularity: 30,
    ...overrides,
  };
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    httpGet(url, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        retryAfter: response.headers['retry-after'],
        payload: JSON.parse(body),
      }));
    }).on('error', reject);
  });
}

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const request = httpRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, response => {
      let responseBody = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { responseBody += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        payload: JSON.parse(responseBody),
      }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function startTmdbServer(t) {
  const app = express();
  app.use(express.json());
  app.use('/api/tmdb', tmdbRoutes);
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

function extractFunctions(source, names) {
  return names.map(name => {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}`));
    assert.ok(match, `Missing frontend function: ${name}`);
    return match[0];
  }).join('\n');
}

function loadFrontendFunctions(source, names, context) {
  runInNewContext(`${extractFunctions(source, names)}\nthis.exports = { ${names.join(', ')} };`, context);
  return context.exports;
}

test('TMDB configuration fails safely when credentials are absent', async t => {
  setTmdbEnvironment(t, { accessToken: null, apiKey: null });
  let requests = 0;
  mockFetch(t, async () => {
    requests += 1;
    throw new Error('TMDB should not be called without configuration.');
  });

  assert.deepEqual(getTmdbConfigurationStatus(), { configured: false, authentication: 'none' });
  await assert.rejects(getTVDetails(900001), error => {
    assert.ok(error instanceof TMDBError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'TMDB_NOT_CONFIGURED');
    return true;
  });
  assert.equal(requests, 0);
});

test('TMDB search uses Bearer authentication, filters non-anime results, and caches requests', async t => {
  setTmdbEnvironment(t);
  const requests = [];
  mockFetch(t, async (url, options) => {
    requests.push({ url: new URL(url), options });
    await new Promise(resolve => setTimeout(resolve, 20));
    return jsonResponse({
      page: 1,
      total_pages: 1,
      total_results: 3,
      results: [
        tvSearchItem(),
        tvSearchItem({ id: 102, name: 'Live Action Match', genre_ids: [18] }),
        tvSearchItem({ id: 103, name: 'Western Animation', original_language: 'en', origin_country: ['US'] }),
      ],
    });
  });

  const options = { query: 'Unique Bearer Search', page: 2, includeMovies: false };
  const [first, concurrent] = await Promise.all([searchAnime(options), searchAnime(options)]);
  const cached = await searchAnime(options);

  assert.deepEqual(first, concurrent);
  assert.deepEqual(cached, first);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.url.origin, 'https://api.themoviedb.org');
  assert.equal(request.url.pathname, '/3/search/tv');
  assert.equal(request.url.searchParams.get('query'), options.query);
  assert.equal(request.url.searchParams.get('page'), '2');
  assert.equal(request.url.searchParams.get('include_adult'), 'false');
  assert.equal(request.url.searchParams.has('api_key'), false);
  assert.equal(request.options.headers.Authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].verifiedAnime, true);
  assert.equal(first.results[0].posterUrl, 'https://image.tmdb.org/t/p/w500/test-poster.jpg');
  assert.equal(first.results[0].backdropUrl, 'https://image.tmdb.org/t/p/w1280/test-backdrop.jpg');
  assert.doesNotMatch(JSON.stringify(first), /test-tmdb-access-token|test-tmdb-api-key/);
});

test('TMDB supports API-key authentication when no access token is configured', async t => {
  setTmdbEnvironment(t, { accessToken: null });
  let request;
  mockFetch(t, async (url, options) => {
    request = { url: new URL(url), options };
    return jsonResponse(tvDetails({ id: 900002 }));
  });

  const details = await getTVDetails(900002);
  assert.equal(details.id, 900002);
  assert.equal(request.url.searchParams.get('api_key'), API_KEY);
  assert.equal(request.options.headers.Authorization, undefined);
});

test('TMDB normalizes TV and movie metadata without replacing Anify data', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async url => {
    const path = new URL(url).pathname;
    if (path === '/3/tv/900003') return jsonResponse(tvDetails({ id: 900003 }));
    if (path === '/3/movie/900004') return jsonResponse({
      ...movieSearchItem({ id: 900004 }),
      genres: [{ id: 16, name: 'Animation' }, { id: 12, name: 'Adventure' }],
      runtime: 110,
    });
    throw new Error(`Unexpected TMDB path: ${path}`);
  });

  const series = await getTVDetails(900003);
  const movie = await getMovieDetails(900004);
  assert.equal(series.title, 'Test Anime');
  assert.equal(series.originalTitle, 'テストアニメ');
  assert.equal(series.runtime, 24);
  assert.equal(series.numberOfSeasons, 2);
  assert.equal(series.seasons[0].posterUrl, 'https://image.tmdb.org/t/p/w342/season-poster.jpg');
  assert.deepEqual(series.genres, ['Animation', 'Drama']);
  assert.equal(movie.mediaType, 'movie');
  assert.equal(movie.runtime, 110);
  assert.equal(movie.releaseDate, '2023-07-14');
  assert.equal(movie.verifiedAnime, true);
});

test('TMDB retrieves seasons, episode stills, and artwork with supported image sizes', async t => {
  setTmdbEnvironment(t);
  const requests = [];
  mockFetch(t, async url => {
    const parsed = new URL(url);
    requests.push(parsed.pathname);
    if (parsed.pathname === '/3/tv/900005') return jsonResponse(tvDetails({ id: 900005 }));
    if (parsed.pathname === '/3/tv/900005/season/1') return jsonResponse({
      season_number: 1,
      name: 'Season 1',
      overview: 'Season overview',
      air_date: '2024-04-01',
      poster_path: '/season-one.jpg',
      episodes: [{
        episode_number: 1,
        name: 'First Episode',
        overview: 'Episode overview',
        air_date: '2024-04-01',
        runtime: 24,
        still_path: '/episode-still.jpg',
        vote_average: 8.2,
      }],
    });
    if (parsed.pathname === '/3/tv/900005/season/1/episode/1') return jsonResponse({
      episode_number: 1,
      name: 'First Episode',
      overview: 'Episode overview',
      air_date: '2024-04-01',
      runtime: 24,
      still_path: '/episode-still.jpg',
      vote_average: 8.2,
    });
    if (parsed.pathname === '/3/tv/900005/images') return jsonResponse({
      posters: [
        { file_path: '/low-poster.jpg', width: 500, height: 750, vote_average: 5 },
        { file_path: '/best-poster.jpg', width: 500, height: 750, vote_average: 9 },
      ],
      backdrops: [{ file_path: '/wide-backdrop.jpg', width: 1280, height: 720, vote_average: 7 }],
    });
    throw new Error(`Unexpected TMDB path: ${parsed.pathname}`);
  });

  const season = await getSeasonDetails(900005, 1);
  const episode = await getEpisodeDetails(900005, 1, 1);
  const artwork = await getArtwork('tv', 900005);
  assert.equal(season.episodes[0].stillUrl, 'https://image.tmdb.org/t/p/w500/episode-still.jpg');
  assert.equal(episode.runtime, 24);
  assert.equal(episode.verifiedAnime, true);
  assert.equal(artwork.posters[0].path, '/best-poster.jpg');
  assert.equal(artwork.posters[0].url, 'https://image.tmdb.org/t/p/w500/best-poster.jpg');
  assert.equal(artwork.backdrops[0].url, 'https://image.tmdb.org/t/p/w1280/wide-backdrop.jpg');
  assert.equal(requests.filter(path => path === '/3/tv/900005').length, 1);
});

test('TMDB discovery applies anime and year filters with media-appropriate sorting', async t => {
  setTmdbEnvironment(t);
  const requests = [];
  mockFetch(t, async url => {
    const parsed = new URL(url);
    requests.push(parsed);
    if (parsed.pathname === '/3/discover/tv') return jsonResponse({
      page: 2,
      total_pages: 3,
      total_results: 40,
      results: [tvSearchItem({ id: 900006 })],
    });
    if (parsed.pathname === '/3/discover/movie') return jsonResponse({
      page: 2,
      total_pages: 2,
      total_results: 20,
      results: [movieSearchItem({ id: 900007 })],
    });
    throw new Error(`Unexpected TMDB path: ${parsed.pathname}`);
  });

  const result = await discoverAnime({ page: 2, year: 2024, sortBy: 'first_air_date.desc' });
  const tvRequest = requests.find(request => request.pathname === '/3/discover/tv');
  const movieRequest = requests.find(request => request.pathname === '/3/discover/movie');
  assert.equal(tvRequest.searchParams.get('with_genres'), '16');
  assert.equal(tvRequest.searchParams.get('with_original_language'), 'ja');
  assert.equal(tvRequest.searchParams.get('first_air_date_year'), '2024');
  assert.equal(tvRequest.searchParams.get('sort_by'), 'first_air_date.desc');
  assert.equal(movieRequest.searchParams.get('primary_release_year'), '2024');
  assert.equal(movieRequest.searchParams.get('sort_by'), 'primary_release_date.desc');
  assert.deepEqual(result.results.map(item => item.id), [900006, 900007]);
});

test('TMDB matching accepts exact verified titles and rejects live-action, wrong-year, and unrelated matches', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async url => {
    const parsed = new URL(url);
    const query = parsed.searchParams.get('query');
    if (parsed.pathname === '/3/search/tv') {
      const results = {
        'Exact Match Anime': [tvSearchItem({ id: 900008, name: 'Exact Match Anime', first_air_date: '2024-01-01' })],
        'Live Action Only': [tvSearchItem({ id: 900009, name: 'Live Action Only', genre_ids: [18] })],
        'Wrong Year Anime': [tvSearchItem({ id: 900010, name: 'Wrong Year Anime', first_air_date: '2010-01-01' })],
        'Unrelated Local': [tvSearchItem({ id: 900011, name: 'Different Anime', first_air_date: '2024-01-01' })],
      };
      return jsonResponse({ page: 1, total_pages: 1, total_results: 1, results: results[query] || [] });
    }
    if (parsed.pathname === '/3/tv/900008') return jsonResponse(tvDetails({ id: 900008, name: 'Exact Match Anime' }));
    throw new Error(`Unexpected TMDB path: ${parsed.pathname}`);
  });

  const results = await resolveTmdbMatches([
    { id: '1', title: 'Exact Match Anime', year: 2024, mediaType: 'tv' },
    { id: '2', title: 'Live Action Only', year: 2024, mediaType: 'tv' },
    { id: '3', title: 'Wrong Year Anime', year: 2024, mediaType: 'tv' },
    { id: '4', title: 'Unrelated Local', year: 2024, mediaType: 'tv' },
  ]);
  assert.equal(results[0].matched, true);
  assert.equal(results[0].anime.verifiedAnime, true);
  assert.equal(results[0].matchScore, 117);
  assert.deepEqual(results.slice(1).map(result => result.matched), [false, false, false]);
});

test('TMDB missing records and authentication errors are handled explicitly', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async url => {
    const path = new URL(url).pathname;
    if (path === '/3/tv/900012') return jsonResponse({}, 404);
    if (path === '/3/tv/900013') return jsonResponse({}, 401);
    throw new Error(`Unexpected TMDB path: ${path}`);
  });

  assert.equal(await getTVDetails(900012), null);
  await assert.rejects(getTVDetails(900013), error => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, 'TMDB_AUTH_FAILED');
    assert.doesNotMatch(error.message, /test-tmdb-access-token|test-tmdb-api-key/);
    return true;
  });
});

test('TMDB serves stale cached metadata after an upstream server failure', async t => {
  setTmdbEnvironment(t);
  const { getTVDetails: getIsolatedTVDetails } = await import('../services/tmdbService.js?stale-cache-test');
  let requests = 0;
  mockFetch(t, async () => {
    requests += 1;
    return requests === 1
      ? jsonResponse(tvDetails({ id: 900014 }))
      : jsonResponse({}, 500);
  });
  t.mock.method(console, 'warn', () => {});

  const first = await getIsolatedTVDetails(900014);
  const originalNow = Date.now;
  t.mock.method(Date, 'now', () => originalNow() + 7 * 60 * 60 * 1000);
  const stale = await getIsolatedTVDetails(900014);
  assert.deepEqual(stale, first);
  assert.equal(requests, 2);
});

test('TMDB image URLs reject unsupported sizes and unsafe paths', () => {
  assert.equal(getTmdbImageUrl('/safe.jpg', 'w500'), 'https://image.tmdb.org/t/p/w500/safe.jpg');
  assert.equal(getTmdbImageUrl('/safe.jpg', 'w1280'), 'https://image.tmdb.org/t/p/w1280/safe.jpg');
  assert.equal(getTmdbImageUrl('/safe.jpg', 'w9999'), '');
  assert.equal(getTmdbImageUrl('/../secret.jpg', 'w500'), '');
  assert.equal(getTmdbImageUrl('https://example.com/poster.jpg', 'w500'), '');
  assert.equal(getTmdbImageUrl('', 'w500'), '');
});

test('TMDB schema additions are additive and retain episode playback fields', () => {
  const anime = new Anime({
    clientId: 123,
    title: 'Existing Anime',
    episodesMedia: [{
      episodeNumber: 1,
      thumbnail: '/existing-thumbnail.jpg',
      sub: { qualities: { '1080p': 'https://example.com/existing-video.mp4' } },
      dub: { qualities: { '720p': 'https://example.com/existing-dub.mp4' } },
      tmdb: { seasonNumber: 1, episodeNumber: 1, stillUrl: 'https://image.tmdb.org/t/p/w500/still.jpg' },
    }],
    tmdb: { id: 900015, mediaType: 'tv', verified: true, posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg' },
  });
  assert.equal(anime.validateSync(), undefined);
  assert.equal(anime.episodesMedia[0].sub.qualities.get('1080p'), 'https://example.com/existing-video.mp4');
  assert.equal(anime.episodesMedia[0].dub.qualities.get('720p'), 'https://example.com/existing-dub.mp4');
  assert.equal(anime.tmdb.verified, true);
  assert.ok(Anime.schema.path('aniListId'));
  assert.ok(Anime.schema.indexes().some(index => index[0]['tmdb.id'] === 1));
  assert.ok(TMDBCache.schema.indexes().some(index => index[0].expiresAt === 1));
});

test('TMDB routes validate input and status responses never expose credentials', async t => {
  setTmdbEnvironment(t);
  let upstreamRequests = 0;
  mockFetch(t, async () => {
    upstreamRequests += 1;
    throw new Error('Invalid routes should not call TMDB.');
  });
  const baseUrl = await startTmdbServer(t);

  const status = await getJson(`${baseUrl}/api/tmdb/status`);
  assert.equal(status.status, 200);
  assert.deepEqual(status.payload.tmdb, { configured: true, authentication: 'bearer' });
  assert.doesNotMatch(JSON.stringify(status.payload), /test-tmdb-access-token|test-tmdb-api-key/);

  const invalidGetRoutes = [
    '/api/tmdb/search?q=x',
    '/api/tmdb/search?q=Valid&page=0',
    '/api/tmdb/search?q=Valid&include_movies=yes',
    '/api/tmdb/discover?sort=unknown.desc',
    '/api/tmdb/discover?year=1800',
    '/api/tmdb/tv/not-a-number',
    '/api/tmdb/tv/1/season/-1',
    '/api/tmdb/tv/1/season/1/episode/0',
    '/api/tmdb/artwork/documentary/1',
  ];
  for (const route of invalidGetRoutes) {
    const response = await getJson(`${baseUrl}${route}`);
    assert.equal(response.status, 400, route);
  }
  const emptyResolve = await postJson(`${baseUrl}/api/tmdb/resolve`, { records: [] });
  assert.equal(emptyResolve.status, 400);
  const invalidAliases = await postJson(`${baseUrl}/api/tmdb/resolve`, {
    records: [{ id: '1', title: 'Valid Title', aliases: 'not-an-array' }],
  });
  assert.equal(invalidAliases.status, 400);
  assert.equal(upstreamRequests, 0);
});

test('TMDB search route returns verified metadata without credentials', async t => {
  setTmdbEnvironment(t);
  let authorization;
  mockFetch(t, async (url, options) => {
    authorization = options.headers.Authorization;
    return jsonResponse({
      page: 1,
      total_pages: 1,
      total_results: 1,
      results: [tvSearchItem({ id: 900016 })],
    });
  });
  const baseUrl = await startTmdbServer(t);
  const response = await getJson(`${baseUrl}/api/tmdb/search?q=Route%20Anime`);
  assert.equal(response.status, 200);
  assert.equal(response.payload.ok, true);
  assert.equal(response.payload.results[0].verifiedAnime, true);
  assert.equal(authorization, `Bearer ${ACCESS_TOKEN}`);
  assert.doesNotMatch(JSON.stringify(response.payload), /test-tmdb-access-token|test-tmdb-api-key/);
});

test('TMDB routes support specials and return 404 for missing verified records', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async url => {
    const path = new URL(url).pathname;
    if (path === '/3/tv/900017') return jsonResponse(tvDetails({ id: 900017 }));
    if (path === '/3/tv/900017/season/0') return jsonResponse({
      season_number: 0,
      name: 'Specials',
      overview: '',
      air_date: '',
      poster_path: '/specials.jpg',
      episodes: [],
    });
    if (path === '/3/tv/900018') return jsonResponse({}, 404);
    throw new Error(`Unexpected TMDB path: ${path}`);
  });
  const baseUrl = await startTmdbServer(t);
  const specials = await getJson(`${baseUrl}/api/tmdb/tv/900017/season/0`);
  assert.equal(specials.status, 200);
  assert.equal(specials.payload.seasonNumber, 0);
  assert.equal(specials.payload.verifiedAnime, true);
  const missing = await getJson(`${baseUrl}/api/tmdb/tv/900018`);
  assert.equal(missing.status, 404);
  assert.equal(missing.payload.ok, false);
});

test('TMDB resolve persists only supplementary metadata and cannot overwrite a different association', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async url => {
    const path = new URL(url).pathname;
    if (path === '/3/search/tv') return jsonResponse({
      page: 1,
      total_pages: 1,
      total_results: 1,
      results: [tvSearchItem({ id: 900019, name: 'Persist Anime', first_air_date: '2024-01-01' })],
    });
    if (path === '/3/tv/900019') return jsonResponse(tvDetails({ id: 900019, name: 'Persist Anime' }));
    throw new Error(`Unexpected TMDB path: ${path}`);
  });
  t.mock.method(TMDBCache, 'findOne', () => ({ lean: async () => null }));
  t.mock.method(TMDBCache, 'updateOne', async () => ({ acknowledged: true }));
  const updates = [];
  t.mock.method(Anime, 'updateOne', async (filter, update, options) => {
    updates.push({ filter, update, options });
    return { acknowledged: true };
  });
  const originalReadyState = mongoose.connection._readyState;
  mongoose.connection._readyState = 1;
  t.after(() => { mongoose.connection._readyState = originalReadyState; });

  const baseUrl = await startTmdbServer(t);
  const response = await postJson(`${baseUrl}/api/tmdb/resolve`, {
    records: [{ id: '123', title: 'Persist Anime', year: 2024, mediaType: 'tv' }],
  });
  assert.equal(response.status, 200);
  assert.equal(response.payload.results[0].matched, true);
  assert.equal(updates.length, 1);
  const { filter, update, options } = updates[0];
  assert.equal(filter.clientId, 123);
  assert.deepEqual(filter.type, { $ne: 'live-movie' });
  assert.ok(filter.$or.some(condition => condition['tmdb.id'] === 900019));
  assert.ok(filter.$or.some(condition => condition['tmdb.id'] === null));
  assert.ok(filter.$or.some(condition => condition['tmdb.id']?.$exists === false));
  assert.equal(update.$set['tmdb.id'], 900019);
  assert.equal(update.$set['tmdb.verified'], true);
  assert.ok(Object.keys(update.$set).every(key => key.startsWith('tmdb.')));
  assert.equal(options.runValidators, true);
  assert.equal(options.upsert, undefined);
});

test('frontend TMDB service calls only same-origin backend routes', async () => {
  const source = readFileSync(new URL('../js/services/tmdbService.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /api\.themoviedb\.org|TMDB_ACCESS_TOKEN|TMDB_API_KEY|Authorization|api_key/);
  const requests = [];
  const context = {
    window: {},
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({ ok: true, results: [] }) };
    },
  };
  runInNewContext(source, context);
  await context.window.tmdbService.search('One Piece', '&page=2');
  await context.window.tmdbService.resolve([{ id: 1, title: 'One Piece' }]);
  await context.window.tmdbService.episode(100, 1, 2);
  assert.equal(requests[0].url, '/api/tmdb/search?q=One%20Piece&page=2');
  assert.equal(requests[1].url, '/api/tmdb/resolve');
  assert.equal(requests[1].options.method, 'POST');
  assert.equal(requests[2].url, '/api/tmdb/tv/100/season/1/episode/2');
  assert.ok(requests.every(request => request.url.startsWith('/api/tmdb/')));
});

test('frontend poster fallback order is Anify, AniList, verified TMDB, then placeholder', () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const queued = [];
  const context = {
    animeData: [
      { id: 1, title: 'Local Art', image: 'https://cdn.example.com/local.jpg', type: 'anime' },
      { id: 2, title: 'Remote Art', image: '', type: 'anime' },
      { id: 3, title: 'No Art', image: '', type: 'anime' },
    ],
    homepageAniListMetadata: new Map([
      ['1', { aniListCover: 'https://anilist.example.com/one.jpg' }],
      ['2', { aniListCover: 'https://anilist.example.com/two.jpg' }],
    ]),
    homepageTmdbMetadata: new Map([
      ['1', { id: 900022, verified: true, posterUrl: 'https://image.tmdb.org/t/p/w500/one.jpg' }],
      ['2', { id: 900023, verified: true, posterUrl: 'https://image.tmdb.org/t/p/w500/two.jpg' }],
      ['3', { id: 900024, verified: false, posterUrl: 'https://image.tmdb.org/t/p/w500/unverified.jpg' }],
    ]),
    failedAniListMetadataIds: new Set(),
    failedTmdbMetadataIds: new Set(),
    getOptimizedImageUrl: url => url,
    escapeHtml: value => String(value),
    queueAnimeArtworkResolution: id => queued.push(id),
  };
  const functions = loadFrontendFunctions(source, [
    'getLocalAnimeById',
    'getTmdbMetadataForAnime',
    'getAnimeImageCandidates',
    'getUnavailableAnimeImageUrl',
    'getAnimeImageSource',
    'getAnifyImageAttributes',
    'getFailedAnimeImageSources',
    'setAnimeImageSource',
    'handleAnifyAnimeImageError',
    'setUnavailableAnimeImage',
  ], context);

  assert.deepEqual(Array.from(functions.getAnimeImageCandidates(context.animeData[0])), [
    'https://cdn.example.com/local.jpg',
    'https://anilist.example.com/one.jpg',
    'https://image.tmdb.org/t/p/w500/one.jpg',
  ]);
  assert.equal(functions.getAnimeImageSource(context.animeData[0]), 'https://cdn.example.com/local.jpg');
  assert.deepEqual(Array.from(functions.getAnimeImageCandidates(context.animeData[1])), [
    'https://anilist.example.com/two.jpg',
    'https://image.tmdb.org/t/p/w500/two.jpg',
  ]);
  assert.deepEqual(Array.from(functions.getAnimeImageCandidates(context.animeData[2])), []);
  assert.match(functions.getAnimeImageSource(context.animeData[2]), /^data:image\/svg\+xml,/);
  assert.match(functions.getAnifyImageAttributes(context.animeData[2]), /data-anify-needs-artwork="true"/);

  const image = {
    dataset: {
      anifyAnimeId: '1',
      anifyImageKind: 'poster',
      anifyImageSource: 'https://cdn.example.com/local.jpg',
      anifyFailedSources: '[]',
    },
    src: 'https://cdn.example.com/local.jpg',
    getAttribute(name) { return this[name]; },
  };
  functions.handleAnifyAnimeImageError(image);
  assert.equal(image.src, 'https://anilist.example.com/one.jpg');
  image.onerror();
  assert.equal(image.src, 'https://image.tmdb.org/t/p/w500/one.jpg');
  image.onerror();
  assert.match(image.src, /^data:image\/svg\+xml,/);
  assert.equal(image.dataset.anifyFallbackApplied, 'true');
  assert.deepEqual(queued, ['1']);
});

test('AniList remains primary while TMDB only fills missing supplementary fields', () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const context = {
    homepageAniListMetadata: new Map(),
    homepageTmdbMetadata: new Map(),
  };
  const functions = loadFrontendFunctions(source, [
    'getTmdbMetadataForAnime',
    'mapAniListMetadataToAnime',
    'getHomepageAnime',
    'getAnimeImageCandidates',
  ], context);
  const local = {
    id: 7,
    type: 'anime',
    title: 'Local Title',
    image: 'https://cdn.example.com/local.jpg',
    banner: 'https://cdn.example.com/local-banner.jpg',
    desc: 'Existing Anify description',
    year: 2020,
    genres: ['Action'],
    averageRating: 7.8,
    runtime: 50,
  };
  const metadata = functions.mapAniListMetadataToAnime(local, {
    id: 77,
    title: { english: 'AniList Title', native: 'アニリスト' },
    coverImage: { extraLarge: 'https://anilist.example.com/cover.jpg' },
    bannerImage: 'https://anilist.example.com/banner.jpg',
    averageScore: 90,
    startDate: { year: 2020 },
    genres: ['Drama'],
    description: '<p>AniList description</p>',
    studios: { nodes: [{ name: 'AniList Studio' }] },
  });
  assert.equal(metadata.image, local.image);
  assert.equal(metadata.banner, local.banner);
  assert.equal(metadata.aniListCover, 'https://anilist.example.com/cover.jpg');
  context.homepageAniListMetadata.set('7', metadata);
  context.homepageTmdbMetadata.set('7', {
    id: 900025,
    verified: true,
    posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
    overview: 'TMDB fallback description',
    year: 2021,
    genres: ['TMDB Genre'],
    rating: 9.2,
    runtime: 24,
  });
  const merged = functions.getHomepageAnime(local);
  assert.equal(merged.title, 'AniList Title');
  assert.equal(merged.aniListId, 77);
  assert.equal(merged.desc, 'AniList description');
  assert.equal(merged.year, 2020);
  assert.deepEqual(Array.from(merged.genres), ['Drama']);
  assert.equal(merged.averageRating, 9);
  assert.equal(merged.runtime, 50);
  assert.deepEqual(Array.from(functions.getAnimeImageCandidates(merged)), [
    local.image,
    'https://anilist.example.com/cover.jpg',
    'https://image.tmdb.org/t/p/w500/poster.jpg',
  ]);
});

test('TMDB episode metadata uses explicit season offsets and leaves playback sources unchanged', async () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const calls = [];
  let posterUpdates = 0;
  const context = {
    window: {
      tmdbService: {
        episode: async (...args) => {
          calls.push(args);
          return {
            verified: true,
            seriesId: 55,
            seasonNumber: 2,
            episodeNumber: 11,
            title: 'Remote Episode',
            overview: 'Remote overview',
            stillUrl: 'https://image.tmdb.org/t/p/w500/remote-still.jpg',
            runtime: 24,
          };
        },
      },
      playerService: { updatePoster: () => { posterUpdates += 1; } },
    },
    tmdbEpisodeMetadataCache: new Map(),
    pendingTmdbEpisodeRequests: new Set(),
    currentPage: 'player',
    console: { warn: () => {} },
  };
  const functions = loadFrontendFunctions(source, [
    'getEpisodeObject',
    'getTmdbEpisodeMetadata',
    'loadTmdbEpisodeMetadata',
  ], context);
  const anime = {
    id: 55,
    tmdb: { id: 900020, mediaType: 'tv', verified: true, seasonNumber: 2, episodeOffset: 10 },
    episodesMedia: [{
      episodeNumber: 1,
      sub: { qualities: { '1080p': 'https://cdn.example.com/anify-video.mp4' } },
      dub: { qualities: { '720p': 'https://cdn.example.com/anify-dub.mp4' } },
    }],
  };
  const first = functions.loadTmdbEpisodeMetadata(anime, 1);
  const duplicate = await functions.loadTmdbEpisodeMetadata(anime, 1);
  assert.equal(duplicate, null);
  const result = await first;
  assert.deepEqual(calls, [[900020, 2, 11]]);
  assert.equal(result.title, 'Remote Episode');
  assert.equal(anime.episodesMedia[0].tmdb.episodeNumber, 11);
  assert.equal(anime.episodesMedia[0].sub.qualities['1080p'], 'https://cdn.example.com/anify-video.mp4');
  assert.equal(anime.episodesMedia[0].dub.qualities['720p'], 'https://cdn.example.com/anify-dub.mp4');
  assert.equal(functions.getTmdbEpisodeMetadata(anime, 1).stillUrl, result.stillUrl);
  assert.equal(posterUpdates, 1);
  await functions.loadTmdbEpisodeMetadata(anime, 1);
  assert.equal(calls.length, 1);
  assert.equal(await functions.loadTmdbEpisodeMetadata({ id: 56, episodesMedia: [] }, 1), null);
});

test('player posters use TMDB artwork but playback still comes only from Anify sources', () => {
  const source = readFileSync(new URL('../js/player/playerService.js', import.meta.url), 'utf8');
  const video = {
    dataset: { animeId: '1', episodeNumber: '1' },
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
  };
  const context = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    document: {
      getElementById: id => id === 'anify-video' ? video : null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    location: { href: 'http://localhost/' },
    URL,
  };
  context.window = context;
  runInNewContext(source, context);
  context.playerService.updateViewCountDisplay = () => {};
  const episode = {
    episodeNumber: 1,
    thumbnail: '',
    sub: { qualities: { '1080p': 'https://cdn.example.com/anify-video.mp4' } },
  };
  const anime = {
    id: 1,
    type: 'anime',
    image: 'https://cdn.example.com/anify-poster.jpg',
    banner: 'https://cdn.example.com/anify-banner.jpg',
    episodesMedia: [episode],
    tmdb: {
      id: 900021,
      mediaType: 'tv',
      verified: true,
      posterUrl: 'https://image.tmdb.org/t/p/w500/poster.jpg',
      backdropUrl: 'https://image.tmdb.org/t/p/w1280/backdrop.jpg',
    },
  };
  context.animeData = [anime];
  context.getEpisodeObject = (item, number) => item.episodesMedia.find(entry => entry.episodeNumber === number);
  context.getEpisodeVideoUrl = item => item.sub.qualities['1080p'];
  context.getAnimeVideoSources = () => ({ sub: {}, dub: {} });
  context.getTmdbEpisodeMetadata = () => ({ stillUrl: 'https://image.tmdb.org/t/p/w500/still.jpg' });
  let metadataLoads = 0;
  context.loadTmdbEpisodeMetadata = () => { metadataLoads += 1; };

  assert.equal(context.playerService.getPlayerSource('sub', '1080p'), 'https://cdn.example.com/anify-video.mp4');
  context.playerService.updatePoster();
  assert.equal(video.attributes.poster, 'https://image.tmdb.org/t/p/w500/still.jpg');
  assert.equal(metadataLoads, 1);
  episode.thumbnail = 'https://cdn.example.com/existing-thumbnail.jpg';
  context.playerService.updatePoster();
  assert.equal(video.attributes.poster, episode.thumbnail);
  assert.equal(context.playerService.getPlayerSource('sub', '1080p'), 'https://cdn.example.com/anify-video.mp4');

  context.animeData = [{ ...anime, episodesMedia: [], movieMedia: { qualities: { '720p': 'https://cdn.example.com/movie.mp4' } }, type: 'animated-movie' }];
  assert.equal(context.playerService.getPlayerSource('sub', '720p'), 'https://cdn.example.com/movie.mp4');
});

test('TMDB stays inside existing Anify components and backend boundaries', () => {
  const html = readFileSync(new URL('../anify.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const script = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  assert.ok(html.indexOf('js/services/aniListService.js') < html.indexOf('js/services/tmdbService.js'));
  assert.ok(html.indexOf('js/services/tmdbService.js') < html.indexOf('src="script.js"'));
  assert.match(server, /app\.use\('\/api\/tmdb', tmdbRoutes\)/);
  assert.match(server, /aniListId: a\.aniListId/);
  assert.match(server, /tmdb: a\.tmdb \? \{/);
  assert.doesNotMatch(script, /api\.themoviedb\.org/);
  assert.match(script, /getAnimeImageSource\(a, 'banner'\)/);
  assert.match(script, /getAnifyImageAttributes\(a, 'banner'\)/);
});

test('TMDB rate limits return Retry-After without exposing credentials', async t => {
  setTmdbEnvironment(t);
  mockFetch(t, async () => jsonResponse({}, 429, { 'Retry-After': '2' }));
  const baseUrl = await startTmdbServer(t);
  const response = await getJson(`${baseUrl}/api/tmdb/search?q=Rate%20Limit%20Unique`);
  assert.equal(response.status, 429);
  assert.equal(response.retryAfter, '2');
  assert.equal(response.payload.retryAfter, 2);
  assert.doesNotMatch(JSON.stringify(response.payload), /test-tmdb-access-token|test-tmdb-api-key/);
});
