const ChildProcess = require("child_process");
const Crypto = require("crypto");
const Fs = require("fs");
const Os = require("os");
const Path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const { checkExecutable, waitForReadableFirstBytes } = require("./audioPipeline.js");
const Logger = require("../../utils/logger");

/**
 * yt-dlp based extractor for the Direct (non-Lavalink) voice engine.
 *
 * yt-dlp is the de-facto reference implementation for talking to YouTube, SoundCloud,
 * Bandcamp, Twitch, and thousands of other sites. Using it as the *first* stream tier
 * removes almost every "extraction broke again" failure that hand written extractors hit,
 * and it is the only tier that can use real cookies / PO tokens to clear YouTube's
 * "Sign in to confirm you're not a bot" check on datacenter IPs.
 */

const REPO_ROOT = Path.resolve(__dirname, "..", "..", "..");
const BIN_DIR = process.env.YTDLP_BIN_DIR
    ? Path.resolve(REPO_ROOT, process.env.YTDLP_BIN_DIR)
    : Path.join(REPO_ROOT, "bin");
const DATA_DIR = process.env.YTDLP_DATA_DIR
    ? Path.resolve(REPO_ROOT, process.env.YTDLP_DATA_DIR)
    : Path.join(REPO_ROOT, "data");

const DEFAULT_PLAYER_CLIENTS = "tv,android_vr,web_embedded,mweb";
const DOWNLOAD_TIMEOUT_MS = 180 * 1000;
const JS_RUNTIME_MIN_VERSION = "2025.11.01";

const YTDLP_RELEASE_ASSETS = {
    "linux-x64": "yt-dlp_linux",
    "linux-arm64": "yt-dlp_linux_aarch64",
    "linux-arm": "yt-dlp_linux_armv7l",
    "darwin-x64": "yt-dlp_macos",
    "darwin-arm64": "yt-dlp_macos",
    "win32-x64": "yt-dlp.exe",
    "win32-arm64": "yt-dlp.exe",
    "win32-ia32": "yt-dlp.exe",
};

const VALUE_TAKING_FLAGS = new Set([
    "--extractor-args",
    "--cookies",
    "--proxy",
    "--js-runtimes",
    "--remote-components",
    "--socket-timeout",
    "--retries",
    "--extractor-retries",
    "--format",
    "-f",
    "--playlist-end",
    "--output",
    "-o",
    "--user-agent",
    "--add-header",
    "--referer",
    "--sleep-requests",
    "--download-sections",
    "--concurrent-fragments",
    "-N",
]);

let cachedBinary;
let cachedVersion;
let cachedVersionAt = 0;
let installPromise = null;
let cookieCache = { key: null, path: null };
let capabilityCache = { jsRuntimes: null, remoteComponents: null };

function envFlag(name, fallback = false) {
    const raw = String(process.env[name] ?? "").trim().toLowerCase();
    if (!raw) return fallback;
    return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function envNumber(name, fallback) {
    const raw = Number.parseInt(String(process.env[name] ?? ""), 10);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function fileExists(filePath) {
    try {
        return Boolean(filePath) && Fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function isExecutable(filePath) {
    if (!fileExists(filePath)) return false;
    try {
        Fs.accessSync(filePath, Fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function candidatePaths() {
    const list = [];
    for (const envName of ["YTDLP_PATH", "YTDLP_BIN", "YT_DLP_PATH"]) {
        const raw = String(process.env[envName] || "").trim();
        if (raw) list.push(raw);
    }
    const exe = process.platform === "win32" ? ".exe" : "";
    list.push(
        Path.join(BIN_DIR, `yt-dlp${exe}`),
        Path.join(Os.homedir(), "bin", `yt-dlp${exe}`),
        Path.join(Os.homedir(), ".local", "bin", `yt-dlp${exe}`),
        Path.join(REPO_ROOT, "node_modules", ".bin", `yt-dlp${exe}`),
        "yt-dlp",
        `yt-dlp${exe}`,
        "yt-dlp_linux",
        "yt-dlp_linux_aarch64",
        "yt-dlp_linux_armv7l",
    );
    return [...new Set(list.filter(Boolean))];
}

/**
 * Resolves a working yt-dlp executable (cached). Returns `null` when nothing is installed.
 */
function resolveYtDlpPath(force = false) {
    if (!force && cachedBinary !== undefined) {
        return cachedBinary;
    }
    if (envFlag("YTDLP_DISABLED", false)) {
        cachedBinary = null;
        return null;
    }
    for (const candidate of candidatePaths()) {
        if (checkExecutable(candidate, "--version")) {
            cachedBinary = candidate;
            return candidate;
        }
    }
    cachedBinary = null;
    return null;
}

function getYtDlpVersion() {
    const binary = resolveYtDlpPath();
    if (!binary) return null;
    if (cachedVersion && Date.now() - cachedVersionAt < 10 * 60 * 1000) {
        return cachedVersion;
    }
    try {
        const res = ChildProcess.spawnSync(binary, ["--version"], {
            windowsHide: true,
            encoding: "utf8",
            timeout: 10000,
            stdio: ["ignore", "pipe", "ignore"],
        });
        const version = String(res.stdout || "").trim().split(/\s+/)[0] || null;
        cachedVersion = version;
        cachedVersionAt = Date.now();
        return version;
    } catch {
        return null;
    }
}

function versionAtLeast(version, minimum) {
    if (!version) return false;
    const toParts = (v) => String(v).split(/[.-]/).map((p) => Number.parseInt(p, 10) || 0);
    const a = toParts(version);
    const b = toParts(minimum);
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        const av = a[i] || 0;
        const bv = b[i] || 0;
        if (av > bv) return true;
        if (av < bv) return false;
    }
    return true;
}

function supportsFlag(flag) {
    const version = getYtDlpVersion();
    if (!version) return false;
    if (flag === "--js-runtimes") return versionAtLeast(version, JS_RUNTIME_MIN_VERSION);
    if (flag === "--remote-components") return versionAtLeast(version, JS_RUNTIME_MIN_VERSION);
    if (flag === "--extractor-retries") return versionAtLeast(version, "2024.04.09");
    return true;
}

function resolvePlatformAsset() {
    const asset = YTDLP_RELEASE_ASSETS[`${process.platform}-${process.arch}`];
    if (asset) return asset;
    if (process.platform === "linux") return "yt-dlp";
    if (process.platform === "darwin") return "yt-dlp_macos";
    if (process.platform === "win32") return "yt-dlp.exe";
    return null;
}

function runCommandSync(command, args, timeoutMs) {
    try {
        return ChildProcess.spawnSync(command, args, {
            windowsHide: true,
            encoding: "utf8",
            timeout: timeoutMs,
            stdio: ["ignore", "pipe", "pipe"],
        });
    } catch (err) {
        return { error: err, status: -1, stdout: "", stderr: err?.message || "" };
    }
}

/**
 * Last-resort installer: uses pip when the GitHub release download is blocked by the host.
 */
function installYtDlpWithPip() {
    if (!envFlag("YTDLP_ALLOW_PIP_INSTALL", true)) return null;

    const pythonCandidates = ["python3", "python"];
    for (const python of pythonCandidates) {
        const probe = runCommandSync(python, ["-m", "pip", "--version"], 15000);
        if (probe.error || probe.status !== 0) continue;

        Logger.info(`[YtDlp] Mencoba memasang yt-dlp melalui ${python} -m pip ...`);
        const attempts = [
            ["-m", "pip", "install", "--upgrade", "--user", "--disable-pip-version-check", "yt-dlp[default]"],
            ["-m", "pip", "install", "--upgrade", "--user", "--break-system-packages", "--disable-pip-version-check", "yt-dlp[default]"],
        ];
        for (const argv of attempts) {
            const res = runCommandSync(python, argv, 240000);
            if (res.error || res.status !== 0) continue;
            cachedBinary = undefined;
            const installed = resolveYtDlpPath(true);
            if (installed) {
                Logger.info(`[YtDlp] yt-dlp terpasang melalui pip (${installed}).`);
                return installed;
            }
        }
    }
    return null;
}

/**
 * Downloads a static yt-dlp build into `<repo>/bin` when no binary is installed.
 * Disable with `YTDLP_AUTO_INSTALL=false`.
 */
async function ensureYtDlpBinary({ allowDownload = true, timeoutMs } = {}) {
    const existing = resolveYtDlpPath(true);
    if (existing) return existing;
    if (!allowDownload || envFlag("YTDLP_DISABLED", false) || !envFlag("YTDLP_AUTO_INSTALL", true)) return null;
    if (installPromise) return installPromise;

    installPromise = (async () => {
        const assetName = String(process.env.YTDLP_DOWNLOAD_ASSET || "").trim() || resolvePlatformAsset();
        if (!assetName) {
            Logger.debug("[YtDlp] No prebuilt binary available for this platform.");
            return null;
        }
        const url =
            String(process.env.YTDLP_DOWNLOAD_URL || "").trim() ||
            `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${assetName}`;
        const target = Path.join(BIN_DIR, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

        try {
            Fs.mkdirSync(BIN_DIR, { recursive: true });
        } catch {
            // Ignore: directory may already exist
        }

        Logger.info(`[YtDlp] yt-dlp tidak ditemukan, mengunduh binary resmi dari GitHub (${assetName})...`);

        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs || DOWNLOAD_TIMEOUT_MS);
            if (typeof timer.unref === "function") timer.unref();
            try {
                const res = await fetch(url, {
                    redirect: "follow",
                    signal: controller.signal,
                    headers: { "User-Agent": "LagukanMusicBot/3.2 (+yt-dlp installer)" },
                });
                if (!res.ok || !res.body) {
                    throw new Error(`HTTP ${res.status} while downloading yt-dlp`);
                }
                const tmp = `${target}.download`;
                await pipeline(Readable.fromWeb(res.body), Fs.createWriteStream(tmp, { mode: 0o755 }));
                Fs.renameSync(tmp, target);
                if (process.platform !== "win32") {
                    Fs.chmodSync(target, 0o755);
                }
            } finally {
                clearTimeout(timer);
            }

            cachedBinary = undefined;
            if (checkExecutable(target, "--version")) {
                cachedBinary = target;
                cachedVersionAt = 0;
                Logger.info(`[YtDlp] yt-dlp siap digunakan (${getYtDlpVersion() || "versi tidak diketahui"}).`);
                return target;
            }
            Logger.warn("[YtDlp] Binary yt-dlp terunduh tetapi tidak dapat dijalankan. Pasang manual: `pip install -U yt-dlp`.");
            return null;
        } catch (err) {
            Logger.warn(`[YtDlp] Unduhan binary langsung gagal: ${err?.message || err}`);
            const viaPip = installYtDlpWithPip();
            if (viaPip) return viaPip;
            Logger.warn("[YtDlp] Pasang manual dengan `pip install -U yt-dlp` atau `sudo apt install yt-dlp` (Termux: `pkg install python && pip install -U yt-dlp`).");
            return null;
        }
    })();

    try {
        return await installPromise;
    } finally {
        installPromise = null;
    }
}

function looksLikeCookiePath(raw) {
    const value = String(raw || "").trim();
    if (!value) return false;
    if (value.includes("\n") || value.includes("\t") || /netscape http cookie file/i.test(value)) {
        return false;
    }
    return /\.txt$/i.test(value) || value.startsWith("/") || value.startsWith("./") || /^[A-Za-z]:\\/.test(value);
}

function decodeCookiePayload(raw) {
    const value = String(raw || "").trim();
    if (!value) return null;
    if (value.includes("Netscape HTTP Cookie File") || value.includes("\t")) return value;
    if (/^[A-Za-z0-9+/=\s]+$/.test(value) && value.length > 64) {
        try {
            const decoded = Buffer.from(value, "base64").toString("utf8");
            if (decoded.includes("\t") || /Netscape HTTP Cookie File/i.test(decoded)) return decoded;
        } catch {
            // Not base64, fall through
        }
    }
    return null;
}

/**
 * Resolves the cookie file passed to `--cookies`.
 * Accepts an existing file path (`YTDLP_COOKIES_FILE`) or raw Netscape cookie text
 * (`YTDLP_COOKIES` / `YOUTUBE_COOKIE` / `YTDLP_COOKIES_BASE64`), which is written to `<repo>/data`.
 */
function resolveYtDlpCookieFile() {
    const explicitPath = String(
        process.env.YTDLP_COOKIES_FILE || process.env.YOUTUBE_COOKIES_FILE || process.env.YT_COOKIES_FILE || "",
    ).trim();
    if (explicitPath) {
        const resolved = explicitPath.startsWith("~")
            ? Path.join(Os.homedir(), explicitPath.slice(1))
            : Path.resolve(REPO_ROOT, explicitPath);
        if (fileExists(resolved)) return resolved;
        Logger.debug(`[YtDlp] Cookie file tidak ditemukan: ${explicitPath}`);
    }

    const legacyCookieEnv = String(process.env.YOUTUBE_COOKIE || "").trim();
    if (looksLikeCookiePath(legacyCookieEnv)) {
        const resolved = Path.resolve(REPO_ROOT, legacyCookieEnv);
        if (fileExists(resolved)) return resolved;
    }

    const inlineSources = [
        process.env.YTDLP_COOKIES,
        process.env.YOUTUBE_COOKIES,
        process.env.YTDLP_COOKIES_BASE64,
        legacyCookieEnv,
    ]
        .map((value) => decodeCookiePayload(value))
        .filter(Boolean);

    if (inlineSources.length === 0) return null;

    const payload = inlineSources[0];
    const key = Crypto.createHash("sha1").update(payload).digest("hex");
    if (cookieCache.key === key && fileExists(cookieCache.path)) {
        return cookieCache.path;
    }

    try {
        Fs.mkdirSync(DATA_DIR, { recursive: true });
        const target = Path.join(DATA_DIR, "yt-dlp-cookies.txt");
        Fs.writeFileSync(target, payload.endsWith("\n") ? payload : `${payload}\n`, { mode: 0o600 });
        cookieCache = { key, path: target };
        Logger.info("[YtDlp] Cookies YouTube dimuat dari environment variable.");
        return target;
    } catch (err) {
        Logger.warn(`[YtDlp] Gagal menulis cookie file: ${err?.message || err}`);
        return null;
    }
}

function resolvePlayerClients() {
    return (
        String(process.env.YTDLP_PLAYER_CLIENTS || "")
            .trim()
            .replace(/\s+/g, "") || DEFAULT_PLAYER_CLIENTS
    );
}

function resolveProxyUrl() {
    const raw = String(process.env.YTDLP_PROXY || process.env.YOUTUBE_PROXY || "").trim();
    if (!raw || !/^(?:https?|socks5h?|socks4):\/\//i.test(raw)) return null;
    return raw;
}

function splitExtraArgs() {
    const raw = String(process.env.YTDLP_EXTRA_ARGS || "").trim();
    if (!raw) return [];
    return raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) => part.replace(/^["']|["']$/g, "")) || [];
}

/**
 * Builds the shared yt-dlp argument list (network tuning, JS runtime, cookies, proxy).
 */
function buildYtDlpArgs(extraArgs = [], options = {}) {
    const args = [
        "--no-warnings",
        "--no-progress",
        "--no-color",
        "--no-playlist",
        "--socket-timeout",
        String(envNumber("YTDLP_SOCKET_TIMEOUT", 15)),
        "--retries",
        String(envNumber("YTDLP_RETRIES", 3)),
    ];

    if (supportsFlag("--extractor-retries")) {
        args.push("--extractor-retries", String(envNumber("YTDLP_EXTRACTOR_RETRIES", 2)));
    }

    const jsRuntime = String(process.env.YTDLP_JS_RUNTIMES ?? "node").trim();
    if (jsRuntime && jsRuntime.toLowerCase() !== "false" && supportsFlag("--js-runtimes")) {
        args.push("--js-runtimes", jsRuntime);
        // Newer yt-dlp builds solve YouTube's JS challenges through a remote EJS component.
        // It is only fetched when actually required, and can be disabled with YTDLP_REMOTE_COMPONENTS=false.
        if (supportsFlag("--remote-components") && envFlag("YTDLP_REMOTE_COMPONENTS", true)) {
            args.push("--remote-components", "ejs:github");
        }
    }

    const extractorArgs = String(process.env.YTDLP_EXTRACTOR_ARGS || "").trim();
    args.push("--extractor-args", extractorArgs || `youtube:player_client=${resolvePlayerClients()}`);

    const cookieFile = resolveYtDlpCookieFile();
    if (cookieFile) {
        args.push("--cookies", cookieFile);
    }

    const proxyUrl = resolveProxyUrl();
    if (proxyUrl) {
        args.push("--proxy", proxyUrl);
    }

    if (envFlag("YTDLP_FORCE_IPV4", false)) {
        args.push("--force-ipv4");
    }

    args.push(...splitExtraArgs());
    args.push(...extraArgs);
    return args;
}

function stripUnsupportedFlags(args, stderr) {
    const matches = [...String(stderr || "").matchAll(/no such option:\s*(--[A-Za-z0-9-]+)/g)].map((m) => m[1]);
    if (matches.length === 0) return null;
    const drop = new Set(matches);
    const result = [];
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (drop.has(arg)) {
            if (VALUE_TAKING_FLAGS.has(arg) && i + 1 < args.length && !String(args[i + 1]).startsWith("-")) {
                i += 1;
            }
            continue;
        }
        result.push(arg);
    }
    for (const flag of matches) {
        if (flag === "--js-runtimes") capabilityCache.jsRuntimes = false;
        if (flag === "--remote-components") capabilityCache.remoteComponents = false;
    }
    return result;
}

/**
 * Runs yt-dlp and resolves `{ code, stdout, stderr, timedOut }`. Never rejects.
 */
function runYtDlp(args, { timeoutMs = 20000, maxBuffer = 8 * 1024 * 1024, binary } = {}) {
    const command = binary || resolveYtDlpPath();
    if (!command) {
        return Promise.resolve({ code: -1, stdout: "", stderr: "yt-dlp is not installed", timedOut: false });
    }

    const spawnOnce = (argv) =>
        new Promise((resolve) => {
            let stdout = "";
            let stderr = "";
            let settled = false;
            let proc;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => {
                try {
                    proc?.kill("SIGKILL");
                } catch {
                    // Ignore
                }
                finish({ code: -1, stdout, stderr: stderr || "yt-dlp timed out", timedOut: true });
            }, Math.max(2000, timeoutMs));
            if (typeof timer.unref === "function") timer.unref();

            try {
                proc = ChildProcess.spawn(command, argv, {
                    windowsHide: true,
                    stdio: ["ignore", "pipe", "pipe"],
                });
            } catch (err) {
                finish({ code: -1, stdout: "", stderr: err?.message || "Failed to spawn yt-dlp", timedOut: false });
                return;
            }

            proc.stdout.on("data", (chunk) => {
                if (stdout.length < maxBuffer) stdout += chunk.toString("utf8");
            });
            proc.stderr.on("data", (chunk) => {
                if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
            });
            proc.on("error", (err) => {
                finish({ code: -1, stdout, stderr: stderr || err?.message || "yt-dlp spawn error", timedOut: false });
            });
            proc.on("close", (code) => finish({ code: code ?? -1, stdout, stderr, timedOut: false }));
        });

    return spawnOnce(args).then(async (result) => {
        if (result.code === 0) return result;
        const retryArgs = stripUnsupportedFlags(args, result.stderr);
        if (retryArgs && retryArgs.length && retryArgs.length !== args.length) {
            Logger.debug("[YtDlp] Versi yt-dlp tidak mendukung sebagian flag, mencoba ulang dengan flag dasar.");
            return spawnOnce(retryArgs);
        }
        return result;
    });
}

function lastErrorLine(stderr) {
    const lines = String(stderr || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    const errorLine = [...lines].reverse().find((line) => /^(?:ERROR|WARNING):/i.test(line));
    return (errorLine || lines[lines.length - 1] || "").replace(/^(?:ERROR|WARNING):\s*/i, "").trim();
}

/**
 * Classifies yt-dlp stderr into a machine readable code plus a short human message.
 */
function parseYtDlpError(stderr) {
    const raw = String(stderr || "");
    const message = (lastErrorLine(raw) || "yt-dlp failed")
        .replace(/;?\s*please report this issue on.*$/is, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
    if (/not a bot|confirm you'?re not a bot|sign in to confirm|login_required|use --cookies/i.test(raw)) {
        return {
            code: "BOT_CHECK",
            message,
            hint: "YouTube memblokir IP server ini (bot check). Set YTDLP_COOKIES_FILE (cookies YouTube) atau YOUTUBE_PROXY untuk mengatasinya.",
        };
    }
    if (/age[- ]restricted|confirm your age|inappropriate for some users/i.test(raw)) {
        return {
            code: "AGE_RESTRICTED",
            message,
            hint: "Video dibatasi umur. Gunakan cookies akun YouTube yang sudah terverifikasi.",
        };
    }
    if (/video unavailable|this video is unavailable|removed by the uploader|private video/i.test(raw)) {
        return { code: "UNAVAILABLE", message, hint: "Video tidak tersedia atau sudah dihapus." };
    }
    if (/not available in your country|geo[- ]?restrict/i.test(raw)) {
        return { code: "GEO_BLOCKED", message, hint: "Video diblokir di region server ini. Gunakan proxy." };
    }
    if (/requested format is not available|no video formats found|no audio? ?formats?/i.test(raw)) {
        return { code: "NO_FORMAT", message, hint: "Format audio tidak tersedia untuk video ini." };
    }
    if (
        /timed out|timeout|temporary failure|connection reset|network is unreachable|tls|ssl|certificate|unable to download (?:api page|webpage)|handshake/i.test(
            raw,
        )
    ) {
        return {
            code: "NETWORK",
            message,
            hint: "Server tidak bisa menjangkau sumber audio (jaringan/TLS). Cek koneksi internet VPS atau set proxy.",
        };
    }
    if (/unsupported url|is not a valid url/i.test(raw)) {
        return { code: "UNSUPPORTED_URL", message, hint: "yt-dlp tidak mendukung URL ini." };
    }
    return { code: "UNKNOWN", message, hint: null };
}

function pickThumbnail(entry) {
    if (!entry) return null;
    if (typeof entry.thumbnail === "string" && entry.thumbnail) return entry.thumbnail;
    const thumbs = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
    const best = thumbs
        .filter((t) => t && typeof t.url === "string")
        .sort((a, b) => Number(b.width || 0) - Number(a.width || 0))[0];
    return best?.url || null;
}

function parseJsonLines(stdout) {
    const text = String(stdout || "").trim();
    if (!text) return [];
    try {
        const single = JSON.parse(text);
        if (Array.isArray(single?.entries)) return single.entries.filter(Boolean);
        return single ? [single] : [];
    } catch {
        // Fall back to JSON-lines output
    }
    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            try {
                return JSON.parse(line);
            } catch {
                return null;
            }
        })
        .filter(Boolean);
}

/**
 * Searches YouTube through yt-dlp (`ytsearchN:`).
 * Returns raw yt-dlp entries; callers map them to their own track objects.
 */
async function searchYtDlp(query, { limit = 10, timeoutMs = 20000 } = {}) {
    const trimmed = String(query || "").trim();
    if (!trimmed) return { entries: [], error: null };
    const count = Math.min(Math.max(Number(limit) || 10, 1), 25);
    const args = buildYtDlpArgs(
        ["--flat-playlist", "--dump-single-json", "--playlist-end", String(count), `ytsearch${count}:${trimmed}`],
        {},
    );
    const result = await runYtDlp(args, { timeoutMs });
    if (result.code !== 0) {
        return { entries: [], error: parseYtDlpError(result.stderr) };
    }
    const entries = parseJsonLines(result.stdout).filter((entry) => entry?.id || entry?.url);
    return { entries, error: null };
}

/**
 * Resolves metadata for a single video / track URL via yt-dlp.
 */
async function getYtDlpInfo(url, { timeoutMs = 15000 } = {}) {
    const target = String(url || "").trim();
    if (!target) return null;
    const args = buildYtDlpArgs(["--dump-single-json", "--no-playlist", "--playlist-end", "1", target]);
    const result = await runYtDlp(args, { timeoutMs });
    if (result.code !== 0) return null;
    try {
        return JSON.parse(result.stdout);
    } catch {
        return null;
    }
}

function formatSelector(preferOpusDirect) {
    if (preferOpusDirect) {
        return "bestaudio[acodec=opus]/bestaudio/best";
    }
    return "bestaudio/best";
}

/**
 * Opens a playable audio source for `targetUrl` using yt-dlp.
 *
 * Strategy (in order):
 *  1. `-g` → resolve the final media URL and let FFmpeg stream + seek it (fast, seekable, reconnects).
 *  2. `-o -` → pipe the demuxed audio through stdout (works when the CDN URL is protected).
 *
 * Returns the same shape as the other Direct stream openers:
 * `{ inputStream, directUrl, alreadySeekedInSource, cleanupExtras, viaYtDlp }`.
 */
async function openYtDlpAudioStream(targetUrl, options = {}) {
    const url = String(targetUrl || "").trim();
    if (!url) throw new Error("yt-dlp: empty URL");

    const preferOpusDirect = Boolean(options.preferOpusDirect);
    const startTimeMs = Math.max(0, Number(options.startTimeMs || 0));
    const deadline = Number(options.deadline || 0) || Date.now() + 20000;
    const format = formatSelector(preferOpusDirect);
    const errors = [];

    const budget = () => Math.max(2500, deadline - Date.now());

    if (Date.now() < deadline) {
        const result = await runYtDlp(buildYtDlpArgs(["-f", format, "-g", url]), {
            timeoutMs: Math.min(15000, budget()),
            maxBuffer: 512 * 1024,
        });
        if (result.code === 0) {
            const mediaUrl = String(result.stdout || "")
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => /^https?:\/\//i.test(line))
                .pop();
            if (mediaUrl) {
                return {
                    inputStream: null,
                    directUrl: mediaUrl,
                    alreadySeekedInSource: false,
                    cleanupExtras: null,
                    viaYtDlp: true,
                };
            }
            errors.push("yt-dlp -g: no media URL returned");
        } else {
            const parsed = parseYtDlpError(result.stderr);
            errors.push(`yt-dlp -g: ${parsed.message}`);
            // A bot check / unavailable video will not succeed through the pipe either.
            if (parsed.code === "BOT_CHECK" || parsed.code === "UNAVAILABLE" || parsed.code === "AGE_RESTRICTED") {
                const err = new Error(parsed.message);
                err.code = parsed.code;
                err.hint = parsed.hint;
                err.tried = errors;
                throw err;
            }
        }
    }

    const binary = resolveYtDlpPath();
    if (!binary) {
        throw new Error("yt-dlp is not installed");
    }

    let proc;
    try {
        proc = ChildProcess.spawn(binary, buildYtDlpArgs(["-f", format, "-o", "-", url]), {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
        });
    } catch (err) {
        throw new Error(`Failed to spawn yt-dlp: ${err?.message || err}`);
    }

    let stderr = "";
    if (proc.stderr) {
        proc.stderr.on("data", (chunk) => {
            if (stderr.length < 8192) stderr += chunk.toString("utf8");
        });
    }

    // A failed spawn (ENOENT/EACCES) emits 'error'; without a listener Node would crash the process.
    const spawnFailure = new Promise((_, reject) => {
        proc.once("error", (err) => reject(new Error(`Failed to spawn yt-dlp: ${err?.message || err}`)));
    });
    spawnFailure.catch(() => {});

    const timeout = Math.min(15000, budget());
    try {
        const inputStream = await Promise.race([waitForReadableFirstBytes(proc.stdout, timeout), spawnFailure]);
        return {
            inputStream,
            directUrl: null,
            alreadySeekedInSource: false,
            viaYtDlp: true,
            cleanupExtras: () => {
                try {
                    if (!proc.killed) proc.kill("SIGKILL");
                } catch {
                    // Ignore
                }
            },
        };
    } catch (err) {
        try {
            if (!proc.killed) proc.kill("SIGKILL");
        } catch {
            // Ignore
        }
        const parsed = parseYtDlpError(stderr);
        const finalErr = new Error(parsed.message || err?.message || "yt-dlp produced no audio");
        finalErr.code = parsed.code;
        finalErr.hint = parsed.hint;
        finalErr.tried = [...errors, `yt-dlp stream: ${parsed.message}`];
        throw finalErr;
    }
}

/**
 * Human readable one-liner used in logs and embeds when every tier failed.
 */
function describeYtDlpFailure(errors = []) {
    const list = (Array.isArray(errors) ? errors : [errors]).map((item) => String(item || "")).filter(Boolean);
    if (list.length === 0) return "Unable to open audio stream.";
    const botCheck = list.some((item) => /not a bot|sign in|login_required|bot check/i.test(item));
    const unavailable = list.some((item) => /unavailable|private|removed/i.test(item));
    if (botCheck) {
        return "YouTube blocked this server's IP (bot check). Set YTDLP_COOKIES_FILE (Netscape cookies) or YOUTUBE_PROXY/YTDLP_PROXY, then retry.";
    }
    if (unavailable) {
        return "This video is unavailable, private, or region locked for the server.";
    }
    return list[0].replace(/^yt-dlp(?: -g)?:\s*/i, "").slice(0, 240);
}

function getYtDlpStatus() {
    const binary = resolveYtDlpPath(true);
    const cookieFile = resolveYtDlpCookieFile();
    return {
        available: Boolean(binary),
        path: binary,
        version: binary ? getYtDlpVersion() : null,
        cookies: cookieFile ? "loaded" : "none",
        cookieFile,
        playerClients: resolvePlayerClients(),
        proxy: Boolean(resolveProxyUrl()),
        autoInstall: envFlag("YTDLP_AUTO_INSTALL", true),
        jsRuntime: supportsFlag("--js-runtimes") ? String(process.env.YTDLP_JS_RUNTIMES ?? "node") : null,
    };
}

function logYtDlpStatus() {
    const status = getYtDlpStatus();
    if (!status.available) {
        Logger.warn(
            "[YtDlp] yt-dlp tidak tersedia. Jalankan `pip install -U yt-dlp` (atau `pkg install python && pip install -U yt-dlp` di Termux) lalu restart bot.",
        );
        return status;
    }
    Logger.info(
        `[YtDlp] siap | versi=${status.version || "?"} | players=${status.playerClients} | cookies=${status.cookies} | proxy=${status.proxy ? "on" : "off"}`,
    );
    if (status.cookies === "none") {
        Logger.info(
            "[YtDlp] Tips: jika YouTube menolak IP server (\"Sign in to confirm you're not a bot\"), set YTDLP_COOKIES_FILE ke file cookies Netscape atau YOUTUBE_PROXY.",
        );
    }
    return status;
}

function __resetForTest() {
    cachedBinary = undefined;
    cachedVersion = null;
    cachedVersionAt = 0;
    installPromise = null;
    cookieCache = { key: null, path: null };
    capabilityCache = { jsRuntimes: null, remoteComponents: null };
}

module.exports = {
    DEFAULT_PLAYER_CLIENTS,
    resolveYtDlpPath,
    ensureYtDlpBinary,
    getYtDlpVersion,
    getYtDlpStatus,
    logYtDlpStatus,
    buildYtDlpArgs,
    resolveYtDlpCookieFile,
    resolvePlayerClients,
    runYtDlp,
    parseYtDlpError,
    searchYtDlp,
    getYtDlpInfo,
    openYtDlpAudioStream,
    describeYtDlpFailure,
    __resetForTest,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
