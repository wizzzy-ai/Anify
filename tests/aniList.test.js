import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import express from 'express';
import aniListRoutes from '../routes/aniListRoutes.js';
import { getAnimeGenreCounts, getBrowsePage, getTrending, resolveAnimeTitles } from '../services/aniListService.js';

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

test('AniList trending results are cached and sent as GraphQL variables', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      data: { Page: { pageInfo: { currentPage: 47 }, media: [{ id: 1 }] } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const options = { page: 47, perPage: 1 };
    const first = await getTrending(options);
    const second = await getTrending(options);

    assert.deepEqual(first, second);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://graphql.anilist.co');
    assert.deepEqual(requests[0].body.variables, {
      page: 47,
      perPage: 1,
      sort: ['TRENDING_DESC'],
    });
    assert.match(requests[0].body.query, /media\(type: ANIME/);
    assert.doesNotMatch(requests[0].body.query, /studios:/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('browse queries support historical start years and ratings without unsupported studio filters', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      data: { Page: { pageInfo: { currentPage: 2 }, media: [] } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    await getBrowsePage({
      page: 2,
      perPage: 5,
      sort: ['POPULARITY_DESC'],
      startDateLike: '1999%',
      scoreGreater: 90,
      studioId: 1,
    });

    assert.deepEqual(requestBody.variables, {
      page: 2,
      perPage: 5,
      sort: ['POPULARITY_DESC'],
      startDateLike: '1999%',
      scoreGreater: 90,
    });
    assert.match(requestBody.query, /startDate_like: \$startDateLike/);
    assert.match(requestBody.query, /averageScore_greater: \$scoreGreater/);
    assert.doesNotMatch(requestBody.query, /studios:/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('browse route maps year and rating filters to AniList variables', async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (url, options) => {
    requestBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      data: { Page: { pageInfo: { currentPage: 1 }, media: [] } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await getJson(`http://127.0.0.1:${port}/api/anilist/browse?year=1999&rating=9&perPage=1`);

    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(requestBody.variables.startDateLike, '1999%');
    assert.equal(requestBody.variables.scoreGreater, 90);
    assert.equal(requestBody.variables.studios, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('homepage title resolution batches aliases and deduplicates AniList matches', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    const media = { id: 850, coverImage: { extraLarge: 'https://s4.anilist.co/file/cover.jpg' } };
    return new Response(JSON.stringify({
      data: {
        titleMatch0: { media: [media] },
        nativeMatch0: { media: [media] },
        titleMatch1: { media: [{ id: 851 }] },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const results = await resolveAnimeTitles([
      { id: 'local-101', title: 'Example Anime', titleJp: '例アニメ' },
      { id: 'local-102', title: 'Another Anime', titleJp: '' },
    ]);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://graphql.anilist.co');
    assert.deepEqual(requests[0].body.variables, {
      title0: 'Example Anime',
      native0: '例アニメ',
      title1: 'Another Anime',
    });
    assert.match(requests[0].body.query, /titleMatch0:/);
    assert.match(requests[0].body.query, /nativeMatch0:/);
    assert.match(requests[0].body.query, /perPage: 3/);
    assert.deepEqual(results.map(result => result.id), ['local-101', 'local-102']);
    assert.deepEqual(results[0].candidates.map(candidate => candidate.id), [850]);
    assert.deepEqual(results[1].candidates.map(candidate => candidate.id), [851]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('trending route returns AniList media in the API response shape', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: { Page: { pageInfo: { currentPage: 51 }, media: [{ id: 501, title: { english: 'Test title' } }] } },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await getJson(`http://127.0.0.1:${port}/api/anilist/trending?page=51&perPage=1`);
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.media[0].id, 501);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('homepage resolver route validates records and returns matched media candidates', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: {
      titleMatch0: { media: [{ id: 8801, coverImage: { extraLarge: 'https://s4.anilist.co/file/cover.jpg' } }] },
    },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });

  const app = express();
  app.use(express.json());
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);

  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await postJson(`http://127.0.0.1:${port}/api/anilist/resolve`, {
      records: [{ id: '1024', title: 'Example Anime', titleJp: '' }],
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.equal(response.payload.results[0].id, '1024');
    assert.equal(response.payload.results[0].candidates[0].id, 8801);

    const invalid = await postJson(`http://127.0.0.1:${port}/api/anilist/resolve`, {
      records: [{ id: 'not-numeric', title: 'Example Anime' }],
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.ok, false);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('AniList routes validate search text and AniList identifiers', async () => {
  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);

  try {
    await new Promise(resolve => server.once('listening', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}/api/anilist`;

    const shortSearch = await fetch(`${baseUrl}/search?q=x`);
    assert.equal(shortSearch.status, 400);
    assert.equal((await shortSearch.json()).ok, false);

    const invalidId = await fetch(`${baseUrl}/anime/not-an-id`);
    assert.equal(invalidId.status, 400);
    assert.equal((await invalidId.json()).ok, false);

    const invalidPage = await fetch(`${baseUrl}/trending?page=0`);
    assert.equal(invalidPage.status, 400);
    assert.equal((await invalidPage.json()).ok, false);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('tag routes use the real AniList collection and tag-filtered media queries', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    const data = body.query.includes('MediaTagCollection')
      ? {
          MediaTagCollection: [
            { id: 206, name: 'Isekai', description: 'Another world', category: 'Theme', isMediaSpoiler: false, isAdult: false },
            { id: 207, name: 'School', description: 'School life', category: 'Setting', isMediaSpoiler: false, isAdult: false },
          ],
        }
      : { Page: { pageInfo: { currentPage: 1, hasNextPage: false, total: 5000 }, media: [{ id: 9901 }] } };
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/api/anilist`;

    const first = await getJson(`${baseUrl}/tags`);
    const second = await getJson(`${baseUrl}/tags`);
    assert.equal(first.status, 200);
    assert.deepEqual(first.payload.tags.map(tag => tag.name), ['Isekai', 'School']);
    assert.deepEqual(second.payload, first.payload);
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.query, /MediaTagCollection/);

    const results = await getJson(`${baseUrl}/tags/206?sort=rating&perPage=1`);
    assert.equal(results.status, 200);
    assert.equal(results.payload.media[0].id, 9901);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body.variables, {
      page: 1,
      perPage: 1,
      sort: ['SCORE_DESC'],
      tags: ['Isekai'],
    });
    assert.match(requests[1].body.query, /tag_in: \$tags/);

    const movies = await getJson(`${baseUrl}/tags/206?type=movie&sort=year&page=2&perPage=2`);
    assert.equal(movies.status, 200);
    assert.deepEqual(requests[2].body.variables, {
      page: 2,
      perPage: 2,
      sort: ['START_DATE_DESC'],
      tags: ['Isekai'],
      format: 'MOVIE',
    });

    const series = await getJson(`${baseUrl}/tags/206?type=series`);
    assert.equal(series.status, 200);
    assert.equal(requests[3].body.variables.formatNot, 'MOVIE');
    assert.equal(requests.length, 4);

    const unknown = await getJson(`${baseUrl}/tags/999`);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.payload.ok, false);

    const invalidSort = await getJson(`${baseUrl}/tags/206?sort=unsupported`);
    assert.equal(invalidSort.status, 400);
    const invalidType = await getJson(`${baseUrl}/tags/206?type=unsupported`);
    assert.equal(invalidType.status, 400);
    const invalid = await getJson(`${baseUrl}/tags/not-an-id`);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.payload.ok, false);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('tag page searches and filters the loaded AniList tag collection', () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const functionSource = source.match(/function getFilteredAniListTags\(\) \{[\s\S]*?\n\}/);
  assert.ok(functionSource);

  const context = {
    aniListTags: [
      { id: 1, name: 'Isekai', description: 'Another world', category: 'Theme' },
      { id: 2, name: 'School', description: 'School life', category: 'Setting' },
      { id: 3, name: 'Mecha', description: 'Robots', category: 'Theme' },
    ],
    aniListTagQuery: '',
    aniListTagCategory: 'All',
  };
  runInNewContext(`${functionSource[0]}\nthis.filterTags = getFilteredAniListTags;`, context);

  assert.deepEqual(context.filterTags().map(tag => tag.name), ['Isekai', 'School', 'Mecha']);
  context.aniListTagQuery = 'world';
  assert.deepEqual(context.filterTags().map(tag => tag.name), ['Isekai']);
  context.aniListTagQuery = '';
  context.aniListTagCategory = 'Setting';
  assert.deepEqual(context.filterTags().map(tag => tag.name), ['School']);

  assert.match(source, /window\.aniListService\.tags\(\)/);
  assert.match(source, /window\.aniListService\.tag\(/);
  assert.match(source, /case 'tags':/);
  assert.match(source, /case 'tag':/);
  assert.match(source, /id="anilist-tag-grid"/);

  const html = readFileSync(new URL('../anify.html', import.meta.url), 'utf8');
  assert.equal((html.match(/data-nav="tags"/g) || []).length, 2);
  assert.match(html, /navigate\('tags'\); toggleMobileMenu\(\)/);
});

test('direct tag routes ignore stale collection loads after navigation', async () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const functionSource = source.match(/async function showAniListTag\(id\) \{[\s\S]*?\n\}/);
  assert.ok(functionSource);

  let resolveTags;
  const tagsReady = new Promise(resolve => { resolveTags = resolve; });
  const content = { innerHTML: '' };
  const context = {
    window: { location: { hash: '#/tag/1' } },
    currentPage: 'tag',
    document: { getElementById: () => content },
    createLucideIconsSafe() {},
    loadAniListTags: () => tagsReady,
    aniListTags: [{ id: 1, name: 'Isekai', description: 'Another world', category: 'Theme' }],
    aniListTagsError: '',
    aniListSelectedTag: null,
    aniListTagSort: 'popular',
    aniListTagType: 'all',
    aniListTagBrowseRequestId: 0,
    aniListTagBrowseState: {},
    escapeHtml: value => String(value),
    renderAniListTagBrowse: () => 'Tag results',
    loadAniListTagPage() { throw new Error('Stale tag results should not load.'); },
  };
  runInNewContext(`${functionSource[0]}\nthis.showTag = showAniListTag;`, context);

  const pending = context.showTag(1);
  assert.match(content.innerHTML, /Loading AniList tag/);
  context.currentPage = 'home';
  context.window.location.hash = '#/home';
  content.innerHTML = 'Home page';
  resolveTags();
  await pending;

  assert.equal(content.innerHTML, 'Home page');
  assert.equal(context.aniListSelectedTag, null);
});

test('genre totals come from AniList pageInfo totals in one cached aliased query', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({
      data: {
        genre0: { pageInfo: { total: 1234 }, media: [{ id: 1 }] },
        genre1: { pageInfo: { total: 56 }, media: [{ id: 2 }] },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const genres = ['Regression Action', 'Regression Drama'];
    const first = await getAnimeGenreCounts(genres);
    const second = await getAnimeGenreCounts(genres);

    assert.deepEqual(first, { 'Regression Action': 1234, 'Regression Drama': 56 });
    assert.deepEqual(second, first);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://graphql.anilist.co');
    assert.deepEqual(requests[0].body.variables, {
      genre0: ['Regression Action'],
      genre1: ['Regression Drama'],
    });
    assert.match(requests[0].body.query, /genre0: Page\(page: 1, perPage: 1\)/);
    assert.match(requests[0].body.query, /genre1: Page\(page: 1, perPage: 1\)/);
    assert.match(requests[0].body.query, /genre_in: \$genre0/);
    assert.match(requests[0].body.query, /pageInfo \{ total \}/);
    assert.doesNotMatch(requests[0].body.query, /Regression Action/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('genres route returns AniList genre names with real catalogue totals', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, body });
    const data = body.query.includes('GenreCollection')
      ? { GenreCollection: ['Route Action', 'Route Drama'] }
      : {
          genre0: { pageInfo: { total: 4321 }, media: [{ id: 1 }] },
          genre1: { pageInfo: { total: 98 }, media: [{ id: 2 }] },
        };
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await getJson(`http://127.0.0.1:${port}/api/anilist/genres`);

    assert.equal(response.status, 200);
    assert.equal(response.payload.ok, true);
    assert.deepEqual(response.payload.genres, ['Route Action', 'Route Drama']);
    assert.deepEqual(response.payload.counts, { 'Route Action': 4321, 'Route Drama': 98 });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body.variables, {
      genre0: ['Route Action'],
      genre1: ['Route Drama'],
    });
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('AniList rate limits are returned with a Retry-After header', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('rate limited', {
    status: 429,
    headers: { 'Retry-After': '30' },
  });

  const app = express();
  app.use('/api/anilist', aniListRoutes);
  const server = app.listen(0);
  try {
    await new Promise(resolve => server.once('listening', resolve));
    const { port } = server.address();
    const response = await getJson(`http://127.0.0.1:${port}/api/anilist/trending?page=52&perPage=1`);
    assert.equal(response.status, 429);
    assert.equal(response.retryAfter, '30');
    assert.equal(response.payload.retryAfter, 30);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('homepage genre labels use AniList totals instead of local genre counts', () => {
  const source = readFileSync(new URL('../script.js', import.meta.url), 'utf8');
  const functionSource = source.match(/function getAniListGenreCountLabel\(genre\) \{[\s\S]*?\n\}/);
  assert.ok(functionSource);

  const context = {
    aniListGenreCounts: new Map([['Action', 5000], ['Mystery', 14], ['Empty', 0]]),
    aniListGenresLoaded: true,
    aniListGenreLoadError: '',
  };
  runInNewContext(`${functionSource[0]}\nthis.getLabel = getAniListGenreCountLabel;`, context);

  assert.equal(context.getLabel('Action'), '5,000+ titles');
  assert.equal(context.getLabel('Mystery'), '14 titles');
  assert.equal(context.getLabel('Empty'), 'No titles yet');
  assert.doesNotMatch(source, /genreService\.getGenreCount\(cat\)/);
  assert.match(source, /getAniListGenreCountLabel\(cat\)/);

  context.aniListGenresLoaded = false;
  assert.equal(context.getLabel('Action'), 'Loading titles…');
  context.aniListGenreLoadError = 'Offline';
  assert.equal(context.getLabel('Action'), 'AniList unavailable');
});

test('surprise recommendations support remote AniList pools without repeat picks', () => {
  const source = readFileSync(new URL('../js/interactions/surpriseService.js', import.meta.url), 'utf8');
  const context = {
    window: { animeData: [], continueWatching: [] },
    Math: { floor: Math.floor, random: () => 0 },
  };
  runInNewContext(source, context);

  const service = context.window.surpriseService;
  const pool = [
    { id: null, aniListId: 101, title: 'Remote One', image: 'one.jpg', averageRating: 9.1, genres: ['Action'] },
    { id: null, aniListId: 102, title: 'Remote Two', image: 'two.jpg', averageRating: 8.2, genres: ['Action'] },
  ];

  service.clearSession();
  assert.equal(service.getRecommendation({}, 'random', pool).aniListId, 101);
  assert.equal(service.getRecommendation({}, 'random', pool).aniListId, 102);
  assert.equal(service.getCollectionLabel(pool[0]), '🎬 Award Winner');
  assert.ok(service.getMoodGenres('action').includes('Super Power'));

  service.clearSession();
  assert.equal(service.getRecommendation({ language: 'sub' }, 'random', pool), null);
});
