(function initializeTmdbService() {
    async function request(path, options = {}) {
        const response = await fetch(`/api/tmdb${path}`, options);
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) {
            const error = new Error(payload.error || `TMDB request failed (${response.status}).`);
            error.status = response.status;
            error.code = payload.code || null;
            throw error;
        }
        return payload;
    }

    window.tmdbService = {
        status: () => request('/status'),
        search: (query, params = '') => request(`/search?q=${encodeURIComponent(query)}${params}`),
        discover: (params = '') => request(`/discover${params}`),
        resolve: records => request('/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ records }),
        }),
        tv: id => request(`/tv/${encodeURIComponent(id)}`),
        movie: id => request(`/movie/${encodeURIComponent(id)}`),
        season: (seriesId, seasonNumber) => request(`/tv/${encodeURIComponent(seriesId)}/season/${encodeURIComponent(seasonNumber)}`),
        episode: (seriesId, seasonNumber, episodeNumber) => request(`/tv/${encodeURIComponent(seriesId)}/season/${encodeURIComponent(seasonNumber)}/episode/${encodeURIComponent(episodeNumber)}`),
        artwork: (mediaType, id) => request(`/artwork/${encodeURIComponent(mediaType)}/${encodeURIComponent(id)}`),
    };
}());
