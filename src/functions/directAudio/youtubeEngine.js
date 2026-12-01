const ChildProcess = require("child_process");
const vm = require("vm");
const { Readable } = require("stream");
const { RainlinkTrack, RainlinkSearchResultType } = require("rainlink");
const { Ytdl, Client, Quality, SearchType, chooseFormat, createPoTokenProvider, parseVideoId, parsePlaylistId } = require("@distube/ytdl-core");
const { Innertube, Platform, Constants, Log } = require("youtubei.js");
const yts = require("yt-search");
const { resolveYtDlpBinary, waitForReadableFirstBytes } = require("./audioPipeline.js");
const {
    ensureYtDlpBinary,
    openYtDlpAudioStream,
    searchYtDlp,
    getYtDlpInfo,
    resolveYtDlpPath: resolveYtDlpPathForMetadata,
    describeYtDlpFailure,
} = require("./ytdlpEngine.js");
const {
    parseSoundCloudUrl,
    searchSoundCloudTracks,
    resolveSoundCloudUrl,
    openSoundCloudStream,
} = require("./soundcloudEngine.js");
const {
    openAudiusStream,
    resolveBandcampUrl,
    openBandcampStream,
} = require("./openMusicProviders.js");
const { openExternalAudioConverterStream } = require("./externalConverter.js");
const Logger = require("../../utils/logger");

const VIDEO_INFO_CACHE_TTL_MS = 120 * 1000;
const MAX_VIDEO_CACHE_ENTRIES = 60;
const INSTANCE_CACHE_TTL_MS = 30 * 60 * 1000;
const BOT_FLAG_TTL_MS = 10 * 60 * 1000;
const PLAYER_SOLVER_FAIL_TTL_MS = 15 * 60 * 1000;
const RANGED_CHUNK_SIZE = 8 * 1024 * 1024;
const DESKTOP_CHROME_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const DEFAULT_INNERTUBE_PO_TOKEN_CLIENTS = [
    "MWEB",
    "WEB_EMBEDDED",
    "TV_EMBEDDED",
    "TV",
    "YTMUSIC",
];

const DEFAULT_PIPED_INSTANCES = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
    "https://pipedapi.in.projectsegfau.lt",
    "https://pipedapi.ducks.party",
];

const DEFAULT_INVIDIOUS_INSTANCES = [
    "https://inv.nadeko.net",
    "https://invidious.nerdvpn.de",
    "https://yewtu.be",
    "https://invidious.protokolla.fi",
    "https://iv.melmac.space",
];

const videoInfoCache = new Map();
let sharedDiscoveryYtdl = null;
let sharedStreamYtdl = null;
let sharedBotGuardYtdl = null;
let sharedInnertubePromise = null;
let sharedPoTokenProviderPromise = null;
let cachedProxyFetch = undefined;
let cachedInvidiousInstances = null;
let cachedInvidiousAt = 0;
let cachedPipedInstances = null;
let cachedPipedAt = 0;
let evaluatorRegistered = false;
let ytBotFlaggedUntil = 0;
let ytPlayerSolverFailedUntil = 0;

function isYoutubeBotFlagged() {
    if (process.env.YOUTUBE_COOKIE || process.env.YOUTUBE_PROXY) {
        return false;
    }
    return Date.now() < ytBotFlaggedUntil;
}

function markYoutubeBotFlagged(durationMs = BOT_FLAG_TTL_MS) {
    ytBotFlaggedUntil = Math.max(ytBotFlaggedUntil, Date.now() + durationMs);
}

function _resetYoutubeHealthForTest() {
    ytBotFlaggedUntil = 0;
    ytPlayerSolverFailedUntil = 0;
}

function getProxyFetch() {
    if (cachedProxyFetch !== undefined) {
        return cachedProxyFetch;
    }
    const proxyUrl = String(
        process.env.YOUTUBE_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "",
    ).trim();
    if (!proxyUrl || !/^https?:\/\//i.test(proxyUrl)) {
        cachedProxyFetch = null;
        return null;
    }
    try {
        const { ProxyAgent, fetch: undiciFetch } = require("undici");
        const dispatcher = new ProxyAgent(proxyUrl);
        cachedProxyFetch = (url, init = {}) => undiciFetch(url, { ...init, dispatcher });
        return cachedProxyFetch;
    } catch (err) {
        Logger.debug(`[DirectYouTube] ProxyAgent initialization skipped: ${err?.message || err}`);
        cachedProxyFetch = null;
        return null;
    }
}

async function mintYouTubePoToken(videoId) {
    if (!videoId || String(process.env.YOUTUBE_PO_TOKEN_ENABLED || "").toLowerCase() === "false") {
        return null;
    }
    try {
        if (!sharedPoTokenProviderPromise) {
            const proxyFetch = getProxyFetch();
            sharedPoTokenProviderPromise = createPoTokenProvider({
                timeoutMs: 8000,
                ...(proxyFetch ? { fetch: proxyFetch } : {}),
            }).catch((err) => {
                sharedPoTokenProviderPromise = null;
                throw err;
            });
        }
        const provider = await sharedPoTokenProviderPromise;
        const token = await provider({ contentBinding: String(videoId) });
        return typeof token === "string" && token.length > 0 ? token : null;
    } catch (err) {
        Logger.debug(`[DirectYouTube] BotGuard PO token mint failed (${videoId}): ${err?.message || err}`);
        return null;
    }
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

function assertSafeHttpUrl(rawUrl) {
    const parsed = new URL(String(rawUrl));
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Unsupported URL protocol.");
    }
    if (isPrivateHost(parsed.hostname)) {
        throw new Error("Blocked private or internal host.");
    }
    return parsed.toString();
}

function ensureYoutubeJsEvaluator() {
    if (evaluatorRegistered) return;
    evaluatorRegistered = true;

    try {
        Log.setLevel(process.env.DEBUG === "true" ? Log.Level.WARNING : Log.Level.NONE);
    } catch {
        // Ignore if Log level cannot be updated
    }

    Platform.shim.eval = async (data, env = {}) => {
        const outputCode = typeof data === "string" ? data : data?.output;
        if (!outputCode) {
            throw new Error("No player evaluator code provided.");
        }

        const sandbox = Object.create(null);
        Object.assign(sandbox, {
            URL,
            URLSearchParams,
            TextDecoder,
            TextEncoder,
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            decodeURIComponent,
            encodeURIComponent,
            decodeURI,
            encodeURI,
            escape,
            unescape,
            console,
            location: {
                hash: "",
                host: "www.youtube.com",
                hostname: "www.youtube.com",
                href: "https://www.youtube.com/watch?v=",
                origin: "https://www.youtube.com",
                pathname: "/watch",
                port: "",
                protocol: "https:",
                search: "",
            },
            navigator: { userAgent: DESKTOP_CHROME_UA },
            document: {},
            XMLHttpRequest: { prototype: {} },
            ...env,
        });
        sandbox.window = sandbox;
        sandbox.self = sandbox;
        sandbox.globalThis = sandbox;

        const ctx = vm.createContext(sandbox);
        const result = vm.runInContext(`(() => {\n${outputCode}\n})()`, ctx, { timeout: 2500 });
        return result && typeof result === "object" && !Array.isArray(result) ? { ...result } : result;
    };
}

function readYoutubeCookieConfig() {
    const raw = String(process.env.YOUTUBE_COOKIE || "").trim();
    if (!raw) return undefined;
    if ((raw.endsWith(".txt") || raw.startsWith("/") || raw.startsWith("./")) && !raw.includes(";")) {
        try {
            const fs = require("fs");
            if (fs.existsSync(raw)) {
                const text = fs.readFileSync(raw, "utf8").trim();
                if (text) return text;
            }
        } catch {
            // Fall back to raw string
        }
    }
    return raw;
}

function getYtdlClient() {
    if (!sharedDiscoveryYtdl) {
        const cookie = readYoutubeCookieConfig();
        const proxyFetch = getProxyFetch();
        sharedDiscoveryYtdl = new Ytdl({
            country: String(process.env.YOUTUBE_COUNTRY || "US").trim() || "US",
            lang: String(process.env.YOUTUBE_LANG || "en").trim() || "en",
            cookie,
            ...(proxyFetch ? { fetch: proxyFetch } : {}),
            clients: cookie ? [Client.VisionOS, Client.WebEmbedded, Client.Tv] : [Client.VisionOS],
            timeoutMs: 12000,
        });
    }
    return sharedDiscoveryYtdl;
}

function getStreamYtdlClient() {
    if (!sharedStreamYtdl) {
        const cookie = readYoutubeCookieConfig();
        const proxyFetch = getProxyFetch();
        const enableSolver = String(process.env.YOUTUBE_ENABLE_YTDL_SOLVER || "").trim().toLowerCase() === "true";
        const clients = cookie || enableSolver ? [Client.VisionOS, Client.WebEmbedded, Client.Tv] : [Client.VisionOS];
        sharedStreamYtdl = new Ytdl({
            country: String(process.env.YOUTUBE_COUNTRY || "US").trim() || "US",
            lang: String(process.env.YOUTUBE_LANG || "en").trim() || "en",
            cookie,
            ...(proxyFetch ? { fetch: proxyFetch } : {}),
            clients,
            timeoutMs: 8000,
        });
    }
    return sharedStreamYtdl;
}

function getBotGuardYtdlClient() {
    if (!sharedBotGuardYtdl) {
        const cookie = readYoutubeCookieConfig();
        const proxyFetch = getProxyFetch();
        const clients = cookie
            ? [Client.Mweb, Client.WebMusic, Client.Tv, Client.WebEmbedded, Client.WebCreator]
            : [Client.Mweb, Client.WebMusic, Client.Tv, Client.WebEmbedded];
        sharedBotGuardYtdl = new Ytdl({
            country: String(process.env.YOUTUBE_COUNTRY || "US").trim() || "US",
            lang: String(process.env.YOUTUBE_LANG || "en").trim() || "en",
            cookie,
            ...(proxyFetch ? { fetch: proxyFetch } : {}),
            getPoToken: async (req) => {
                const token = await mintYouTubePoToken(req?.contentBinding);
                if (!token) throw new Error("PO token unavailable");
                return token;
            },
            clients,
            timeoutMs: 8000,
        });
    }
    return sharedBotGuardYtdl;
}

async function getInnertubeClient() {
    ensureYoutubeJsEvaluator();
    if (!sharedInnertubePromise) {
        const rawCookie = readYoutubeCookieConfig();
        const headerCookie = rawCookie && !rawCookie.includes("\n") ? rawCookie : undefined;
        const proxyFetch = getProxyFetch();
        sharedInnertubePromise = Innertube.create({
            generate_session_locally: true,
            ...(headerCookie ? { cookie: headerCookie } : {}),
            ...(proxyFetch ? { fetch: proxyFetch } : {}),
        })
            .catch(() =>
                Innertube.create({
                    generate_session_locally: true,
                    retrieve_player: false,
                    ...(headerCookie ? { cookie: headerCookie } : {}),
                    ...(proxyFetch ? { fetch: proxyFetch } : {}),
                }),
            )
            .catch((err) => {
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
    const uri =
        item.url || (sourceName === "youtubeMusic" ? `https://music.youtube.com/watch?v=${item.id}` : `https://www.youtube.com/watch?v=${item.id}`);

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

function mapYtDlpEntryToTrack(entry, sourceName, requester) {
    if (!entry) return null;
    const id = entry.id || parseVideoId(String(entry.webpage_url || entry.url || "")) || null;
    const title = entry.title || entry.fulltitle;
    if (!id || !title) return null;
    if (/^\[(Deleted|Private) video\]$/i.test(String(title).trim())) return null;

    const durationSec = Number(entry.duration || 0);
    const isLive = Boolean(entry.is_live || entry.live_status === "is_live");

    return createDirectTrack(
        {
            identifier: String(id),
            title: String(title),
            author: entry.uploader || entry.channel || entry.artist || "Unknown",
            duration: isLive ? 0 : Math.max(0, Math.round(durationSec * 1000)),
            isStream: isLive,
            uri: entry.webpage_url || entry.original_url || `https://www.youtube.com/watch?v=${id}`,
            artworkUrl: entry.thumbnail || pickBestThumbnail(entry.thumbnails, String(id)),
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
        return searchSoundCloudTracks(cleanQuery, { limit, requester });
    }

    const sourceLabel = engine === "youtube" ? "youtube" : "youtubeMusic";

    // For standard YouTube searches, yt-search scrapes public web results fast without InnerTube rate limits
    if (sourceLabel === "youtube") {
        try {
            const ytsRes = await yts(cleanQuery);
            const tracks = (ytsRes?.videos || [])
                .slice(0, limit)
                .map((v) => mapYtSearchItemToTrack(v, "youtube", requester))
                .filter(Boolean);
            if (tracks.length > 0) {
                return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
            }
        } catch (err) {
            Logger.debug(`[DirectYouTube] yt-search failed: ${err?.message || err}`);
        }
    }

    const ytdl = getYtdlClient();

    // Tier 2: yt-dlp CLI search (the extractor used by most working non-Lavalink bots)
    try {
        const ytdlpSearch = await searchYtDlp(cleanQuery, { limit, timeoutMs: 15000 });
        const tracks = (ytdlpSearch.entries || [])
            .map((entry) => mapYtDlpEntryToTrack(entry, sourceLabel, requester))
            .filter(Boolean);
        if (tracks.length > 0) {
            return { playlistName: undefined, tracks, type: RainlinkSearchResultType.SEARCH };
        }
        if (ytdlpSearch.error) {
            Logger.debug(`[DirectYouTube] yt-dlp search failed: ${ytdlpSearch.error.message}`);
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] yt-dlp search failed: ${err?.message || err}`);
    }

    // Tier 3: @distube/ytdl-core discovery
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

    // Tier 4: youtubei.js InnerTube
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

    // Tier 5: yt-search fallback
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

    return { playlistName: undefined, tracks: [], type: RainlinkSearchResultType.SEARCH };
}

async function resolveYoutubeVideo(videoId, sourceLabel, requester) {
    const ytdl = getStreamYtdlClient();

    // Tier 1: @distube/ytdl-core getInfo (VisionOS default — fast, no player.js solver needed)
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

    // Tier 2: yt-dlp metadata (still works when InnerTube/ytdl-core player data is blocked)
    if (resolveYtDlpPathForMetadata()) {
        try {
            const info = await getYtDlpInfo(`https://www.youtube.com/watch?v=${videoId}`, { timeoutMs: 12000 });
            if (info?.title) {
                const isLive = Boolean(info.is_live || info.live_status === "is_live");
                const track = createDirectTrack(
                    {
                        identifier: String(info.id || videoId),
                        title: String(info.title),
                        author: info.uploader || info.channel || info.artist || "Unknown",
                        duration: isLive ? 0 : Math.max(0, Math.round(Number(info.duration || 0) * 1000)),
                        isStream: isLive,
                        uri:
                            sourceLabel === "youtubeMusic"
                                ? `https://music.youtube.com/watch?v=${videoId}`
                                : `https://www.youtube.com/watch?v=${videoId}`,
                        artworkUrl: info.thumbnail || pickBestThumbnail(info.thumbnails, videoId),
                        sourceName: sourceLabel,
                    },
                    requester,
                );
                return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
            }
        } catch (err) {
            Logger.debug(`[DirectYouTube] yt-dlp metadata (${videoId}) failed: ${err?.message || err}`);
        }
    }

    // Tier 3: youtubei.js across resilient clients
    try {
        const yt = await getInnertubeClient();
        for (const client of ["ANDROID_VR", "IOS", "VISIONOS", "WEB"]) {
            try {
                const info = await yt.getBasicInfo(videoId, { client });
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
            } catch {
                // Try next client
            }
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] youtubei.js getBasicInfo(${videoId}) failed: ${err?.message || err}`);
    }

    // Tier 4: yt-search
    try {
        const vid = await yts({ videoId });
        if (vid?.title) {
            const track = mapYtSearchItemToTrack(vid, sourceLabel, requester);
            if (track) return { playlistName: undefined, tracks: [track], type: RainlinkSearchResultType.TRACK };
        }
    } catch (err) {
        Logger.debug(`[DirectYouTube] yt-search({videoId:${videoId}}) failed: ${err?.message || err}`);
    }

    // Tier 5: YouTube oEmbed metadata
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

    // 2. SoundCloud URLs (pure Node.js v2 + yt-dlp fallback)
    if (parseSoundCloudUrl(url)) {
        return resolveSoundCloudUrl(url, { requester });
    }

    // 3. Bandcamp URLs (pure Node.js data-tralbum + yt-dlp fallback)
    if (/^https?:\/\/[a-z0-9-]+\.bandcamp\.com\//i.test(url)) {
        const bcRes = await resolveBandcampUrl(url, { requester });
        if (bcRes?.tracks?.length > 0) {
            return bcRes;
        }
        const maxTracks = Math.min(Math.max(Number.parseInt(process.env.MAX_PLAYLIST_TRACKS || "500", 10) || 500, 20), 1000);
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
                                          sourceName: "bandcamp",
                                      },
                                      requester,
                                  )
                                : null,
                        )
                        .filter(Boolean);
                    if (tracks.length > 0) {
                        return { playlistName: obj.title || "Bandcamp Album", tracks, type: RainlinkSearchResultType.PLAYLIST };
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
                            sourceName: "bandcamp",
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

    // 4. Direct HTTP/HTTPS Audio URL (.mp3, .ogg, .flac, .m4a, .m3u8, etc.)
    if (/^https?:\/\/\S+$/i.test(url)) {
        assertSafeHttpUrl(url);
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

function getClientStreamHeaders(clientName) {
    switch (clientName) {
        case "ANDROID_VR":
            return { "User-Agent": Constants.CLIENTS.ANDROID_VR.USER_AGENT };
        case "IOS":
            return { "User-Agent": Constants.CLIENTS.IOS.USER_AGENT };
        case "VISIONOS":
            return { "User-Agent": Constants.CLIENTS.VISIONOS.USER_AGENT };
        case "ANDROID":
        case "YTMUSIC_ANDROID":
            return { "User-Agent": Constants.CLIENTS.ANDROID.USER_AGENT };
        case "MWEB":
            return {
                ...Constants.STREAM_HEADERS,
                "User-Agent":
                    "Mozilla/5.0 (iPad; CPU OS 16_7_10 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
            };
        case "YTMUSIC":
            return {
                ...Constants.STREAM_HEADERS,
                "User-Agent": DESKTOP_CHROME_UA,
                Referer: "https://music.youtube.com/",
                Origin: "https://music.youtube.com",
            };
        case "TV":
        case "TV_EMBEDDED":
            return { ...Constants.STREAM_HEADERS, "User-Agent": Constants.CLIENTS.TV.USER_AGENT };
        default:
            return { ...Constants.STREAM_HEADERS, "User-Agent": DESKTOP_CHROME_UA };
    }
}

function createRangedHttpStream(streamUrl, { headers = {}, contentLength = 0, fetchFn = globalThis.fetch } = {}) {
    const safeUrl = assertSafeHttpUrl(streamUrl);
    const totalLen = Number.isFinite(Number(contentLength)) && Number(contentLength) > 0 ? Number(contentLength) : null;
    const isGoogleVideo = (() => {
        try {
            return new URL(safeUrl).hostname.endsWith("googlevideo.com");
        } catch {
            return false;
        }
    })();

    const controller = new AbortController();
    let position = 0;

    async function* generateChunks() {
        if (!isGoogleVideo) {
            const res = await fetchFn(safeUrl, {
                headers,
                redirect: "follow",
                signal: controller.signal,
            });
            const ctype = String(res.headers?.get?.("content-type") || "").toLowerCase();
            if (!res.ok || !res.body) {
                throw new Error(`HTTP ${res.status} from audio CDN`);
            }
            if (ctype.includes("text/html") || ctype.includes("application/json") || ctype.includes("text/plain")) {
                throw new Error(`Invalid audio CDN content-type: ${ctype}`);
            }
            const reader = res.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value && value.length > 0) {
                    position += value.length;
                    yield value;
                }
            }
            return;
        }

        const lastByte = totalLen !== null ? totalLen - 1 : Infinity;
        while (position <= lastByte) {
            const windowEnd = Math.min(position + RANGED_CHUNK_SIZE - 1, lastByte);
            const sep = safeUrl.includes("?") ? "&" : "?";
            const rangeUrl = Number.isFinite(windowEnd)
                ? `${safeUrl}${sep}range=${position}-${windowEnd}`
                : `${safeUrl}${sep}range=${position}-`;

            const res = await fetchFn(rangeUrl, {
                headers,
                redirect: "follow",
                signal: controller.signal,
            });

            if (res.status === 400 && position > 0 && totalLen === null) {
                try {
                    await res.body?.cancel();
                } catch {
                    // Ignore
                }
                return;
            }
            if (!res.ok || !res.body) {
                throw new Error(`HTTP ${res.status} from YouTube CDN`);
            }

            let windowBytes = 0;
            const reader = res.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.length === 0) continue;
                windowBytes += value.length;
                position += value.length;
                yield value;
            }

            if (windowBytes === 0) {
                if (position === 0) {
                    throw new Error("YouTube CDN returned an empty audio response.");
                }
                return;
            }
            if (totalLen === null && windowBytes < RANGED_CHUNK_SIZE) {
                return;
            }
        }
    }

    const gen = generateChunks();
    return new Readable({
        read() {
            gen.next().then(
                (res) => this.push(res.done ? null : res.value),
                (err) => {
                    if (!controller.signal.aborted) {
                        this.destroy(err instanceof Error ? err : new Error(String(err)));
                    }
                },
            );
        },
        destroy(err, cb) {
            controller.abort(err ?? undefined);
            gen.return().catch(() => {});
            cb(err);
        },
    });
}

function pickYoutubeiAudioFormat(info, preferOpusDirect, hasFfmpeg) {
    const tryPick = (opts) => {
        try {
            return info.chooseFormat(opts);
        } catch {
            return null;
        }
    };

    return (
        (preferOpusDirect ? tryPick({ type: "audio", quality: "best", format: "webm" }) : null) ||
        tryPick({ type: "audio", quality: "best", format: "any" }) ||
        (hasFfmpeg ? tryPick({ type: "video+audio", quality: "bestefficiency", format: "any" }) : null)
    );
}

async function tryYoutubeiClient(yt, videoId, clientName, { poToken, preferOpusDirect, hasFfmpeg, errors }) {
    try {
        const info = await yt.getBasicInfo(videoId, {
            client: clientName,
            ...(poToken ? { po_token: poToken } : {}),
        });
        const status = info?.playability_status?.status;
        if (status && status !== "OK") {
            const reason = info?.playability_status?.reason || status;
            errors.push(`youtubei(${clientName}): ${reason}`);
            return {
                result: null,
                botCheck: /not a bot|login_required|sign in/i.test(String(reason)),
            };
        }

        const isLive = Boolean(info?.basic_info?.is_live);
        const hlsUrl = info?.streaming_data?.hls_manifest_url;
        if ((isLive || !info?.streaming_data?.adaptive_formats?.length) && hlsUrl && hasFfmpeg) {
            const safeHls = assertSafeHttpUrl(hlsUrl);
            const probe = await fetch(safeHls, {
                headers: getClientStreamHeaders(clientName),
                signal: AbortSignal.timeout(6000),
            });
            if (probe.ok) {
                return {
                    result: {
                        inputStream: null,
                        directUrl: safeHls,
                        alreadySeekedInSource: false,
                        cleanupExtras: null,
                    },
                    botCheck: false,
                };
            }
        }

        const format = pickYoutubeiAudioFormat(info, preferOpusDirect, hasFfmpeg);
        if (!format) {
            errors.push(`youtubei(${clientName}): no audio format`);
            return { result: null, botCheck: false };
        }

        let decipheredUrl = "";
        try {
            decipheredUrl = await format.decipher(yt.session.player);
        } catch (decErr) {
            if (format.url && !format.signature_cipher && !format.cipher) {
                decipheredUrl = format.url;
            } else {
                throw decErr;
            }
        }

        if (!decipheredUrl) {
            errors.push(`youtubei(${clientName}): empty format url`);
            return { result: null, botCheck: false };
        }

        if (poToken) {
            try {
                const parsed = new URL(decipheredUrl);
                if (parsed.searchParams.get("sabr") !== "1" && !parsed.searchParams.has("pot")) {
                    parsed.searchParams.set("pot", poToken);
                    decipheredUrl = parsed.toString();
                }
            } catch {
                // Keep original URL
            }
        }

        const streamUrl = assertSafeHttpUrl(decipheredUrl);
        const headers = getClientStreamHeaders(clientName);
        const rawStream = createRangedHttpStream(streamUrl, {
            headers,
            contentLength: format.content_length || 0,
            fetchFn: yt.session?.http?.fetch_function || globalThis.fetch,
        });
        const inputStream = await waitForReadableFirstBytes(rawStream, 6500);
        return {
            result: {
                inputStream,
                directUrl: null,
                alreadySeekedInSource: false,
                cleanupExtras: null,
            },
            botCheck: false,
        };
    } catch (err) {
        const msg = err?.message || String(err);
        errors.push(`youtubei(${clientName}): ${msg}`);
        return {
            result: null,
            botCheck: /not a bot|login_required|sign in/i.test(msg),
        };
    }
}

async function raceYoutubeiClients(yt, videoId, clientNames, opts) {
    let won = false;
    let botCheckHits = 0;
    const tasks = clientNames.map(async (clientName) => {
        const { result, botCheck } = await tryYoutubeiClient(yt, videoId, clientName, opts);
        if (botCheck) botCheckHits += 1;
        if (!result) {
            throw new Error(`youtubei(${clientName}) failed`);
        }
        if (won) {
            try {
                if (result.inputStream && !result.inputStream.destroyed) result.inputStream.destroy();
                result.cleanupExtras?.();
            } catch {
                // Ignore
            }
            throw new Error("Superseded by faster client");
        }
        won = true;
        return result;
    });

    try {
        const stream = await Promise.any(tasks);
        return { stream, botCheckHits };
    } catch {
        return { stream: null, botCheckHits };
    }
}

async function openYoutubeiMultiClientStream(
    videoId,
    { preferOpusDirect, hasFfmpeg, errors, initialPoToken = null, deadline = Date.now() + 18000 },
) {
    const yt = await getInnertubeClient();
    const customOrder = String(process.env.YOUTUBE_INNERTUBE_CLIENTS || "")
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);

    if (customOrder.length > 0) {
        for (const clientName of customOrder) {
            if (Date.now() >= deadline) break;
            const { result } = await tryYoutubeiClient(yt, videoId, clientName, {
                poToken: initialPoToken,
                preferOpusDirect,
                hasFfmpeg,
                errors,
            });
            if (result) return { stream: result, poToken: initialPoToken };
        }
        return { stream: null, poToken: initialPoToken };
    }

    // Skip unauthenticated mobile/VR clients immediately if this VPS IP is already known bot-flagged
    if (!isYoutubeBotFlagged() && Date.now() < deadline) {
        const fastDirect = await raceYoutubeiClients(yt, videoId, ["ANDROID_VR", "IOS"], {
            poToken: initialPoToken,
            preferOpusDirect,
            hasFfmpeg,
            errors,
        });
        if (fastDirect.stream) {
            return { stream: fastDirect.stream, poToken: initialPoToken };
        }
        if (fastDirect.botCheckHits >= 2) {
            markYoutubeBotFlagged();
        } else if (!isYoutubeBotFlagged() && Date.now() + 2000 < deadline) {
            const extraDirect = await raceYoutubeiClients(yt, videoId, ["VISIONOS", "TV_EMBEDDED"], {
                poToken: initialPoToken,
                preferOpusDirect,
                hasFfmpeg,
                errors,
            });
            if (extraDirect.stream) {
                return { stream: extraDirect.stream, poToken: initialPoToken };
            }
            if (extraDirect.botCheckHits >= 1) {
                markYoutubeBotFlagged();
            }
        }
    }

    if (Date.now() >= deadline) {
        return { stream: null, poToken: initialPoToken };
    }

    const poToken = initialPoToken || (await mintYouTubePoToken(videoId));
    if (Date.now() >= deadline) {
        return { stream: null, poToken };
    }

    const poBatch = await raceYoutubeiClients(yt, videoId, DEFAULT_INNERTUBE_PO_TOKEN_CLIENTS, {
        poToken,
        preferOpusDirect,
        hasFfmpeg,
        errors,
    });
    if (poBatch.stream) {
        return { stream: poBatch.stream, poToken };
    }

    return { stream: null, poToken };
}

function parseInstanceList(envVal, defaults) {
    const raw = String(envVal || "").trim();
    if (raw.toLowerCase() === "disabled" || raw.toLowerCase() === "none" || raw === "false") {
        return null;
    }
    if (raw) {
        return raw
            .split(",")
            .map((s) => s.trim().replace(/\/+$/, ""))
            .filter((s) => /^https?:\/\//i.test(s));
    }
    return defaults;
}

async function parseJsonOrThrow(res, label = "Endpoint") {
    const ctype = String(res.headers?.get?.("content-type") || "").toLowerCase();
    if (ctype.includes("text/html")) {
        throw new Error(`${label} returned HTML instead of JSON`);
    }
    if (typeof res.text === "function") {
        const raw = await res.text();
        const trimmed = String(raw || "").trimStart();
        if (trimmed.startsWith("<")) {
            throw new Error(`${label} returned HTML instead of JSON`);
        }
        return JSON.parse(raw);
    }
    return res.json();
}

async function discoverInvidiousInstances() {
    if (cachedInvidiousInstances && Date.now() - cachedInvidiousAt < INSTANCE_CACHE_TTL_MS) {
        return cachedInvidiousInstances;
    }
    try {
        const res = await fetch("https://api.invidious.io/instances.json?pretty=0&sort_by=health", {
            headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json" },
            signal: AbortSignal.timeout(3500),
        });
        if (res.ok) {
            const list = await parseJsonOrThrow(res, "Invidious directory");
            if (Array.isArray(list)) {
                const healthy = list
                    .map((entry) => entry?.[1])
                    .filter((meta) => meta?.type === "https" && meta?.api === true && meta?.uri && meta?.monitor?.down !== true)
                    .map((meta) => {
                        try {
                            return assertSafeHttpUrl(meta.uri).replace(/\/+$/, "");
                        } catch {
                            return null;
                        }
                    })
                    .filter(Boolean)
                    .slice(0, 6);
                if (healthy.length > 0) {
                    cachedInvidiousInstances = healthy;
                    cachedInvidiousAt = Date.now();
                    return healthy;
                }
            }
        }
    } catch {
        // Fall back to curated defaults
    }
    return [];
}

async function discoverPipedInstances() {
    if (cachedPipedInstances && Date.now() - cachedPipedAt < INSTANCE_CACHE_TTL_MS) {
        return cachedPipedInstances;
    }
    try {
        const res = await fetch("https://piped-instances.kavin.rocks/", {
            headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json" },
            signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
            const list = await parseJsonOrThrow(res, "Piped directory");
            if (Array.isArray(list)) {
                const healthy = list
                    .filter((item) => item?.api_url && Number(item.uptime_7d || 0) >= 80)
                    .sort((a, b) => Number(b.uptime_7d || 0) - Number(a.uptime_7d || 0))
                    .map((item) => {
                        try {
                            return assertSafeHttpUrl(item.api_url).replace(/\/+$/, "");
                        } catch {
                            return null;
                        }
                    })
                    .filter(Boolean)
                    .slice(0, 8);
                if (healthy.length > 0) {
                    cachedPipedInstances = healthy;
                    cachedPipedAt = Date.now();
                    return healthy;
                }
            }
        }
    } catch {
        // Fall back to curated defaults
    }
    return [];
}

async function trySingleInvidiousInstance(base, videoId, preferOpusDirect = false) {
    const safeBase = assertSafeHttpUrl(base).replace(/\/+$/, "");
    const res = await fetch(`${safeBase}/api/v1/videos/${encodeURIComponent(videoId)}`, {
        headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const data = await parseJsonOrThrow(res, "Invidious");
    if (data?.error) {
        throw new Error(String(data.error));
    }
    const formats = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
    const muxedFormats = !preferOpusDirect && Array.isArray(data?.formatStreams) ? data.formatStreams : [];
    const audioCandidates = formats
        .filter((f) => (f?.itag || f?.url) && String(f.type || "").startsWith("audio/"))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
    const candidates =
        audioCandidates.length > 0
            ? audioCandidates
            : muxedFormats.filter((f) => f?.itag || f?.url);

    if (!candidates.length) {
        throw new Error("No audio formats");
    }

    for (const cand of candidates.slice(0, 2)) {
        // Prefer Invidious server-proxied stream (&local=true) so the VPS IP never hits googlevideo.com directly!
        const urlsToTry = [];
        if (cand.itag) {
            urlsToTry.push(
                `${safeBase}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(cand.itag)}&local=true`,
            );
        }
        if (cand.url) {
            urlsToTry.push(cand.url);
        }

        for (const candidateUrl of urlsToTry) {
            try {
                const streamUrl = assertSafeHttpUrl(candidateUrl);
                const rawStream = createRangedHttpStream(streamUrl, {
                    headers: { "User-Agent": DESKTOP_CHROME_UA },
                });
                const inputStream = await waitForReadableFirstBytes(rawStream, 6500);
                return {
                    inputStream,
                    directUrl: null,
                    alreadySeekedInSource: false,
                    cleanupExtras: null,
                };
            } catch {
                // Try direct URL or next format
            }
        }
    }

    throw new Error("All audio streams failed");
}

async function trySinglePipedInstance(base, videoId, preferOpusDirect) {
    const safeBase = assertSafeHttpUrl(base).replace(/\/+$/, "");
    const res = await fetch(`${safeBase}/streams/${encodeURIComponent(videoId)}`, {
        headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }
    const data = await parseJsonOrThrow(res, "Piped");
    if (data?.error) {
        throw new Error(String(data.error));
    }
    const streams = Array.isArray(data?.audioStreams) ? data.audioStreams : [];
    const candidates = streams
        .filter((s) => s?.url && !s.videoOnly)
        .sort((a, b) => {
            if (preferOpusDirect) {
                const aOpus = /opus/i.test(String(a.codec || a.mimeType || "")) ? 1 : 0;
                const bOpus = /opus/i.test(String(b.codec || b.mimeType || "")) ? 1 : 0;
                if (aOpus !== bOpus) return bOpus - aOpus;
            }
            return Number(b.bitrate || 0) - Number(a.bitrate || 0);
        });

    if (!candidates.length) {
        throw new Error("No audio streams");
    }

    for (const cand of candidates.slice(0, 2)) {
        try {
            const streamUrl = assertSafeHttpUrl(cand.url);
            const rawStream = createRangedHttpStream(streamUrl, {
                headers: { "User-Agent": DESKTOP_CHROME_UA },
            });
            const inputStream = await waitForReadableFirstBytes(rawStream, 6500);
            return {
                inputStream,
                directUrl: null,
                alreadySeekedInSource: false,
                cleanupExtras: null,
            };
        } catch {
            // Try next format
        }
    }

    throw new Error("All audio streams failed");
}

async function openPipedOrInvidiousStream(videoId, { preferOpusDirect, errors, deadline = Date.now() + 12000 }) {
    const configuredInvidious = parseInstanceList(process.env.INVIDIOUS_INSTANCES, null);
    const configuredPiped = parseInstanceList(process.env.PIPED_INSTANCES, null);

    const invidiousDisabled =
        String(process.env.INVIDIOUS_INSTANCES || "").trim().toLowerCase().match(/^(disabled|none|false)$/) !== null;
    const pipedDisabled =
        String(process.env.PIPED_INSTANCES || "").trim().toLowerCase().match(/^(disabled|none|false)$/) !== null;

    const [liveInv, livePiped] = await Promise.all([
        invidiousDisabled || configuredInvidious ? Promise.resolve([]) : discoverInvidiousInstances(),
        pipedDisabled || configuredPiped ? Promise.resolve([]) : discoverPipedInstances(),
    ]);

    const invidiousList = invidiousDisabled
        ? []
        : [...new Set([...(configuredInvidious || []), ...liveInv, ...DEFAULT_INVIDIOUS_INSTANCES])].slice(0, 6);
    const pipedList = pipedDisabled
        ? []
        : [...new Set([...(configuredPiped || []), ...livePiped, ...DEFAULT_PIPED_INSTANCES])].slice(0, 4);

    // Race batches of Invidious (&local=true proxy) + Piped simultaneously within deadline
    for (let round = 0; round < 2 && Date.now() < deadline; round++) {
        const invBatch = invidiousList.slice(round * 3, round * 3 + 3);
        const pipedBatch = pipedList.slice(round * 2, round * 2 + 2);
        if (!invBatch.length && !pipedBatch.length) break;

        let won = false;
        const wrapRace = (fn) =>
            fn().then((res) => {
                if (won) {
                    try {
                        if (res?.inputStream && !res.inputStream.destroyed) res.inputStream.destroy();
                        res?.cleanupExtras?.();
                    } catch {
                        // Ignore
                    }
                    throw new Error("Superseded by faster edge");
                }
                won = true;
                return res;
            });

        const racers = [
            ...invBatch.map((base) => wrapRace(() => trySingleInvidiousInstance(base, videoId, preferOpusDirect))),
            ...pipedBatch.map((base) => wrapRace(() => trySinglePipedInstance(base, videoId, preferOpusDirect))),
        ];

        try {
            return await Promise.any(racers);
        } catch (aggErr) {
            const firstErr = aggErr?.errors?.[0]?.message || aggErr?.message || "failed";
            errors.push(`invidious/piped: ${firstErr}`);
        }
    }

    return null;
}

/**
 * Opens an audio stream for playback on `@discordjs/voice`.
 * Automatically cascades across:
 *   - Direct HTTP/HLS streams (source=http)
 *   - Pure Node.js SoundCloud v2, Audius, and Bandcamp engines
 *   - YouTube multi-tier pipeline:
 *       1. `@distube/ytdl-core` (VisionOS fast path + Mweb/WebMusic/Tv BotGuard PO-Token path)
 *       2. `youtubei.js` multi-client rotation + BotGuard PO token (`MWEB`, `WEB_EMBEDDED`, `WEB`, `YTMUSIC`)
 *       3. Parallel Invidious (`&local=true` server-side audio proxy) & Piped public edge fallback
 *       4. External Video-to-MP3 / Cobalt v10 audio converter fallback
 *       5. `yt-dlp` CLI fallback (with PO token & cookies if available)
 * Validates that real audio bytes arrive BEFORE returning so upstream errors trigger fallback cleanly.
 */
async function openTrackStream(track, options = {}) {
    const startTimeMs = Math.max(0, Number(options.startTimeMs || 0));
    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const hasFfmpeg = !preferOpusDirect;
    const targetUrl = String(track?.realUri || track?.uri || "").trim();

    if (!targetUrl) {
        throw new Error("Track has no playable URI.");
    }

    // Direct HTTP / HLS audio URLs -> FFmpeg streams directly via HTTP reconnect flags
    if (track?.source === "http") {
        assertSafeHttpUrl(targetUrl);
        return {
            inputStream: null,
            directUrl: targetUrl,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    }

    // Open-API / zero-bot-check audio platforms (Audius & Bandcamp)
    if (track?.source === "audius" || /^https?:\/\/(?:www\.)?audius\.co\//i.test(targetUrl)) {
        return openAudiusStream(track);
    }
    if (track?.source === "bandcamp" || /^https?:\/\/[a-z0-9-]+\.bandcamp\.com\//i.test(targetUrl)) {
        return openBandcampStream(track);
    }

    const ytParsed = parseYoutubeUrl(targetUrl);
    const nonYtSource =
        track?.source === "soundcloud" || track?.source === "audius" || track?.source === "bandcamp";
    const videoId =
        ytParsed?.videoId ||
        (!parseSoundCloudUrl(targetUrl) && !nonYtSource && /^[A-Za-z0-9_-]{11}$/.test(String(track?.identifier || ""))
            ? track.identifier
            : null);

    // SoundCloud (Native Pure Node.js v2 API / Hydration + yt-dlp fallback)
    if (!videoId && (track?.source === "soundcloud" || parseSoundCloudUrl(targetUrl))) {
        return openSoundCloudStream(track, { startTimeMs, preferOpusDirect });
    }

    // Other non-YouTube URLs -> yt-dlp stdout pipe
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
    const budgetMs = Math.max(8000, Number(options.streamBudgetMs || 22000));
    const deadline = Date.now() + budgetMs;
    const canonicalWatchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const criteriaList = preferOpusDirect
        ? [
              { hasAudio: true, hasVideo: false, container: "webm", audioCodec: "opus", isLive: false },
              { hasAudio: true, hasVideo: false, isLive: false },
              { hasAudio: true },
          ]
        : [{ hasAudio: true, hasVideo: false, isLive: false }, { hasAudio: true, isLive: false }, { hasAudio: true }];

    const tryYtdlInstance = async (ytdl, label, bypassCache = false) => {
        const info = (!bypassCache && getCachedVideoInfo(videoId)) || (await ytdl.getInfo(videoId));
        setCachedVideoInfo(videoId, info);
        const format = chooseFormat(info.formats, {
            quality: Quality.HighestAudio,
            filter: criteriaList,
        });
        const useSourceSeek = startTimeMs > 0 && !format.url && !format.isLive && !info.videoDetails?.isLive;
        const rawStream = ytdl.download(info, {
            format,
            ...(useSourceSeek ? { startTimeMs } : {}),
        });
        const inputStream = await waitForReadableFirstBytes(rawStream, 7000);
        return {
            inputStream,
            directUrl: null,
            alreadySeekedInSource: useSourceSeek,
            cleanupExtras: null,
        };
    };

    // Tier 0: yt-dlp — the reference extractor used by most working non-Lavalink bots.
    // It rotates YouTube player clients, honours cookies / PO tokens (the only reliable cure for
    // "Sign in to confirm you're not a bot" on datacenter IPs) and covers every other site too.
    let sawBotCheck = isYoutubeBotFlagged();
    let ytDlpBotBlocked = false;
    const ytdlpPath = await ensureYtDlpBinary({ allowDownload: false }).catch(() => null);
    if (ytdlpPath && Date.now() + 2500 < deadline) {
        try {
            const opened = await openYtDlpAudioStream(canonicalWatchUrl, {
                startTimeMs,
                preferOpusDirect,
                deadline: Math.min(deadline, Date.now() + Math.max(6000, Math.floor(budgetMs * 0.6))),
            });
            Logger.debug(`[DirectYouTube] stream resolved via yt-dlp (${videoId})`);
            return opened;
        } catch (err) {
            const msg = err?.message || String(err);
            if (err?.code === "BOT_CHECK" || /not a bot|login_required|sign in/i.test(msg)) {
                sawBotCheck = true;
                ytDlpBotBlocked = true;
                markYoutubeBotFlagged();
            }
            errors.push(`yt-dlp: ${msg}`);
            Logger.debug(`[DirectYouTube] Tier 0 yt-dlp stream failed (${videoId}): ${msg}`);
        }
    }

    // Tier 1A: @distube/ytdl-core VisionOS (skip immediately when the IP is already known bot-flagged)
    if (!sawBotCheck) {
        try {
            return await tryYtdlInstance(getStreamYtdlClient(), "ytdl-core", false);
        } catch (err) {
            const msg = err?.message || String(err);
            if (/not a bot|login_required|sign in/i.test(msg)) {
                sawBotCheck = true;
                markYoutubeBotFlagged();
            }
            errors.push(`ytdl-core: ${msg}`);
            Logger.debug(`[DirectYouTube] Tier 1A stream failed (${videoId}): ${msg}`);
        }
    }

    // Tier 1B: @distube/ytdl-core BotGuard PO-Token path (skip if player solver recently broke or budget low)
    const solverRecentlyFailed = Date.now() < ytPlayerSolverFailedUntil;
    if ((sawBotCheck || process.env.YOUTUBE_COOKIE) && !solverRecentlyFailed && Date.now() + 6000 < deadline) {
        try {
            let potTimer = null;
            const potAttempt = tryYtdlInstance(getBotGuardYtdlClient(), "ytdl-botguard", true);
            const potTimed = new Promise((_, reject) => {
                potTimer = setTimeout(() => reject(new Error("ytdl-botguard timed out")), 6500);
                if (typeof potTimer.unref === "function") potTimer.unref();
            });
            try {
                return await Promise.race([potAttempt, potTimed]);
            } finally {
                if (potTimer) clearTimeout(potTimer);
            }
        } catch (err) {
            const msg = err?.message || String(err);
            if (/could not prepare player|player_solve_failed|could not load player|timed out/i.test(msg)) {
                ytPlayerSolverFailedUntil = Date.now() + PLAYER_SOLVER_FAIL_TTL_MS;
            }
            if (/not a bot|login_required|sign in/i.test(msg)) {
                markYoutubeBotFlagged();
            }
            errors.push(`ytdl-pot: ${msg}`);
            Logger.debug(`[DirectYouTube] Tier 1B BotGuard path failed (${videoId}): ${msg}`);
        }
    }

    // Tier 2: youtubei.js multi-client rotation + BotGuard PO Token clients
    let mintedPoToken = null;
    if (Date.now() + 2000 < deadline) {
        try {
            const remaining = deadline - Date.now();
            // Always reserve at least 5s for Tier 3/4 proxy & Cobalt fallback when budget allows.
            // When yt-dlp already hit a hard bot check on this IP, keep this tier short so the
            // converter / mirror fallback gets a chance instead of burning the whole budget.
            const ytJsCap =
                ytDlpBotBlocked && !process.env.YOUTUBE_COOKIE
                    ? Math.min(4500, remaining)
                    : remaining > 7500
                      ? Math.min(9500, remaining - 5000)
                      : remaining;
            const ytJsDeadline = Date.now() + ytJsCap;
            const ytJsOutcome = await openYoutubeiMultiClientStream(videoId, {
                preferOpusDirect,
                hasFfmpeg,
                errors,
                deadline: ytJsDeadline,
            });
            mintedPoToken = ytJsOutcome?.poToken || null;
            if (ytJsOutcome?.stream) {
                return ytJsOutcome.stream;
            }
        } catch (err) {
            errors.push(`youtubei: ${err?.message || err}`);
        }
    }

    // Tier 3 + Tier 4 in parallel: Invidious/Piped proxy edges + External Video-to-MP3 / Cobalt v10 converter
    if (Date.now() + 1200 < deadline) {
        const proxyBudget = Math.max(3000, deadline - Date.now());
        const proxyDeadline = Date.now() + proxyBudget;
        let proxyWinnerClaimed = false;
        const wrapProxyRace = (promise, label) =>
            promise.then((res) => {
                if (!res) {
                    throw new Error(`${label} unavailable`);
                }
                if (proxyWinnerClaimed) {
                    try {
                        if (res.inputStream && !res.inputStream.destroyed) res.inputStream.destroy();
                        res.cleanupExtras?.();
                    } catch {
                        // Ignore
                    }
                    throw new Error("Superseded by faster proxy");
                }
                proxyWinnerClaimed = true;
                return res;
            });

        try {
            return await Promise.any([
                wrapProxyRace(
                    openPipedOrInvidiousStream(videoId, {
                        preferOpusDirect,
                        errors,
                        deadline: proxyDeadline,
                    }),
                    "invidious/piped",
                ),
                wrapProxyRace(
                    openExternalAudioConverterStream(canonicalWatchUrl, {
                        preferOpusDirect,
                        errors,
                        budgetMs: proxyBudget,
                    }),
                    "cobalt/converter",
                ),
            ]);
        } catch {
            // Both Tier 3 and Tier 4 exhausted; fall through to Tier 5 / error
        }
    }

    if (errors.some((e) => /not a bot|login_required|sign in/i.test(e))) {
        markYoutubeBotFlagged();
    }

    const hint = describeYtDlpFailure(errors);
    const dedupErrors = [...new Set(errors)].slice(0, 4).join(" | ") || (sawBotCheck ? "bot-check" : "stream timeout");
    const ffmpegHint = hasFfmpeg ? "" : " [FFmpeg missing]";
    throw new Error(`Unable to open YouTube audio stream${ffmpegHint}: ${hint} [tried: ${dedupErrors}]`);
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
    ensureYoutubeJsEvaluator,
    mintYouTubePoToken,
    isYoutubeBotFlagged,
    markYoutubeBotFlagged,
    _resetYoutubeHealthForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
