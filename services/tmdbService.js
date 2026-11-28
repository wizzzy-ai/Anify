import mongoose from 'mongoose';
import TMDBCache from '../models/TMDBCache.js';

const TMDB_ENDPOINT = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_ENDPOINT = 'https://image.tmdb.org/t/p';
const DEFAULT_CACHE_MS = 6 * 60 * 60 * 1000;
const SEARCH_CACHE_MS = 2 * 60 * 60 * 1000;
const MAX_STALE_CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const REQUEST_INTERVAL_MS = 120;
const ANIMATION_GENRE_ID = 16;
const IMAGE_SIZES = new Set(['w92', 'w154', 'w185', 'w342', 'w500', 'w780', 'w1280', 'original']);
const memoryCache = new Map();
const pendingRequests = new Map();
let requestQueue = Promise.resolve();
let nextRequestAt = 0;

export class TMDBError extends Error {
  constructor(message, statusCode = 502, options = {}) {
    super(message);
    this.name = 'TMDBError';
    this.statusCode = statusCode;
    this.retryAfter = options.retryAfter || null;
    this.code = options.code || null;
  }
}

function getConfiguration() {
  const accessToken = String(process.env.TMDB_ACCESS_TOKEN || '').trim();
  const apiKey = String(process.env.TMDB_API_KEY || '').trim();
  return { accessToken, apiKey };
}

export function getTmdbConfigurationStatus() {
  const { accessToken, apiKey } = getConfiguration();
  return {
    configured: Boolean(accessToken || apiKey),
    authentication: accessToken ? 'bearer' : apiKey ? 'api-key' : 'none',
  };
}

function requireConfiguration() {
  const configuration = getConfiguration();
  if (!configuration.accessToken && !configuration.apiKey) {
    throw new TMDBError('TMDB is not configured on the server.', 503, { code: 'TMDB_NOT_CONFIGURED' });
  }
  return configuration;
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
  const timestamp = new Date(cachedAt).getTime();
  memoryCache.set(key, {
    data,
    cachedAt: timestamp,
    expiresAt: timestamp + MAX_STALE_CACHE_MS,
  });
}

async function findDatabaseEntry(key) {
  if (mongoose.connection.readyState !== 1) return null;
  try {
    const entry = await TMDBCache.findOne({ key }).lean();
    if (!entry || new Date(entry.expiresAt).getTime() <= Date.now()) return null;
    setMemoryEntry(key, entry.data, entry.cachedAt);
    return memoryCache.get(key);
  } catch (error) {
    console.warn('[TMDB Cache] MongoDB read failed:', error.message);
    return null;
  }
}

async function persistDatabaseEntry(key, data, cachedAt) {
  if (mongoose.connection.readyState !== 1) return;
  try {
    await TMDBCache.updateOne(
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
    console.warn('[TMDB Cache] MongoDB write failed:', error.message);
  }
}

function parseRetryAfter(response) {
  const header = response.headers.get('retry-after');
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);

  const resetAt = Number(response.headers.get('x-ratelimit-reset'));
  if (Number.isFinite(resetAt) && resetAt > 0) {
    return Math.max(1, Math.ceil(resetAt - Date.now() / 1000));
  }
  return null;
}

function buildCacheKey(pathname, query) {
  const params = Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, String(value)])
    .sort(([left], [right]) => left.localeCompare(right));
  return `${pathname}:${JSON.stringify(params)}`;
}

async function fetchTmdbJson(pathname, query, configuration) {
  const waitForSlot = requestQueue.then(async () => {
    const delay = Math.max(0, nextRequestAt - Date.now());
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    nextRequestAt = Date.now() + REQUEST_INTERVAL_MS;
  });
  requestQueue = waitForSlot.catch(() => {});
  await waitForSlot;

  const url = new URL(`${TMDB_ENDPOINT}${pathname}`);
  Object.entries(query).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  const headers = { Accept: 'application/json' };
  if (configuration.accessToken) {
    headers.Authorization = `Bearer ${configuration.accessToken}`;
  } else {
    url.searchParams.set('api_key', configuration.apiKey);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const response = await fetch(url.toString(), { headers, signal: controller.signal });
    if (response.status === 429) {
      const retryAfter = parseRetryAfter(response) || 5;
      nextRequestAt = Math.max(nextRequestAt, Date.now() + retryAfter * 1000);
      throw new TMDBError('TMDB rate limit reached. Please try again shortly.', 429, { retryAfter });
    }
    if (response.status === 401 || response.status === 403) {
      throw new TMDBError('TMDB authentication failed. Check the server credentials.', 502, { code: 'TMDB_AUTH_FAILED' });
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new TMDBError(`TMDB returned HTTP ${response.status}.`, 502);
    }

    try {
      return await response.json();
    } catch {
      throw new TMDBError('TMDB returned an invalid response.', 502);
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      throw new TMDBError('TMDB request timed out. Please try again.', 504);
    }
    if (error instanceof TMDBError) throw error;
    throw new TMDBError('Could not connect to TMDB. Please try again.', 502);
  } finally {
    clearTimeout(timeout);
  }
}

async function requestTmdb(pathname, query = {}, ttlMs = DEFAULT_CACHE_MS) {
  const key = buildCacheKey(pathname, query);
  const existing = getMemoryEntry(key);
  const cached = existing || await findDatabaseEntry(key);
  if (cached && Date.now() - cached.cachedAt < ttlMs) return cached.data.value;
  if (pendingRequests.has(key)) return pendingRequests.get(key);

  const request = (async () => {
    try {
      const value = await fetchTmdbJson(pathname, query, requireConfiguration());
      const cachedAt = new Date();
      const data = { value };
      setMemoryEntry(key, data, cachedAt);
      await persistDatabaseEntry(key, data, cachedAt);
      return value;
    } catch (error) {
      if (cached && (error.statusCode === 429 || error.statusCode >= 500)) {
        console.warn('[TMDB] Serving stale cached data after upstream failure:', error.message);
        return cached.data.value;
      }
      throw error;
    } finally {
      pendingRequests.delete(key);
    }
  })();

  pendingRequests.set(key, request);
  return request;
}

export function getTmdbImagePath(imagePath) {
  const value = String(imagePath || '').trim();
  if (!/^\/[A-Za-z0-9._~-]+$/.test(value) || value.includes('..')) return '';
  return value;
}

export function getTmdbImageUrl(imagePath, size = 'w500') {
  const path = getTmdbImagePath(imagePath);
  if (!path || !IMAGE_SIZES.has(size)) return '';
  return `${TMDB_IMAGE_ENDPOINT}/${size}${path}`;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function safeDate(value) {
  const date = text(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '';
}

function getYear(value) {
  const match = safeDate(value).match(/^(\d{4})/);
  return match ? Number(match[1]) : null;
}

function getGenreIds(item) {
  if (Array.isArray(item?.genre_ids)) return item.genre_ids.map(Number).filter(Number.isInteger);
  if (Array.isArray(item?.genres)) return item.genres.map(genre => Number(genre?.id)).filter(Number.isInteger);
  return [];
}

function isVerifiedAnime(item) {
  if (!item || typeof item !== 'object') return false;
  const hasAnimationGenre = getGenreIds(item).includes(ANIMATION_GENRE_ID);
  const originalLanguage = text(item.original_language).toLowerCase();
  const originCountries = Array.isArray(item.origin_country) ? item.origin_country : [];
  const hasJapaneseOrigin = originalLanguage === 'ja' || originCountries.includes('JP');
  return hasAnimationGenre && hasJapaneseOrigin;
}

function getPrimaryTitle(item, mediaType) {
  return text(mediaType === 'movie' ? item?.title : item?.name);
}

function getOriginalTitle(item, mediaType) {
  return text(mediaType === 'movie' ? item?.original_title : item?.original_name);
}

function getReleaseDate(item, mediaType) {
  return safeDate(mediaType === 'movie' ? item?.release_date : item?.first_air_date);
}

function normalizeSearchResult(item, mediaType) {
  const id = Number(item?.id);
  if (!isVerifiedAnime(item) || !Number.isSafeInteger(id) || id < 1) return null;
  const posterPath = getTmdbImagePath(item.poster_path);
  const backdropPath = getTmdbImagePath(item.backdrop_path);
  return {
    id,
    mediaType,
    title: getPrimaryTitle(item, mediaType),
    originalTitle: getOriginalTitle(item, mediaType),
    overview: text(item.overview),
    posterPath,
    backdropPath,
    posterUrl: getTmdbImageUrl(posterPath, 'w500'),
    backdropUrl: getTmdbImageUrl(backdropPath, 'w1280'),
    genreIds: getGenreIds(item),
    originalLanguage: text(item.original_language),
    originCountry: Array.isArray(item.origin_country) ? item.origin_country : [],
    releaseDate: getReleaseDate(item, mediaType),
    year: getYear(getReleaseDate(item, mediaType)),
    rating: finiteNumber(item.vote_average),
    popularity: finiteNumber(item.popularity),
    verifiedAnime: true,
  };
}

function normalizeDetails(item, mediaType) {
  const normalized = normalizeSearchResult(item, mediaType);
  if (!normalized) return null;
  const episodeRuntimes = Array.isArray(item.episode_run_time)
    ? item.episode_run_time.map(Number).filter(runtime => Number.isFinite(runtime) && runtime > 0)
    : [];
  const averageEpisodeRuntime = episodeRuntimes.length
    ? Math.round(episodeRuntimes.reduce((sum, runtime) => sum + runtime, 0) / episodeRuntimes.length)
    : null;
  const seasons = Array.isArray(item.seasons)
    ? item.seasons.map(season => ({
        seasonNumber: Number(season.season_number),
        name: text(season.name),
        overview: text(season.overview),
        episodeCount: finiteNumber(season.episode_count),
        airDate: safeDate(season.air_date),
        posterPath: getTmdbImagePath(season.poster_path),
        posterUrl: getTmdbImageUrl(season.poster_path, 'w342'),
      })).filter(season => Number.isSafeInteger(season.seasonNumber) && season.seasonNumber >= 0)
    : [];

  return {
    ...normalized,
    genres: Array.isArray(item.genres) ? item.genres.map(genre => text(genre?.name)).filter(Boolean) : [],
    ratingCount: finiteNumber(item.vote_count),
    status: text(item.status),
    lastAirDate: safeDate(mediaType === 'tv' ? item.last_air_date : ''),
    numberOfSeasons: finiteNumber(item.number_of_seasons),
    numberOfEpisodes: finiteNumber(item.number_of_episodes),
    runtime: mediaType === 'movie' ? finiteNumber(item.runtime) : averageEpisodeRuntime,
    episodeRuntimes,
    seasons,
  };
}

async function searchMedia(mediaType, options) {
  const result = await requestTmdb(`/search/${mediaType}`, {
    query: options.query,
    page: options.page || 1,
    include_adult: 'false',
    language: 'en-US',
  }, SEARCH_CACHE_MS);
  const items = Array.isArray(result?.results) ? result.results : [];
  return {
    page: finiteNumber(result?.page) || options.page || 1,
    totalPages: finiteNumber(result?.total_pages) || 0,
    totalResults: finiteNumber(result?.total_results) || 0,
    results: items.map(item => normalizeSearchResult(item, mediaType)).filter(Boolean),
  };
}

export async function searchAnime(options = {}) {
  const query = text(options.query);
  const page = options.page || 1;
  const includeMovies = options.includeMovies === true;
  const searches = [searchMedia('tv', { query, page })];
  if (includeMovies) searches.push(searchMedia('movie', { query, page }));
  const settled = await Promise.allSettled(searches);
  const successful = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
  if (!successful.length) throw settled[0].reason;

  const results = [...new Map(successful.flatMap(result => result.results)
    .map(item => [`${item.mediaType}:${item.id}`, item])).values()];
  return {
    page,
    totalPages: Math.max(0, ...successful.map(result => result.totalPages)),
    totalResults: successful.reduce((sum, result) => sum + result.totalResults, 0),
    results,
  };
}

async function discoverMedia(mediaType, options) {
  const requestedSort = options.sortBy || 'popularity.desc';
  const sortBy = mediaType === 'movie' && requestedSort === 'first_air_date.desc'
    ? 'primary_release_date.desc'
    : mediaType === 'tv' && requestedSort === 'primary_release_date.desc'
      ? 'first_air_date.desc'
      : requestedSort;
  const query = {
    page: options.page || 1,
    include_adult: 'false',
    with_genres: String(ANIMATION_GENRE_ID),
    with_original_language: 'ja',
    sort_by: sortBy,
    language: 'en-US',
  };
  if (options.year) {
    query[mediaType === 'tv' ? 'first_air_date_year' : 'primary_release_year'] = options.year;
  }
  const result = await requestTmdb(`/discover/${mediaType}`, query, DEFAULT_CACHE_MS);
  const items = Array.isArray(result?.results) ? result.results : [];
  return {
    page: finiteNumber(result?.page) || options.page || 1,
    totalPages: finiteNumber(result?.total_pages) || 0,
    totalResults: finiteNumber(result?.total_results) || 0,
    results: items.map(item => normalizeSearchResult(item, mediaType)).filter(Boolean),
  };
}

export async function discoverAnime(options = {}) {
  const searches = [discoverMedia('tv', options)];
  if (options.includeMovies !== false) searches.push(discoverMedia('movie', options));
  const settled = await Promise.allSettled(searches);
  const successful = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
  if (!successful.length) throw settled[0].reason;
  const results = [...new Map(successful.flatMap(result => result.results)
    .map(item => [`${item.mediaType}:${item.id}`, item])).values()];
  return {
    page: options.page || 1,
    totalPages: Math.max(0, ...successful.map(result => result.totalPages)),
    totalResults: successful.reduce((sum, result) => sum + result.totalResults, 0),
    results,
  };
}

export async function getTVDetails(id) {
  const result = await requestTmdb(`/tv/${id}`, { language: 'en-US' }, DEFAULT_CACHE_MS);
  return normalizeDetails(result, 'tv');
}

export async function getMovieDetails(id) {
  const result = await requestTmdb(`/movie/${id}`, { language: 'en-US' }, DEFAULT_CACHE_MS);
  return normalizeDetails(result, 'movie');
}

export async function getSeasonDetails(seriesId, seasonNumber) {
  const series = await getTVDetails(seriesId);
  if (!series) return null;
  const result = await requestTmdb(`/tv/${seriesId}/season/${seasonNumber}`, { language: 'en-US' });
  if (!result) return null;
  const episodes = Array.isArray(result.episodes)
    ? result.episodes.map(episode => ({
        episodeNumber: Number(episode.episode_number),
        title: text(episode.name),
        overview: text(episode.overview),
        airDate: safeDate(episode.air_date),
        runtime: finiteNumber(episode.runtime),
        stillPath: getTmdbImagePath(episode.still_path),
        stillUrl: getTmdbImageUrl(episode.still_path, 'w500'),
        rating: finiteNumber(episode.vote_average),
      })).filter(episode => Number.isSafeInteger(episode.episodeNumber) && episode.episodeNumber > 0)
    : [];
  return {
    seriesId: Number(seriesId),
    seriesTitle: series.title,
    seasonNumber: Number(result.season_number ?? seasonNumber),
    name: text(result.name),
    overview: text(result.overview),
    airDate: safeDate(result.air_date),
    posterPath: getTmdbImagePath(result.poster_path),
    posterUrl: getTmdbImageUrl(result.poster_path, 'w500'),
    episodes,
    verifiedAnime: true,
  };
}

export async function getEpisodeDetails(seriesId, seasonNumber, episodeNumber) {
  const series = await getTVDetails(seriesId);
  if (!series) return null;
  const result = await requestTmdb(`/tv/${seriesId}/season/${seasonNumber}/episode/${episodeNumber}`, {
    language: 'en-US',
  });
  if (!result) return null;
  const stillPath = getTmdbImagePath(result.still_path);
  return {
    seriesId: Number(seriesId),
    seriesTitle: series.title,
    seasonNumber,
    episodeNumber: Number(result.episode_number ?? episodeNumber),
    title: text(result.name),
    overview: text(result.overview),
    airDate: safeDate(result.air_date),
    runtime: finiteNumber(result.runtime),
    stillPath,
    stillUrl: getTmdbImageUrl(stillPath, 'w500'),
    rating: finiteNumber(result.vote_average),
    verifiedAnime: true,
  };
}

export async function getArtwork(mediaType, id) {
  const details = mediaType === 'movie' ? await getMovieDetails(id) : await getTVDetails(id);
  if (!details) return null;
  const result = await requestTmdb(`/${mediaType}/${id}/images`, { include_image_language: 'en,null' });
  const formatArtwork = (items, size) => (Array.isArray(items) ? items : [])
    .map(item => ({
      path: getTmdbImagePath(item.file_path),
      url: getTmdbImageUrl(item.file_path, size),
      width: finiteNumber(item.width),
      height: finiteNumber(item.height),
      voteAverage: finiteNumber(item.vote_average),
    }))
    .filter(item => item.path && item.url)
    .sort((left, right) => (right.voteAverage || 0) - (left.voteAverage || 0))
    .slice(0, 30);
  return {
    id: Number(id),
    mediaType,
    title: details.title,
    posters: formatArtwork(result?.posters, 'w500'),
    backdrops: formatArtwork(result?.backdrops, 'w1280'),
    verifiedAnime: true,
  };
}

function normalizeTitle(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function titleMatchScore(expectedTitles, candidate) {
  const candidateTitles = [candidate.title, candidate.originalTitle].map(normalizeTitle).filter(Boolean);
  const titles = [...new Set(expectedTitles.map(normalizeTitle).filter(title => title.length >= 2))];
  let score = 0;
  for (const expected of titles) {
    for (const actual of candidateTitles) {
      if (expected === actual) score = Math.max(score, 100);
      else if (Math.min(expected.length, actual.length) >= 6 &&
        (expected.includes(actual) || actual.includes(expected))) score = Math.max(score, 82);
      else {
        const expectedTokens = new Set(expected.split(' '));
        const actualTokens = new Set(actual.split(' '));
        const union = new Set([...expectedTokens, ...actualTokens]);
        const overlap = [...expectedTokens].filter(token => actualTokens.has(token)).length;
        const similarity = union.size ? overlap / union.size : 0;
        if (similarity >= 0.8) score = Math.max(score, 70);
      }
    }
  }
  return score;
}

function scoreCandidate(record, candidate) {
  const expectedMediaType = record.mediaType === 'movie' ? 'movie' : 'tv';
  if (candidate.mediaType !== expectedMediaType) return -Infinity;
  let score = titleMatchScore(record.titles, candidate);
  if (!score) return -Infinity;
  score += 5;

  if (Number.isInteger(record.year) && Number.isInteger(candidate.year)) {
    const difference = Math.abs(record.year - candidate.year);
    if (difference > 1) return -Infinity;
    score += difference === 0 ? 12 : 6;
  }
  return score;
}

async function matchRecord(record) {
  const searches = [];
  const seen = new Set();
  for (const title of record.titles.slice(0, 4)) {
    const key = normalizeTitle(title);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    searches.push(searchMedia(record.mediaType, { query: title, page: 1 }));
  }

  const settled = await Promise.allSettled(searches);
  const successful = settled.filter(result => result.status === 'fulfilled');
  if (!successful.length && settled.length) throw settled[0].reason;
  const candidates = [...new Map(successful
    .flatMap(result => result.value.results)
    .map(candidate => [`${candidate.mediaType}:${candidate.id}`, candidate])).values()]
    .map(candidate => ({ candidate, score: scoreCandidate(record, candidate) }))
    .filter(result => result.score >= 75)
    .sort((left, right) => right.score - left.score || (right.candidate.popularity || 0) - (left.candidate.popularity || 0));

  for (const match of candidates.slice(0, 4)) {
    const details = match.candidate.mediaType === 'movie'
      ? await getMovieDetails(match.candidate.id)
      : await getTVDetails(match.candidate.id);
    if (details) {
      return { id: String(record.id), matched: true, matchScore: match.score, anime: details };
    }
  }
  return { id: String(record.id), matched: false, anime: null };
}

export async function resolveTmdbMatches(records) {
  const normalizedRecords = records.map(record => ({
    id: String(record.id),
    mediaType: record.mediaType === 'movie' || record.type === 'animated-movie' ? 'movie' : 'tv',
    year: Number.isInteger(Number(record.year)) && Number(record.year) >= 1900 ? Number(record.year) : null,
    titles: [record.titleJp, record.title, ...(Array.isArray(record.aliases) ? record.aliases : [])]
      .map(text)
      .filter(Boolean),
  }));

  const results = [];
  for (const record of normalizedRecords) {
    results.push(await matchRecord(record));
  }
  return results;
}
