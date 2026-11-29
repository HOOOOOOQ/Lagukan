const ChildProcess = require("child_process");
const { Readable } = require("stream");
const { RainlinkTrack, RainlinkSearchResultType } = require("rainlink");
const { Ytdl, Quality, SearchType, chooseFormat, parseVideoId, parsePlaylistId } = require("@distube/ytdl-core");
const { Innertube } = require("youtubei.js");
const yts = require("yt-search");
const { resolveYtDlpBinary, waitForReadableFirstBytes } = require("./audioPipeline.js");
const Logger = require("../../utils/logger");

const VIDEO_INFO_CACHE_TTL_MS = 120 * 1000;
const MAX_VIDEO_CACHE_ENTRIES = 60;

const videoInfoCache = new Map();
let sharedYtdl = null;
let sharedInnertubePromise = null;

function getYtdlClient() {
    if (!sharedYtdl) {
        sharedYtdl = new Ytdl({
            country: String(process.env.YOUTUBE_COUNTRY || "US").trim() || "US",
            lang: String(process.env.YOUTUBE_LANG || "en").trim() || "en",
            cookie: String(process.env.YOUTUBE_COOKIE || "").trim() || undefined,
            timeoutMs: 15000,
        });
    }
    return sharedYtdl;
}

async function getInnertubeClient() {
    if (!sharedInnertubePromise) {
        sharedInnertubePromise = Innertube.create({
            generate_session_locally: true,
        }).catch((err) => {
            sharedInnertubePromise = null;
            throw err;
        });
    }
    return sharedInnertubePromise;
}

function getCachedVideoInfo(videoId) {
    if (!videoId) return null;
    const entry = videoInfoCache.get(String(videoId));
    if (!entry) return null;
    if (Date.now() - entry.cachedAt > VIDEO_INFO_CACHE_TTL_MS) {
        videoInfoCache.delete(String(videoId));
        return null;
    }
    return entry.info;
}

function setCachedVideoInfo(videoId, info) {
    if (!videoId || !info) return;
    if (videoInfoCache.size >= MAX_VIDEO_CACHE_ENTRIES) {
        const oldestKey = videoInfoCache.keys().next().value;
        if (oldestKey) videoInfoCache.delete(oldestKey);
    }
    videoInfoCache.set(String(videoId), { info, cachedAt: Date.now() });
}

function pickBestThumbnail(thumbnails, fallbackVideoId = null) {
    if (Array.isArray(thumbnails) && thumbnails.length > 0) {
        const sorted = [...thumbnails].filter((t) => t?.url).sort((a, b) => Number(b.width || 0) - Number(a.width || 0));
        if (sorted[0]?.url) return sorted[0].url;
    }
    if (fallbackVideoId && /^[A-Za-z0-9_-]{11}$/.test(String(fallbackVideoId))) {
        return `https://i.ytimg.com/vi/${fallbackVideoId}/hqdefault.jpg`;
    }
    return null;
}

function parseYoutubeUrl(rawUrl) {
    const str = String(rawUrl || "").trim();
    if (!str) return null;

    let parsed;
    try {
        parsed = new URL(str);
    } catch {
        return null;
    }

    const host = parsed.hostname.toLowerCase();
    const isYtHost =
        host === "youtu.be" ||
        host === "youtube.com" ||
        host.endsWith(".youtube.com") ||
        host === "music.youtube.com";
    if (!isYtHost) return null;

    let videoId = null;
    try {
        videoId = parseVideoId(str);
    } catch {
        videoId = null;
    }

    if (!videoId) {
        const pathMatch = /^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/i.exec(parsed.pathname);
        if (pathMatch?.[1]) videoId = pathMatch[1];
    }
    if (!videoId && host === "youtu.be") {
        const shortId = parsed.pathname.replace(/^\/+/, "").split("/")[0];
        if (/^[A-Za-z0-9_-]{11}$/.test(shortId)) videoId = shortId;
    }
    if (!videoId) {
        const vParam = parsed.searchParams.get("v");
        if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) videoId = vParam;
    }

    let listId = parsed.searchParams.get("list") || null;
    if (!listId) {
        try {
            listId = parsePlaylistId(str);
        } catch {
            listId = null;
        }
    }

    const isYoutubeMusic = host === "music.youtube.com";
    const isPlaylistPath = /^\/playlist\/?$/i.test(parsed.pathname);
    const isMixList = Boolean(listId && /^RD/i.test(listId));

    return {
        url: str,
        videoId: videoId || null,
        listId: listId || null,
        isYoutubeMusic,
        isPlaylistPath,
        isMixList,
    };
}

function encodeDirectToken(payload) {
    try {
        return "direct:" + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    } catch {
        return `direct:${String(payload?.id || payload?.uri || "track")}`;
    }
}

/**
 * Builds a RainlinkTrack-compatible instance backed by the Direct Voice engine so
 * every Lagukan subsystem (`queue`, `nowPlayingManager`, `musicSourceResolver`, `stats`,
 * `profile666Engine`) works identically without Lavalink.
 */
function createDirectTrack(meta, requester) {
    const sourceName = String(meta.sourceName || meta.source || "youtube");
    const identifier = String(meta.identifier || meta.id || meta.uri || "unknown");
    const uri = String(meta.uri || meta.url || "");
    const durationMs = Math.max(0, Number(meta.duration || 0));
    const isStream = Boolean(meta.isStream);
    const encoded = encodeDirectToken({
        v: 1,
        id: identifier,
        uri,
        source: sourceName,
    });

    const track = new RainlinkTrack(
        {
            encoded,
            info: {
                identifier,
                isSeekable: !isStream,
                author: String(meta.author || "Unknown"),
                length: durationMs,
                isStream,
                position: 0,
                title: String(meta.title || "Unknown Title"),
                uri,
                artworkUrl: meta.artworkUrl || null,
                isrc: meta.isrc || null,
                sourceName,
            },
            pluginInfo: {
                originalSource: meta.originalSource || null,
                originalUri: meta.originalUri || null,
                albumName: meta.albumName || null,
                genre: meta.genre || null,
                isMetadataOnly: Boolean(meta.isMetadataOnly),
                resolvedVia: meta.resolvedVia || sourceName,
            },
        },
        requester,
        "direct/voice",
    );

    track.realUri = meta.realUri || uri;
    track.resolver = async function directTrackResolver() {
        return this;
    };

    return track;
}

function mapYtdlSummaryToTrack(item, sourceName, requester) {
    if (!item?.id || !item?.title) return null;
    const isLive = Boolean(item.isLive);
    const lengthSec = Number(item.lengthSeconds || 0);
    const uri = item.url || (sourceName === "youtubeMusic" ? `https://music.youtube.com/watch?v=${item.id}` : `https://www.youtube.com/watch?v=${item.id}`);

    return createDirectTrack(
        {
            identifier: item.id,
            title: item.title,
            author: item.author?.name || "Unknown",
            duration: isLive ? 0 : Math.max(0, Math.round(lengthSec * 1000)),
            isStream: isLive,
            uri,
            artworkUrl: pickBestThumbnail(item.thumbnails, item.id),
            sourceName,
        },
        requester,
    );
}

function mapInnertubeItemToTrack(item, sourceName, requester) {
    if (!item) return null;
    const id = item.id || item.video_id;
    const title = item.title?.text || item.title?.toString?.() || (typeof item.title === "string" ? item.title : null);
    if (!id || !title) return null;

    let author = "Unknown";
    if (Array.isArray(item.artists) && item.artists.length > 0) {
        author = item.artists
            .map((a) => a?.name)
            .filter(Boolean)
            .join(", ");
    } else if (item.author?.name) {
        author = item.author.name;
    } else if (typeof item.author === "string") {
        author = item.author;
    }

    const durationSec = Number(item.duration?.seconds || item.length_seconds || 0);
    const isLive = Boolean(item.is_live || item.duration?.text === "LIVE");
    const uri = sourceName === "youtubeMusic" ? `https://music.youtube.com/watch?v=${id}` : `https://www.youtube.com/watch?v=${id}`;

    return createDirectTrack(
        {
            identifier: id,
            title: String(title),
            author: String(author || "Unknown"),
            duration: isLive ? 0 : Math.max(0, Math.round(durationSec * 1000)),
            isStream: isLive,
            uri,
            artworkUrl: pickBestThumbnail(item.thumbnails || item.thumbnail?.contents || item.thumbnail, id),
            sourceName,
        },
        requester,
    );
}

function mapYtSearchItemToTrack(item, sourceName, requester) {
    const id = item?.videoId;
    const title = item?.title;
    if (!id || !title) return null;
    if (/^\[(Deleted|Private) video\]$/i.test(String(title).trim())) return null;

    const durationSec = Number(item.duration?.seconds ?? item.seconds ?? 0);
    const isLive = Boolean(item.live) || String(item.timestamp || "").toUpperCase() === "LIVE";

    return createDirectTrack(
        {
            identifier: id,
            title,
            author: item.author?.name || "Unknown",
            duration: isLive ? 0 : Math.max(0, Math.round(durationSec * 1000)),
            isStream: isLive,
            uri: item.url || `https://www.youtube.com/watch?v=${id}`,
            artworkUrl: item.thumbnail || item.image || pickBestThumbnail(null, id),
            sourceName,
        },
        requester,
    );
}

function runYtDlpJson(args, timeoutMs = 15000) {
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

async function searchTracks(rawQuery, options = {}) {
    const requester = options.requester;
    const limit = Math.min(Math.max(Number(options.limit || 10), 1), 25);

    let cleanQuery = String(rawQuery || "").trim();
    let engine = String(options.engine || "youtubeMusic");

    if (/^directSearch=/i.test(cleanQuery)) {
        cleanQuery = cleanQuery.slice("directSearch=".length).trim();
    }
    if (/^ytmsearch:/i.test(cleanQuery)) {
        engine = "youtubeMusic";
        cleanQuery = cleanQuery.slice("ytmsearch:".length).trim();
    } else if (/^ytsearch:/i.test(cleanQuery)) {
        engine = "youtube";
        cleanQuery = cleanQuery.slice("ytsearch:".length).trim();
    } else if (/^scsearch:/i.test(cleanQuery)) {
        engine = "soundcloud";
        cleanQuery = cleanQuery.slice("scsearch:".length).trim();
    }

    if (!cleanQuery) {
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    if (engine === "soundcloud") {
        const raw = await runYtDlpJson(["--flat-playlist", "--dump-json", "--no-warnings", `scsearch${limit}:${cleanQuery}`]);
        if (raw) {
            const tracks = raw
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => {
                    try {
                        const obj = JSON.parse(line);
                        if (!obj?.url && !obj?.webpage_url) return null;
                        return createDirectTrack(
                            {
                                identifier: String(obj.id || obj.webpage_url || obj.url),
                                title: obj.title || "SoundCloud Track",
                                author: obj.uploader || obj.channel || "Unknown",
                                duration: Math.max(0, Math.round(Number(obj.duration || 0) * 1000)),
                                isStream: false,
                                uri: obj.webpage_url || obj.url,
                                artworkUrl: obj.thumbnail || null,
                                sourceName: "soundcloud",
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

    const sourceLabel = engine === "youtube" ? "youtube" : "youtubeMusic";
    const ytdl = getYtdlClient();

    // Tier 1: @distube/ytdl-core discovery
    try {
        const results = await ytdl.search(cleanQuery, {
            type: sourceLabel === "youtubeMusic" ? SearchType.Song : SearchType.Video,
            limit,
        });
        const tracks = (results || []).map((item) => mapYtdlSummaryToTrack(item, sourceLabel, requester)).filter(Boolean);
        if (tracks.length > 0) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] ytdl.search (${sourceLabel}) failed: ${err?.message || err}`);
    }

    // Tier 2: youtubei.js InnerTube
    try {
        const yt = await getInnertubeClient();
        if (sourceLabel === "youtubeMusic" && yt?.music?.search) {
            const res = await yt.music.search(cleanQuery, { type: "song" });
            const shelf = res?.songs?.contents || res?.results || [];
            const tracks = shelf.slice(0, limit).map((item) => mapInnertubeItemToTrack(item, "youtubeMusic", requester)).filter(Boolean);
            if (tracks.length > 0) {
                return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
            }
        }
        const vidRes = await yt.search(cleanQuery, { type: "video" });
        const vidItems = (vidRes?.videos || vidRes?.results || []).slice(0, limit);
        const tracks = vidItems.map((item) => mapInnertubeItemToTrack(item, sourceLabel, requester)).filter(Boolean);
        if (tracks.length > 0) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] youtubei.js search failed: ${err?.message || err}`);
    }

    // Tier 3: yt-search
    try {
        const ytsRes = await yts(cleanQuery);
        const tracks = (ytsRes?.videos || [])
            .slice(0, limit)
            .map((v) => mapYtSearchItemToTrack(v, sourceLabel, requester))
            .filter(Boolean);
        if (tracks.length > 0) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] yt-search failed: ${err?.message || err}`);
    }

    // Tier 4: yt-dlp CLI fallback if available
    const ytdlpRaw = await runYtDlpJson(["--flat-playlist", "--dump-json", "--no-warnings", `ytsearch${limit}:${cleanQuery}`]);
    if (ytdlpRaw) {
        const tracks = ytdlpRaw
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
                try {
                    const obj = JSON.parse(line);
                    const id = obj.id;
                    if (!id || !obj.title) return null;
                    return createDirectTrack(
                        {
                            identifier: id,
                            title: obj.title,
                            author: obj.uploader || obj.channel || "Unknown",
                            duration: Math.max(0, Math.round(Number(obj.duration || 0) * 1000)),
                            isStream: Boolean(obj.is_live),
                            uri: obj.webpage_url || `https://www.youtube.com/watch?v=${id}`,
                            artworkUrl: obj.thumbnail || pickBestThumbnail(obj.thumbnails, id),
                            sourceName: sourceLabel,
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

async function resolveYoutubeVideo(videoId, sourceLabel, requester) {
    const ytdl = getYtdlClient();

    // Tier 1: @distube/ytdl-core getInfo (cached for immediate playback!)
    try {
        const info = getCachedVideoInfo(videoId) || (await ytdl.getInfo(videoId));
        if (info?.videoDetails) {
            setCachedVideoInfo(videoId, info);
            const d = info.videoDetails;
            const track = createDirectTrack(
                {
                    identifier: d.id || videoId,
                    title: d.title,
                    author: d.author?.name || "Unknown",
                    duration: d.isLive ? 0 : Math.max(0, Math.round(Number(d.lengthSeconds || 0) * 1000)),
                    isStream: Boolean(d.isLive),
                    uri:
                        d.url ||
                        (sourceLabel === "youtubeMusic"
                            ? `https://music.youtube.com/watch?v=${videoId}`
                            : `https://www.youtube.com/watch?v=${videoId}`),
                    artworkUrl: pickBestThumbnail(d.thumbnails, videoId),
                    sourceName: sourceLabel,
                },
                requester,
            );
            return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] ytdl.getInfo(${videoId}) failed: ${err?.message || err}`);
    }

    // Tier 2: youtubei.js
    try {
        const yt = await getInnertubeClient();
        const info = await yt.getBasicInfo(videoId);
        const bi = info?.basic_info;
        if (bi?.title) {
            const isLive = Boolean(bi.is_live);
            const track = createDirectTrack(
                {
                    identifier: bi.id || videoId,
                    title: bi.title,
                    author: bi.author || bi.channel?.name || "Unknown",
                    duration: isLive ? 0 : Math.max(0, Math.round(Number(bi.duration || 0) * 1000)),
                    isStream: isLive,
                    uri:
                        sourceLabel === "youtubeMusic"
                            ? `https://music.youtube.com/watch?v=${videoId}`
                            : `https://www.youtube.com/watch?v=${videoId}`,
                    artworkUrl: pickBestThumbnail(bi.thumbnail, videoId),
                    sourceName: sourceLabel,
                },
                requester,
            );
            return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] youtubei.js getBasicInfo(${videoId}) failed: ${err?.message || err}`);
    }

    // Tier 3: yt-search
    try {
        const vid = await yts({ videoId });
        if (vid?.title) {
            const track = mapYtSearchItemToTrack(vid, sourceLabel, requester);
            if (track) return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] yt-search({videoId:${videoId}}) failed: ${err?.message || err}`);
    }

    // Tier 4: YouTube oEmbed metadata
    try {
        const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`, {
            signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
            const meta = await res.json();
            if (meta?.title) {
                const track = createDirectTrack(
                    {
                        identifier: videoId,
                        title: meta.title,
                        author: meta.author_name || "Unknown",
                        duration: 0,
                        isStream: false,
                        uri: `https://www.youtube.com/watch?v=${videoId}`,
                        artworkUrl: meta.thumbnail_url || pickBestThumbnail(null, videoId),
                        sourceName: sourceLabel,
                    },
                    requester,
                );
                return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
            }
        }
    } catch {
        // Ignore oEmbed failure
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function resolveYoutubePlaylist(listId, url, sourceLabel, requester) {
    const maxTracks = Math.min(Math.max(Number.parseInt(process.env.MAX_PLAYLIST_TRACKS || "500", 10) || 500, 20), 1000);
    const ytdl = getYtdlClient();

    // Tier 1: @distube/ytdl-core getPlaylist
    try {
        const playlist = await ytdl.getPlaylist(url || listId, { limit: maxTracks });
        const tracks = (playlist?.videos || []).map((v) => mapYtdlSummaryToTrack(v, sourceLabel, requester)).filter(Boolean);
        if (tracks.length > 0) {
            return {
                playlistName: playlist.title || "YouTube Playlist",
                tracks,
                type: RainlinkSearchResultType.PLAYLIST,
            };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] ytdl.getPlaylist(${listId}) failed: ${err?.message || err}`);
    }

    // Tier 2: youtubei.js getPlaylist (with pagination up to maxTracks)
    try {
        const yt = await getInnertubeClient();
        let pl = await yt.getPlaylist(listId);
        const collected = [...(pl?.videos || pl?.items || [])];
        let pages = 0;
        while (pl?.has_continuation && collected.length < maxTracks && pages < 8) {
            pl = await pl.getContinuation();
            pages += 1;
            collected.push(...(pl?.videos || pl?.items || []));
        }
        const tracks = collected
            .slice(0, maxTracks)
            .map((v) => mapInnertubeItemToTrack(v, sourceLabel, requester))
            .filter(Boolean);
        if (tracks.length > 0) {
            return {
                playlistName: pl?.info?.title || "YouTube Playlist",
                tracks,
                type: RainlinkSearchResultType.PLAYLIST,
            };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] youtubei.js getPlaylist(${listId}) failed: ${err?.message || err}`);
    }

    // Tier 3: yt-search({ listId })
    try {
        const list = await yts({ listId });
        const tracks = (list?.videos || [])
            .slice(0, maxTracks)
            .map((v) => mapYtSearchItemToTrack(v, sourceLabel, requester))
            .filter(Boolean);
        if (tracks.length > 0) {
            return {
                playlistName: list.title || "YouTube Playlist",
                tracks,
                type: RainlinkSearchResultType.PLAYLIST,
            };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] yt-search({listId:${listId}}) failed: ${err?.message || err}`);
    }

    // Tier 4: yt-dlp CLI fallback
    const raw = await runYtDlpJson(["--flat-playlist", "--dump-single-json", "--playlist-end", String(maxTracks), "--no-warnings", url]);
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
            const tracks = entries
                .map((e) =>
                    e?.id && e?.title
                        ? createDirectTrack(
                              {
                                  identifier: e.id,
                                  title: e.title,
                                  author: e.uploader || e.channel || "Unknown",
                                  duration: Math.max(0, Math.round(Number(e.duration || 0) * 1000)),
                                  isStream: Boolean(e.is_live),
                                  uri: e.url || `https://www.youtube.com/watch?v=${e.id}`,
                                  artworkUrl: pickBestThumbnail(e.thumbnails, e.id),
                                  sourceName: sourceLabel,
                              },
                              requester,
                          )
                        : null,
                )
                .filter(Boolean);
            if (tracks.length > 0) {
                return {
                    playlistName: parsed.title || "YouTube Playlist",
                    tracks,
                    type: RainlinkSearchResultType.PLAYLIST,
                };
            }
        } catch {
            // Ignore malformed JSON
        }
    }

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function resolveYoutubeMixOrRelated(videoId, sourceLabel, requester) {
    const ytdl = getYtdlClient();

    try {
        const [seedRes, related] = await Promise.all([
            resolveYoutubeVideo(videoId, sourceLabel, requester),
            ytdl.getRelated(videoId, { music: sourceLabel === "youtubeMusic" }).catch(() => []),
        ]);
        const seedTrack = seedRes?.tracks?.[0] || null;
        const relatedTracks = (related || []).map((item) => mapYtdlSummaryToTrack(item, sourceLabel, requester)).filter(Boolean);
        const tracks = [seedTrack, ...relatedTracks].filter(Boolean);
        if (tracks.length > 0) {
            return {
                playlistName: seedTrack?.title ? `Mix - ${seedTrack.title}` : "YouTube Radio Mix",
                tracks,
                type: tracks.length > 1 ? RainlinkSearchResultType.PLAYLIST : RainlinkSearchResultType.TRACK,
            };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] getRelated(${videoId}) failed: ${err?.message || err}`);
    }

    return resolveYoutubeVideo(videoId, sourceLabel, requester);
}

async function resolveUrl(rawUrl, options = {}) {
    const requester = options.requester;
    const url = String(rawUrl || "").replace(/^directSearch=/i, "").trim();

    // 1. YouTube / YouTube Music URLs (videos, shorts, live, playlists, radio mixes)
    const ytParsed = parseYoutubeUrl(url);
    if (ytParsed) {
        const sourceLabel = ytParsed.isYoutubeMusic ? "youtubeMusic" : "youtube";

        if (ytParsed.isMixList && ytParsed.videoId) {
            return resolveYoutubeMixOrRelated(ytParsed.videoId, sourceLabel, requester);
        }
        if (ytParsed.listId && (ytParsed.isPlaylistPath || !ytParsed.videoId || !ytParsed.isMixList)) {
            const plRes = await resolveYoutubePlaylist(ytParsed.listId, ytParsed.url, sourceLabel, requester);
            if (plRes?.tracks?.length > 0) {
                return plRes;
            }
            // Fall back to the single video if playlist was private/unresolvable
            if (ytParsed.videoId) {
                return resolveYoutubeVideo(ytParsed.videoId, sourceLabel, requester);
            }
            return plRes;
        }
        if (ytParsed.videoId) {
            return resolveYoutubeVideo(ytParsed.videoId, sourceLabel, requester);
        }
        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    // 2. SoundCloud / Bandcamp URLs via yt-dlp or oEmbed -> YouTube mirror
    if (/^https?:\/\/(?:(?:www|m|on)\.)?soundcloud\.com\/.+/i.test(url) || /^https?:\/\/[a-z0-9-]+\.bandcamp\.com\//i.test(url)) {
        const maxTracks = Math.min(Math.max(Number.parseInt(process.env.MAX_PLAYLIST_TRACKS || "500", 10) || 500, 20), 1000);
        const isSc = /soundcloud\.com/i.test(url);
        const sourceLabel = isSc ? "soundcloud" : "bandcamp";

        const raw = await runYtDlpJson(["--flat-playlist", "--dump-single-json", "--playlist-end", String(maxTracks), "--no-warnings", url]);
        if (raw) {
            try {
                const obj = JSON.parse(raw);
                if (Array.isArray(obj?.entries) && obj.entries.length > 0) {
                    const tracks = obj.entries
                        .map((e) =>
                            e?.title
                                ? createDirectTrack(
                                      {
                                          identifier: String(e.id || e.url || e.title),
                                          title: e.title,
                                          author: e.uploader || e.artist || "Unknown",
                                          duration: Math.max(0, Math.round(Number(e.duration || 0) * 1000)),
                                          isStream: false,
                                          uri: e.webpage_url || e.url || url,
                                          artworkUrl: e.thumbnail || null,
                                          sourceName: sourceLabel,
                                      },
                                      requester,
                                  )
                                : null,
                        )
                        .filter(Boolean);
                    if (tracks.length > 0) {
                        return { playlistName: obj.title || "Playlist", tracks, type: RainlinkSearchResultType.PLAYLIST };
                    }
                } else if (obj?.title) {
                    const track = createDirectTrack(
                        {
                            identifier: String(obj.id || url),
                            title: obj.title,
                            author: obj.uploader || obj.artist || "Unknown",
                            duration: Math.max(0, Math.round(Number(obj.duration || 0) * 1000)),
                            isStream: Boolean(obj.is_live),
                            uri: obj.webpage_url || url,
                            artworkUrl: obj.thumbnail || null,
                            sourceName: sourceLabel,
                        },
                        requester,
                    );
                    return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
                }
            } catch {
                // Fall through to oEmbed fallback
            }
        }

        if (isSc) {
            try {
                const oembedRes = await fetch(`https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
                    signal: AbortSignal.timeout(5000),
                });
                if (oembedRes.ok) {
                    const meta = await oembedRes.json();
                    const q = [meta.author_name, meta.title].filter(Boolean).join(" - ");
                    if (q) {
                        const mirrored = await searchTracks(q, { engine: "youtubeMusic", limit: 3, requester });
                        if (mirrored?.tracks?.length) {
                            const chosen = mirrored.tracks[0];
                            chosen.pluginInfo = {
                                ...(chosen.pluginInfo || {}),
                                originalSource: "soundcloud",
                                originalUri: url,
                                resolvedVia: "youtubeMusic",
                            };
                            return { playlistName: undefined, tracks: [chosen], type: RainlinkSearchResultType.TRACK };
                        }
                    }
                }
            } catch {
                // Ignore oEmbed failure
            }
        }

        return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
    }

    // 3. Direct HTTP/HTTPS Audio URL (.mp3, .ogg, .flac, .m4a, .m3u8, etc.)
    if (/^https?:\/\/\S+$/i.test(url)) {
        let filename = "Direct Audio Stream";
        try {
            const parsed = new URL(url);
            const seg = parsed.pathname.split("/").filter(Boolean).pop();
            if (seg) filename = decodeURIComponent(seg);
        } catch {
            // Keep default label
        }
        const isLive = /\.m3u8(?:$|\?)/i.test(url);
        const track = createDirectTrack(
            {
                identifier: url,
                title: filename,
                author: "Direct Audio",
                duration: 0,
                isStream: isLive,
                uri: url,
                artworkUrl: null,
                sourceName: "http",
            },
            requester,
        );
        return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
    }

    return searchTracks(url, options);
}

/**
 * Opens an audio stream for playback on `@discordjs/voice`.
 * Automatically cascades across:
 *   1. `@distube/ytdl-core` (SABR + PoToken + range retries)
 *   2. `youtubei.js` InnerTube stream
 *   3. `yt-dlp` CLI pipe (when installed)
 * Validates that real audio bytes arrive BEFORE returning so upstream errors trigger fallback cleanly.
 */
async function openTrackStream(track, options = {}) {
    const startTimeMs = Math.max(0, Number(options.startTimeMs || 0));
    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const targetUrl = String(track?.realUri || track?.uri || "").trim();

    if (!targetUrl) {
        throw new Error("Track has no playable URI.");
    }

    // Direct HTTP / HLS audio URLs -> FFmpeg streams directly via HTTP reconnect flags
    if (track?.source === "http") {
        return {
            inputStream: null,
            directUrl: targetUrl,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    }

    const ytParsed = parseYoutubeUrl(targetUrl);
    const videoId = ytParsed?.videoId || (/^[A-Za-z0-9_-]{11}$/.test(String(track?.identifier || "")) ? track.identifier : null);

    // SoundCloud / Bandcamp -> yt-dlp stdout pipe
    if (!videoId) {
        const ytdlpCmd = resolveYtDlpBinary();
        if (!ytdlpCmd) {
            throw new Error(`No stream extractor available for non-YouTube URL (${track?.source || "unknown"}). Install yt-dlp to stream it directly.`);
        }
        const proc = ChildProcess.spawn(ytdlpCmd, ["-f", "bestaudio", "-o", "-", "--no-playlist", "--no-warnings", "--quiet", targetUrl], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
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
    }

    const errors = [];

    // Tier 1: @distube/ytdl-core
    try {
        const ytdl = getYtdlClient();
        const info = getCachedVideoInfo(videoId) || (await ytdl.getInfo(videoId));
        setCachedVideoInfo(videoId, info);

        const criteriaList = preferOpusDirect
            ? [
                  { hasAudio: true, hasVideo: false, container: "webm", audioCodec: "opus", isLive: false },
                  { hasAudio: true, hasVideo: false, isLive: false },
                  { hasAudio: true },
              ]
            : [{ hasAudio: true, hasVideo: false, isLive: false }, { hasAudio: true, isLive: false }, { hasAudio: true }];

        const format = chooseFormat(info.formats, {
            quality: Quality.HighestAudio,
            filter: criteriaList,
        });

        // `@distube/ytdl-core` rejects `startTimeMs` when `format.url` is set; only pass it for SABR formats!
        const useSourceSeek = startTimeMs > 0 && !format.url && !format.isLive && !info.videoDetails?.isLive;
        const rawStream = ytdl.download(info, {
            format,
            ...(useSourceSeek ? { startTimeMs } : {}),
        });

        const inputStream = await waitForReadableFirstBytes(rawStream, 14000);
        return {
            inputStream,
            directUrl: null,
            alreadySeekedInSource: useSourceSeek,
            cleanupExtras: null,
        };
    } catch (err) {
        errors.push(`ytdl-core: ${err?.message || err}`);
        Logger.debug(`[DirectYouTube] Tier 1 stream failed (${videoId}): ${err?.message || err}`);
    }

    // Tier 2: youtubei.js download()
    try {
        const yt = await getInnertubeClient();
        const webStream = await yt.download(videoId, {
            type: "audio",
            quality: "best",
            format: preferOpusDirect ? "webm" : "any",
        });
        const nodeStream = Readable.fromWeb(webStream);
        const inputStream = await waitForReadableFirstBytes(nodeStream, 14000);
        return {
            inputStream,
            directUrl: null,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    } catch (err) {
        errors.push(`youtubei.js: ${err?.message || err}`);
        Logger.debug(`[DirectYouTube] Tier 2 stream failed (${videoId}): ${err?.message || err}`);
    }

    // Tier 3: yt-dlp CLI fallback (if installed)
    const ytdlpCmd = resolveYtDlpBinary();
    if (ytdlpCmd) {
        try {
            const proc = ChildProcess.spawn(
                ytdlpCmd,
                ["-f", "bestaudio/best", "-o", "-", "--no-playlist", "--no-warnings", "--quiet", `https://www.youtube.com/watch?v=${videoId}`],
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

    throw new Error(`Unable to open YouTube audio stream (${errors.join(" | ")})`);
}

module.exports = {
    parseYoutubeUrl,
    encodeDirectToken,
    createDirectTrack,
    searchTracks,
    resolveUrl,
    openTrackStream,
    getYtdlClient,
    getInnertubeClient,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
