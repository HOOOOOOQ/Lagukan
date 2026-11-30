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
        const regex = /<script[^>]+src=["'](https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js)["']/gi;
        let match;
        while ((match = regex.exec(html)) !== null) {
            scriptUrls.push(match[1]);
        }

        // App bundle containing client_id is normally near the end of SoundCloud's asset scripts
        const orderedScripts = scriptUrls.reverse().slice(0, 8);
        for (const scriptUrl of orderedScripts) {
            try {
                const jsRes = await fetchFn(scriptUrl, {
                    headers: SC_WEB_HEADERS,
                    signal: AbortSignal.timeout(6000),
                });
                if (!jsRes.ok) continue;
                const jsText = await jsRes.text();
                const idMatch = /client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']/.exec(jsText);
                if (idMatch?.[1]) {
                    cachedClientId = idMatch[1];
                    cachedClientIdAt = Date.now();
                    return cachedClientId;
                }
            } catch {
                // Try next asset script
            }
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

async function resolveSoundCloudUrl(rawUrl, options = {}) {
    const requester = options.requester;
    const maxTracks = Math.min(Math.max(Number.parseInt(process.env.MAX_PLAYLIST_TRACKS || "500", 10) || 500, 20), 1000);
    let targetUrl = String(rawUrl || "").trim();

    // Safely resolve on.soundcloud.com short links
    const parsedMeta = parseSoundCloudUrl(targetUrl);
    if (parsedMeta?.isShortLink) {
        try {
            const fetchFn = getFetch();
            const res = await fetchFn(targetUrl, {
                method: "HEAD",
                redirect: "follow",
                headers: SC_WEB_HEADERS,
                signal: AbortSignal.timeout(5000),
            });
            if (res.url) {
                targetUrl = assertSafeExternalHttpUrl(res.url);
            }
        } catch (err) {
            Logger.debug(`[DirectSoundCloud] Short link resolve failed: ${err?.message || err}`);
        }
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

async function openSoundCloudStream(track, options = {}) {
    const targetUrl = String(track?.realUri || track?.uri || "").trim();
    const trackId = /^\d+$/.test(String(track?.identifier || "")) ? String(track.identifier) : null;
    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const errors = [];

    // Tier 1: Pure Node.js SoundCloud API v2 transcoding stream
    try {
        const fetchFn = getFetch();
        const endpoint = trackId
            ? (cid) => `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(trackId)}?client_id=${encodeURIComponent(cid)}`
            : (cid) => `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl)}&client_id=${encodeURIComponent(cid)}`;

        const { data: meta, clientId } = await scApiGetJson(endpoint);
        const transcodings = selectPreferredTranscoding(meta?.media?.transcodings, preferOpusDirect);

        if (!transcodings.length) {
            throw new Error("SoundCloud track has no available audio transcoding.");
        }

        for (const transcoding of transcodings) {
            try {
                const separator = transcoding.url.includes("?") ? "&" : "?";
                const mediaReqUrl = assertSafeExternalHttpUrl(`${transcoding.url}${separator}client_id=${encodeURIComponent(clientId)}`);
                const mediaRes = await fetchFn(mediaReqUrl, {
                    headers: SC_WEB_HEADERS,
                    signal: AbortSignal.timeout(7000),
                });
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

                // HLS (.m3u8) -> validate playlist responds with #EXTM3U before handing directUrl to FFmpeg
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
                    return {
                        inputStream: null,
                        directUrl: streamUrl,
                        alreadySeekedInSource: false,
                        cleanupExtras: null,
                    };
                }
            } catch (transcodeErr) {
                errors.push(transcodeErr?.message || String(transcodeErr));
            }
        }
    } catch (err) {
        errors.push(`sc-api: ${err?.message || err}`);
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
