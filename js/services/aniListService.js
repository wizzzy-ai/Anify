(function initializeAniListService() {
    async function request(path, options = {}) {
        const response = await fetch(`/api/anilist${path}`, options);
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) {
            throw new Error(payload.error || `AniList request failed (${response.status}).`);
        }
        return payload;
    }

    window.aniListService = {
        trending: (params = '') => request(`/trending${params}`),
        popular: (params = '') => request(`/popular${params}`),
        topRated: (params = '') => request(`/top-rated${params}`),
        airing: (params = '') => request(`/airing${params}`),
        upcoming: (params = '') => request(`/upcoming${params}`),
        seasonal: (params = '') => request(`/seasonal${params}`),
        genres: () => request('/genres'),
        tags: () => request('/tags'),
        tag: (id, params = '') => request(`/tags/${encodeURIComponent(id)}${params}`),
        browse: (params = '') => request(`/browse${params}`),
        search: query => request(`/search?q=${encodeURIComponent(query)}`),
        resolveTitles: records => request('/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ records }),
        }),
        anime: id => request(`/anime/${encodeURIComponent(id)}`),
        recommendations: id => request(`/recommendations/${encodeURIComponent(id)}`),
        characters: id => request(`/characters/${encodeURIComponent(id)}`),
        studios: id => request(`/studios/${encodeURIComponent(id)}`),
        schedule: (params = '') => request(`/schedule${params}`),
    };
}());
