const { Readable } = require("stream");
const { RainlinkTrack, RainlinkSearchResultType } = require("rainlink");
const { waitForReadableFirstBytes } = require("./audioPipeline.js");
const Logger = require("../../utils/logger");

const HOST_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_AUDIUS_HOSTS = [
    "https://discoveryprovider.audius.co",
    "https://discoveryprovider2.audius.co",
    "https://discoveryprovider3.audius.co",
];
const WEB_HEADERS = {
    "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    Accept: "application/json, text/html;q=0.9, */*;q=0.8",
};

let cachedAudiusHosts = null;
let cachedAudiusHostsAt = 0;
let customFetchImpl = null;

function getFetch() {
    return customFetchImpl || globalThis.fetch;
}

function isPrivateHost(hostname) {
    if (!hostname) return true;
    const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
    if (
        host === "localhost" ||
        host.endsWith(".localhost") ||
        host.endsWith(".local") ||
        host.endsWith(".internal") ||
        host === "0.0.0.0" ||
        host === "::1" ||
        host === "::" ||
        host.startsWith("fe80:") ||
        host.startsWith("fc") ||
        host.startsWith("fd")
    ) {
        return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
        const octets = ipv4.slice(1).map(Number);
        if (octets.some((n) => n < 0 || n > 255)) return true;
        const [a, b] = octets;
        if (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            a >= 224
        ) {
            return true;
        }
    }
    return false;
}

function assertSafeExternalHttpUrl(rawUrl) {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Unsupported URL protocol.");
    }
    if (isPrivateHost(parsed.hostname)) {
        throw new Error("Blocked private or internal host.");
    }
    return parsed.toString();
}

function createProviderTrack(meta, requester, sourceName) {
    const uri = String(meta.uri || "");
    const track = new RainlinkTrack(
        {
            encoded: `direct:${Buffer.from(
                JSON.stringify({
                    id: String(meta.identifier || uri),
                    uri,
                    source: sourceName,
                }),
                "utf8",
            ).toString("base64url")}`,
            info: {
                identifier: String(meta.identifier || uri || "unknown"),
                isSeekable: true,
                author: String(meta.author || "Unknown"),
                length: Math.max(0, Number(meta.duration || 0)),
                isStream: false,
                position: 0,
                title: String(meta.title || "Track"),
                uri,
                artworkUrl: meta.artworkUrl || null,
                isrc: meta.isrc || null,
                sourceName,
            },
            pluginInfo: {
                originalSource: meta.originalSource || null,
                originalUri: meta.originalUri || null,
                resolvedVia: sourceName,
            },
        },
        requester,
        "direct/voice",
    );

    track.realUri = uri;
    track.resolver = async function directOpenProviderResolver() {
        return this;
    };
    return track;
}

async function getAudiusDiscoveryHosts() {
    if (cachedAudiusHosts && Date.now() - cachedAudiusHostsAt < HOST_CACHE_TTL_MS) {
        return cachedAudiusHosts;
    }
    const fetchFn = getFetch();
    try {
        const res = await fetchFn("https://api.audius.co", {
            headers: WEB_HEADERS,
            signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
            const json = await res.json();
            const list = Array.isArray(json?.data)
                ? json.data
                      .map((h) => {
                          try {
                              return assertSafeExternalHttpUrl(h).replace(/\/+$/, "");
                          } catch {
                              return null;
                          }
                      })
                      .filter(Boolean)
                : [];
            if (list.length > 0) {
                cachedAudiusHosts = list.slice(0, 6);
                cachedAudiusHostsAt = Date.now();
                return cachedAudiusHosts;
            }
        }
    } catch {
        // Use curated fallback hosts
    }
    return DEFAULT_AUDIUS_HOSTS;
}

async function searchAudiusTracks(query, options = {}) {
    const cleanQuery = String(query || "").trim();
    const limit = Math.min(Math.max(Number(options.limit || 8), 1), 20);
    const requester = options.requester;

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    const fetchFn = getFetch();
    const hosts = await getAudiusDiscoveryHosts();

    for (const host of hosts.slice(0, 3)) {
        try {
            const url = `${host}/v1/tracks/search?query=${encodeURIComponent(cleanQuery)}&app_name=Lagukan`;
            const res = await fetchFn(url, {
                headers: WEB_HEADERS,
                signal: AbortSignal.timeout(5500),
            });
            if (!res.ok) continue;
            const json = await res.json();
            const list = Array.isArray(json?.data) ? json.data : [];
            const tracks = list
                .filter((item) => item?.id && item?.title && item.is_streamable !== false)
                .slice(0, limit)
                .map((item) => {
                    const permalink = item.permalink
                        ? `https://audius.co${item.permalink.startsWith("/") ? item.permalink : `/${item.permalink}`}`
                        : `https://audius.co/tracks/${item.id}`;
                    const art =
                        item.artwork?.["480x480"] ||
                        item.artwork?.["1000x1000"] ||
                        item.artwork?.["150x150"] ||
                        item.user?.profile_picture?.["480x480"] ||
                        null;
                    return createProviderTrack(
                        {
                            identifier: String(item.id),
                            title: item.title,
                            author: item.user?.name || item.user?.handle || "Audius Artist",
                            duration: Math.max(0, Math.round(Number(item.duration || 0) * 1000)),
                            uri: permalink,
                            artworkUrl: art,
                        },
                        requester,
                        "audius",
                    );
                });
            if (tracks.length > 0) {
                return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
            }
        } catch (err) {
            Logger.debug(`[DirectAudius] Search failed on ${host}: ${err?.message || err}`);
        }
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function openAudiusStream(track) {
    const trackId = String(track?.identifier || "").trim();
    if (!trackId) {
        throw new Error("Audius track missing identifier.");
    }

    const fetchFn = getFetch();
    const hosts = await getAudiusDiscoveryHosts();
    const errors = [];

    for (const host of hosts.slice(0, 3)) {
        try {
            const streamEndpoint = assertSafeExternalHttpUrl(
                `${host}/v1/tracks/${encodeURIComponent(trackId)}/stream?app_name=Lagukan`,
            );
            const res = await fetchFn(streamEndpoint, {
                headers: WEB_HEADERS,
                redirect: "follow",
                signal: AbortSignal.timeout(10000),
            });
            if (res.url) {
                assertSafeExternalHttpUrl(res.url);
            }
            const ctype = String(res.headers?.get?.("content-type") || "").toLowerCase();
            if (!res.ok || !res.body || ctype.includes("text/html") || ctype.includes("application/json")) {
                throw new Error(`HTTP ${res.status} (${ctype || "unknown"})`);
            }
            const nodeStream = Readable.fromWeb(res.body);
            const inputStream = await waitForReadableFirstBytes(nodeStream, 10000);
            return {
                inputStream,
                directUrl: null,
                alreadySeekedInSource: false,
                cleanupExtras: null,
            };
        } catch (err) {
            errors.push(err?.message || String(err));
        }
    }

    throw new Error(`Unable to open Audius audio stream (${errors.join(" | ") || "unknown error"})`);
}

function decodeHtmlEntities(str) {
    return String(str || "")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

function extractBandcampTralbum(html) {
    const match = /data-tralbum=(["'])([\s\S]*?)\1/i.exec(String(html || ""));
    if (!match?.[2]) return null;
    try {
        return JSON.parse(decodeHtmlEntities(match[2]));
    } catch {
        return null;
    }
}

async function resolveBandcampUrl(rawUrl, options = {}) {
    const requester = options.requester;
    const safeUrl = assertSafeExternalHttpUrl(rawUrl);
    const fetchFn = getFetch();

    try {
        const res = await fetchFn(safeUrl, {
            headers: WEB_HEADERS,
            redirect: "follow",
            signal: AbortSignal.timeout(7000),
        });
        if (!res.ok) {
            throw new Error(`Bandcamp HTTP ${res.status}`);
        }
        const html = await res.text();
        const tralbum = extractBandcampTralbum(html);
        const list = Array.isArray(tralbum?.trackinfo) ? tralbum.trackinfo : [];
        const baseArtist = tralbum?.artist || "Bandcamp Artist";
        const artId = tralbum?.art_id;
        const artworkUrl = artId ? `https://f4.bcbits.com/img/a${artId}_10.jpg` : null;

        const tracks = list
            .filter((item) => item?.title && (item?.file?.["mp3-128"] || item?.title_link))
            .map((item) => {
                const origin = new URL(res.url || safeUrl).origin;
                const trackUri = item.title_link
                    ? new URL(item.title_link, origin).toString()
                    : res.url || safeUrl;
                return createProviderTrack(
                    {
                        identifier: String(item.track_id || item.id || trackUri),
                        title: item.title,
                        author: baseArtist,
                        duration: Math.max(0, Math.round(Number(item.duration || 0) * 1000)),
                        uri: trackUri,
                        artworkUrl,
                    },
                    requester,
                    "bandcamp",
                );
            });

        if (tracks.length === 1 && !/\/album\//i.test(safeUrl)) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.TRACK };
        }
        if (tracks.length > 0) {
            return {
                playlistName: tralbum?.current?.title || "Bandcamp Album",
                tracks,
                type: tracks.length > 1 ? RainlinkSearchResultType.PLAYLIST : RainlinkSearchResultType.TRACK,
            };
        }
    } catch (err) {
        Logger.debug(`[DirectBandcamp] Resolve failed (${rawUrl}): ${err?.message || err}`);
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function searchBandcampTracks(query, options = {}) {
    const cleanQuery = String(query || "").trim();
    const limit = Math.min(Math.max(Number(options.limit || 4), 1), 8);
    const requester = options.requester;

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    const fetchFn = getFetch();
    try {
        const res = await fetchFn(
            `https://bandcamp.com/search?q=${encodeURIComponent(cleanQuery)}&item_type=t`,
            {
                headers: WEB_HEADERS,
                signal: AbortSignal.timeout(5500),
            },
        );
        if (!res.ok) {
            return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
        }
        const html = await res.text();
        const urlMatches = [...html.matchAll(/href=["'](https:\/\/[a-z0-9-]+\.bandcamp\.com\/track\/[^"'?#]+)/gi)];
        const uniqueUrls = [];
        const seen = new Set();
        for (const m of urlMatches) {
            const u = m?.[1];
            if (u && !seen.has(u)) {
                seen.add(u);
                uniqueUrls.push(u);
                if (uniqueUrls.length >= limit) break;
            }
        }

        const settled = await Promise.allSettled(
            uniqueUrls.map((u) => resolveBandcampUrl(u, { requester })),
        );
        const tracks = [];
        for (const item of settled) {
            if (item.status === "fulfilled" && item.value?.tracks?.[0]) {
                tracks.push(item.value.tracks[0]);
            }
        }
        return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
    } catch (err) {
        Logger.debug(`[DirectBandcamp] Search failed: ${err?.message || err}`);
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }
}

async function openBandcampStream(track) {
    const targetUrl = assertSafeExternalHttpUrl(String(track?.realUri || track?.uri || "").trim());
    const fetchFn = getFetch();

    const pageRes = await fetchFn(targetUrl, {
        headers: WEB_HEADERS,
        redirect: "follow",
        signal: AbortSignal.timeout(7000),
    });
    if (!pageRes.ok) {
        throw new Error(`Bandcamp page HTTP ${pageRes.status}`);
    }
    const html = await pageRes.text();
    const tralbum = extractBandcampTralbum(html);
    const list = Array.isArray(tralbum?.trackinfo) ? tralbum.trackinfo : [];
    const wantedId = String(track?.identifier || "");
    const item =
        list.find((t) => String(t.track_id || t.id || "") === wantedId && t?.file?.["mp3-128"]) ||
        list.find((t) => t?.file?.["mp3-128"]);

    const rawAudioUrl = item?.file?.["mp3-128"];
    if (!rawAudioUrl) {
        throw new Error("Bandcamp track has no public MP3 stream.");
    }

    const streamUrl = assertSafeExternalHttpUrl(rawAudioUrl);
    const audioRes = await fetchFn(streamUrl, {
        headers: WEB_HEADERS,
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
    });
    if (!audioRes.ok || !audioRes.body) {
        throw new Error(`Bandcamp stream HTTP ${audioRes.status}`);
    }

    const nodeStream = Readable.fromWeb(audioRes.body);
    const inputStream = await waitForReadableFirstBytes(nodeStream, 10000);
    return {
        inputStream,
        directUrl: null,
        alreadySeekedInSource: false,
        cleanupExtras: null,
    };
}

function _setFetchImplForTest(fn) {
    customFetchImpl = fn || null;
}

function _resetHostCacheForTest() {
    cachedAudiusHosts = null;
    cachedAudiusHostsAt = 0;
}

module.exports = {
    searchAudiusTracks,
    openAudiusStream,
    searchBandcampTracks,
    resolveBandcampUrl,
    openBandcampStream,
    extractBandcampTralbum,
    _setFetchImplForTest,
    _resetHostCacheForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
