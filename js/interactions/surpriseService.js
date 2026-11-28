(function (global) {
    'use strict';

    const MOOD_MAPPING = {
        'feelgood': ['Slice of Life', 'Comedy', 'Family'],
        'comedy': ['Comedy', 'Parody'],
        'emotional': ['Drama', 'Romance', 'Post-Apocalyptic'],
        'horror': ['Horror', 'Supernatural', 'Thriller'],
        'action': ['Action', 'Shounen', 'Martial Arts', 'Super Power'],
        'psychological': ['Psychological', 'Mystery', 'Detective'],
        'romance': ['Romance', 'Shoujo', 'Josei'],
        'fantasy': ['Fantasy', 'Adventure', 'Isekai', 'Magic']
    };

    let sessionExcludeIds = [];

    function getItemKey(anime) {
        if (anime?.id !== null && anime?.id !== undefined) return `local:${anime.id}`;
        if (anime?.aniListId !== null && anime?.aniListId !== undefined) return `anilist:${anime.aniListId}`;
        return `title:${anime?.title || ''}`;
    }

    function getGenres(anime) {
        return Array.isArray(anime?.genres) ? anime.genres : [];
    }

    const surpriseService = {
        getRecommendation(filters = {}, mode = 'random', sourcePool = null) {
            const source = Array.isArray(sourcePool) ? sourcePool : (global.animeData || []);
            let pool = [...source];

            // 1. Basic safety filtering
            pool = pool.filter(a => a && a.image && (a.desc || a.title));

            const ratingOf = (anime) => Number(anime.averageRating ?? anime.rating ?? 0);

            // 2. Mode-specific filtering
            if (mode === 'hidden-gem') {
                const hiddenGems = pool.filter(a => ratingOf(a) >= 7.5 && !a.trending);
                // Some catalog entries have not been marked trending yet. Keep
                // the button useful instead of returning an empty result.
                const nonTrending = pool.filter(a => !a.trending);
                pool = hiddenGems.length ? hiddenGems : (nonTrending.length ? nonTrending : pool);
            } else if (mode === 'editors-pick') {
                const featured = pool.filter(a => a.featured);
                // Fall back to the highest rated titles if no editor picks have
                // been selected in the catalog.
                pool = featured.length ? featured : [...pool].sort((a, b) => ratingOf(b) - ratingOf(a)).slice(0, Math.max(1, Math.ceil(pool.length / 3)));
            }

            // 3. User filters
            if (filters.mood && MOOD_MAPPING[filters.mood]) {
                const targetGenres = MOOD_MAPPING[filters.mood];
                pool = pool.filter(a => getGenres(a).some(g => targetGenres.includes(g)));
            }

            if (filters.type && filters.type !== 'any') {
                pool = pool.filter(a => {
                    const isMovie = (a.type === 'animated-movie' || a.type === 'live-movie');
                    return filters.type === 'movie' ? isMovie : !isMovie;
                });
            }

            if (filters.minRating && filters.minRating !== 'any') {
                pool = pool.filter(a => ratingOf(a) >= Number(filters.minRating));
            }

            if (filters.language && filters.language !== 'any') {
                pool = pool.filter(a => {
                    if (a.anifyAvailable === false || a.id === null || a.id === undefined) return false;
                    if (typeof global.isEpisodeAvailable === 'function') {
                        return global.isEpisodeAvailable(a, filters.language, 1);
                    }
                    return true;
                });
            }

            // 4. Session avoidance
            let sessionPool = pool.filter(a => !sessionExcludeIds.includes(getItemKey(a)));
            if (sessionPool.length > 0) pool = sessionPool;

            // 5. Unwatched bias
            const history = global.continueWatching || [];
            const finishedKeys = new Set(history.filter(h => h.progress > 95).map(h => `local:${h.id}`));

            let unwatchedPool = pool.filter(a => !finishedKeys.has(getItemKey(a)));
            if (unwatchedPool.length > 0) pool = unwatchedPool;

            // 6. Weighted selection based on history genres
            const favoriteGenres = this.getHistoryGenres(history);
            
            if (favoriteGenres.length > 0 && mode === 'random' && !filters.mood) {
                const biasedPool = [];
                pool.forEach(a => {
                    biasedPool.push(a);
                    if (getGenres(a).some(g => favoriteGenres.includes(g))) {
                        biasedPool.push(a);
                        biasedPool.push(a);
                    }
                });
                pool = biasedPool;
            }

            if (pool.length === 0) return null;

            const picked = pool[Math.floor(Math.random() * pool.length)];
            
            sessionExcludeIds.push(getItemKey(picked));
            if (sessionExcludeIds.length > 15) sessionExcludeIds.shift();

            return picked;
        },

        getHistoryGenres(history) {
            if (!history || history.length === 0) return [];
            const genreCounts = {};
            history.forEach(h => {
                const anime = global.animeData?.find(a => String(a.id) === String(h.id));
                if (anime && getGenres(anime).length) {
                    getGenres(anime).forEach(g => {
                        genreCounts[g] = (genreCounts[g] || 0) + 1;
                    });
                }
            });
            return Object.entries(genreCounts)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 3)
                .map(e => e[0]);
        },

        getCollectionLabel(anime) {
            const rating = Number(anime.averageRating ?? anime.rating ?? 0);
            if (rating >= 9.0) return '🎬 Award Winner';
            if (anime.featured) return '⭐ Editor\'s Pick';
            if (rating >= 8.5) return '👑 Fan Favorite';
            if (rating >= 8.0 && !anime.trending) return '🔥 Hidden Gem';
            if (anime.newEpisode) return '🌸 Seasonal Pick';
            return '✨ Underrated';
        },

        getMoodGenres(mood) {
            return [...(MOOD_MAPPING[mood] || [])];
        },

        clearSession() {
            sessionExcludeIds = [];
        }
    };

    global.surpriseService = surpriseService;
})(window);
