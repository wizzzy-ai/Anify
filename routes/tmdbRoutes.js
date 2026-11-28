import { Router } from 'express';
import mongoose from 'mongoose';
import Anime from '../models/Anime.js';
import {
  TMDBError,
  discoverAnime,
  getArtwork,
  getEpisodeDetails,
  getMovieDetails,
  getSeasonDetails,
  getTVDetails,
  getTmdbConfigurationStatus,
  resolveTmdbMatches,
  searchAnime,
} from '../services/tmdbService.js';

const router = Router();
const currentYear = new Date().getFullYear();
const discoverSorts = new Set(['popularity.desc', 'vote_average.desc', 'first_air_date.desc', 'primary_release_date.desc']);

function positiveInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maximum ? number : null;
}

function requireId(req, res, next) {
  const id = positiveInteger(req.params.id, null, Number.MAX_SAFE_INTEGER);
  if (id === null) {
    return res.status(400).json({ ok: false, error: 'TMDB ID must be a positive integer.' });
  }
  req.tmdbId = id;
  next();
}

function seasonNumber(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && number <= 200 ? number : null;
}

function pagination(req, res) {
  const page = positiveInteger(req.query.page, 1, 500);
  if (page === null) {
    res.status(400).json({ ok: false, error: 'Page must be between 1 and 500.' });
    return null;
  }
  return { page };
}

function booleanQuery(value, fallback) {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function asyncRoute(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res);
    } catch (error) {
      next(error);
    }
  };
}

function buildAnimeLookup(id) {
  if (/^\d+$/.test(id) && Number.isSafeInteger(Number(id))) return { clientId: Number(id) };
  if (mongoose.Types.ObjectId.isValid(id)) return { _id: id };
  return null;
}

function buildTmdbMetadata(anime, matchScore) {
  const now = new Date();
  return {
    'tmdb.id': anime.id,
    'tmdb.mediaType': anime.mediaType,
    'tmdb.verified': true,
    'tmdb.matchScore': matchScore,
    'tmdb.title': anime.title,
    'tmdb.originalTitle': anime.originalTitle,
    'tmdb.posterPath': anime.posterPath,
    'tmdb.posterUrl': anime.posterUrl,
    'tmdb.backdropPath': anime.backdropPath,
    'tmdb.backdropUrl': anime.backdropUrl,
    'tmdb.overview': anime.overview,
    'tmdb.genres': anime.genres || [],
    'tmdb.rating': anime.rating,
    'tmdb.releaseDate': anime.releaseDate,
    'tmdb.runtime': anime.runtime,
    'tmdb.numberOfSeasons': anime.numberOfSeasons,
    'tmdb.numberOfEpisodes': anime.numberOfEpisodes,
    'tmdb.matchedAt': now,
    'tmdb.lastSyncedAt': now,
  };
}

async function persistVerifiedMatches(results) {
  if (mongoose.connection.readyState !== 1) return;
  for (const result of results) {
    if (!result.matched || !result.anime) continue;
    const lookup = buildAnimeLookup(result.id);
    if (!lookup) continue;
    try {
      await Anime.updateOne(
        {
          ...lookup,
          type: { $ne: 'live-movie' },
          $or: [
            { 'tmdb.id': { $exists: false } },
            { 'tmdb.id': null },
            { 'tmdb.id': result.anime.id },
          ],
        },
        { $set: buildTmdbMetadata(result.anime, result.matchScore) },
        { runValidators: true },
      );
    } catch (error) {
      console.warn('[TMDB] Could not save verified metadata:', error.message);
    }
  }
}

function sendMetadata(res, result) {
  res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600');
  if (!result) {
    return res.status(404).json({ ok: false, error: 'No verified TMDB anime record was found.' });
  }
  res.json({ ok: true, ...result });
}

router.get('/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, tmdb: getTmdbConfigurationStatus() });
});

router.get('/search', asyncRoute(async (req, res) => {
  const page = pagination(req, res);
  if (!page) return;
  const query = String(req.query.q || '').trim();
  if (query.length < 2 || query.length > 100) {
    return res.status(400).json({ ok: false, error: 'Search query must be between 2 and 100 characters.' });
  }
  const includeMovies = booleanQuery(req.query.include_movies, false);
  if (includeMovies === null) {
    return res.status(400).json({ ok: false, error: 'include_movies must be true or false.' });
  }
  sendMetadata(res, await searchAnime({ query, page: page.page, includeMovies }));
}));

router.get('/discover', asyncRoute(async (req, res) => {
  const page = pagination(req, res);
  if (!page) return;
  const includeMovies = booleanQuery(req.query.include_movies, true);
  if (includeMovies === null) {
    return res.status(400).json({ ok: false, error: 'include_movies must be true or false.' });
  }
  const sortBy = String(req.query.sort || 'popularity.desc');
  if (!discoverSorts.has(sortBy)) {
    return res.status(400).json({ ok: false, error: 'Unsupported TMDB discovery sort.' });
  }
  const yearInput = String(req.query.year || '').trim();
  const year = yearInput ? Number(yearInput) : null;
  if (yearInput && (!Number.isInteger(year) || year < 1900 || year > currentYear + 5)) {
    return res.status(400).json({ ok: false, error: 'Year is outside the supported range.' });
  }
  sendMetadata(res, await discoverAnime({
    page: page.page,
    includeMovies,
    sortBy,
    ...(year ? { year } : {}),
  }));
}));

router.get('/tv/:id', requireId, asyncRoute(async (req, res) => {
  sendMetadata(res, await getTVDetails(req.tmdbId));
}));

router.get('/movie/:id', requireId, asyncRoute(async (req, res) => {
  sendMetadata(res, await getMovieDetails(req.tmdbId));
}));

router.get('/tv/:id/season/:seasonNumber', requireId, asyncRoute(async (req, res) => {
  const season = seasonNumber(req.params.seasonNumber);
  if (season === null) {
    return res.status(400).json({ ok: false, error: 'Season number must be between 0 and 200.' });
  }
  sendMetadata(res, await getSeasonDetails(req.tmdbId, season));
}));

router.get('/tv/:id/season/:seasonNumber/episode/:episodeNumber', requireId, asyncRoute(async (req, res) => {
  const season = seasonNumber(req.params.seasonNumber);
  const episodeNumber = positiveInteger(req.params.episodeNumber, null, 5000);
  if (season === null || episodeNumber === null) {
    return res.status(400).json({ ok: false, error: 'Season must be 0-200 and episode must be 1-5000.' });
  }
  sendMetadata(res, await getEpisodeDetails(req.tmdbId, season, episodeNumber));
}));

router.get('/artwork/:mediaType/:id', (req, res, next) => {
  if (!['tv', 'movie'].includes(req.params.mediaType)) {
    return res.status(400).json({ ok: false, error: 'Media type must be tv or movie.' });
  }
  req.tmdbMediaType = req.params.mediaType;
  next();
}, requireId, asyncRoute(async (req, res) => {
  sendMetadata(res, await getArtwork(req.tmdbMediaType, req.tmdbId));
}));

router.post('/resolve', asyncRoute(async (req, res) => {
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length < 1 || records.length > 8) {
    return res.status(400).json({ ok: false, error: 'Provide between 1 and 8 anime records to resolve.' });
  }

  const validRecords = records.map(record => {
    const id = String(record?.id || '').trim();
    const title = String(record?.title || '').trim();
    const titleJp = String(record?.titleJp || '').trim();
    const mediaType = record?.mediaType === 'movie' || record?.type === 'animated-movie' ? 'movie' : 'tv';
    const year = record?.year === undefined || record?.year === '' ? null : Number(record.year);
    const aliases = record?.aliases === undefined ? [] : record.aliases;
    if (!/^(?:\d{1,20}|[a-f\d]{24})$/i.test(id) || title.length < 2 || title.length > 100 || titleJp.length > 100) {
      throw new TMDBError('Each record needs a valid Anify id and a title up to 100 characters.', 400);
    }
    if (year !== null && (!Number.isInteger(year) || year < 1900 || year > currentYear + 5)) {
      throw new TMDBError('Each record year must be between 1900 and the near future.', 400);
    }
    if (!Array.isArray(aliases) || aliases.length > 6 || aliases.some(alias => typeof alias !== 'string' || alias.trim().length > 100)) {
      throw new TMDBError('Aliases must contain at most 6 titles of up to 100 characters.', 400);
    }
    return { id, title, titleJp, mediaType, ...(year ? { year } : {}), aliases: aliases.map(alias => alias.trim()).filter(Boolean) };
  });

  res.set('Cache-Control', 'no-store');
  const results = await resolveTmdbMatches(validRecords);
  await persistVerifiedMatches(results);
  res.json({ ok: true, results });
}));

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof TMDBError ? error.statusCode : 500;
  if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
  console.error('[TMDB API]', error.message);
  res.status(status).json({
    ok: false,
    error: error.message || 'TMDB request failed.',
    ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
    ...(error.code ? { code: error.code } : {}),
  });
});

export default router;
