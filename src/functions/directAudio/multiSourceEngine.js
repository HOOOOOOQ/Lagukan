const { RainlinkTrack, RainlinkSearchResultType } = require("rainlink");
const { isYoutubeBotFlagged, searchTracks } = require("./youtubeEngine.js");
const { searchSoundCloudTracks } = require("./soundcloudEngine.js");
const { searchAudiusTracks } = require("./openMusicProviders.js");
const Logger = require("../../utils/logger");

const DEFAULT_SOURCE_TIMEOUT_MS = 6000;
const SPOTIFY_TOKEN_CACHE = {
    accessToken: null,
    expiresAt: 0,
};

let customFetchImpl = null;

function getFetch() {
    return customFetchImpl || globalThis.fetch;
}

function normalizeForComparison(str) {
    return String(str || "")
        .toLowerCase()
        .replace(/ - topic$/i, "")
        .replace(/\((?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq)[^)]*\)/gi, " ")
        .replace(/\[(?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq)[^\]]*\]/gi, " ")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Scores a candidate track against target metadata (title, artist, duration, ISRC)
 * so catalog tracks (Spotify/Deezer) & fallback mirrors match accurately.
 */
function scoreReplacementCandidate(target, candidateTrack) {
    if (!candidateTrack || !candidateTrack.encoded) return -999;

    const targetTitle = normalizeForComparison(target?.title);
    const targetAuthor = normalizeForComparison(target?.author);
    const candTitle = normalizeForComparison(candidateTrack.title);
    const candAuthor = normalizeForComparison(candidateTrack.author);
    const rawCandTitleLower = String(candidateTrack.title || "").toLowerCase();
    const rawTargetTitleLower = String(target?.title || "").toLowerCase();

    let score = 0;

    if (target?.isrc && candidateTrack.isrc && String(target.isrc).toUpperCase() === String(candidateTrack.isrc).toUpperCase()) {
        score += 65;
    }

    if (targetTitle && candTitle) {
        if (candTitle === targetTitle) {
            score += 40;
        } else if (candTitle.includes(targetTitle) || targetTitle.includes(candTitle)) {
            score += 28;
        } else {
            const targetWords = targetTitle.split(" ").filter((w) => w.length > 1);
            if (targetWords.length) {
                const matched = targetWords.filter((w) => candTitle.includes(w)).length;
                score += Math.round((matched / targetWords.length) * 26);
            }
        }
    }

    const unwantedMarkers = ["karaoke", "nightcore", "8d", "slowed", "reverb", "instrumental", "cover", "1 hour", "full album"];
    for (const marker of unwantedMarkers) {
        if (rawCandTitleLower.includes(marker) && !rawTargetTitleLower.includes(marker)) {
            score -= 22;
        }
    }

    if (targetAuthor) {
        const primaryAuthors = String(target.author || "")
            .split(/,|&|\/|feat\.?|ft\.?/i)
            .map((a) => normalizeForComparison(a))
            .filter(Boolean);

        const authorMatched = primaryAuthors.some(
            (a) => a && (candAuthor.includes(a) || a.includes(candAuthor) || candTitle.includes(a)),
        );

        if (authorMatched) {
            score += 30;
        } else {
            score -= 10;
        }

        if (/ - topic$/i.test(String(candidateTrack.author || ""))) {
            score += 10;
        }
    }

    const targetDur = Number(target?.duration || 0);
    const candDur = Number(candidateTrack.duration || 0);
    if (targetDur > 0 && candDur > 0 && !candidateTrack.isStream) {
        const diffMs = Math.abs(targetDur - candDur);
        if (diffMs <= 2500) score += 25;
        else if (diffMs <= 6000) score += 18;
        else if (diffMs <= 15000) score += 8;
        else if (diffMs <= 35000) score -= 5;
        else if (diffMs <= 120000) score -= 25;
        else score -= 65;
    }

    if (candidateTrack.isStream) {
        score -= 40;
    }

    if (candidateTrack.pluginInfo?.scPolicy === "SNIP") {
        score -= 45;
    }

    return score;
}

function createCatalogMirrorTrack(meta, requester) {
    const originalSource = String(meta.originalSource || "deezer");
    const track = new RainlinkTrack(
        {
            encoded: "",
            info: {
                identifier: String(meta.identifier || meta.uri || meta.title || "unknown"),
                isSeekable: true,
                author: String(meta.author || "Unknown"),
                length: Math.max(0, Number(meta.duration || 0)),
                isStream: false,
                position: 0,
                title: String(meta.title || "Unknown"),
                uri: String(meta.uri || ""),
                artworkUrl: meta.artworkUrl || null,
                isrc: meta.isrc || null,
                sourceName: originalSource,
            },
            pluginInfo: {
                originalSource,
                originalUri: String(meta.uri || ""),
                albumName: meta.albumName || null,
                genre: meta.genre || null,
                isMetadataOnly: true,
                resolvedVia: null,
            },
        },
        requester,
        "direct/voice",
    );

    track.resolver = async function directCatalogMirrorResolver(player) {
        if (this.isPlayable && this.realUri) {
            return this;
        }

        const cleanAuthor = String(this.author || "")
            .replace(/ - Topic$/i, "")
            .trim();
        const cleanTitle = String(this.title || "").trim();
        const query = [cleanAuthor, cleanTitle].filter(Boolean).join(" - ") || cleanTitle;

        const searchFn =
            typeof player?.search === "function"
                ? (q, eng) => player.search(`directSearch=${eng}:${q}`, { requester: this.requester, engine: eng })
                : (q, eng) => {
                      if (eng === "soundcloud") return searchSoundCloudTracks(q, { limit: 6, requester: this.requester });
                      if (eng === "audius") return searchAudiusTracks(q, { limit: 6, requester: this.requester });
                      return searchTracks(q, { engine: eng, limit: 6, requester: this.requester });
                  };

        const engines = ["youtube", "soundcloud", "youtubeMusic", "audius"];
        const settled = await Promise.allSettled(engines.map((eng) => searchFn(query, eng)));

        let bestMatch = null;
        let bestScore = -999;
        let bestEngine = null;
        const ytBotFlagged = isYoutubeBotFlagged();

        settled.forEach((res, idx) => {
            if (res.status !== "fulfilled") return;
            const list = Array.isArray(res.value?.tracks) ? res.value.tracks.slice(0, 6) : [];
            for (const cand of list) {
                let score = scoreReplacementCandidate(
                    {
                        title: cleanTitle,
                        author: cleanAuthor,
                        duration: this.duration,
                        isrc: this.isrc,
                    },
                    cand,
                );
                const candSrc = String(cand.source || engines[idx] || "").toLowerCase();
                if (ytBotFlagged && candSrc !== "youtube" && candSrc !== "youtubemusic" && score >= 15) {
                    score += 24;
                }
                if (score > bestScore) {
                    bestScore = score;
                    bestMatch = cand;
                    bestEngine = cand.source || engines[idx];
                }
            }
        });

        if (!bestMatch || !bestMatch.encoded) {
            throw new Error(`No playable audio match found for "${cleanTitle} - ${cleanAuthor}".`);
        }

        this.encoded = bestMatch.encoded;
        this.realUri = bestMatch.realUri || bestMatch.uri;
        this.duration = bestMatch.duration || this.duration;
        this.isSeekable = bestMatch.isSeekable;
        this.isStream = bestMatch.isStream;
        if (!this.artworkUrl && bestMatch.artworkUrl) {
            this.artworkUrl = bestMatch.artworkUrl;
        }
        this.pluginInfo = {
            ...(this.pluginInfo || {}),
            originalSource,
            originalUri: String(meta.uri || this.uri || ""),
            isMetadataOnly: true,
            resolvedVia: bestEngine,
        };
        return this;
    };

    return track;
}

async function getSpotifyAccessToken() {
    const clientId = String(process.env.SPOTIFY_CLIENT_ID || "").trim();
    const clientSecret = String(process.env.SPOTIFY_CLIENT_SECRET || "").trim();
    if (!clientId || !clientSecret) return null;

    if (SPOTIFY_TOKEN_CACHE.accessToken && Date.now() < SPOTIFY_TOKEN_CACHE.expiresAt - 30000) {
        return SPOTIFY_TOKEN_CACHE.accessToken;
    }

    const fetchFn = getFetch();
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const response = await fetchFn("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
            Authorization: `Basic ${credentials}`,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
        signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
        throw new Error(`Spotify OAuth failed with HTTP ${response.status}`);
    }

    const body = await response.json();
    if (!body?.access_token) {
        throw new Error("Spotify OAuth response missing access_token");
    }

    SPOTIFY_TOKEN_CACHE.accessToken = body.access_token;
    SPOTIFY_TOKEN_CACHE.expiresAt = Date.now() + Number(body.expires_in || 3600) * 1000;
    return SPOTIFY_TOKEN_CACHE.accessToken;
}

async function searchSpotifyApiTracks(query, options = {}) {
    const cleanQuery = String(query || "").trim();
    const limit = Math.min(Math.max(Number(options.limit || 6), 1), 10);
    const requester = options.requester;

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    let token = null;
    try {
        token = await getSpotifyAccessToken();
    } catch (err) {
        Logger.debug(`[DirectSpotify] Token lookup failed: ${err?.message || err}`);
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    if (!token) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    const market = String(options.market || process.env.SPOTIFY_MARKET || "ID").trim() || "ID";
    const fetchFn = getFetch();
    const res = await fetchFn(
        `https://api.spotify.com/v1/search?q=${encodeURIComponent(cleanQuery)}&type=track&limit=${limit}&market=${encodeURIComponent(market)}`,
        {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(DEFAULT_SOURCE_TIMEOUT_MS),
        },
    );

    if (!res.ok) {
        throw new Error(`Spotify search HTTP ${res.status}`);
    }

    const data = await res.json();
    const items = Array.isArray(data?.tracks?.items) ? data.tracks.items : [];
    const tracks = items
        .map((item) => {
            if (!item?.id || !item?.name) return null;
            const artists = Array.isArray(item.artists)
                ? item.artists
                      .map((a) => a?.name)
                      .filter(Boolean)
                      .join(", ")
                : "Unknown";
            return createCatalogMirrorTrack(
                {
                    identifier: item.id,
                    title: item.name,
                    author: artists || "Unknown",
                    albumName: item.album?.name || null,
                    duration: Number(item.duration_ms || 0),
                    uri: item.external_urls?.spotify || `https://open.spotify.com/track/${item.id}`,
                    artworkUrl: item.album?.images?.[0]?.url || null,
                    isrc: item.external_ids?.isrc || null,
                    originalSource: "spotify",
                },
                requester,
            );
        })
        .filter(Boolean);

    return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
}

async function searchDeezerTracks(query, options = {}) {
    const cleanQuery = String(query || "").trim();
    const limit = Math.min(Math.max(Number(options.limit || 6), 1), 15);
    const requester = options.requester;

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    const fetchFn = getFetch();
    const res = await fetchFn(`https://api.deezer.com/search?q=${encodeURIComponent(cleanQuery)}&limit=${limit}`, {
        headers: {
            "User-Agent": "LagukanMusicBot/3.2 (+https://github.com/HOOOOOOQ/Lagukan)",
            Accept: "application/json",
        },
        signal: AbortSignal.timeout(DEFAULT_SOURCE_TIMEOUT_MS),
    });

    if (!res.ok) {
        throw new Error(`Deezer search HTTP ${res.status}`);
    }

    const data = await res.json();
    const items = Array.isArray(data?.data) ? data.data : [];
    const tracks = items
        .map((item) => {
            if (!item?.id || !item?.title) return null;
            return createCatalogMirrorTrack(
                {
                    identifier: String(item.id),
                    title: item.title,
                    author: item.artist?.name || "Unknown",
                    albumName: item.album?.title || null,
                    duration: Math.max(0, Number(item.duration || 0) * 1000),
                    uri: item.link || `https://www.deezer.com/track/${item.id}`,
                    artworkUrl: item.album?.cover_big || item.album?.cover_medium || item.artist?.picture_medium || null,
                    isrc: item.isrc || null,
                    originalSource: "deezer",
                },
                requester,
            );
        })
        .filter(Boolean);

    return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
}

function runWithTimeout(promise, timeoutMs) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Source search timed out")), timeoutMs);
            if (typeof timer.unref === "function") timer.unref();
        }),
    ]).finally(() => {
        clearTimeout(timer);
    });
}

function interleaveMixedTracks(sourceBuckets, limit = 10) {
    const out = [];
    const seenIds = new Set();
    const cursors = new Array(sourceBuckets.length).fill(0);

    let madeProgress = true;
    while (out.length < limit && madeProgress) {
        madeProgress = false;
        for (let i = 0; i < sourceBuckets.length && out.length < limit; i++) {
            const bucket = sourceBuckets[i];
            while (cursors[i] < bucket.length) {
                const candidate = bucket[cursors[i]++];
                if (!candidate) continue;
                const origSrc = String(candidate.pluginInfo?.originalSource || candidate.source || "unknown").toLowerCase();
                // Collapse identical YouTube video IDs across YouTube & YouTube Music
                const isYt = origSrc === "youtube" || origSrc === "youtubemusic";
                const dedupKey = isYt ? `yt:${candidate.identifier}` : `${origSrc}:${candidate.identifier || candidate.uri}`;
                if (seenIds.has(dedupKey)) {
                    continue;
                }
                seenIds.add(dedupKey);
                out.push(candidate);
                madeProgress = true;
                break;
            }
        }
    }

    return out;
}

/**
 * Queries Spotify (when API keys set), YouTube, SoundCloud, YouTube Music, and Deezer
 * in parallel and interleaves results across platforms.
 */
async function searchMixedTracks(rawQuery, options = {}) {
    const requester = options.requester;
    const limit = Math.min(Math.max(Number(options.limit || 10), 1), 25);
    const cleanQuery = String(rawQuery || "")
        .replace(/^directSearch=/i, "")
        .replace(/^mixed:/i, "")
        .trim();

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    const searchOverride = options.searchImpl || null;
    const searchYouTube = searchOverride
        ? (eng) => searchOverride(cleanQuery, { ...options, engine: eng, limit: 5, requester })
        : (eng) => searchTracks(cleanQuery, { engine: eng, limit: 5, requester });
    const searchSc = searchOverride
        ? () => searchOverride(cleanQuery, { ...options, engine: "soundcloud", limit: 5, requester })
        : () => searchSoundCloudTracks(cleanQuery, { limit: 5, requester });
    const searchSp = options.spotifyImpl
        ? () => options.spotifyImpl(cleanQuery, { limit: 4, requester })
        : () => searchSpotifyApiTracks(cleanQuery, { limit: 4, requester });
    const searchDz = options.deezerImpl
        ? () => options.deezerImpl(cleanQuery, { limit: 4, requester })
        : () => searchDeezerTracks(cleanQuery, { limit: 4, requester });
    const searchAu = options.audiusImpl
        ? () => options.audiusImpl(cleanQuery, { limit: 4, requester })
        : searchOverride
          ? () => searchOverride(cleanQuery, { ...options, engine: "audius", limit: 4, requester })
          : () => searchAudiusTracks(cleanQuery, { limit: 4, requester });

    const jobs =
        !searchOverride && isYoutubeBotFlagged()
            ? [
                  { name: "spotify", run: searchSp },
                  { name: "soundcloud", run: searchSc },
                  { name: "audius", run: searchAu },
                  { name: "deezer", run: searchDz },
                  { name: "youtube", run: () => searchYouTube("youtube") },
                  { name: "youtubeMusic", run: () => searchYouTube("youtubeMusic") },
              ]
            : [
                  { name: "spotify", run: searchSp },
                  { name: "youtube", run: () => searchYouTube("youtube") },
                  { name: "soundcloud", run: searchSc },
                  { name: "youtubeMusic", run: () => searchYouTube("youtubeMusic") },
                  { name: "deezer", run: searchDz },
                  { name: "audius", run: searchAu },
              ];

    const settled = await Promise.allSettled(
        jobs.map((job) => runWithTimeout(Promise.resolve().then(() => job.run()), DEFAULT_SOURCE_TIMEOUT_MS)),
    );

    const buckets = [];
    const activeSources = [];
    settled.forEach((res, idx) => {
        if (res.status === "fulfilled" && Array.isArray(res.value?.tracks) && res.value.tracks.length > 0) {
            buckets.push(res.value.tracks);
            activeSources.push(jobs[idx].name);
        } else if (res.status === "rejected") {
            Logger.debug(`[DirectMultiSource] ${jobs[idx].name} search skipped: ${res.reason?.message || res.reason}`);
        }
    });

    const tracks = interleaveMixedTracks(buckets, limit);
    return {
        playlistName: undefined,
        tracks,
        type: RainlinkSearchResultType.SEARCH,
        activeSources,
    };
}

function _setFetchImplForTest(fn) {
    customFetchImpl = fn || null;
}

function _resetSpotifyTokenCacheForTest() {
    SPOTIFY_TOKEN_CACHE.accessToken = null;
    SPOTIFY_TOKEN_CACHE.expiresAt = 0;
}

module.exports = {
    normalizeForComparison,
    scoreReplacementCandidate,
    createCatalogMirrorTrack,
    searchSpotifyApiTracks,
    searchDeezerTracks,
    interleaveMixedTracks,
    searchMixedTracks,
    _setFetchImplForTest,
    _resetSpotifyTokenCacheForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
