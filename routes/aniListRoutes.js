import { Router } from 'express';
import {
  AniListError,
  getAnimeById,
  getAnimeGenres,
  getAnimeGenreCounts,
  getAnimeTags,
  getAiringSchedule,
  getBrowsePage,
  getCharacters,
  getCurrentlyAiring,
  getPopular,
  getRecommendations,
  getSeasonal,
  getStudios,
  getStudioIdByName,
  getTopRated,
  getTrending,
  getUpcoming,
  resolveAnimeTitles,
  searchAnime,
} from '../services/aniListService.js';

const router = Router();
const seasons = new Set(['WINTER', 'SPRING', 'SUMMER', 'FALL']);
const currentYear = new Date().getFullYear();
const animeStatuses = new Set(['FINISHED', 'RELEASING', 'NOT_YET_RELEASED', 'CANCELLED', 'HIATUS']);
const browseSorts = {
  popular: ['POPULARITY_DESC'],
  trending: ['TRENDING_DESC'],
  rating: ['SCORE_DESC'],
  year: ['START_DATE_DESC'],
  title: ['TITLE_ROMAJI'],
  episodes: ['EPISODES_DESC'],
  recent: ['ID_DESC'],
};

function positiveInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maximum ? number : null;
}

function pagination(query, res) {
  const page = positiveInteger(query.page, 1, 1000);
  const perPage = positiveInteger(query.perPage, 20, 50);
  if (page === null || perPage === null) {
    res.status(400).json({ ok: false, error: 'Page must be 1-1000 and perPage must be 1-50.' });
    return null;
  }
  return { page, perPage };
}

function sendPage(res, result) {
  res.json({ ok: true, ...result.Page });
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

function paginated(handler) {
  return asyncRoute(async (req, res) => {
    const options = pagination(req.query, res);
    if (!options) return;
    sendPage(res, await handler(options));
  });
}

function requireAniListId(req, res, next) {
  const rawId = req.params.id;
  const id = Number(rawId);
  if (!/^\d+$/.test(rawId) || !Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ ok: false, error: 'AniList ID must be a positive integer.' });
  }
  req.aniListId = id;
  next();
}

router.get('/trending', paginated(getTrending));
router.get('/popular', paginated(getPopular));
router.get('/top-rated', paginated(getTopRated));
router.get('/airing', paginated(getCurrentlyAiring));
router.get('/upcoming', paginated(getUpcoming));
router.get('/tags', asyncRoute(async (req, res) => {
  res.json({ ok: true, tags: await getAnimeTags() });
}));

router.get('/tags/:id', requireAniListId, asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;

  const sortName = String(req.query.sort || 'popular').toLowerCase();
  const type = String(req.query.type || 'all').toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(browseSorts, sortName)) {
    return res.status(400).json({ ok: false, error: 'Unsupported AniList catalogue sort.' });
  }
  if (!['all', 'movie', 'series'].includes(type)) {
    return res.status(400).json({ ok: false, error: 'Type must be all, series, or movie.' });
  }

  const tags = await getAnimeTags();
  const tag = tags.find(item => Number(item.id) === req.aniListId);
  if (!tag) {
    return res.status(404).json({ ok: false, error: 'Unknown AniList tag.' });
  }

  const format = type === 'movie' ? 'MOVIE' : undefined;
  const formatNot = type === 'series' ? 'MOVIE' : undefined;
  sendPage(res, await getBrowsePage({
    ...options,
    tag: tag.name,
    ...(format ? { format } : {}),
    ...(formatNot ? { formatNot } : {}),
    sort: browseSorts[sortName],
  }));
}));

router.get('/genres', asyncRoute(async (req, res) => {
  const genres = await getAnimeGenres();
  const counts = await getAnimeGenreCounts(genres);
  res.json({ ok: true, genres, counts });
}));

router.get('/browse', asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;

  const genreInput = String(req.query.genre || '').trim();
  const search = String(req.query.q || '').trim();
  const yearInput = String(req.query.year || '').trim();
  const studioInput = String(req.query.studio || '').trim();
  const sortName = String(req.query.sort || 'popular').toLowerCase();
  const type = String(req.query.type || 'all').toLowerCase();
  const status = String(req.query.status || '').toUpperCase();
  const format = type === 'movie' ? 'MOVIE' : undefined;
  const formatNot = type === 'series' ? 'MOVIE' : undefined;

  if (!['all', 'movie', 'series'].includes(type)) {
    return res.status(400).json({ ok: false, error: 'Type must be all, series, or movie.' });
  }
  if (!Object.prototype.hasOwnProperty.call(browseSorts, sortName)) {
    return res.status(400).json({ ok: false, error: 'Unsupported AniList catalogue sort.' });
  }
  if (search && (search.length < 2 || search.length > 100)) {
    return res.status(400).json({ ok: false, error: 'Search query must be between 2 and 100 characters.' });
  }
  if (status && !animeStatuses.has(status)) {
    return res.status(400).json({ ok: false, error: 'Unsupported anime status.' });
  }
  const year = yearInput ? Number(yearInput) : null;
  if (yearInput && (!Number.isInteger(year) || year < 1900 || year > currentYear + 5)) {
    return res.status(400).json({ ok: false, error: 'Year is outside the supported range.' });
  }
  const ratingInput = String(req.query.rating || '').trim();
  const rating = ratingInput ? Number(ratingInput) : null;
  if (ratingInput && (!Number.isFinite(rating) || rating <= 0 || rating > 10)) {
    return res.status(400).json({ ok: false, error: 'Rating must be greater than 0 and no more than 10.' });
  }
  if (studioInput.length > 100) {
    return res.status(400).json({ ok: false, error: 'Studio name is too long.' });
  }

  let genre;
  if (genreInput) {
    if (genreInput.length > 40) {
      return res.status(400).json({ ok: false, error: 'Genre name is too long.' });
    }
    const genres = await getAnimeGenres();
    genre = genres.find(item => item.toLowerCase() === genreInput.toLowerCase());
    if (!genre) return res.status(400).json({ ok: false, error: 'Unknown AniList genre.' });
  }

  if (studioInput) {
    const studioId = await getStudioIdByName(studioInput);
    if (!studioId) return res.status(400).json({ ok: false, error: 'Unknown AniList studio.' });
  }

  sendPage(res, await getBrowsePage({
    ...options,
    ...(genre ? { genre } : {}),
    ...(search ? { search } : {}),
    ...(status ? { status } : {}),
    ...(year ? { startDateLike: `${year}%` } : {}),
    ...(rating ? { scoreGreater: Math.round(rating * 10) } : {}),
    ...(format ? { format } : {}),
    ...(formatNot ? { formatNot } : {}),
    sort: browseSorts[sortName],
  }));
}));

router.get('/seasonal', asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;
  const season = String(req.query.season || '').toUpperCase();
  const seasonYear = Number(req.query.year || currentYear);
  if (season && !seasons.has(season)) {
    return res.status(400).json({ ok: false, error: 'Season must be WINTER, SPRING, SUMMER, or FALL.' });
  }
  if (!Number.isInteger(seasonYear) || seasonYear < 1940 || seasonYear > currentYear + 5) {
    return res.status(400).json({ ok: false, error: 'Season year is outside the supported range.' });
  }

  const month = new Date().getMonth();
  const currentSeason = month < 2 || month === 11 ? 'WINTER'
    : month < 5 ? 'SPRING'
      : month < 8 ? 'SUMMER' : 'FALL';
  sendPage(res, await getSeasonal({
    ...options,
    season: season || currentSeason,
    seasonYear,
  }));
}));

router.get('/search', asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;
  const search = String(req.query.q || '').trim();
  if (search.length < 2 || search.length > 100) {
    return res.status(400).json({ ok: false, error: 'Search query must be between 2 and 100 characters.' });
  }
  sendPage(res, await searchAnime({ ...options, search }));
}));

router.post('/resolve', asyncRoute(async (req, res) => {
  const records = req.body?.records;
  if (!Array.isArray(records) || records.length < 1 || records.length > 8) {
    return res.status(400).json({ ok: false, error: 'Provide between 1 and 8 anime records to resolve.' });
  }

  const validRecords = [];
  for (const record of records) {
    const id = String(record?.id || '').trim();
    const title = String(record?.title || '').trim();
    const titleJp = String(record?.titleJp || '').trim();
    if (!/^\d{1,20}$/.test(id) || title.length < 2 || title.length > 100 || titleJp.length > 100) {
      return res.status(400).json({ ok: false, error: 'Each record needs a numeric id and a title up to 100 characters.' });
    }
    validRecords.push({ id, title, titleJp });
  }

  res.json({ ok: true, results: await resolveAnimeTitles(validRecords) });
}));

router.get('/anime/:id', requireAniListId, asyncRoute(async (req, res) => {
  const anime = await getAnimeById(req.aniListId);
  if (!anime) return res.status(404).json({ ok: false, error: 'AniList anime not found.' });
  res.json({ ok: true, anime });
}));

router.get('/recommendations/:id', requireAniListId, asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;
  const recommendations = await getRecommendations(req.aniListId, options);
  res.json({ ok: true, recommendations: recommendations?.nodes || [], pageInfo: recommendations?.pageInfo || null });
}));

router.get('/characters/:id', requireAniListId, asyncRoute(async (req, res) => {
  const options = pagination(req.query, res);
  if (!options) return;
  const characters = await getCharacters(req.aniListId, options);
  res.json({ ok: true, characters: characters?.edges || [], pageInfo: characters?.pageInfo || null });
}));

router.get('/studios/:id', requireAniListId, asyncRoute(async (req, res) => {
  const studios = await getStudios(req.aniListId);
  res.json({ ok: true, studios: studios?.edges || [] });
}));

router.get(['/schedule', '/airing-schedule'], asyncRoute(async (req, res) => {
  const now = Math.floor(Date.now() / 60000) * 60;
  const options = pagination(req.query, res);
  if (!options) return;
  const from = positiveInteger(req.query.from, now, Number.MAX_SAFE_INTEGER);
  const to = positiveInteger(req.query.to, (from || now) + 7 * 24 * 60 * 60, Number.MAX_SAFE_INTEGER);
  if (from === null || to === null) {
    return res.status(400).json({ ok: false, error: 'Schedule timestamps must be positive Unix seconds.' });
  }
  if (to <= from || to - from > 30 * 24 * 60 * 60) {
    return res.status(400).json({ ok: false, error: 'Schedule range must be positive and no longer than 30 days.' });
  }
  const result = await getAiringSchedule({ ...options, from, to });
  res.json({ ok: true, ...result.Page });
}));

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof AniListError ? error.statusCode : 500;
  if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
  console.error('[AniList API]', error.message);
  res.status(status).json({
    ok: false,
    error: error.message || 'AniList request failed.',
    ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}),
  });
});

export default router;
