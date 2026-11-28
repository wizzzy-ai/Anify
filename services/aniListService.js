import mongoose from 'mongoose';
import AniListCache from '../models/AniListCache.js';

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const FRESH_CACHE_MS = 5 * 60 * 1000;
const MAX_STALE_CACHE_MS = 24 * 60 * 60 * 1000;
const memoryCache = new Map();
const pendingRequests = new Map();
let requestQueue = Promise.resolve();
let nextRequestAt = 0;

const MEDIA_FIELDS = `
  id
  type
  format
  status
  season
  seasonYear
  episodes
  duration
  averageScore
  meanScore
  genres
  description(asHtml: false)
  title { romaji english native }
  synonyms
  coverImage { extraLarge large medium }
  bannerImage
  startDate { year month day }
  studios(isMain: true) { nodes { id name } }
  siteUrl
`;

export class AniListError extends Error {
  constructor(message, statusCode = 502, options = {}) {
    super(message);
    this.name = 'AniListError';
    this.statusCode = statusCode;
    this.retryAfter = options.retryAfter || null;
  }
}

function getMemoryEntry(key) {
  const entry = memoryCache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  return entry;
}

function setMemoryEntry(key, data, cachedAt = new Date()) {
  if (memoryCache.size >= 500) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  memoryCache.set(key, {
    data,
    cachedAt: new Date(cachedAt).getTime(),
    expiresAt: Date.now() + MAX_STALE_CACHE_MS,
  });
}

async function findDatabaseEntry(key) {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const entry = await AniListCache.findOne({ key }).lean();
    if (!entry) return null;
    setMemoryEntry(key, entry.data, entry.cachedAt);
    return memoryCache.get(key);
  } catch (error) {
    console.warn('[AniList Cache] MongoDB read failed:', error.message);
    return null;
  }
}

async function persistDatabaseEntry(key, data, cachedAt) {
  if (mongoose.connection.readyState !== 1) return;
  try {
    await AniListCache.updateOne(
      { key },
      {
        $set: {
          data,
          cachedAt,
          expiresAt: new Date(cachedAt.getTime() + MAX_STALE_CACHE_MS),
        },
      },
      { upsert: true },
    );
  } catch (error) {
    console.warn('[AniList Cache] MongoDB write failed:', error.message);
  }
}

function parseRetryAfter(response) {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.ceil(retryAfter);

  const resetAt = Number(response.headers.get('x-ratelimit-reset'));
  return Number.isFinite(resetAt) && resetAt > 0
    ? Math.max(1, Math.ceil(resetAt - Date.now() / 1000))
    : null;
}

async function fetchGraphQL(query, variables) {
  const waitForSlot = requestQueue.then(async () => {
    const delay = Math.max(0, nextRequestAt - Date.now());
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    nextRequestAt = Date.now() + 750;
  });
  requestQueue = waitForSlot.catch(() => {});
  await waitForSlot;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const response = await fetch(ANILIST_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });

    if (!response.ok) {
      if (response.status === 429) {
        throw new AniListError('AniList rate limit reached. Please try again shortly.', 429, {
          retryAfter: parseRetryAfter(response),
        });
      }
      throw new AniListError(`AniList returned HTTP ${response.status}.`, 502);
    }

    const result = await response.json();
    if (Array.isArray(result.errors) && result.errors.length) {
      throw new AniListError(result.errors.map(error => error.message).join('; '), 502);
    }
    if (!result.data) throw new AniListError('AniList returned an empty response.', 502);
    return result.data;
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new AniListError('AniList request timed out. Please try again.', 504);
    }
    if (error instanceof AniListError) throw error;
    throw new AniListError('Could not connect to AniList. Please try again.', 502);
  } finally {
    clearTimeout(timeout);
  }
}

async function queryAniList(key, query, variables = {}, ttlMs = FRESH_CACHE_MS) {
  const existing = getMemoryEntry(key);
  const cached = existing || await findDatabaseEntry(key);
  if (cached && Date.now() - cached.cachedAt < ttlMs) return cached.data;
  if (pendingRequests.has(key)) return pendingRequests.get(key);

  const request = (async () => {
    try {
      const data = await fetchGraphQL(query, variables);
      const cachedAt = new Date();
      setMemoryEntry(key, data, cachedAt);
      await persistDatabaseEntry(key, data, cachedAt);
      return data;
    } catch (error) {
      if (cached && (error.statusCode === 429 || error.statusCode >= 500)) {
        console.warn('[AniList] Serving stale cached data after upstream failure:', error.message);
        return cached.data;
      }
      throw error;
    } finally {
      pendingRequests.delete(key);
    }
  })();

  pendingRequests.set(key, request);
  return request;
}

function pageQuery() {
  return `
    query ($page: Int, $perPage: Int, $sort: [MediaSort], $status: MediaStatus, $season: MediaSeason, $seasonYear: Int, $search: String, $genres: [String], $tags: [String], $format: MediaFormat, $formatNot: MediaFormat, $startDateLike: String, $scoreGreater: Int) {
      Page(page: $page, perPage: $perPage) {
        pageInfo { currentPage hasNextPage total }
        media(type: ANIME, sort: $sort, status: $status, season: $season, seasonYear: $seasonYear, search: $search, genre_in: $genres, tag_in: $tags, format: $format, format_not: $formatNot, startDate_like: $startDateLike, averageScore_greater: $scoreGreater) {
          ${MEDIA_FIELDS}
        }
      }
    }
  `;
}

function pageVariables(options = {}) {
  return {
    page: options.page,
    perPage: options.perPage,
    sort: options.sort,
    ...(options.status ? { status: options.status } : {}),
    ...(options.season ? { season: options.season } : {}),
    ...(options.seasonYear ? { seasonYear: options.seasonYear } : {}),
    ...(options.search ? { search: options.search } : {}),
    ...(options.genre ? { genres: [options.genre] } : {}),
    ...(options.tag ? { tags: [options.tag] } : {}),
    ...(options.format ? { format: options.format } : {}),
    ...(options.formatNot ? { formatNot: options.formatNot } : {}),
    ...(options.startDateLike ? { startDateLike: options.startDateLike } : {}),
    ...(Number.isInteger(options.scoreGreater) ? { scoreGreater: options.scoreGreater } : {}),
  };
}

function pagedKey(name, options) {
  return `page:${name}:${JSON.stringify(options)}`;
}

async function getPage(name, options, ttlMs = FRESH_CACHE_MS) {
  return queryAniList(pagedKey(name, options), pageQuery(), pageVariables(options), ttlMs);
}

export function getTrending(options) {
  return getPage('trending', { ...options, sort: ['TRENDING_DESC'] });
}

export function getPopular(options) {
  return getPage('popular', { ...options, sort: ['POPULARITY_DESC'] });
}

export function getBrowsePage(options) {
  const sort = options.sort || ['POPULARITY_DESC'];
  return getPage('browse', { ...options, sort }, 10 * 60 * 1000);
}

export async function getAnimeGenres() {
  const result = await queryAniList(
    'genres',
    'query { GenreCollection }',
    {},
    24 * 60 * 60 * 1000,
  );
  return result.GenreCollection || [];
}

export async function getAnimeTags() {
  const result = await queryAniList(
    'tags',
    'query { MediaTagCollection { id name description category isMediaSpoiler isAdult } }',
    {},
    24 * 60 * 60 * 1000,
  );
  return result.MediaTagCollection || [];
}

export async function getAnimeGenreCounts(genres) {
  const names = [...new Set((Array.isArray(genres) ? genres : [])
    .map(genre => String(genre || '').trim())
    .filter(Boolean))].slice(0, 50);
  if (!names.length) return {};

  const definitions = [];
  const fields = [];
  const variables = {};

  names.forEach((genre, index) => {
    const variableName = `genre${index}`;
    definitions.push(`$${variableName}: [String]`);
    variables[variableName] = [genre];
    fields.push(`genre${index}: Page(page: 1, perPage: 1) {
      pageInfo { total }
      media(type: ANIME, genre_in: $${variableName}, sort: ID) { id }
    }`);
  });

  const result = await queryAniList(
    `genre-counts-v1:${JSON.stringify(names)}`,
    `query (${definitions.join(', ')}) { ${fields.join('\n')} }`,
    variables,
    24 * 60 * 60 * 1000,
  );

  return Object.fromEntries(names.map((genre, index) => {
    const total = result[`genre${index}`]?.pageInfo?.total;
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new AniListError('AniList returned an invalid genre total.', 502);
    }
    return [genre, total];
  }));
}

export async function getStudioIdByName(name) {
  const search = String(name || '').trim();
  if (!search) return null;
  const key = `studio-name:${search.toLowerCase()}`;
  const result = await queryAniList(
    key,
    'query ($search: String) { Studio(search: $search) { id name } }',
    { search },
    24 * 60 * 60 * 1000,
  );
  const studio = result.Studio;
  return studio && studio.name.toLowerCase() === search.toLowerCase() ? studio.id : null;
}

export function getTopRated(options) {
  return getPage('top-rated', { ...options, sort: ['SCORE_DESC'] });
}

export function getCurrentlyAiring(options) {
  return getPage('airing', { ...options, status: 'RELEASING', sort: ['POPULARITY_DESC'] });
}

export function getUpcoming(options) {
  return getPage('upcoming', { ...options, status: 'NOT_YET_RELEASED', sort: ['POPULARITY_DESC'] });
}

export function getSeasonal(options) {
  return getPage('seasonal', { ...options, sort: ['POPULARITY_DESC'] });
}

export function searchAnime(options) {
  return getPage('search', { ...options, sort: ['SEARCH_MATCH'] }, 2 * 60 * 1000);
}

export async function resolveAnimeTitles(records) {
  const searches = records.map(record => ({
    id: String(record.id),
    title: String(record.title || '').trim(),
    titleJp: String(record.titleJp || '').trim(),
  }));
  const results = [];

  for (let offset = 0; offset < searches.length; offset += 2) {
    const batch = searches.slice(offset, offset + 2);
    const variables = {};
    const fields = [];
    const definitions = [];

    batch.forEach((record, index) => {
      if (record.title) {
        definitions.push(`$title${index}: String`);
        variables[`title${index}`] = record.title;
        fields.push(`titleMatch${index}: Page(page: 1, perPage: 3) { media(type: ANIME, sort: [SEARCH_MATCH], search: $title${index}) { ${MEDIA_FIELDS} } }`);
      }
      if (record.titleJp && record.titleJp !== record.title) {
        definitions.push(`$native${index}: String`);
        variables[`native${index}`] = record.titleJp;
        fields.push(`nativeMatch${index}: Page(page: 1, perPage: 3) { media(type: ANIME, sort: [SEARCH_MATCH], search: $native${index}) { ${MEDIA_FIELDS} } }`);
      }
    });

    if (!fields.length) {
      results.push(...batch.map(record => ({ id: record.id, candidates: [] })));
      continue;
    }

    const query = `query (${definitions.join(', ')}) { ${fields.join('\n')} }`;
    const key = `resolve:${JSON.stringify(batch)}`;
    const data = await queryAniList(key, query, variables, 30 * 60 * 1000);
    results.push(...batch.map((record, index) => {
      const candidates = [
        ...(data[`titleMatch${index}`]?.media || []),
        ...(data[`nativeMatch${index}`]?.media || []),
      ];
      const uniqueCandidates = [...new Map(candidates.map(media => [media.id, media])).values()];
      return { id: record.id, candidates: uniqueCandidates };
    }));
  }

  return results;
}

export async function getAnimeById(id) {
  const query = `query ($id: Int) { Media(id: $id, type: ANIME) { ${MEDIA_FIELDS} } }`;
  const result = await queryAniList(`anime:${id}`, query, { id }, 60 * 60 * 1000);
  return result.Media;
}

export async function getRecommendations(id, options) {
  const query = `
    query ($id: Int, $page: Int, $perPage: Int) {
      Media(id: $id, type: ANIME) {
        recommendations(page: $page, perPage: $perPage, sort: RATING_DESC) {
          pageInfo { currentPage hasNextPage total }
          nodes { rating mediaRecommendation { ${MEDIA_FIELDS} } }
        }
      }
    }
  `;
  const result = await queryAniList(
    `recommendations:${id}:${options.page}:${options.perPage}`,
    query,
    { id, ...options },
    60 * 60 * 1000,
  );
  return result.Media?.recommendations;
}

export async function getCharacters(id, options) {
  const query = `
    query ($id: Int, $page: Int, $perPage: Int) {
      Media(id: $id, type: ANIME) {
        characters(page: $page, perPage: $perPage, sort: [ROLE, RELEVANCE]) {
          pageInfo { currentPage hasNextPage total }
          edges {
            role
            node { id name { full native } image { large } }
            voiceActors(language: JAPANESE) { id name { full native } image { large } }
          }
        }
      }
    }
  `;
  const result = await queryAniList(
    `characters:${id}:${options.page}:${options.perPage}`,
    query,
    { id, ...options },
    60 * 60 * 1000,
  );
  return result.Media?.characters;
}

export async function getStudios(id) {
  const query = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        studios { edges { isMain node { id name isAnimationStudio siteUrl } } }
      }
    }
  `;
  const result = await queryAniList(`studios:${id}`, query, { id }, 60 * 60 * 1000);
  return result.Media?.studios;
}

export async function getAiringSchedule(options) {
  const query = `
    query ($page: Int, $perPage: Int, $from: Int, $to: Int) {
      Page(page: $page, perPage: $perPage) {
        pageInfo { currentPage hasNextPage total }
        airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
          id airingAt timeUntilAiring episode
          media { ${MEDIA_FIELDS} }
        }
      }
    }
  `;
  return queryAniList(
    `schedule:${JSON.stringify(options)}`,
    query,
    options,
    60 * 1000,
  );
}
