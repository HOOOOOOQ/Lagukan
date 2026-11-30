const ChildProcess = require("child_process");
const { Readable } = require("stream");
const { RainlinkTrack, RainlinkSearchResultType } = require("rainlink");
const { resolveYtDlpBinary, waitForReadableFirstBytes } = require("./audioPipeline.js");
const Logger = require("../../utils/logger");

const SC_CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000;
const SC_WEB_HEADERS = {
    "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
    Accept: "application/json, text/javascript, */*; q=0.1",
};

let cachedClientId = null;
let cachedClientIdAt = 0;
let clientIdInFlight = null;
let customFetchImpl = null;

function getFetch() {
    return customFetchImpl || globalThis.fetch;
}

function isBlockedPrivateHost(hostname) {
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
    const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4Match) {
        const octets = ipv4Match.slice(1).map(Number);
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
        throw new Error("Unsupported protocol in stream URL.");
    }
    if (isBlockedPrivateHost(parsed.hostname)) {
        throw new Error("Blocked private/internal host in stream URL.");
    }
    return parsed.toString();
}

function encodeDirectToken(payload) {
    try {
        return "direct:" + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    } catch {
        return `direct:${String(payload?.id || payload?.uri || "sc-track")}`;
    }
}

function createSoundCloudTrack(meta, requester) {
    const identifier = String(meta.identifier || meta.id || meta.uri || "sc-unknown");
    const uri = String(meta.uri || "");
    const durationMs = Math.max(0, Number(meta.duration || 0));
    const encoded = encodeDirectToken({
        v: 1,
        id: identifier,
        uri,
        source: "soundcloud",
    });

    const track = new RainlinkTrack(
        {
            encoded,
            info: {
                identifier,
                isSeekable: true,
                author: String(meta.author || "SoundCloud Artist"),
                length: durationMs,
                isStream: false,
                position: 0,
                title: String(meta.title || "SoundCloud Track"),
                uri,
                artworkUrl: meta.artworkUrl || null,
                isrc: meta.isrc || null,
                sourceName: "soundcloud",
            },
            pluginInfo: {
                originalSource: meta.originalSource || null,
                originalUri: meta.originalUri || null,
                resolvedVia: "soundcloud",
                scPolicy: meta.scPolicy || null,
            },
        },
        requester,
        "direct/voice",
    );

    track.realUri = uri;
    track.resolver = async function directSoundCloudResolver() {
        return this;
    };
    return track;
}

function parseSoundCloudUrl(rawUrl) {
    const str = String(rawUrl || "").trim();
    if (!str) return null;
    let parsed;
    try {
        parsed = new URL(str);
    } catch {
        return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isScHost = host === "soundcloud.com" || host === "www.soundcloud.com" || host === "m.soundcloud.com" || host === "on.soundcloud.com";
    if (!isScHost) return null;
    return {
        url: str,
        isShortLink: host === "on.soundcloud.com",
    };
}

function formatScArtwork(raw) {
    if (!raw || typeof raw !== "string") return null;
    return raw.replace("-large.", "-t500x500.");
}

function mapScApiTrack(item, requester) {
    if (!item || !item.id || !item.title) return null;
    if (item.streamable === false) return null;
    const transcodings = item.media?.transcodings;
    if (!Array.isArray(transcodings) || transcodings.length === 0) return null;

    const uri = item.permalink_url || `https://soundcloud.com/tracks/${item.id}`;
    const author = item.publisher_metadata?.artist || item.user?.username || "SoundCloud Artist";
    const durationMs = Math.max(0, Number(item.duration || 0));

    return createSoundCloudTrack(
        {
            identifier: String(item.id),
            title: String(item.title),
            author: String(author),
            duration: durationMs,
            uri,
            artworkUrl: formatScArtwork(item.artwork_url || item.user?.avatar_url),
            isrc: item.publisher_metadata?.isrc || null,
            scPolicy: item.policy || null,
        },
        requester,
    );
}

async function discoverSoundCloudClientId(forceRefresh = false) {
    const envId = String(process.env.SOUNDCLOUD_CLIENT_ID || "").trim();
    if (envId) return envId;

    if (!forceRefresh && cachedClientId && Date.now() - cachedClientIdAt < SC_CLIENT_ID_TTL_MS) {
        return cachedClientId;
    }

    if (clientIdInFlight && !forceRefresh) {
        return clientIdInFlight;
    }

    clientIdInFlight = (async () => {
        const fetchFn = getFetch();
        const pageRes = await fetchFn("https://soundcloud.com/", {
            headers: SC_WEB_HEADERS,
            signal: AbortSignal.timeout(7000),
        });
        if (!pageRes.ok) {
            throw new Error(`SoundCloud homepage returned HTTP ${pageRes.status}`);
        }
        const html = await pageRes.text();
        const scriptUrls = [];
        const seenScripts = new Set();
        const regex = /<script[^>]+src=["'](https:\/\/[^"']*sndcdn\.com\/[^"']+\.js(?:\?[^"']*)?)["']/gi;
        let match;
        while ((match = regex.exec(html)) !== null) {
            if (!seenScripts.has(match[1])) {
                seenScripts.add(match[1]);
                scriptUrls.push(match[1]);
            }
        }

        // App bundle containing client_id is normally near the end of SoundCloud's asset scripts
        const orderedScripts = scriptUrls.reverse().slice(0, 12);
        const triedIds = new Set();
        let bestUnverifiedCandidate = null;

        const probeCandidateId = async (candidate) => {
            const probeRes = await fetchFn(
                `https://api-v2.soundcloud.com/search/tracks?q=a&limit=1&client_id=${encodeURIComponent(candidate)}`,
                {
                    headers: SC_WEB_HEADERS,
                    signal: AbortSignal.timeout(4500),
                },
            );
            if (probeRes.ok) {
                return candidate;
            }
            if (probeRes.status !== 401 && probeRes.status !== 403 && !bestUnverifiedCandidate) {
                bestUnverifiedCandidate = candidate;
            }
            throw new Error(`Probe HTTP ${probeRes.status}`);
        };

        for (let i = 0; i < orderedScripts.length; i += 4) {
            const batch = orderedScripts.slice(i, i + 4);
            const texts = await Promise.all(
                batch.map(async (scriptUrl) => {
                    try {
                        const jsRes = await fetchFn(scriptUrl, {
                            headers: SC_WEB_HEADERS,
                            signal: AbortSignal.timeout(5500),
                        });
                        return jsRes.ok ? await jsRes.text() : "";
                    } catch {
                        return "";
                    }
                }),
            );

            const batchCandidates = [];
            for (const jsText of texts) {
                if (!jsText) continue;
                const idMatches = jsText.matchAll(/client_id\s*[:=]\s*["']([a-zA-Z0-9_-]{20,45})["']/g);
                for (const m of idMatches) {
                    const candidate = m?.[1];
                    if (!candidate || triedIds.has(candidate)) continue;
                    triedIds.add(candidate);
                    batchCandidates.push(candidate);
                }
            }

            if (batchCandidates.length > 0) {
                try {
                    const validId = await Promise.any(batchCandidates.map((cand) => probeCandidateId(cand)));
                    cachedClientId = validId;
                    cachedClientIdAt = Date.now();
                    return cachedClientId;
                } catch {
                    // Continue checking remaining asset scripts
                }
            }
        }

        if (bestUnverifiedCandidate) {
            cachedClientId = bestUnverifiedCandidate;
            cachedClientIdAt = Date.now();
            return cachedClientId;
        }

        throw new Error("Unable to locate SoundCloud client_id from web assets.");
    })();

    try {
        return await clientIdInFlight;
    } finally {
        clientIdInFlight = null;
    }
}

async function scApiGetJson(urlBuilder, { allowRefresh = true } = {}) {
    const fetchFn = getFetch();
    let clientId = await discoverSoundCloudClientId(false);
    let res = await fetchFn(urlBuilder(clientId), {
        headers: SC_WEB_HEADERS,
        signal: AbortSignal.timeout(7000),
    });

    if ((res.status === 401 || res.status === 403) && allowRefresh && !process.env.SOUNDCLOUD_CLIENT_ID) {
        cachedClientId = null;
        cachedClientIdAt = 0;
        clientId = await discoverSoundCloudClientId(true);
        res = await fetchFn(urlBuilder(clientId), {
            headers: SC_WEB_HEADERS,
            signal: AbortSignal.timeout(7000),
        });
    }

    if (!res.ok) {
        throw new Error(`SoundCloud API HTTP ${res.status}`);
    }
    return { data: await res.json(), clientId };
}

function runYtDlpJson(args, timeoutMs = 14000) {
    const ytdlpCmd = resolveYtDlpBinary();
    if (!ytdlpCmd) return Promise.resolve(null);

    return new Promise((resolve) => {
        const proc = ChildProcess.spawn(ytdlpCmd, args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });

        let stdout = "";
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(val);
        };

        const timer = setTimeout(() => {
            try {
                proc.kill("SIGKILL");
            } catch {
                // Ignore
            }
            finish(null);
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        proc.stdout.on("data", (chunk) => {
            stdout += chunk.toString("utf8");
        });
        proc.on("error", () => finish(null));
        proc.on("close", (code) => {
            if (code !== 0 || !stdout.trim()) return finish(null);
            finish(stdout);
        });
    });
}

async function searchSoundCloudTracks(query, options = {}) {
    const cleanQuery = String(query || "").trim();
    const limit = Math.min(Math.max(Number(options.limit || 10), 1), 25);
    const requester = options.requester;

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    // Tier 1: Pure Node.js SoundCloud v2 API
    try {
        const fetchLimit = Math.min(25, Math.max(limit * 2, 12));
        const { data } = await scApiGetJson(
            (clientId) =>
                `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleanQuery)}&client_id=${encodeURIComponent(clientId)}&limit=${fetchLimit}&linked_partitioning=1`,
        );

        const collection = Array.isArray(data?.collection) ? data.collection : [];
        const fullTracks = [];
        const snipTracks = [];

        for (const item of collection) {
            const track = mapScApiTrack(item, requester);
            if (!track) continue;
            const isSnip =
                item.policy === "SNIP" ||
                (Number(item.full_duration || 0) > 45000 && Number(item.duration || 0) <= 32000);
            if (isSnip) {
                snipTracks.push(track);
            } else {
                fullTracks.push(track);
            }
        }

        const combined = [...fullTracks, ...snipTracks].slice(0, limit);
        if (combined.length > 0) {
            return { playlistName: undefined, tracks: combined, type: RainlinkSearchResultType.SEARCH };
        }
    } catch (err) {
        Logger.debug(`[DirectSoundCloud] v2 search failed: ${err?.message || err}`);
    }

    // Tier 2: yt-dlp CLI fallback if available
    const raw = await runYtDlpJson(["--flat-playlist", "--dump-json", "--no-warnings", `scsearch${limit}:${cleanQuery}`]);
    if (raw) {
        const tracks = raw
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
                try {
                    const obj = JSON.parse(line);
                    if (!obj?.url && !obj?.webpage_url) return null;
                    return createSoundCloudTrack(
                        {
                            identifier: String(obj.id || obj.webpage_url || obj.url),
                            title: obj.title || "SoundCloud Track",
                            author: obj.uploader || obj.channel || "SoundCloud Artist",
                            duration: Math.max(0, Math.round(Number(obj.duration || 0) * 1000)),
                            uri: obj.webpage_url || obj.url,
                            artworkUrl: obj.thumbnail || null,
                        },
                        requester,
                    );
                } catch {
                    return null;
                }
            })
            .filter(Boolean);
        if (tracks.length > 0) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
        }
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function expandShortSoundCloudUrl(targetUrl, fetchFn) {
    try {
        const headRes = await fetchFn(targetUrl, {
            method: "HEAD",
            redirect: "follow",
            headers: SC_WEB_HEADERS,
            signal: AbortSignal.timeout(5000),
        });
        if (headRes.url && headRes.url !== targetUrl && !headRes.url.includes("on.soundcloud.com")) {
            return assertSafeExternalHttpUrl(headRes.url);
        }
        if (!headRes.ok || headRes.url === targetUrl) {
            const getRes = await fetchFn(targetUrl, {
                method: "GET",
                redirect: "follow",
                headers: SC_WEB_HEADERS,
                signal: AbortSignal.timeout(5000),
            });
            try {
                await getRes.body?.cancel();
            } catch {
                // Ignore
            }
            if (getRes.url) {
                return assertSafeExternalHttpUrl(getRes.url);
            }
        }
    } catch (err) {
        Logger.debug(`[DirectSoundCloud] Short link resolve failed: ${err?.message || err}`);
    }
    return targetUrl;
}

async function resolveSoundCloudUrl(rawUrl, options = {}) {
    const requester = options.requester;
    const maxTracks = Math.min(Math.max(Number.parseInt(process.env.MAX_PLAYLIST_TRACKS || "500", 10) || 500, 20), 1000);
    let targetUrl = String(rawUrl || "").trim();

    // Safely resolve on.soundcloud.com short links
    const parsedMeta = parseSoundCloudUrl(targetUrl);
    if (parsedMeta?.isShortLink) {
        targetUrl = await expandShortSoundCloudUrl(targetUrl, getFetch());
    }

    // Tier 1: Pure Node.js SoundCloud v2 /resolve API
    try {
        const { data, clientId } = await scApiGetJson(
            (cid) => `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl)}&client_id=${encodeURIComponent(cid)}`,
        );

        if (data?.kind === "track") {
            const track = mapScApiTrack(data, requester);
            if (track) {
                return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
            }
        }

        if (data?.kind === "playlist" && Array.isArray(data.tracks)) {
            const playlistTracks = [];
            const missingIds = [];

            for (const entry of data.tracks.slice(0, maxTracks)) {
                const mapped = mapScApiTrack(entry, requester);
                if (mapped) {
                    playlistTracks.push(mapped);
                } else if (entry?.id) {
                    missingIds.push(entry.id);
                }
            }

            // Batch-hydrate stub tracks returned by SoundCloud playlist /resolve
            for (let i = 0; i < missingIds.length && playlistTracks.length < maxTracks; i += 50) {
                const chunkIds = missingIds.slice(i, i + 50);
                try {
                    const fetchFn = getFetch();
                    const batchRes = await fetchFn(
                        `https://api-v2.soundcloud.com/tracks?ids=${chunkIds.join(",")}&client_id=${encodeURIComponent(clientId)}`,
                        { headers: SC_WEB_HEADERS, signal: AbortSignal.timeout(7000) },
                    );
                    if (batchRes.ok) {
                        const batchList = await batchRes.json();
                        if (Array.isArray(batchList)) {
                            for (const item of batchList) {
                                const mapped = mapScApiTrack(item, requester);
                                if (mapped && playlistTracks.length < maxTracks) {
                                    playlistTracks.push(mapped);
                                }
                            }
                        }
                    }
                } catch {
                    // Continue with tracks already resolved
                }
            }

            if (playlistTracks.length > 0) {
                return {
                    playlistName: data.title || "SoundCloud Playlist",
                    tracks: playlistTracks,
                    type: RainlinkSearchResultType.PLAYLIST,
                };
            }
        }
    } catch (err) {
        Logger.debug(`[DirectSoundCloud] v2 resolve failed (${targetUrl}): ${err?.message || err}`);
    }

    // Tier 1.5: SoundCloud webpage hydration fallback (no API v2 client_id required for track metadata)
    try {
        const hydrated = await extractSoundCloudHydration(targetUrl, getFetch());
        if (hydrated) {
            const track = mapScApiTrack(hydrated, requester);
            if (track) {
                return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
            }
        }
    } catch (err) {
        Logger.debug(`[DirectSoundCloud] hydration resolve failed (${targetUrl}): ${err?.message || err}`);
    }

    // Tier 2: yt-dlp CLI fallback if installed
    const raw = await runYtDlpJson([
        "--flat-playlist",
        "--dump-single-json",
        "--playlist-end",
        String(maxTracks),
        "--no-warnings",
        targetUrl,
    ]);
    if (raw) {
        try {
            const obj = JSON.parse(raw);
            if (Array.isArray(obj?.entries) && obj.entries.length > 0) {
                const tracks = obj.entries
                    .map((e) =>
                        e?.title
                            ? createSoundCloudTrack(
                                  {
                                      identifier: String(e.id || e.url || e.title),
                                      title: e.title,
                                      author: e.uploader || e.artist || "SoundCloud Artist",
                                      duration: Math.max(0, Math.round(Number(e.duration || 0) * 1000)),
                                      uri: e.webpage_url || e.url || targetUrl,
                                      artworkUrl: e.thumbnail || null,
                                  },
                                  requester,
                              )
                            : null,
                    )
                    .filter(Boolean);
                if (tracks.length > 0) {
                    return {
                        playlistName: obj.title || "SoundCloud Playlist",
                        tracks,
                        type: RainlinkSearchResultType.PLAYLIST,
                    };
                }
            } else if (obj?.title) {
                const track = createSoundCloudTrack(
                    {
                        identifier: String(obj.id || targetUrl),
                        title: obj.title,
                        author: obj.uploader || obj.artist || "SoundCloud Artist",
                        duration: Math.max(0, Math.round(Number(obj.duration || 0) * 1000)),
                        uri: obj.webpage_url || targetUrl,
                        artworkUrl: obj.thumbnail || null,
                    },
                    requester,
                );
                return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
            }
        } catch {
            // Fall through
        }
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

function selectPreferredTranscoding(transcodings, preferOpusDirect = false) {
    if (!Array.isArray(transcodings) || transcodings.length === 0) return [];
    const list = [...transcodings].filter((t) => t?.url);

    const score = (t) => {
        const protocol = String(t?.format?.protocol || "").toLowerCase();
        const mime = String(t?.format?.mime_type || "").toLowerCase();
        const isSnip = Boolean(t?.snipped);
        let val = 0;
        if (isSnip) val -= 100;
        if (preferOpusDirect) {
            if (protocol === "progressive" && mime.includes("ogg")) val += 60;
            else if (protocol === "progressive") val += 30;
            else if (protocol === "hls") val += 10;
        } else {
            if (protocol === "progressive") val += 50;
            else if (protocol === "hls" && (mime.includes("mpeg") || mime.includes("mp4"))) val += 30;
            else if (protocol === "hls") val += 20;
        }
        return val;
    };

    return list.sort((a, b) => score(b) - score(a));
}

function parseHlsPlaylistLines(manifestText, baseUrl) {
    const lines = String(manifestText || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

    let initUri = null;
    const segmentUrls = [];
    let hasVariantStreams = false;
    let firstVariantUrl = null;
    let encrypted = false;

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.startsWith("#EXT-X-KEY:")) {
            if (!/METHOD=NONE/i.test(line)) {
                encrypted = true;
            }
            continue;
        }
        if (line.startsWith("#EXT-X-MAP:")) {
            const m = /URI="([^"]+)"/i.exec(line);
            if (m?.[1]) {
                initUri = assertSafeExternalHttpUrl(new URL(m[1], baseUrl).toString());
            }
            continue;
        }
        if (line.startsWith("#EXT-X-STREAM-INF")) {
            hasVariantStreams = true;
            for (let j = i + 1; j < lines.length; j += 1) {
                if (!lines[j].startsWith("#")) {
                    firstVariantUrl = assertSafeExternalHttpUrl(new URL(lines[j], baseUrl).toString());
                    break;
                }
            }
            if (firstVariantUrl) break;
            continue;
        }
        if (line.startsWith("#")) continue;
        segmentUrls.push(assertSafeExternalHttpUrl(new URL(line, baseUrl).toString()));
    }

    return { initUri, segmentUrls, hasVariantStreams, firstVariantUrl, encrypted };
}

/**
 * Streams an unencrypted HLS (.m3u8) audio playlist sequentially in pure Node.js using `fetchFn()`,
 * bypassing legacy static FFmpeg TLS/GnuTLS failures against modern CDNs.
 */
async function openHlsAudioStream(manifestUrl, manifestText, fetchFn) {
    let activeUrl = manifestUrl;
    let activeText = manifestText;
    let parsed = parseHlsPlaylistLines(activeText, activeUrl);

    if (parsed.hasVariantStreams && parsed.firstVariantUrl) {
        const variantRes = await fetchFn(parsed.firstVariantUrl, {
            headers: SC_WEB_HEADERS,
            signal: AbortSignal.timeout(7000),
        });
        if (!variantRes.ok) {
            throw new Error(`HLS variant playlist HTTP ${variantRes.status}`);
        }
        activeUrl = parsed.firstVariantUrl;
        activeText = await variantRes.text();
        parsed = parseHlsPlaylistLines(activeText, activeUrl);
    }

    if (parsed.encrypted) {
        return {
            inputStream: null,
            directUrl: activeUrl,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    }

    const urlsToFetch = [];
    if (parsed.initUri) urlsToFetch.push(parsed.initUri);
    urlsToFetch.push(...parsed.segmentUrls);

    if (urlsToFetch.length === 0) {
        throw new Error("SoundCloud HLS playlist contained no playable media segments.");
    }

    const abortController = new AbortController();
    let resumePull = null;
    let started = false;
    let closed = false;

    const rawStream = new Readable({
        highWaterMark: 1 << 18,
        read() {
            if (resumePull) {
                const fn = resumePull;
                resumePull = null;
                fn();
            }
            if (!started) {
                started = true;
                void pumpSegments();
            }
        },
        destroy(err, cb) {
            closed = true;
            try {
                abortController.abort();
            } catch {
                // Ignore
            }
            if (resumePull) {
                const fn = resumePull;
                resumePull = null;
                fn();
            }
            cb(err);
        },
    });

    async function pumpSegments() {
        try {
            for (const segUrl of urlsToFetch) {
                if (closed || abortController.signal.aborted) return;
                const segSignal = AbortSignal.any
                    ? AbortSignal.any([abortController.signal, AbortSignal.timeout(12000)])
                    : abortController.signal;
                const segRes = await fetchFn(segUrl, {
                    headers: SC_WEB_HEADERS,
                    signal: segSignal,
                });
                if (!segRes.ok) {
                    throw new Error(`HLS segment HTTP ${segRes.status}`);
                }

                if (segRes.body && typeof segRes.body.getReader === "function") {
                    const reader = segRes.body.getReader();
                    while (!closed && !abortController.signal.aborted) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value && value.length > 0 && !closed) {
                            const ok = rawStream.push(Buffer.from(value));
                            if (!ok && !closed) {
                                await new Promise((resolve) => {
                                    resumePull = resolve;
                                });
                            }
                        }
                    }
                } else {
                    const buf = Buffer.from(await segRes.arrayBuffer());
                    if (buf.length > 0 && !closed) {
                        const ok = rawStream.push(buf);
                        if (!ok && !closed) {
                            await new Promise((resolve) => {
                                resumePull = resolve;
                            });
                        }
                    }
                }
            }
            if (!closed) {
                rawStream.push(null);
            }
        } catch (err) {
            if (!closed && err?.name !== "AbortError") {
                rawStream.destroy(err instanceof Error ? err : new Error(String(err || "HLS segment fetch failed")));
            }
        }
    }

    const inputStream = await waitForReadableFirstBytes(rawStream, 12000);
    return {
        inputStream,
        directUrl: null,
        alreadySeekedInSource: false,
        cleanupExtras: () => {
            closed = true;
            try {
                abortController.abort();
            } catch {
                // Ignore
            }
        },
    };
}

async function extractSoundCloudHydration(targetUrl, fetchFn) {
    if (!targetUrl || !parseSoundCloudUrl(targetUrl)) return null;
    const safeUrl = assertSafeExternalHttpUrl(targetUrl);
    const res = await fetchFn(safeUrl, {
        redirect: "follow",
        headers: {
            ...SC_WEB_HEADERS,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
        throw new Error(`SoundCloud page HTTP ${res.status}`);
    }
    const html = await res.text();
    const match = /window\.__sc_hydration\s*=\s*(\[[\s\S]*?\])\s*;\s*<\/script>/i.exec(html);
    if (!match?.[1]) return null;
    const hydration = JSON.parse(match[1]);
    if (!Array.isArray(hydration)) return null;
    const soundEntry = hydration.find((item) => item?.hydratable === "sound" && item?.data?.media?.transcodings);
    return soundEntry?.data || null;
}

async function resolveSoundCloudTrackMeta(track, targetUrl, trackId, errors) {
    const fetchFn = getFetch();
    let resolvedUrl = targetUrl;

    // Resolve on.soundcloud.com short links first if needed
    const parsedMeta = parseSoundCloudUrl(resolvedUrl);
    if (parsedMeta?.isShortLink) {
        resolvedUrl = await expandShortSoundCloudUrl(resolvedUrl, fetchFn);
    }

    // 1. Try numeric track ID via v2 /tracks/:id
    if (trackId) {
        try {
            const result = await scApiGetJson(
                (cid) => `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(trackId)}?client_id=${encodeURIComponent(cid)}`,
            );
            if (result?.data?.media?.transcodings?.length) {
                return result;
            }
        } catch (err) {
            errors.push(`sc-api: ${err?.message || err}`);
        }
    }

    // 2. Fallback to v2 /resolve?url=...
    if (resolvedUrl && parseSoundCloudUrl(resolvedUrl)) {
        try {
            const result = await scApiGetJson(
                (cid) => `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(resolvedUrl)}&client_id=${encodeURIComponent(cid)}`,
            );
            if (result?.data?.media?.transcodings?.length) {
                return result;
            }
        } catch (err) {
            errors.push(`sc-resolve: ${err?.message || err}`);
        }

        // 3. Fallback to SoundCloud HTML window.__sc_hydration (bypasses /tracks 404s)
        try {
            const hydrated = await extractSoundCloudHydration(resolvedUrl, fetchFn);
            if (hydrated?.media?.transcodings?.length) {
                const clientId = await discoverSoundCloudClientId(false);
                return { data: hydrated, clientId };
            }
        } catch (err) {
            errors.push(`sc-html: ${err?.message || err}`);
        }
    }

    // 4. Last-resort SoundCloud search fallback by title/author when cached ID/permalink expired (404)
    const cleanTitle = String(track?.title || "")
        .replace(/\((?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq|4k|explicit)[^)]*\)/gi, " ")
        .replace(/\[(?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq|4k|explicit)[^\]]*\]/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
    const cleanAuthor = String(track?.author || "")
        .replace(/ - Topic$/i, "")
        .replace(/VEVO$/i, "")
        .replace(/^(?:unknown|unknown artist|soundcloud artist)$/i, "")
        .trim();
    if (cleanTitle && cleanTitle !== "SoundCloud Track") {
        const titleIncludesAuthor = cleanAuthor && cleanTitle.toLowerCase().includes(cleanAuthor.toLowerCase());
        const q = cleanAuthor && !titleIncludesAuthor ? `${cleanAuthor} ${cleanTitle}` : cleanTitle;
        try {
            const { data, clientId } = await scApiGetJson(
                (cid) =>
                    `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${encodeURIComponent(cid)}&limit=8&linked_partitioning=1`,
            );
            const items = Array.isArray(data?.collection) ? data.collection : [];
            const playable =
                items.find((it) => it?.streamable !== false && it?.policy !== "SNIP" && it?.media?.transcodings?.length) ||
                items.find((it) => it?.streamable !== false && it?.media?.transcodings?.length);
            if (playable) {
                return { data: playable, clientId };
            }
        } catch (err) {
            errors.push(`sc-search: ${err?.message || err}`);
        }
    }

    return null;
}

async function openSoundCloudStream(track, options = {}) {
    const targetUrl = String(track?.realUri || track?.uri || "").trim();
    const trackId = /^\d+$/.test(String(track?.identifier || "")) ? String(track.identifier) : null;
    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const errors = [];

    // Tier 1: Pure Node.js SoundCloud API v2 / Hydration transcoding stream
    try {
        const fetchFn = getFetch();
        const resolved = await resolveSoundCloudTrackMeta(track, targetUrl, trackId, errors);
        if (!resolved?.data) {
            throw new Error(errors[0] || "SoundCloud track metadata unavailable.");
        }

        const meta = resolved.data;
        let activeClientId = resolved.clientId;
        const transcodings = selectPreferredTranscoding(meta?.media?.transcodings, preferOpusDirect);

        if (!transcodings.length) {
            throw new Error("SoundCloud track has no available audio transcoding.");
        }

        for (const transcoding of transcodings) {
            try {
                const separator = transcoding.url.includes("?") ? "&" : "?";
                let mediaReqUrl = assertSafeExternalHttpUrl(`${transcoding.url}${separator}client_id=${encodeURIComponent(activeClientId)}`);
                let mediaRes = await fetchFn(mediaReqUrl, {
                    headers: SC_WEB_HEADERS,
                    signal: AbortSignal.timeout(7000),
                });

                if ((mediaRes.status === 401 || mediaRes.status === 403 || mediaRes.status === 404) && !process.env.SOUNDCLOUD_CLIENT_ID) {
                    cachedClientId = null;
                    cachedClientIdAt = 0;
                    activeClientId = await discoverSoundCloudClientId(true);
                    mediaReqUrl = assertSafeExternalHttpUrl(`${transcoding.url}${separator}client_id=${encodeURIComponent(activeClientId)}`);
                    mediaRes = await fetchFn(mediaReqUrl, {
                        headers: SC_WEB_HEADERS,
                        signal: AbortSignal.timeout(7000),
                    });
                }

                if (!mediaRes.ok) {
                    throw new Error(`Transcoding lookup HTTP ${mediaRes.status}`);
                }
                const mediaJson = await mediaRes.json();
                const streamUrl = assertSafeExternalHttpUrl(mediaJson?.url);
                const protocol = String(transcoding?.format?.protocol || "").toLowerCase();

                if (protocol === "progressive") {
                    const audioRes = await fetchFn(streamUrl, {
                        headers: SC_WEB_HEADERS,
                        signal: AbortSignal.timeout(12000),
                    });
                    if (!audioRes.ok || !audioRes.body) {
                        throw new Error(`Progressive audio HTTP ${audioRes.status}`);
                    }
                    const nodeStream = Readable.fromWeb(audioRes.body);
                    const inputStream = await waitForReadableFirstBytes(nodeStream, 12000);
                    return {
                        inputStream,
                        directUrl: null,
                        alreadySeekedInSource: false,
                        cleanupExtras: null,
                    };
                }

                // HLS (.m3u8) -> fetch manifest & stream segments directly in Node.js (modern TLS + backpressure)
                if (!preferOpusDirect) {
                    const m3u8Res = await fetchFn(streamUrl, {
                        headers: SC_WEB_HEADERS,
                        signal: AbortSignal.timeout(7000),
                    });
                    if (!m3u8Res.ok) {
                        throw new Error(`HLS playlist HTTP ${m3u8Res.status}`);
                    }
                    const manifest = await m3u8Res.text();
                    if (!manifest.includes("#EXTM3U")) {
                        throw new Error("SoundCloud HLS response did not contain valid #EXTM3U manifest.");
                    }
                    return await openHlsAudioStream(streamUrl, manifest, fetchFn);
                }
            } catch (transcodeErr) {
                errors.push(transcodeErr?.message || String(transcodeErr));
            }
        }
    } catch (err) {
        if (!errors.some((e) => e.includes(err?.message || ""))) {
            errors.push(`sc-api: ${err?.message || err}`);
        }
    }

    // Tier 2: yt-dlp CLI fallback if installed
    const ytdlpCmd = resolveYtDlpBinary();
    if (ytdlpCmd && targetUrl) {
        try {
            const proc = ChildProcess.spawn(
                ytdlpCmd,
                ["-f", "bestaudio/best", "-o", "-", "--no-playlist", "--no-warnings", "--quiet", targetUrl],
                { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
            );
            const inputStream = await waitForReadableFirstBytes(proc.stdout, 15000);
            return {
                inputStream,
                directUrl: null,
                alreadySeekedInSource: false,
                cleanupExtras: () => {
                    if (!proc.killed) {
                        try {
                            proc.kill("SIGKILL");
                        } catch {
                            // Ignore
                        }
                    }
                },
            };
        } catch (err) {
            errors.push(`yt-dlp: ${err?.message || err}`);
        }
    }

    throw new Error(`Unable to open SoundCloud audio stream (${errors.join(" | ") || "unknown error"})`);
}

function _setFetchImplForTest(fn) {
    customFetchImpl = fn || null;
}

function _resetClientIdCacheForTest() {
    cachedClientId = null;
    cachedClientIdAt = 0;
    clientIdInFlight = null;
}

module.exports = {
    createSoundCloudTrack,
    parseSoundCloudUrl,
    discoverSoundCloudClientId,
    searchSoundCloudTracks,
    resolveSoundCloudUrl,
    openSoundCloudStream,
    _setFetchImplForTest,
    _resetClientIdCacheForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
