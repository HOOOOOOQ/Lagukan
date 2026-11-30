const { Readable } = require("stream");
const { waitForReadableFirstBytes } = require("./audioPipeline.js");
const Logger = require("../../utils/logger");

const COBALT_DISCOVERY_TTL_MS = 30 * 60 * 1000;
const DESKTOP_CHROME_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

let cachedCobaltEndpoints = null;
let cachedCobaltAt = 0;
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

function parseConfiguredEndpoints(envVal) {
    const raw = String(envVal || "").trim();
    if (!raw || raw.toLowerCase() === "none" || raw.toLowerCase() === "false" || raw.toLowerCase() === "disabled") {
        return [];
    }
    return raw
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter((s) => /^https?:\/\//i.test(s));
}

async function discoverPublicCobaltEndpoints() {
    if (String(process.env.COBALT_PUBLIC_FALLBACK || "").toLowerCase() === "false") {
        return [];
    }
    if (cachedCobaltEndpoints && Date.now() - cachedCobaltAt < COBALT_DISCOVERY_TTL_MS) {
        return cachedCobaltEndpoints;
    }

    const fetchFn = getFetch();
    const sources = [
        "https://instances.cobalt.best/api/instances.json",
        "https://cobalt.canine.tools/api/instances.json",
    ];

    for (const srcUrl of sources) {
        try {
            const res = await fetchFn(srcUrl, {
                headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json" },
                signal: AbortSignal.timeout(4000),
            });
            if (!res.ok) continue;
            const list = await res.json();
            if (!Array.isArray(list)) continue;

            const filtered = list
                .filter((item) => {
                    if (!item?.api || item.online === false) return false;
                    if (item.info?.auth === true || item.turnstile === true || item.info?.turnstile === true) return false;
                    const ytOk = item.services?.youtube;
                    if (ytOk === false) return false;
                    return true;
                })
                .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
                .map((item) => {
                    const proto = item.protocol || "https";
                    const host = String(item.api).replace(/^https?:\/\//i, "").replace(/\/+$/, "");
                    try {
                        return assertSafeExternalHttpUrl(`${proto}://${host}`).replace(/\/+$/, "");
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean)
                .slice(0, 6);

            if (filtered.length > 0) {
                cachedCobaltEndpoints = filtered;
                cachedCobaltAt = Date.now();
                return cachedCobaltEndpoints;
            }
        } catch {
            // Try next instance directory
        }
    }

    return [];
}

async function openAudioResponseStream(audioUrl, fetchFn, headers = {}) {
    const safeUrl = assertSafeExternalHttpUrl(audioUrl);
    const res = await fetchFn(safeUrl, {
        headers: { "User-Agent": DESKTOP_CHROME_UA, ...headers },
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
    });
    if (res.url) {
        assertSafeExternalHttpUrl(res.url);
    }
    const ctype = String(res.headers?.get?.("content-type") || "").toLowerCase();
    if (!res.ok || !res.body) {
        throw new Error(`Audio stream HTTP ${res.status}`);
    }
    if (ctype.includes("text/html") || ctype.includes("application/json")) {
        throw new Error(`Unexpected converter content-type: ${ctype}`);
    }

    const nodeStream = Readable.fromWeb(res.body);
    const inputStream = await waitForReadableFirstBytes(nodeStream, 10000);
    return {
        inputStream,
        directUrl: null,
        alreadySeekedInSource: false,
        cleanupExtras: null,
    };
}

async function querySingleCobaltEndpoint(endpoint, videoUrl, { preferOpusDirect, apiKey, fetchFn }) {
    const safeEndpoint = assertSafeExternalHttpUrl(endpoint).replace(/\/+$/, "");
    const headers = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": DESKTOP_CHROME_UA,
    };
    if (apiKey) {
        const scheme = String(process.env.COBALT_AUTH_SCHEME || "Api-Key").trim() || "Api-Key";
        headers.Authorization = `${scheme} ${apiKey}`;
    }

    const requestBodyCandidates = [
        {
            url: videoUrl,
            downloadMode: "audio",
            audioFormat: preferOpusDirect ? "opus" : "mp3",
            audioBitrate: "128",
            alwaysProxy: true,
        },
        {
            url: videoUrl,
            downloadMode: "audio",
            audioFormat: preferOpusDirect ? "opus" : "mp3",
            audioBitrate: "128",
        },
    ];

    let lastErr = null;
    for (const payload of requestBodyCandidates) {
        try {
            const res = await fetchFn(`${safeEndpoint}/`, {
                method: "POST",
                headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(5500),
            });

            if (!res.ok) {
                const errText = await res.text().catch(() => "");
                const err = new Error(`Cobalt HTTP ${res.status}${errText ? `: ${errText.slice(0, 80)}` : ""}`);
                lastErr = err;
                if (res.status === 400 && payload.alwaysProxy) continue;
                throw err;
            }

            const json = await res.json();
            const status = String(json?.status || "").toLowerCase();
            if (status === "error") {
                const code = json?.error?.code || "Cobalt returned error";
                const err = new Error(code);
                lastErr = err;
                if (payload.alwaysProxy && /proxy|disabled|codec|invalid/i.test(String(code))) continue;
                throw err;
            }

            const candidateUrl =
                json?.url ||
                (Array.isArray(json?.tunnel) ? json.tunnel[0] : null) ||
                (Array.isArray(json?.picker) ? json.picker.find((p) => p?.url)?.url : null);
            if (!candidateUrl) {
                throw new Error(`Cobalt returned status "${status || "unknown"}" without audio URL`);
            }

            return await openAudioResponseStream(candidateUrl, fetchFn);
        } catch (err) {
            lastErr = err;
            if (!payload.alwaysProxy || !/HTTP 400|proxy|disabled|codec/i.test(err?.message || "")) {
                throw err;
            }
        }
    }

    throw lastErr || new Error("Cobalt request failed");
}

async function queryCustomMp3Api(templateUrl, videoUrl, fetchFn) {
    const encoded = encodeURIComponent(videoUrl);
    const reqUrl = templateUrl.includes("{url}")
        ? templateUrl.replace(/\{url\}/g, encoded)
        : `${templateUrl}${templateUrl.includes("?") ? "&" : "?"}url=${encoded}`;
    const safeReqUrl = assertSafeExternalHttpUrl(reqUrl);

    const res = await fetchFn(safeReqUrl, {
        headers: { "User-Agent": DESKTOP_CHROME_UA, Accept: "application/json, audio/*;q=0.9" },
        redirect: "follow",
        signal: AbortSignal.timeout(9000),
    });
    if (!res.ok || !res.body) {
        throw new Error(`Custom MP3 API HTTP ${res.status}`);
    }

    const ctype = String(res.headers?.get?.("content-type") || "").toLowerCase();
    if (ctype.includes("audio/") || ctype.includes("application/octet-stream") || ctype.includes("video/webm")) {
        const nodeStream = Readable.fromWeb(res.body);
        const inputStream = await waitForReadableFirstBytes(nodeStream, 10000);
        return {
            inputStream,
            directUrl: null,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    }

    if (ctype.includes("application/json")) {
        const json = await res.json();
        const audioUrl = json?.url || json?.audioUrl || json?.downloadUrl || json?.link || json?.data?.url;
        if (!audioUrl) {
            throw new Error("Custom MP3 API JSON missing audio url");
        }
        return openAudioResponseStream(audioUrl, fetchFn);
    }

    throw new Error(`Custom MP3 API returned unsupported content-type: ${ctype || "unknown"}`);
}

/**
 * Attempts to convert/tunnel YouTube (or other video URL) into a direct audio stream
 * via configured or community Cobalt v10 instances or a configured YT-to-MP3 API.
 */
async function openExternalAudioConverterStream(videoUrl, options = {}) {
    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const errors = Array.isArray(options.errors) ? options.errors : [];
    const budgetMs = Math.max(3000, Number(options.budgetMs || 12000));
    const deadline = Date.now() + budgetMs;
    const fetchFn = getFetch();

    // 1. User-configured generic YouTube-to-MP3 API endpoint (if provided)
    const customMp3Api = String(process.env.YT_MP3_API_URL || "").trim();
    if (customMp3Api) {
        try {
            return await queryCustomMp3Api(customMp3Api, videoUrl, fetchFn);
        } catch (err) {
            errors.push(`yt-mp3-api: ${err?.message || err}`);
        }
    }

    if (Date.now() >= deadline) return null;

    // 2. Configured Cobalt instance(s) + public community Cobalt directory
    const configured = [
        ...parseConfiguredEndpoints(process.env.COBALT_API_URL),
        ...parseConfiguredEndpoints(process.env.COBALT_INSTANCES),
    ];
    const discovered = await discoverPublicCobaltEndpoints();
    const endpoints = [...new Set([...configured, ...discovered])].slice(0, 6);
    const apiKey = String(process.env.COBALT_API_KEY || "").trim() || null;

    if (!endpoints.length) {
        return null;
    }

    for (let i = 0; i < endpoints.length && Date.now() < deadline; i += 3) {
        const batch = endpoints.slice(i, i + 3);
        try {
            return await Promise.any(
                batch.map((ep, idx) =>
                    querySingleCobaltEndpoint(ep, videoUrl, {
                        preferOpusDirect,
                        apiKey: idx === 0 || configured.includes(ep) ? apiKey : null,
                        fetchFn,
                    }),
                ),
            );
        } catch (aggErr) {
            const firstErr = aggErr?.errors?.[0]?.message || aggErr?.message || "Cobalt request failed";
            Logger.debug(`[DirectConverter] Cobalt batch failed: ${firstErr}`);
            errors.push(`cobalt: ${firstErr}`);
        }
    }

    return null;
}

function _setFetchImplForTest(fn) {
    customFetchImpl = fn || null;
}

function _resetConverterCacheForTest() {
    cachedCobaltEndpoints = null;
    cachedCobaltAt = 0;
}

module.exports = {
    openExternalAudioConverterStream,
    discoverPublicCobaltEndpoints,
    _setFetchImplForTest,
    _resetConverterCacheForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
