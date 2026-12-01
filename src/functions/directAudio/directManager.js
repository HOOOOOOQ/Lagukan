const crypto = require("crypto");
const EventEmitter = require("events");
const {
    AudioPlayerStatus,
    NoSubscriberBehavior,
    VoiceConnectionStatus,
    createAudioPlayer,
    entersState,
    joinVoiceChannel,
} = require("@discordjs/voice");
const { clampVolumeRatio, createPlayableAudioResource, resolveFfmpegBinary } = require("./audioPipeline.js");
const { openTrackStream, resolveUrl, searchTracks } = require("./youtubeEngine.js");
const { searchSoundCloudTracks } = require("./soundcloudEngine.js");
const { searchAudiusTracks, searchBandcampTracks } = require("./openMusicProviders.js");
const {
    scoreReplacementCandidate,
    searchDeezerTracks,
    searchMixedTracks,
    searchSpotifyApiTracks,
} = require("./multiSourceEngine.js");
const Logger = require("../../utils/logger");

const STATE_CONNECTED = 0;
const STATE_DISCONNECTED = 1;
const STATE_DESTROYED = 2;

const MAX_PREVIOUS_TRACKS = 50;

class DirectQueue extends Array {
    static get [Symbol.species]() {
        return Array;
    }

    constructor(manager, player) {
        super();
        Object.defineProperty(this, "manager", { value: manager, enumerable: false, writable: true });
        Object.defineProperty(this, "player", { value: player, enumerable: false, writable: true });
        this.current = null;
        this.previous = [];
    }

    get size() {
        return this.length;
    }

    get totalSize() {
        return (this.current ? 1 : 0) + this.length;
    }

    get isEmpty() {
        return this.length === 0;
    }

    get duration() {
        return this.reduce((acc, track) => acc + Number(track?.duration || 0), 0);
    }

    add(trackOrTracks) {
        const list = Array.isArray(trackOrTracks) ? trackOrTracks.filter(Boolean) : trackOrTracks ? [trackOrTracks] : [];
        if (!list.length) return this;
        for (const item of list) {
            this.push(item);
        }
        if (this.player && this.player.state !== STATE_DESTROYED && !this.player.sudoDestroy) {
            this.manager?.emit("queueAdd", this.player, list);
        }
        return this;
    }

    remove(index) {
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= this.length) return this;
        const removed = this.splice(idx, 1);
        if (removed.length && this.player && this.player.state !== STATE_DESTROYED && !this.player.sudoDestroy) {
            this.manager?.emit("queueRemove", this.player, removed[0]);
        }
        return this;
    }

    clear(silent = false) {
        this.length = 0;
        if (!silent && this.player && this.player.state !== STATE_DESTROYED && !this.player.sudoDestroy) {
            this.manager?.emit("queueClear", this.player);
        }
        return this;
    }

    shuffle() {
        for (let i = this.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [this[i], this[j]] = [this[j], this[i]];
        }
        if (this.player && this.player.state !== STATE_DESTROYED && !this.player.sudoDestroy) {
            this.manager?.emit("queueShuffle", this.player);
        }
        return this;
    }
}

class DirectFilterManager {
    constructor(player) {
        this.player = player;
        this.preset = null;
        this.equalizer = null;
    }

    getState() {
        return {
            preset: this.preset,
            equalizer: this.equalizer,
        };
    }

    async set(mode) {
        this.player.checkDestroyed();
        if (!mode || mode === "clear") {
            return this.clear();
        }
        this.preset = String(mode);
        await this.player._reapplyAudioPipeline();
        return this;
    }

    async setEqualizer(bands) {
        this.player.checkDestroyed();
        this.equalizer = Array.isArray(bands) ? bands.map((b) => ({ band: b.band, gain: b.gain })) : null;
        await this.player._reapplyAudioPipeline();
        return this;
    }

    async clear() {
        this.player.checkDestroyed();
        this.preset = null;
        this.equalizer = null;
        await this.player._reapplyAudioPipeline();
        return this;
    }
}

class DirectPlayer {
    constructor(manager, options, node) {
        this.manager = manager;
        this.client = manager.client;
        this.node = node;
        this.guildId = String(options.guildId);
        this.voiceId = options.voiceId ? String(options.voiceId) : null;
        this.textId = options.textId ? String(options.textId) : null;
        this.shardId = Number(options.shardId ?? 0);
        this.mute = Boolean(options.mute);
        this.deaf = options.deaf !== false;

        this.state = STATE_DISCONNECTED;
        this.playing = false;
        this.paused = true;
        this.track = null;
        this.sudoDestroy = false;
        this.loop = "none";
        this.volume = Number.isFinite(Number(options.volume))
            ? Number(options.volume)
            : Number(manager.rainlinkOptions?.options?.defaultVolume || 100);

        this.queue = new DirectQueue(manager, this);
        this.data = new Map();
        this.filter = new DirectFilterManager(this);
        this.functions = new Map();
        this.message = null;

        this._seekOffsetMs = 0;
        this._playbackGeneration = 0;
        this._cleanupActiveAudio = null;
        this._audioResource = null;
        this._connection = null;
        this._connHandlers = null;
        this._subscription = null;
        this._updateTimer = null;
        this._manualStopAt = 0;
        this._voiceGroup = manager._voiceGroup;
        this._audioPlayer = this._createAudioPlayer();

        this.voice = {
            guildId: this.guildId,
            voiceId: this.voiceId,
            sessionId: "direct",
            state: STATE_DISCONNECTED,
            deaf: this.deaf,
            mute: this.mute,
            disconnect: () => this._destroyVoiceConnection(),
            sendVoiceUpdate: () => {},
        };
    }

    get position() {
        if (!this.queue?.current || (!this.playing && !this.paused)) return 0;
        const playedMs = Number(this._audioResource?.playbackDuration || 0);
        const total = Math.max(0, Number(this._seekOffsetMs || 0) + playedMs);
        const dur = Number(this.queue.current.duration || 0);
        return dur > 0 && !this.queue.current.isStream ? Math.min(total, dur) : total;
    }

    set position(val) {
        const num = Number(val);
        if (Number.isFinite(num) && num === 0) {
            this._seekOffsetMs = 0;
        }
    }

    _createAudioPlayer() {
        const playerFactory = this.manager._deps?.createAudioPlayer || createAudioPlayer;
        const ap = playerFactory({
            behaviors: {
                noSubscriber: NoSubscriberBehavior.Pause,
                maxMissedFrames: 250,
            },
        });

        ap.on("error", (err) => {
            const currentTrack = this.queue?.current || null;
            const gen = this._playbackGeneration;
            Logger.debug(`[DirectPlayer] AudioPlayer error (${this.guildId}): ${err?.message || err}`);
            if (this.state === STATE_DESTROYED || this.sudoDestroy) return;
            if (gen !== this._playbackGeneration) return;
            this._playbackGeneration += 1;
            this._stopActiveAudioResource();
            this._stopUpdateTimer();
            this.playing = false;
            this.paused = true;
            this.manager.emit("playerException", this, {
                track: currentTrack,
                exception: {
                    message: err?.message || "Direct audio playback stream error",
                    severity: "COMMON",
                },
            });
        });

        ap.on("stateChange", (oldState, newState) => {
            if (newState.status === AudioPlayerStatus.AutoPaused && !this.paused && !this.sudoDestroy && this.state !== STATE_DESTROYED) {
                Logger.debug(`[DirectPlayer] AudioPlayer AutoPaused (${this.guildId}); verifying voice subscription.`);
                if (this._connection && typeof this._connection.subscribe === "function") {
                    try {
                        this._subscription = this._connection.subscribe(this._audioPlayer);
                    } catch {
                        // Ignore
                    }
                }
            }

            if (oldState.status !== AudioPlayerStatus.Idle && newState.status === AudioPlayerStatus.Idle) {
                const resourceGen = oldState.resource?.metadata?._generation;
                if (resourceGen !== undefined && resourceGen !== this._playbackGeneration) {
                    return;
                }
                if (this.state === STATE_DESTROYED || this.sudoDestroy) {
                    return;
                }
                const neverStarted =
                    oldState.status === AudioPlayerStatus.Buffering ||
                    (oldState.resource && oldState.resource.started === false && Number(oldState.resource.playbackDuration || 0) === 0);
                if (neverStarted) {
                    const failedTrack = oldState.resource?.metadata?.track || this.queue?.current || null;
                    void this._handleZeroByteStreamFailure(resourceGen ?? this._playbackGeneration, failedTrack);
                    return;
                }
                void this._handleNaturalTrackEnd(resourceGen ?? this._playbackGeneration);
            }
        });

        return ap;
    }

    _detachConnectionListeners(targetConn = null) {
        if (!this._connHandlers) return;
        const { connection, onError, onStateChange } = this._connHandlers;
        if (targetConn && connection !== targetConn) return;
        try {
            if (typeof connection?.off === "function") {
                connection.off("error", onError);
                connection.off("stateChange", onStateChange);
            } else if (typeof connection?.removeListener === "function") {
                connection.removeListener("error", onError);
                connection.removeListener("stateChange", onStateChange);
            }
        } catch {
            // Ignore
        }
        this._connHandlers = null;
    }

    async _waitForDaveReady(connection, timeoutMs = 2000) {
        const networking = connection?.state?.networking;
        const dave = networking?.state?.dave;
        if (!dave || Number(dave.protocolVersion || 0) <= 0 || dave.session?.ready) {
            return true;
        }
        return new Promise((resolve) => {
            let done = false;
            const finish = (ready) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                clearInterval(poll);
                if (typeof networking?.off === "function") networking.off("transitioned", onTransitioned);
                else if (typeof networking?.removeListener === "function") networking.removeListener("transitioned", onTransitioned);
                resolve(ready);
            };
            const onTransitioned = () => finish(Boolean(dave.session?.ready));
            if (typeof networking?.on === "function") {
                networking.on("transitioned", onTransitioned);
            }
            const poll = setInterval(() => {
                if (dave.session?.ready || connection?.state?.status === VoiceConnectionStatus.Destroyed) {
                    finish(Boolean(dave.session?.ready));
                }
            }, 25);
            if (typeof poll.unref === "function") poll.unref();
            const timer = setTimeout(() => {
                Logger.debug(`[DirectPlayer] DAVE E2EE transition pending after ${timeoutMs}ms (${this.guildId}); continuing.`);
                finish(Boolean(dave.session?.ready));
            }, timeoutMs);
            if (typeof timer.unref === "function") timer.unref();
        });
    }

    async connect() {
        if (!this.voiceId) {
            throw new Error("voiceId is required to connect to a voice channel.");
        }

        const guild = this.client?.guilds?.cache?.get?.(this.guildId);
        const adapterCreator = guild?.voiceAdapterCreator;
        if (!adapterCreator) {
            throw new Error(`Guild ${this.guildId} voice adapter is unavailable.`);
        }

        const joinFn = this.manager._deps?.joinVoiceChannel || joinVoiceChannel;
        const entersFn = this.manager._deps?.entersState || entersState;
        const voiceTimeoutMs = Number(this.manager.rainlinkOptions?.options?.voiceConnectionTimeout || 15000);

        const connection = joinFn({
            channelId: this.voiceId,
            guildId: this.guildId,
            adapterCreator,
            selfDeaf: this.deaf,
            selfMute: this.mute,
            group: this._voiceGroup,
            daveEncryption: true,
        });

        if (this._connection && this._connection !== connection) {
            this._detachConnectionListeners(this._connection);
        } else {
            this._detachConnectionListeners(connection);
        }

        this._connection = connection;
        this.voice.state = STATE_CONNECTED;

        const onError = (err) => {
            Logger.debug(`[DirectPlayer] VoiceConnection error (${this.guildId}): ${err?.message || err}`);
        };

        const onStateChange = (_oldState, newState) => {
            if (this.state === STATE_DESTROYED || this.sudoDestroy) return;
            if (newState.status === VoiceConnectionStatus.Disconnected) {
                if (newState.reason === 0 /* WebSocketClose */ && newState.closeCode === 4014) {
                    // Could be a Discord channel move OR disconnect; allow 5s for reconnection before destroying
                    Promise.race([
                        entersFn(connection, VoiceConnectionStatus.Signalling, 5000),
                        entersFn(connection, VoiceConnectionStatus.Connecting, 5000),
                    ]).catch(() => {
                        if (!this.sudoDestroy && this.state !== STATE_DESTROYED) {
                            this.destroy().catch(() => {});
                        }
                    });
                } else if (connection.rejoinAttempts < 3) {
                    setTimeout(() => {
                        if (!this.sudoDestroy && this.state !== STATE_DESTROYED && connection.state.status === VoiceConnectionStatus.Disconnected) {
                            try {
                                connection.rejoin();
                            } catch {
                                // Ignore
                            }
                        }
                    }, (connection.rejoinAttempts + 1) * 1000).unref?.();
                } else if (!this.sudoDestroy && this.state !== STATE_DESTROYED) {
                    this.destroy().catch(() => {});
                }
            } else if (newState.status === VoiceConnectionStatus.Destroyed) {
                if (!this.sudoDestroy && this.state !== STATE_DESTROYED) {
                    this.destroy().catch(() => {});
                }
            }
        };

        connection.on("error", onError);
        connection.on("stateChange", onStateChange);
        this._connHandlers = { connection, onError, onStateChange };

        try {
            await entersFn(connection, VoiceConnectionStatus.Ready, voiceTimeoutMs);
        } catch (err) {
            this._destroyVoiceConnection();
            throw new Error(`Voice connection timed out (${err?.message || "Ready state not reached"})`);
        }

        await this._waitForDaveReady(connection, 2000);

        if (typeof connection.subscribe === "function") {
            this._subscription = connection.subscribe(this._audioPlayer);
        }
        this.state = STATE_CONNECTED;
        return this;
    }

    _destroyVoiceConnection() {
        this._detachConnectionListeners();
        if (this._subscription && typeof this._subscription.unsubscribe === "function") {
            try {
                this._subscription.unsubscribe();
            } catch {
                // Ignore
            }
            this._subscription = null;
        }
        if (this._connection) {
            try {
                this._connection.destroy();
            } catch {
                // Ignore
            }
            this._connection = null;
        }
        this.voice.state = STATE_DISCONNECTED;
    }

    async _handleZeroByteStreamFailure(generation, track) {
        if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
            return;
        }
        this._playbackGeneration += 1;
        this._stopActiveAudioResource();
        this._stopUpdateTimer();
        this.playing = false;
        this.paused = true;
        this.track = null;
        this._seekOffsetMs = 0;
        this.manager.emit("playerException", this, {
            track: track || this.queue?.current || null,
            exception: {
                message: "Audio pipeline ended before producing playable audio frames",
                severity: "COMMON",
            },
        });
    }

    _stopActiveAudioResource() {
        if (this._cleanupActiveAudio) {
            try {
                this._cleanupActiveAudio();
            } catch {
                // Ignore
            }
            this._cleanupActiveAudio = null;
        }
        this._audioResource = null;
        try {
            this._audioPlayer.stop(true);
        } catch {
            // Ignore
        }
    }

    _startUpdateTimer() {
        this._stopUpdateTimer();
        this._updateTimer = setInterval(() => {
            if (this.state === STATE_DESTROYED || this.sudoDestroy || !this.playing || this.paused) return;
            this._emitPlayerUpdate();
        }, 5000);
        if (typeof this._updateTimer.unref === "function") {
            this._updateTimer.unref();
        }
    }

    _stopUpdateTimer() {
        if (this._updateTimer) {
            clearInterval(this._updateTimer);
            this._updateTimer = null;
        }
    }

    _emitPlayerUpdate() {
        if (this.state === STATE_DESTROYED || this.sudoDestroy) return;
        const ping = Number(this.client?.ws?.ping || 0);
        this.manager.emit("playerUpdate", this, {
            state: {
                position: this.position,
                time: Date.now(),
                connected: this.state === STATE_CONNECTED,
                ping: Number.isFinite(ping) ? ping : 0,
            },
        });
    }

    _pushPreviousTrack(track) {
        if (!track) return;
        const last = this.queue.previous[this.queue.previous.length - 1];
        if (last && last.identifier && last.identifier === track.identifier && last.title === track.title) {
            return;
        }
        this.queue.previous.push(track);
        if (this.queue.previous.length > MAX_PREVIOUS_TRACKS) {
            this.queue.previous.splice(0, this.queue.previous.length - MAX_PREVIOUS_TRACKS);
        }
    }

    async _handleNaturalTrackEnd(generation) {
        if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
            return;
        }

        const finished = this.queue.current || null;
        this._stopActiveAudioResource();
        this._stopUpdateTimer();
        this.playing = false;
        this.paused = true;
        this.track = null;
        this._seekOffsetMs = 0;

        if (finished && this.loop !== "song") {
            this._pushPreviousTrack(finished);
        }

        if (this.loop !== "song") {
            this.queue.current = null;
        }

        if (finished) {
            this.manager.emit("trackEnd", this, finished);
        }

        if (this.state === STATE_DESTROYED || this.sudoDestroy || generation !== this._playbackGeneration) {
            return;
        }

        if (this.loop === "song" && finished) {
            try {
                await this.play(finished, { replaceCurrent: true });
            } catch (err) {
                Logger.debug(`[DirectPlayer] Loop-song replay failed (${this.guildId}): ${err?.message || err}`);
            }
            return;
        }

        if (this.loop === "queue" && finished) {
            this.queue.push(finished);
        }

        if (this.queue.size > 0) {
            try {
                await this.play();
            } catch (err) {
                Logger.debug(`[DirectPlayer] Next track advance failed (${this.guildId}): ${err?.message || err}`);
            }
            return;
        }

        this.manager.emit("queueEmpty", this, this.queue);
    }

    checkDestroyed() {
        if (this.state === STATE_DESTROYED) {
            throw new Error("Player is destroyed");
        }
    }

    async sendServerUpdate() {
        return this;
    }

    async search(query, options = {}) {
        this.checkDestroyed();
        return this.manager.search(query, options);
    }

    async _openMirrorFallbackStream(track, { seekMs, preferOpusDirect, streamOpener, generation, initialError }) {
        if (!track || track._mirrorFallbackTried || track.source === "http" || track.isStream || track.pluginInfo?.isRadio) {
            return null;
        }
        const rawTitle = String(track.title || "").trim();
        if (!rawTitle || rawTitle === "Direct Audio Stream") {
            return null;
        }
        track._mirrorFallbackTried = true;

        const cleanTitle = rawTitle
            .replace(/\((?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq|4k|explicit)[^)]*\)/gi, " ")
            .replace(/\[(?:official|lyric|lyrics|audio|video|music video|visualizer|hd|hq|4k|explicit)[^\]]*\]/gi, " ")
            .replace(/\s+/g, " ")
            .trim() || rawTitle;

        const cleanAuthor = String(track.author || "")
            .replace(/ - Topic$/i, "")
            .replace(/VEVO$/i, "")
            .replace(/^(?:unknown|unknown artist|direct audio)$/i, "")
            .trim();

        const escapedAuthor = cleanAuthor ? cleanAuthor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const compareTitle =
            escapedAuthor && new RegExp(`^${escapedAuthor}\\s*[-–:]\\s+`, "i").test(cleanTitle)
                ? cleanTitle.replace(new RegExp(`^${escapedAuthor}\\s*[-–:]\\s+`, "i"), "").trim()
                : cleanTitle;

        const titleIncludesAuthor =
            cleanAuthor && cleanTitle.toLowerCase().includes(cleanAuthor.toLowerCase());
        const primaryQuery =
            cleanAuthor && !titleIncludesAuthor ? `${cleanAuthor} - ${cleanTitle}` : cleanTitle;

        const failedId = String(track.identifier || "");
        const failedUri = String(track.realUri || track.uri || "");
        const failedIsYt = track.source === "youtube" || track.source === "youtubeMusic";

        const settled = await Promise.allSettled(
            ["soundcloud", "audius", "youtube"].map((engine) =>
                this.manager.search(primaryQuery, { requester: track.requester, engine, limit: 5 }).catch(() => null),
            ),
        );

        // If full "Artist - Title" returned sparse results on non-YouTube sources, retry with cleaned title alone
        const nonYtFound = settled.slice(0, 2).some(
            (r) => r.status === "fulfilled" && Array.isArray(r.value?.tracks) && r.value.tracks.length > 0,
        );
        if (!nonYtFound && compareTitle !== primaryQuery) {
            const titleOnlySettled = await Promise.allSettled(
                ["soundcloud", "audius"].map((engine) =>
                    this.manager.search(compareTitle, { requester: track.requester, engine, limit: 5 }).catch(() => null),
                ),
            );
            settled.push(...titleOnlySettled);
        }

        const candidates = [];
        const seen = new Set();
        for (const res of settled) {
            if (res.status !== "fulfilled" || !Array.isArray(res.value?.tracks)) continue;
            for (const cand of res.value.tracks) {
                if (!cand) continue;
                const candId = String(cand.identifier || "");
                const candUri = String(cand.realUri || cand.uri || "");
                if ((failedId && candId === failedId) || (failedUri && candUri === failedUri)) continue;
                const key = `${cand.source}:${candId || candUri}`;
                if (seen.has(key)) continue;
                seen.add(key);

                let score = scoreReplacementCandidate(
                    {
                        title: compareTitle,
                        author: cleanAuthor,
                        duration: track.duration,
                        isrc: track.isrc,
                    },
                    cand,
                );
                if (failedIsYt && cand.source !== "youtube" && cand.source !== "youtubeMusic") {
                    score += 18;
                }
                // Keep weak matches too: when every strong candidate fails we still prefer
                // playing *something* over dropping the track with an error.
                if (score >= 0) {
                    candidates.push({ cand, score });
                }
            }
        }

        candidates.sort((a, b) => b.score - a.score);
        const strongCandidates = candidates.filter((item) => item.score >= 10);
        const attempts = strongCandidates.length > 0 ? strongCandidates : candidates.slice(0, 3);
        for (const { cand } of attempts.slice(0, 5)) {
            if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
                return null;
            }
            try {
                const opened = await streamOpener(cand, {
                    startTimeMs: seekMs,
                    preferOpusDirect,
                });
                if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
                    if (opened?.inputStream && !opened.inputStream.destroyed) opened.inputStream.destroy();
                    opened?.cleanupExtras?.();
                    return null;
                }
                track.realUri = cand.realUri || cand.uri || track.realUri;
                if (!track.duration && cand.duration) track.duration = cand.duration;
                track.pluginInfo = {
                    ...(track.pluginInfo || {}),
                    originalSource: track.pluginInfo?.originalSource || track.source,
                    originalUri: track.pluginInfo?.originalUri || track.uri,
                    resolvedVia: cand.source || "mirror",
                    autoFallbackFrom: initialError,
                };
                Logger.debug(`[DirectPlayer] Mirror fallback recovered "${cleanTitle}" via ${cand.source}`);
                return opened;
            } catch {
                // Try next mirror candidate
            }
        }

        return null;
    }

    async _startPlayback(current, generation, { seekMs = 0, emitTrackStart = true, startPaused = false } = {}) {
        let resolved = current;
        if (typeof current.resolver === "function") {
            let resolveErr = null;
            resolved = await current.resolver(this).catch((err) => {
                resolveErr = err;
                return null;
            });

            if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
                return this;
            }

            if (!resolved || !resolved.isPlayable) {
                const msg = resolveErr?.message || "Failed to resolve playable audio stream.";
                this.manager.emit("trackResolveError", this, current, msg);
                this.queue.current = null;
                this.playing = false;
                this.paused = true;
                this.track = null;
                if (this.queue.size > 0) {
                    await this.play();
                } else {
                    this.manager.emit("queueEmpty", this, this.queue);
                }
                return this;
            }
        }

        const streamOpener = this.manager._deps?.openTrackStream || openTrackStream;
        const resourceBuilder = this.manager._deps?.createPlayableAudioResource || createPlayableAudioResource;
        const hasFfmpeg = Boolean(this.manager._deps?.hasFfmpeg ?? resolveFfmpegBinary());

        let opened = null;
        let built = null;
        try {
            try {
                opened = await streamOpener(resolved, {
                    startTimeMs: seekMs,
                    preferOpusDirect: !hasFfmpeg,
                    ...(emitTrackStart ? { streamBudgetMs: 20000 } : {}),
                });
            } catch (primaryErr) {
                if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy || !emitTrackStart) {
                    throw primaryErr;
                }
                const mirrorOpened = await this._openMirrorFallbackStream(resolved, {
                    seekMs,
                    preferOpusDirect: !hasFfmpeg,
                    streamOpener,
                    generation,
                    initialError: primaryErr?.message || String(primaryErr),
                });
                if (!mirrorOpened) {
                    throw primaryErr;
                }
                opened = mirrorOpened;
            }

            if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
                if (opened?.inputStream && !opened.inputStream.destroyed) opened.inputStream.destroy();
                opened?.cleanupExtras?.();
                return this;
            }

            built = await resourceBuilder({
                inputStream: opened.inputStream,
                directUrl: opened.directUrl,
                seekMs,
                alreadySeekedInSource: opened.alreadySeekedInSource,
                filterState: this.filter.getState(),
                volume: this.volume,
                metadata: {
                    track: resolved,
                    _generation: generation,
                },
                cleanupExtras: opened.cleanupExtras,
            });
        } catch (err) {
            if (opened?.inputStream && !opened.inputStream.destroyed) {
                try {
                    opened.inputStream.destroy();
                } catch {
                    // Ignore
                }
            }
            opened?.cleanupExtras?.();
            built?.cleanup?.();

            if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
                return this;
            }

            const errMsg = err?.message || "Failed to start audio stream";
            this.playing = false;
            this.paused = true;
            this.track = null;
            this._seekOffsetMs = 0;

            if (emitTrackStart) {
                this.manager.emit("trackResolveError", this, resolved, errMsg);
                this.queue.current = null;
                if (this.queue.size > 0) {
                    await this.play();
                } else {
                    this.manager.emit("queueEmpty", this, this.queue);
                }
                return this;
            }

            this.manager.emit("playerException", this, {
                track: resolved,
                exception: {
                    message: errMsg,
                    severity: "COMMON",
                },
            });
            throw err;
        }

        if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
            built.cleanup();
            return this;
        }

        if (this._connection && this.voiceId) {
            const connStatus = this._connection.state?.status;
            if (connStatus === VoiceConnectionStatus.Destroyed || connStatus === VoiceConnectionStatus.Disconnected) {
                try {
                    await this.connect();
                } catch (connErr) {
                    Logger.debug(`[DirectPlayer] Voice reconnect before playback skipped (${this.guildId}): ${connErr?.message || connErr}`);
                }
            }
            if (!startPaused && this._connection) {
                await this._waitForDaveReady(this._connection, 1500);
            }
        }

        if (generation !== this._playbackGeneration || this.state === STATE_DESTROYED || this.sudoDestroy) {
            built.cleanup();
            return this;
        }

        this._cleanupActiveAudio = built.cleanup;
        this._audioResource = built.resource;
        this._seekOffsetMs = Math.max(0, Number(seekMs || 0));
        this.track = resolved.encoded;
        this.playing = !startPaused;
        this.paused = startPaused;

        if (this._connection && typeof this._connection.subscribe === "function") {
            const subPlayer = this._connection.state?.subscription?.player;
            if (!this._subscription || (subPlayer && subPlayer !== this._audioPlayer)) {
                this._subscription = this._connection.subscribe(this._audioPlayer);
            }
        }

        this._audioPlayer.play(built.resource);
        if (startPaused) {
            this._audioPlayer.pause(true);
        }

        this._startUpdateTimer();
        if (emitTrackStart) {
            this.manager.emit("trackStart", this, resolved);
        } else {
            this._emitPlayerUpdate();
        }
        return this;
    }

    async _reapplyAudioPipeline() {
        if (this.state === STATE_DESTROYED || this.sudoDestroy) return;
        const current = this.queue?.current;
        if (!current || (!this.playing && !this.paused)) return;

        const resumePos = this.position;
        const wasPaused = Boolean(this.paused);
        const gen = ++this._playbackGeneration;
        this._stopActiveAudioResource();

        await this._startPlayback(current, gen, {
            seekMs: resumePos,
            emitTrackStart: false,
            startPaused: wasPaused,
        }).catch((err) => {
            Logger.debug(`[DirectPlayer] Reapply filter pipeline failed (${this.guildId}): ${err?.message || err}`);
        });
    }

    async play(track, options = {}) {
        this.checkDestroyed();
        this._manualStopAt = 0;

        if (!track && !this.queue.totalSize) {
            throw new Error("No track is available to play");
        }

        const replaceCurrent = Boolean(options?.replaceCurrent);
        if (track) {
            if (!replaceCurrent && this.queue.current) {
                this.queue.unshift(this.queue.current);
            }
            this.queue.current = track;
        } else if (!this.queue.current) {
            this.queue.current = this.queue.shift() || null;
        }

        const current = this.queue.current;
        if (!current) {
            throw new Error("No track is available to play");
        }

        const gen = ++this._playbackGeneration;
        this._stopActiveAudioResource();

        const seekMs = Math.max(0, Number(options?.position || 0));
        const startPaused = Boolean(options?.paused);
        return this._startPlayback(current, gen, {
            seekMs,
            emitTrackStart: true,
            startPaused,
        });
    }

    setLoop(mode) {
        this.checkDestroyed();
        if (mode === "none" || mode === "song" || mode === "queue") {
            this.loop = mode;
        }
        return this;
    }

    async pause() {
        this.checkDestroyed();
        if (this.paused) return this;
        this._audioPlayer.pause(true);
        this.paused = true;
        this.playing = false;
        this.manager.emit("playerPause", this, this.queue.current);
        return this;
    }

    async resume() {
        this.checkDestroyed();
        if (!this.paused) return this;
        if (this._connection && typeof this._connection.subscribe === "function") {
            const subPlayer = this._connection.state?.subscription?.player;
            if (!this._subscription || (subPlayer && subPlayer !== this._audioPlayer)) {
                this._subscription = this._connection.subscribe(this._audioPlayer);
            }
        }
        this._audioPlayer.unpause();
        this.paused = false;
        this.playing = true;
        this.manager.emit("playerResume", this, this.queue.current);
        return this;
    }

    async setPause(mode) {
        return mode ? this.pause() : this.resume();
    }

    async previous() {
        this.checkDestroyed();
        const prevList = this.queue.previous;
        if (!prevList.length) return this;
        const target = prevList.pop();
        await this.play(target);
        return this;
    }

    getPrevious() {
        this.checkDestroyed();
        return this.queue.previous;
    }

    async skip() {
        this.checkDestroyed();
        const gen = ++this._playbackGeneration;
        const skippedTrack = this.queue.current || null;

        this._stopActiveAudioResource();
        this._stopUpdateTimer();
        this.playing = false;
        this.paused = true;
        this.track = null;
        this._seekOffsetMs = 0;
        this.queue.current = null;

        if (skippedTrack) {
            this._pushPreviousTrack(skippedTrack);
            this.manager.emit("trackEnd", this, skippedTrack);
        }

        if (this.state === STATE_DESTROYED || this.sudoDestroy || gen !== this._playbackGeneration) {
            return this;
        }

        if (this.loop === "queue" && skippedTrack) {
            this.queue.push(skippedTrack);
        }

        if (this.queue.size > 0) {
            await this.play();
        } else {
            this.manager.emit("queueEmpty", this, this.queue);
        }
        return this;
    }

    async seek(positionMs) {
        this.checkDestroyed();
        const current = this.queue.current;
        if (!current) throw new Error("Player has no current track in its queue");
        if (!current.isSeekable || current.isStream) throw new Error("The current track isn't seekable");

        let pos = Number(positionMs);
        if (!Number.isFinite(pos)) throw new Error("position must be a number");
        const dur = Number(current.duration || 0);
        if (dur > 0) {
            pos = Math.max(0, Math.min(pos, dur));
        } else {
            pos = Math.max(0, pos);
        }

        const wasPaused = Boolean(this.paused);
        const gen = ++this._playbackGeneration;
        this._stopActiveAudioResource();

        await this._startPlayback(current, gen, {
            seekMs: pos,
            emitTrackStart: false,
            startPaused: wasPaused,
        });
        return this;
    }

    async setVolume(volume) {
        this.checkDestroyed();
        const vol = Number(volume);
        if (!Number.isFinite(vol)) throw new Error("volume must be a number");
        this.volume = vol;
        if (this._audioResource?.volume) {
            this._audioResource.volume.setVolume(clampVolumeRatio(vol));
        }
        return this;
    }

    setMute(enable) {
        this.checkDestroyed();
        this.mute = Boolean(enable);
        this.voice.mute = this.mute;
        if (
            this._connection &&
            this.voiceId &&
            this._connection.state?.status !== VoiceConnectionStatus.Destroyed &&
            typeof this._connection.rejoin === "function"
        ) {
            try {
                this._connection.rejoin({
                    channelId: this.voiceId,
                    selfDeaf: this.deaf,
                    selfMute: this.mute,
                });
            } catch {
                // Ignore
            }
        }
        return this;
    }

    setDeaf(enable) {
        this.checkDestroyed();
        this.deaf = Boolean(enable);
        this.voice.deaf = this.deaf;
        if (
            this._connection &&
            this.voiceId &&
            this._connection.state?.status !== VoiceConnectionStatus.Destroyed &&
            typeof this._connection.rejoin === "function"
        ) {
            try {
                this._connection.rejoin({
                    channelId: this.voiceId,
                    selfDeaf: this.deaf,
                    selfMute: this.mute,
                });
            } catch {
                // Ignore
            }
        }
        return this;
    }

    setTextChannel(textId) {
        this.checkDestroyed();
        this.textId = textId ? String(textId) : null;
        return this;
    }

    async setVoiceChannel(voiceId) {
        this.checkDestroyed();
        this.voiceId = voiceId ? String(voiceId) : null;
        this.voice.voiceId = this.voiceId;
        await this.connect();
        return this;
    }

    clear(emitEmpty = false) {
        this.loop = "none";
        this.queue.clear(true);
        this.queue.current = null;
        this.queue.previous.length = 0;
        this.volume = Number(this.manager.rainlinkOptions?.options?.defaultVolume || 100);
        this.paused = true;
        this.playing = false;
        this.track = null;
        this.data.clear();
        this._seekOffsetMs = 0;
        if (emitEmpty) {
            this.manager.emit("queueEmpty", this, this.queue);
        }
    }

    async stop(destroy = false) {
        this.checkDestroyed();
        if (destroy) {
            return this.destroy();
        }
        const stoppedTrack = this.queue.current || null;
        ++this._playbackGeneration;
        this._stopActiveAudioResource();
        this._stopUpdateTimer();
        this.clear(false);
        this.manager.emit("trackEnd", this, stoppedTrack);
        return this;
    }

    disconnect() {
        this.checkDestroyed();
        this.voiceId = null;
        this.deaf = false;
        this.mute = false;
        this._destroyVoiceConnection();
        this.state = STATE_DISCONNECTED;
        return this;
    }

    async destroy() {
        if (this.state === STATE_DESTROYED || this.sudoDestroy) {
            return this;
        }
        this.sudoDestroy = true;
        ++this._playbackGeneration;
        this._stopUpdateTimer();
        this._stopActiveAudioResource();
        this.clear(false);
        this._destroyVoiceConnection();
        this.manager.players.delete(this.guildId);
        this.manager.voices.delete(this.guildId);
        this.state = STATE_DESTROYED;
        this.voiceId = "";
        this.manager.emit("playerDestroy", this);
        this.sudoDestroy = false;
        return this;
    }
}

class DirectPlayerManager extends Map {
    all() {
        return Array.from(this.values());
    }
}

class DirectNodeManager extends Map {
    all() {
        return Array.from(this.values());
    }
}

class DirectRainlinkManager extends EventEmitter {
    constructor(client, config = {}, deps = {}) {
        super();
        this.client = client;
        this._deps = deps;
        this._voiceGroup = String(client?.user?.id || client?._voiceGroupId || (client._voiceGroupId = crypto.randomUUID()));

        const defaultOpts = config.options || {};
        this.rainlinkOptions = {
            options: {
                defaultVolume: defaultOpts.defaultVolume || client?.config?.defaultVolume || 100,
                defaultSearchEngine: defaultOpts.defaultSearchEngine || "mixed",
                searchFallback: defaultOpts.searchFallback || { enable: true, engine: "youtube" },
                retryCount: 1,
                retryTimeout: 5000,
                voiceConnectionTimeout: Number(process.env.VOICE_CONNECTION_TIMEOUT || 15000),
                userAgent: "LagukanMusicBot/3.2",
                ...defaultOpts,
            },
        };

        this.players = new DirectPlayerManager();
        this.nodes = new DirectNodeManager();
        this.voices = new Map();

        const sourceManagers = ["youtube", "youtubemusic", "soundcloud", "spotify", "deezer", "audius", "bandcamp", "http"];
        const filterCaps = ["equalizer", "timescale", "rotation", "karaoke", "lowpass", "tremolo", "vibrato"];

        this.directNode = {
            manager: this,
            state: STATE_CONNECTED,
            online: true,
            isDirect: true,
            sudoDisconnect: false,
            retryCounter: 0,
            options: {
                name: "DirectVoice (No Lavalink)",
                host: "local",
                port: 0,
                driver: "direct/@discordjs/voice+dave",
            },
            driver: {
                id: "direct/voice",
                sessionId: "direct-local",
                requester: async (req) => {
                    if (req?.path === "/info") {
                        return {
                            version: { semver: "4.2.2-direct" },
                            jvm: `Node.js ${process.version}`,
                            lavaplayer: "DirectAudioPipeline (@discordjs/voice + @snazzah/davey)",
                            sourceManagers,
                            filters: filterCaps,
                            plugins: [],
                        };
                    }
                    return undefined;
                },
            },
            rest: {
                sessionId: "direct-local",
                updatePlayer: async () => {},
                destroyPlayer: async () => {},
            },
            stats: {
                players: 0,
                playingPlayers: 0,
                cpu: { cores: 1, lavalinkLoad: 0, systemLoad: 0 },
                memory: { used: 0, allocated: 0 },
            },
            reconnect: () => {},
            disconnect: () => {
                void this.destroyAll();
            },
        };

        this.nodes.set("DirectVoice", this.directNode);

        this.library = {
            sendPacket: (shardId, payload, important) => {
                const shards = this.client?.ws?.shards;
                if (!shards) return undefined;
                const guildId = payload?.d?.guild_id;
                const guildShardId = guildId ? this.client?.guilds?.cache?.get?.(String(guildId))?.shardId : undefined;
                const shard = shards.get?.(shardId) || shards.get?.(guildShardId) || shards.first?.();
                return shard?.send?.(payload, important);
            },
        };

        // Refresh virtual stats periodically
        this._statsTimer = setInterval(() => {
            let playingCount = 0;
            for (const p of this.players.values()) {
                if (p.playing && !p.paused) playingCount += 1;
            }
            this.directNode.stats.players = this.players.size;
            this.directNode.stats.playingPlayers = playingCount;
        }, 10000);
        if (typeof this._statsTimer.unref === "function") {
            this._statsTimer.unref();
        }

        // Emit nodeConnect once the Discord client is ready so nodeConnect.js runs Auto 24/7 cleanly
        if (typeof client?.once === "function") {
            client.once("clientReady", () => {
                this._voiceGroup = String(client?.user?.id || this._voiceGroup);
                this.emit("nodeConnect", this.directNode);
            });
        }
    }

    async create(options = {}) {
        const guildId = String(options.guildId || "");
        if (!guildId) {
            throw new Error("guildId is required to create a voice player.");
        }

        const existing = this.players.get(guildId);
        if (existing && existing.state !== STATE_DESTROYED && !existing.sudoDestroy) {
            if (options.textId) existing.textId = String(options.textId);
            if (options.voiceId && existing.voiceId !== String(options.voiceId)) {
                await existing.setVoiceChannel(options.voiceId);
            }
            return existing;
        }

        const player = new DirectPlayer(this, options, this.directNode);
        this.players.set(guildId, player);
        this.voices.set(guildId, player.voice);

        try {
            await player.connect();
        } catch (err) {
            this.players.delete(guildId);
            this.voices.delete(guildId);
            player.state = STATE_DESTROYED;
            throw err;
        }

        this.emit("playerCreate", player);
        return player;
    }

    async search(query, options = {}) {
        const raw = String(query || "").trim();
        if (!raw) {
            return { playlistName: undefined, tracks: [], type: "SEARCH" };
        }

        const cleaned = raw.replace(/^directSearch=/i, "").trim();
        if (/^https?:\/\/\S+$/i.test(cleaned)) {
            const urlResolver = this._deps?.resolveUrl || resolveUrl;
            return urlResolver(cleaned, options);
        }

        if (typeof this._deps?.searchTracks === "function") {
            return this._deps.searchTracks(raw, options);
        }

        let engine = String(options.engine || "").trim();
        let finalQuery = cleaned;
        if (/^mixed:/i.test(finalQuery)) {
            engine = "mixed";
            finalQuery = finalQuery.slice("mixed:".length).trim();
        } else if (/^spsearch:/i.test(finalQuery)) {
            engine = "spotify";
            finalQuery = finalQuery.slice("spsearch:".length).trim();
        } else if (/^dzsearch:/i.test(finalQuery)) {
            engine = "deezer";
            finalQuery = finalQuery.slice("dzsearch:".length).trim();
        } else if (/^scsearch:/i.test(finalQuery)) {
            engine = "soundcloud";
            finalQuery = finalQuery.slice("scsearch:".length).trim();
        } else if (/^ausearch:/i.test(finalQuery)) {
            engine = "audius";
            finalQuery = finalQuery.slice("ausearch:".length).trim();
        } else if (/^bcsearch:/i.test(finalQuery)) {
            engine = "bandcamp";
            finalQuery = finalQuery.slice("bcsearch:".length).trim();
        } else if (/^ytmsearch:/i.test(finalQuery)) {
            engine = "youtubeMusic";
            finalQuery = finalQuery.slice("ytmsearch:".length).trim();
        } else if (/^ytsearch:/i.test(finalQuery)) {
            engine = "youtube";
            finalQuery = finalQuery.slice("ytsearch:".length).trim();
        }

        const effectiveEngine = engine || this.rainlinkOptions?.options?.defaultSearchEngine || "mixed";
        if (effectiveEngine === "mixed") {
            return searchMixedTracks(finalQuery, options);
        }
        if (effectiveEngine === "deezer") {
            return searchDeezerTracks(finalQuery, options);
        }
        if (effectiveEngine === "spotify") {
            return searchSpotifyApiTracks(finalQuery, options);
        }
        if (effectiveEngine === "soundcloud") {
            return searchSoundCloudTracks(finalQuery, options);
        }
        if (effectiveEngine === "audius") {
            return searchAudiusTracks(finalQuery, options);
        }
        if (effectiveEngine === "bandcamp") {
            return searchBandcampTracks(finalQuery, options);
        }

        return searchTracks(finalQuery, { ...options, engine: effectiveEngine });
    }

    async destroyAll() {
        clearInterval(this._statsTimer);
        const list = this.players.all();
        for (const player of list) {
            await player.destroy().catch(() => {});
        }
    }
}

module.exports = {
    DirectRainlinkManager,
    DirectPlayer,
    DirectQueue,
    DirectFilterManager,
    STATE_CONNECTED,
    STATE_DISCONNECTED,
    STATE_DESTROYED,
};

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
