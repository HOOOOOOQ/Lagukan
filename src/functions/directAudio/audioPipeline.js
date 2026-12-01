const ChildProcess = require("child_process");
const { PassThrough, Readable } = require("stream");
const { createAudioResource, demuxProbe, StreamType } = require("@discordjs/voice");
const Logger = require("../../utils/logger");

let cachedFfmpegCommand;
let cachedYtDlpCommand;

const EQ_BAND_FREQUENCIES = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000];

const FILTER_PRESETS = Object.freeze({
    bass: "bass=g=8:f=110:w=0.6",
    nightcore: "asetrate=48000*1.25,aresample=48000",
    vaporwave: "asetrate=48000*0.82,aresample=48000",
    eightD: "apulsator=hz=0.125",
    karaoke: "stereotools=mlev=0.015625",
    treblebass: "bass=g=6:f=110:w=0.6,treble=g=6:f=6000:w=0.5",
    soft: "lowpass=f=2400",
    slow: "atempo=0.85",
    electronic: "bass=g=5:f=90:w=0.6,treble=g=4:f=8000:w=0.5",
    tremolo: "tremolo=f=4.5:d=0.6",
    vibrato: "vibrato=f=6.5:d=0.5",
    pitch: "asetrate=48000*1.12,aresample=48000,atempo=0.8928",
    chimpunk: "asetrate=48000*1.35,aresample=48000,atempo=0.7407",
    earrape: "acrusher=level_in=1:level_out=8:bits=8:mode=log:aa=1,volume=2.0",
});

function checkExecutable(candidate, testArg = "-version") {
    if (!candidate || typeof candidate !== "string") return false;
    try {
        const res = ChildProcess.spawnSync(candidate, [testArg], {
            windowsHide: true,
            stdio: "ignore",
            timeout: 4000,
        });
        return !res.error && res.status === 0;
    } catch {
        return false;
    }
}

const DESKTOP_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

function resolveFfmpegBinary(force = false) {
    if (!force && cachedFfmpegCommand !== undefined) {
        return cachedFfmpegCommand;
    }

    const candidates = [];
    if (process.env.FFMPEG_PATH) {
        candidates.push(process.env.FFMPEG_PATH.trim());
    }
    // Prefer modern system FFmpeg (current OpenSSL/GnuTLS & CA store) before older bundled static builds
    candidates.push("ffmpeg");
    try {
        const ffmpegStatic = require("ffmpeg-static");
        const resolved = ffmpegStatic?.path || ffmpegStatic;
        if (typeof resolved === "string" && resolved) {
            candidates.push(resolved);
        }
    } catch {
        // ffmpeg-static is optional (e.g. Android Termux uses system pkg ffmpeg)
    }
    try {
        const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
        if (typeof ffmpegInstaller?.path === "string" && ffmpegInstaller.path) {
            candidates.push(ffmpegInstaller.path);
        }
    } catch {
        // @ffmpeg-installer/ffmpeg is optional
    }
    candidates.push("avconv", "./ffmpeg");

    for (const cmd of candidates) {
        if (checkExecutable(cmd, "-version")) {
            cachedFfmpegCommand = cmd;
            return cmd;
        }
    }

    cachedFfmpegCommand = null;
    return null;
}

function resolveYtDlpBinary(force = false) {
    if (!force && cachedYtDlpCommand !== undefined) {
        return cachedYtDlpCommand;
    }

    const candidates = [];
    for (const envName of ["YTDLP_PATH", "YTDLP_BIN", "YT_DLP_PATH"]) {
        const raw = String(process.env[envName] || "").trim();
        if (raw) candidates.push(raw);
    }
    const exe = process.platform === "win32" ? ".exe" : "";
    const repoRoot = require("path").resolve(__dirname, "..", "..", "..");
    candidates.push(
        require("path").join(repoRoot, "bin", `yt-dlp${exe}`),
        require("path").join(require("os").homedir(), "bin", `yt-dlp${exe}`),
        require("path").join(require("os").homedir(), ".local", "bin", `yt-dlp${exe}`),
        require("path").join(repoRoot, "node_modules", ".bin", `yt-dlp${exe}`),
        "yt-dlp",
        `yt-dlp${exe}`,
        "yt-dlp_linux",
        "yt-dlp_linux_aarch64",
        "yt-dlp_linux_armv7l",
    );

    for (const cmd of [...new Set(candidates)]) {
        if (checkExecutable(cmd, "--version")) {
            cachedYtDlpCommand = cmd;
            return cmd;
        }
    }

    cachedYtDlpCommand = null;
    return null;
}

function buildFfmpegFilterArgs(filterState = {}) {
    const filters = [];
    const preset = filterState?.preset;
    if (preset && FILTER_PRESETS[preset]) {
        filters.push(FILTER_PRESETS[preset]);
    }

    const eqBands = Array.isArray(filterState?.equalizer) ? filterState.equalizer : null;
    if (eqBands && eqBands.length > 0) {
        for (const item of eqBands) {
            const bandIdx = Number(item?.band);
            const rawGain = Number(item?.gain);
            if (!Number.isInteger(bandIdx) || bandIdx < 0 || bandIdx >= EQ_BAND_FREQUENCIES.length) continue;
            if (!Number.isFinite(rawGain) || Math.abs(rawGain) < 0.01) continue;
            const freq = EQ_BAND_FREQUENCIES[bandIdx];
            const gainDb = Math.max(-15, Math.min(15, rawGain * 12));
            filters.push(`equalizer=f=${freq}:width_type=o:width=1:g=${gainDb.toFixed(1)}`);
        }
    }

    return filters.length > 0 ? filters.join(",") : null;
}

function clampVolumeRatio(volume) {
    const num = Number(volume);
    if (!Number.isFinite(num)) return 1;
    return Math.max(0, Math.min(200, num)) / 100;
}

/**
 * Buffers the first non-empty chunk from `sourceStream` before returning a PassThrough stream,
 * ensuring upstream extraction failures (403, network error, 0-byte response) are caught BEFORE
 * starting FFmpeg or emitting `trackStart`.
 */
function waitForReadableFirstBytes(sourceStream, timeoutMs = 12000, options = {}) {
    return new Promise((resolve, reject) => {
        if (!sourceStream || typeof sourceStream.on !== "function") {
            reject(new Error("Invalid audio source stream."));
            return;
        }

        const highWaterMark = Math.max(1 << 16, Number(options?.highWaterMark || (1 << 16)));
        let settled = false;
        const pass = new PassThrough({ highWaterMark });

        const cleanupSourceListeners = () => {
            sourceStream.off("data", onData);
            sourceStream.off("end", onEnd);
            sourceStream.off("error", onError);
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupSourceListeners();
            try {
                sourceStream.destroy();
            } catch {
                // Ignore destroy failure
            }
            try {
                pass.destroy();
            } catch {
                // Ignore destroy failure
            }
            reject(new Error("Timed out waiting for audio stream bytes."));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();

        const onData = (chunk) => {
            if (settled) return;
            if (!chunk || chunk.length === 0) return;
            settled = true;
            clearTimeout(timer);
            cleanupSourceListeners();

            pass.write(chunk);
            sourceStream.on("error", (err) => {
                if (!pass.destroyed) {
                    pass.destroy(err);
                }
            });
            pass.on("close", () => {
                if (!sourceStream.destroyed) {
                    try {
                        sourceStream.destroy();
                    } catch {
                        // Ignore
                    }
                }
            });
            sourceStream.pipe(pass);
            resolve(pass);
        };

        const onEnd = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupSourceListeners();
            try {
                pass.destroy();
            } catch {
                // Ignore
            }
            reject(new Error("Audio stream ended before delivering audio data."));
        };

        const onError = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupSourceListeners();
            try {
                pass.destroy();
            } catch {
                // Ignore
            }
            reject(err instanceof Error ? err : new Error(String(err || "Audio stream error")));
        };

        sourceStream.on("data", onData);
        sourceStream.once("end", onEnd);
        sourceStream.once("error", onError);
    });
}

/**
 * Builds a `@discordjs/voice` AudioResource from an upstream stream or direct HTTP audio URL.
 * Uses FFmpeg -> raw 48kHz stereo PCM + inlineVolume when FFmpeg is present (giving full
 * real-time volume, filters, seeking, and multi-codec support), and falls back gracefully
 * to pure-JS `@discordjs/voice` demuxProbe when FFmpeg is unavailable.
 */
async function createPlayableAudioResource({
    inputStream = null,
    directUrl = null,
    seekMs = 0,
    alreadySeekedInSource = false,
    filterState = {},
    volume = 100,
    metadata = null,
    cleanupExtras = null,
    firstBytesTimeoutMs = 15000,
} = {}) {
    const ffmpegCmd = resolveFfmpegBinary();
    const seekSec = Math.max(0, Math.floor(Number(seekMs || 0)) / 1000);
    const filterGraph = buildFfmpegFilterArgs(filterState);

    if (ffmpegCmd) {
        const args = ["-hide_banner", "-loglevel", "error"];

        if (directUrl && !inputStream) {
            const isHls = /\.m3u8(?:$|\?)/i.test(String(directUrl));
            args.push("-user_agent", DESKTOP_USER_AGENT);
            if (!isHls) {
                args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
            }
            if (seekSec > 0 && !alreadySeekedInSource) {
                args.push("-ss", seekSec.toFixed(3));
            }
            args.push("-i", directUrl);
        } else if (inputStream) {
            args.push("-i", "pipe:0");
            if (seekSec > 0 && !alreadySeekedInSource) {
                args.push("-ss", seekSec.toFixed(3));
            }
        } else {
            throw new Error("Either inputStream or directUrl is required for FFmpeg pipeline.");
        }

        args.push("-vn", "-ar", "48000", "-ac", "2", "-f", "s16le");
        if (filterGraph) {
            args.push("-af", filterGraph);
        }
        args.push("pipe:1");

        const proc = ChildProcess.spawn(ffmpegCmd, args, {
            windowsHide: true,
            stdio: [inputStream ? "pipe" : "ignore", "pipe", "pipe"],
        });

        let cleanedUp = false;
        let stderrTail = "";
        let ffmpegExitError = null;
        let pcmStream = null;
        let procClosed = false;

        if (proc.stderr) {
            proc.stderr.on("data", (chunk) => {
                stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1024);
            });
        }

        if (inputStream && proc.stdin) {
            proc.stdin.on("error", () => {
                // Expected EPIPE if FFmpeg exits early on skip/stop
            });
            inputStream.on("error", (err) => {
                if (!cleanedUp) {
                    Logger.debug(`[DirectAudio] Upstream error during FFmpeg pipe: ${err?.message || err}`);
                }
                if (proc.stdin && !proc.stdin.destroyed) {
                    try {
                        proc.stdin.end();
                    } catch {
                        // Ignore
                    }
                }
            });
            inputStream.pipe(proc.stdin);
        }

        const reportProcessFailure = (detail) => {
            if (cleanedUp) return;
            const err = new Error(detail);
            ffmpegExitError = err;
            if (pcmStream && !pcmStream.destroyed) {
                pcmStream.destroy(err);
            } else if (proc.stdout && !proc.stdout.destroyed) {
                proc.stdout.destroy(err);
            }
        };

        proc.on("error", (err) => {
            reportProcessFailure(err?.message || "FFmpeg spawn error");
        });

        proc.once("close", (code, signal) => {
            procClosed = true;
            if (!cleanedUp && code && code !== 0 && signal !== "SIGKILL" && signal !== "SIGTERM") {
                const detail = stderrTail.trim() || `FFmpeg exited with code ${code}`;
                Logger.debug(`[DirectAudio] FFmpeg closed abnormally: ${detail}`);
                reportProcessFailure(detail);
            }
        });

        const cleanup = () => {
            if (cleanedUp) return;
            cleanedUp = true;

            if (typeof cleanupExtras === "function") {
                try {
                    cleanupExtras();
                } catch {
                    // Ignore
                }
            }

            if (inputStream) {
                try {
                    if (proc.stdin) inputStream.unpipe(proc.stdin);
                } catch {
                    // Ignore
                }
                try {
                    if (!inputStream.destroyed) inputStream.destroy();
                } catch {
                    // Ignore
                }
            }

            if (proc.stdin && !proc.stdin.destroyed) {
                try {
                    proc.stdin.destroy();
                } catch {
                    // Ignore
                }
            }

            if (!proc.killed) {
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // Ignore
                }
            }

            if (pcmStream && !pcmStream.destroyed) {
                try {
                    pcmStream.destroy();
                } catch {
                    // Ignore
                }
            }

            if (proc.stdout && !proc.stdout.destroyed) {
                try {
                    proc.stdout.destroy();
                } catch {
                    // Ignore
                }
            }
        };

        try {
            pcmStream = await waitForReadableFirstBytes(proc.stdout, firstBytesTimeoutMs, {
                highWaterMark: 1 << 18,
            });
        } catch (err) {
            if (!procClosed) {
                await new Promise((r) => setTimeout(r, 30));
            }
            const detail = stderrTail.trim() || ffmpegExitError?.message || err?.message || "FFmpeg produced no audio bytes.";
            cleanup();
            throw new Error(detail);
        }

        const resource = createAudioResource(pcmStream, {
            inputType: StreamType.Raw,
            inlineVolume: true,
            metadata,
        });

        if (resource.volume) {
            resource.volume.setVolume(clampVolumeRatio(volume));
        }

        return { resource, cleanup, usedFfmpeg: true };
    }

    // Fallback without FFmpeg binary: demux WebM/Ogg Opus directly via prism-media + opusscript
    let source = inputStream;
    if (!source && directUrl) {
        const res = await fetch(directUrl, {
            headers: { "User-Agent": "LagukanMusicBot/3.2" },
            signal: AbortSignal.timeout(12000),
        });
        if (!res.ok || !res.body) {
            throw new Error(`HTTP ${res.status} while fetching direct audio stream without FFmpeg.`);
        }
        source = await waitForReadableFirstBytes(Readable.fromWeb(res.body), 12000);
    }

    if (!source) {
        throw new Error("No audio stream available and FFmpeg is not installed.");
    }

    const probed = await demuxProbe(source);
    const canInlineVolume = probed.type === StreamType.WebmOpus || probed.type === StreamType.OggOpus || probed.type === StreamType.Opus;

    const resource = createAudioResource(probed.stream, {
        inputType: probed.type,
        inlineVolume: canInlineVolume,
        metadata,
    });

    if (resource.volume) {
        resource.volume.setVolume(clampVolumeRatio(volume));
    }

    const cleanup = () => {
        if (typeof cleanupExtras === "function") {
            try {
                cleanupExtras();
            } catch {
                // Ignore
            }
        }
        try {
            if (!probed.stream.destroyed) probed.stream.destroy();
        } catch {
            // Ignore
        }
        try {
            if (source && !source.destroyed) source.destroy();
        } catch {
            // Ignore
        }
    };

    return { resource, cleanup, usedFfmpeg: false };
}

module.exports = {
    FILTER_PRESETS,
    EQ_BAND_FREQUENCIES,
    checkExecutable,
    resolveFfmpegBinary,
    resolveYtDlpBinary,
    buildFfmpegFilterArgs,
    clampVolumeRatio,
    waitForReadableFirstBytes,
    createPlayableAudioResource,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
