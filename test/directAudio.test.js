const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const { PassThrough, Readable } = require("node:stream");
const test = require("node:test");

// Keep the Direct-audio suite hermetic: never probe, download, or run a real yt-dlp binary.
process.env.YTDLP_DISABLED = "true";
process.env.YTDLP_AUTO_INSTALL = "false";

const { AudioPlayerStatus, VoiceConnectionStatus, generateDependencyReport } = require("@discordjs/voice");
const { Rainlink, RainlinkTrack } = require("rainlink");

const {
    FILTER_PRESETS,
    buildFfmpegFilterArgs,
    clampVolumeRatio,
    createPlayableAudioResource,
    resolveFfmpegBinary,
    waitForReadableFirstBytes,
} = require("../src/functions/directAudio/audioPipeline.js");
const {
    createDirectTrack,
    encodeDirectToken,
    ensureYoutubeJsEvaluator,
    isYoutubeBotFlagged,
    markYoutubeBotFlagged,
    parseYoutubeUrl,
    _resetYoutubeHealthForTest,
} = require("../src/functions/directAudio/youtubeEngine.js");
const {
    discoverSoundCloudClientId,
    openSoundCloudStream,
    resolveSoundCloudUrl,
    searchSoundCloudTracks,
    _resetClientIdCacheForTest,
    _setFetchImplForTest: setScFetchForTest,
} = require("../src/functions/directAudio/soundcloudEngine.js");
const {
    interleaveMixedTracks,
    searchMixedTracks,
    _setFetchImplForTest: setMultiFetchForTest,
} = require("../src/functions/directAudio/multiSourceEngine.js");
const {
    searchAudiusTracks,
    openAudiusStream,
    resolveBandcampUrl,
    openBandcampStream,
    _setFetchImplForTest: setOpenProvidersFetchForTest,
    _resetHostCacheForTest: resetOpenProvidersCacheForTest,
} = require("../src/functions/directAudio/openMusicProviders.js");
const {
    openExternalAudioConverterStream,
    _setFetchImplForTest: setConverterFetchForTest,
    _resetConverterCacheForTest: resetConverterCacheForTest,
} = require("../src/functions/directAudio/externalConverter.js");
const {
    DirectRainlinkManager,
    STATE_CONNECTED,
    STATE_DESTROYED,
} = require("../src/functions/directAudio/directManager.js");
const { Platform } = require("youtubei.js");
const trackResolveErrorHandler = require("../src/events/rainlink/player/trackResolveError.js");
const { fetchNodeCapabilities, getAnyConnectedNode, nodeSupportsFilter, nodeSupportsSource } = require("../src/functions/nodeHealthManager.js");
const { findAutoplayRecommendation, getOrCreateGuildPlayer, startPlayerIfIdle } = require("../src/functions/musicPermissions.js");
const { createMetadataBackedTrack, smartSearch, validateDirectAudioUrl } = require("../src/functions/musicSourceResolver.js");

function createFakeVoiceDeps() {
    const connections = [];
    const audioPlayers = [];

    class FakeAudioPlayer extends EventEmitter {
        constructor() {
            super();
            this.state = { status: AudioPlayerStatus.Idle, resource: null };
            this.playCalls = 0;
            this.pauseCalls = 0;
            this.unpauseCalls = 0;
            this.stopCalls = 0;
            audioPlayers.push(this);
        }

        play(resource) {
            this.playCalls += 1;
            const prev = this.state;
            this.state = { status: AudioPlayerStatus.Playing, resource };
            this.emit("stateChange", prev, this.state);
        }

        pause() {
            this.pauseCalls += 1;
            const prev = this.state;
            this.state = { ...prev, status: AudioPlayerStatus.Paused };
            this.emit("stateChange", prev, this.state);
            return true;
        }

        unpause() {
            this.unpauseCalls += 1;
            const prev = this.state;
            this.state = { ...prev, status: AudioPlayerStatus.Playing };
            this.emit("stateChange", prev, this.state);
            return true;
        }

        stop() {
            this.stopCalls += 1;
            const prev = this.state;
            this.state = { status: AudioPlayerStatus.Idle, resource: null };
            this.emit("stateChange", prev, this.state);
            return true;
        }

        simulateNaturalEnd() {
            const prev = this.state;
            this.state = { status: AudioPlayerStatus.Idle, resource: null };
            this.emit("stateChange", prev, this.state);
        }

        simulateStreamError(err) {
            this.emit("error", err);
        }
    }

    class FakeVoiceConnection extends EventEmitter {
        constructor(opts) {
            super();
            this.opts = opts;
            this.state = { status: VoiceConnectionStatus.Ready };
            this.rejoinAttempts = 0;
            this.destroyed = false;
            this.subscribed = null;
            connections.push(this);
        }

        subscribe(ap) {
            this.subscribed = ap;
            return { unsubscribe: () => {} };
        }

        destroy() {
            this.destroyed = true;
            this.state = { status: VoiceConnectionStatus.Destroyed };
        }
    }

    return {
        connections,
        audioPlayers,
        deps: {
            hasFfmpeg: true,
            hasYtDlp: true,
            createAudioPlayer: () => new FakeAudioPlayer(),
            joinVoiceChannel: (opts) => new FakeVoiceConnection(opts),
            entersState: async (target, status) => {
                target.state = { status };
                return target;
            },
            openTrackStream: async (track, opts = {}) => ({
                inputStream: Readable.from([Buffer.from("fake-audio-bytes")]),
                directUrl: track.uri,
                sourceType: "test-mock",
                alreadySeekedInSource: Boolean(opts.startTimeMs && track._supportSourceSeek),
                cleanupExtras: () => {},
            }),
            createPlayableAudioResource: async ({ volume, metadata }) => {
                let currentRatio = clampVolumeRatio(volume);
                const fakeResource = {
                    playbackDuration: 4000,
                    metadata,
                    volume: {
                        get ratio() {
                            return currentRatio;
                        },
                        setVolume: (v) => {
                            currentRatio = v;
                        },
                    },
                };
                return {
                    resource: fakeResource,
                    cleanup: () => {
                        fakeResource.cleanedUp = true;
                    },
                };
            },
        },
    };
}

function createFakeClient({ lavalinkEnabled = false, deps = {}, searchTracksImpl } = {}) {
    const client = new EventEmitter();
    client.user = { id: "999000111222333444", username: "666 MUSIC" };
    client.ws = { ping: 24, shards: new Map([[0, { send: () => {} }]]) };
    client.guilds = {
        cache: new Map([
            [
                "guild-1",
                {
                    id: "guild-1",
                    name: "Test Guild",
                    shardId: 0,
                    voiceAdapterCreator: () => ({ sendPayload: () => true, destroy: () => {} }),
                    members: { me: { voice: { channelId: "voice-1" } } },
                },
            ],
        ]),
    };
    client.config = {
        lavalinkEnabled,
        audioEngine: lavalinkEnabled ? "lavalink" : "direct",
        defaultVolume: 100,
        rainlinkOptions: {
            defaultVolume: 100,
            defaultSearchEngine: "youtubeMusic",
            voiceConnectionTimeout: 5000,
        },
    };
    client.rainlink = new DirectRainlinkManager(client, { options: client.config.rainlinkOptions }, { ...deps, searchTracks: searchTracksImpl });
    return client;
}

test("voice runtime dependencies include @discordjs/voice, @snazzah/davey E2EE, opus, and AES-GCM encryption", () => {
    const report = generateDependencyReport();
    assert.match(report, /@discordjs\/voice:/);
    assert.match(report, /@snazzah\/davey:/);
    assert.match(report, /opusscript:/);
    assert.match(report, /aes-256-gcm:\s+yes/);
});

test("config defaults to Direct non-Lavalink mode and toggles to Lavalink mode when requested", () => {
    const configPath = require.resolve("../src/settings/config.js");
    const savedLavalinkEnabled = process.env.LAVALINK_ENABLED;
    const savedAudioEngine = process.env.AUDIO_ENGINE;
    const savedHost = process.env.LAVALINK_HOST;
    const savedSearchEngine = process.env.DEFAULT_SEARCH_ENGINE;

    const loadFreshConfig = () => {
        delete require.cache[configPath];
        return require(configPath);
    };

    try {
        delete process.env.LAVALINK_ENABLED;
        delete process.env.AUDIO_ENGINE;
        delete process.env.DEFAULT_SEARCH_ENGINE;
        process.env.LAVALINK_HOST = "localhost";
        const defCfg = loadFreshConfig();
        assert.equal(defCfg.lavalinkEnabled, false);
        assert.equal(defCfg.audioEngine, "direct");
        assert.equal(defCfg.rainlinkOptions.defaultSearchEngine, "mixed");

        process.env.LAVALINK_ENABLED = "true";
        delete process.env.AUDIO_ENGINE;
        const lavaCfg = loadFreshConfig();
        assert.equal(lavaCfg.lavalinkEnabled, true);
        assert.equal(lavaCfg.audioEngine, "lavalink");
        assert.equal(lavaCfg.rainlinkOptions.defaultSearchEngine, "youtubeMusic");

        process.env.LAVALINK_ENABLED = "false";
        process.env.AUDIO_ENGINE = "lavalink";
        const engineLavaCfg = loadFreshConfig();
        assert.equal(engineLavaCfg.lavalinkEnabled, true);

        process.env.LAVALINK_ENABLED = "true";
        process.env.AUDIO_ENGINE = "direct";
        const overrideDirectCfg = loadFreshConfig();
        assert.equal(overrideDirectCfg.lavalinkEnabled, false);
        assert.equal(overrideDirectCfg.audioEngine, "direct");
        assert.equal(overrideDirectCfg.rainlinkOptions.defaultSearchEngine, "mixed");
    } finally {
        if (savedLavalinkEnabled === undefined) delete process.env.LAVALINK_ENABLED;
        else process.env.LAVALINK_ENABLED = savedLavalinkEnabled;
        if (savedAudioEngine === undefined) delete process.env.AUDIO_ENGINE;
        else process.env.AUDIO_ENGINE = savedAudioEngine;
        if (savedHost === undefined) delete process.env.LAVALINK_HOST;
        else process.env.LAVALINK_HOST = savedHost;
        if (savedSearchEngine === undefined) delete process.env.DEFAULT_SEARCH_ENGINE;
        else process.env.DEFAULT_SEARCH_ENGINE = savedSearchEngine;
        delete require.cache[configPath];
    }
});

test("audioPipeline builds FFmpeg filtergraphs for all filter.js presets and 15-band equalizer", () => {
    const filterCmd = require("../src/commands/interaction/music/filter.js");
    const modeChoices = filterCmd.options
        .find((o) => o.name === "mode")
        .choices.map((c) => c.value)
        .filter((v) => v !== "clear" && v !== "equalizer");

    for (const mode of modeChoices) {
        assert.ok(FILTER_PRESETS[mode], `Missing FFmpeg filtergraph for filter.js preset "${mode}"`);
        const args = buildFfmpegFilterArgs({ preset: mode, equalizer: null });
        assert.ok(typeof args === "string" && args.length > 0);
    }

    assert.equal(buildFfmpegFilterArgs({ preset: "clear", equalizer: null }), null);

    const eqArgs = buildFfmpegFilterArgs({
        preset: null,
        equalizer: [
            { band: 0, gain: 0.35 },
            { band: 1, gain: 0 },
            { band: 5, gain: -0.2 },
        ],
    });
    assert.match(eqArgs, /equalizer=f=25/);
    assert.match(eqArgs, /equalizer=f=250/);
    assert.doesNotMatch(eqArgs, /equalizer=f=40:/);

    assert.equal(clampVolumeRatio(100), 1);
    assert.equal(clampVolumeRatio(50), 0.5);
    assert.equal(clampVolumeRatio(0), 0);
});

test("waitForReadableFirstBytes buffers first bytes and rejects cleanly on empty streams", async () => {
    const okStream = new PassThrough();
    setTimeout(() => okStream.end(Buffer.from("hello-audio")), 10);
    const outPass = await waitForReadableFirstBytes(okStream, 1000);
    const chunks = [];
    for await (const chunk of outPass) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "hello-audio");

    const emptyStream = new PassThrough();
    setTimeout(() => emptyStream.end(), 10);
    await assert.rejects(() => waitForReadableFirstBytes(emptyStream, 1000), /ended before delivering audio data/);
});

test("youtubeEngine track encoding, URL parsing, and SSRF validation work reliably", async () => {
    const encoded = encodeDirectToken({
        v: 1,
        id: "dQw4w9WgXcQ",
        uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        source: "youtube",
    });
    assert.ok(encoded.startsWith("direct:"));
    const decoded = JSON.parse(Buffer.from(encoded.slice("direct:".length), "base64url").toString("utf8"));
    assert.equal(decoded.id, "dQw4w9WgXcQ");

    const track = createDirectTrack(
        {
            identifier: "dQw4w9WgXcQ",
            title: "Test Track",
            author: "Test Artist",
            uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            duration: 213000,
            sourceName: "youtube",
        },
        { id: "user-1" },
    );
    assert.ok(track instanceof RainlinkTrack);
    assert.equal(track.isPlayable, true);
    assert.equal(track.isSeekable, true);
    assert.equal(track.source, "youtube");
    assert.ok(track.encoded.startsWith("direct:"));

    assert.equal(parseYoutubeUrl("https://youtu.be/dQw4w9WgXcQ?t=42")?.videoId, "dQw4w9WgXcQ");
    assert.equal(parseYoutubeUrl("https://youtube.com/shorts/abcdefghijk")?.videoId, "abcdefghijk");
    assert.equal(parseYoutubeUrl("https://www.youtube.com/playlist?list=PL1234567890")?.listId, "PL1234567890");
    const mixParsed = parseYoutubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ");
    assert.equal(mixParsed?.listId, "RDdQw4w9WgXcQ");
    assert.equal(mixParsed?.isMixList, true);

    assert.equal((await validateDirectAudioUrl("http://127.0.0.1/stream.mp3")).valid, false);
    assert.equal((await validateDirectAudioUrl("http://169.254.169.254/latest/meta-data")).valid, false);
    assert.equal((await validateDirectAudioUrl("http://192.168.1.1/audio.ogg")).valid, false);
});

test("DirectRainlinkManager exposes connected DirectNode with DAVE E2EE & filter capabilities", async () => {
    const { deps } = createFakeVoiceDeps();
    const client = createFakeClient({ deps });

    let connectNode = null;
    client.rainlink.on("nodeConnect", (n) => {
        connectNode = n;
    });
    client.emit("clientReady");

    assert.ok(connectNode);
    assert.equal(connectNode.isDirect, true);
    assert.equal(connectNode.state, STATE_CONNECTED);
    assert.equal(getAnyConnectedNode(client), client.rainlink.directNode);

    const caps = await fetchNodeCapabilities(client.rainlink.directNode, true);
    assert.equal(caps.daveCapable, true);
    assert.equal(nodeSupportsSource(client.rainlink.directNode, "youtube"), true);
    assert.equal(nodeSupportsSource(client.rainlink.directNode, "youtubeMusic"), true);
    assert.equal(nodeSupportsFilter(client.rainlink.directNode, "timescale"), true);
    assert.equal(nodeSupportsFilter(client.rainlink.directNode, "equalizer"), true);
});

test("smartSearch resolves queries and metadata-backed Spotify tracks in Direct mode without Lavalink", async () => {
    const { deps } = createFakeVoiceDeps();
    const client = createFakeClient({
        deps,
        searchTracksImpl: async (_query, opts) => ({
            playlistName: undefined,
            type: "SEARCH",
            tracks: [
                createDirectTrack(
                    {
                        identifier: "vid-001",
                        title: "Laskar Pelangi",
                        author: "Nidji",
                        duration: 240000,
                        uri: "https://www.youtube.com/watch?v=vid-001",
                        sourceName: opts?.engine === "youtube" ? "youtube" : "youtubeMusic",
                    },
                    opts?.requester,
                ),
            ],
        }),
    });

    const res = await smartSearch(client, "Nidji Laskar Pelangi", { requester: { id: "u-1" } });
    assert.equal(res.tracks.length, 1);
    assert.equal(res.tracks[0].title, "Laskar Pelangi");

    const metaTrack = createMetadataBackedTrack(
        {
            identifier: "sp-1",
            title: "Laskar Pelangi",
            author: "Nidji",
            duration: 240000,
            uri: "https://open.spotify.com/track/sp-1",
            originalSource: "spotify",
        },
        { id: "u-1" },
        "direct/voice",
    );

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });

    const resolved = await metaTrack.resolver(player);
    assert.equal(resolved.isPlayable, true);
    assert.equal(resolved.encoded.startsWith("direct:"), true);
    await player.destroy();
});

test("DirectPlayer handles start, pause/resume, live volume, seek, filters, loops, skip, previous, stop, and destroy", async () => {
    const { connections, audioPlayers, deps } = createFakeVoiceDeps();
    const client = createFakeClient({ deps });

    const events = [];
    for (const evt of ["playerCreate", "trackStart", "trackEnd", "playerPause", "playerResume", "queueEmpty", "playerDestroy"]) {
        client.rainlink.on(evt, () => events.push(evt));
    }

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });
    assert.equal(connections.length, 1);
    assert.equal(connections[0].opts.daveEncryption, true);

    const track1 = createDirectTrack({
        identifier: "t1",
        title: "Song One",
        author: "Artist One",
        uri: "https://www.youtube.com/watch?v=t1",
        duration: 180000,
    });
    const track2 = createDirectTrack({
        identifier: "t2",
        title: "Song Two",
        author: "Artist Two",
        uri: "https://www.youtube.com/watch?v=t2",
        duration: 200000,
    });
    const track3 = createDirectTrack({
        identifier: "t3",
        title: "Song Three",
        author: "Artist Three",
        uri: "https://www.youtube.com/watch?v=t3",
        duration: 210000,
    });

    player.queue.add([track1, track2, track3]);
    assert.equal(player.queue.size, 3);

    const startOutcome = await startPlayerIfIdle(client, player, {
        guild: client.guilds.cache.get("guild-1"),
        userId: "u-1",
        command: "play",
        waitForTrackStart: true,
    });
    assert.equal(startOutcome.ok, true);
    assert.equal(startOutcome.track.identifier, "t1");
    assert.equal(player.playing, true);
    assert.equal(player.paused, false);
    assert.equal(player.queue.current.identifier, "t1");
    assert.equal(player.queue.size, 2);

    // Live volume update
    await player.setVolume(45);
    assert.equal(player.volume, 45);
    assert.equal(player._audioResource.volume.ratio, 0.45);

    // Pause and resume
    await player.pause();
    assert.equal(player.paused, true);
    assert.equal(player.playing, false);
    await player.resume();
    assert.equal(player.paused, false);
    assert.equal(player.playing, true);

    // Seek mid-track without emitting a duplicate trackStart event
    const trackStartCountBeforeSeek = events.filter((e) => e === "trackStart").length;
    await player.seek(60000);
    assert.ok(player.position >= 60000);
    assert.equal(events.filter((e) => e === "trackStart").length, trackStartCountBeforeSeek);

    // Real-time filter & equalizer
    await player.filter.set("nightcore");
    assert.equal(player.filter.preset, "nightcore");
    await player.filter.setEqualizer([{ band: 0, gain: 0.25 }]);
    assert.equal(player.filter.equalizer.length, 1);
    await player.filter.clear();
    assert.equal(player.filter.preset, null);
    assert.equal(player.filter.equalizer, null);

    // Song loop replays t1 on natural finish
    player.setLoop("song");
    await player._handleNaturalTrackEnd(player._playbackGeneration);
    assert.equal(player.queue.current.identifier, "t1");
    assert.equal(player.queue.previous.length, 0);

    // Manual skip ignores song loop and advances to t2
    player.setLoop("none");
    await player.skip();
    assert.equal(player.queue.current.identifier, "t2");
    assert.equal(player.queue.previous[player.queue.previous.length - 1].identifier, "t1");

    // Stale Idle event from an old generation does NOT double-skip!
    audioPlayers[0].emit("stateChange", { status: AudioPlayerStatus.Playing, resource: { metadata: { _generation: 0 } } }, { status: AudioPlayerStatus.Idle });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(player.queue.current.identifier, "t2");

    // Previous track restores t1 and unshifts t2 back to queue[0]
    await player.previous();
    assert.equal(player.queue.current.identifier, "t1");
    assert.equal(player.queue[0].identifier, "t2");

    // Stop clears queue and emits trackEnd
    await player.stop(false);
    assert.equal(player.playing, false);
    assert.equal(player.queue.current, null);
    assert.equal(player.queue.size, 0);

    // Play single track then let natural end trigger queueEmpty
    await player.play(track3);
    assert.equal(player.queue.current.identifier, "t3");
    audioPlayers[0].simulateNaturalEnd();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(events.includes("queueEmpty"));

    // Destroy cleans up connection & maps
    await player.destroy();
    assert.equal(player.state, STATE_DESTROYED);
    assert.equal(connections[0].destroyed, true);
    assert.equal(client.rainlink.players.size, 0);
    assert.ok(events.includes("playerDestroy"));
});

test("DirectPlayer handles stream open failures via trackResolveError without stalling startPlayerIfIdle", async () => {
    const { deps } = createFakeVoiceDeps();
    deps.openTrackStream = async () => {
        throw new Error("Video unavailable in this region");
    };
    const client = createFakeClient({
        deps,
        searchTracksImpl: async () => ({ playlistName: undefined, type: "SEARCH", tracks: [] }),
    });

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });

    const badTrack = createDirectTrack({
        identifier: "bad1",
        title: "Unavailable Song",
        author: "Nobody",
        uri: "https://www.youtube.com/watch?v=bad1",
        duration: 180000,
    });
    player.queue.add(badTrack);

    const outcome = await startPlayerIfIdle(client, player, {
        guild: client.guilds.cache.get("guild-1"),
        userId: "u-1",
        command: "play",
        waitForTrackStart: true,
    });

    assert.equal(outcome.ok, false);
    assert.match(outcome.error, /Video unavailable/);
    await player.destroy();
});

test("DirectPlayer emits playerException when active stream drops mid-playback", async () => {
    const { audioPlayers, deps } = createFakeVoiceDeps();
    const client = createFakeClient({ deps });
    let capturedException = null;
    client.rainlink.on("playerException", (_player, data) => {
        capturedException = data;
    });

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });
    const track = createDirectTrack({
        identifier: "mid1",
        title: "Mid Error Song",
        author: "Artist",
        uri: "https://www.youtube.com/watch?v=mid1",
        duration: 180000,
    });
    await player.play(track);
    audioPlayers[0].simulateStreamError(new Error("FFmpeg EPIPE broken pipe"));

    assert.ok(capturedException);
    assert.match(capturedException.exception.message, /EPIPE/);
    await player.destroy();
});

test("DirectQueue emits queue lifecycle events and DirectPlayer loop=queue rotates tracks cleanly", async () => {
    const { audioPlayers, deps } = createFakeVoiceDeps();
    const client = createFakeClient({ deps });

    const queueEvents = [];
    for (const evt of ["queueAdd", "queueRemove", "queueShuffle", "queueClear"]) {
        client.rainlink.on(evt, () => queueEvents.push(evt));
    }

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });

    const tracks = ["a", "b", "c"].map((id) =>
        createDirectTrack({
            identifier: id,
            title: `Track ${id}`,
            author: "Tester",
            uri: `https://www.youtube.com/watch?v=${id}`,
            duration: 120000,
        }),
    );

    player.queue.add(tracks);
    player.queue.remove(1); // remove "b"
    player.queue.shuffle();
    assert.deepEqual(queueEvents, ["queueAdd", "queueRemove", "queueShuffle"]);
    assert.equal(player.queue.size, 2);

    player.setLoop("queue");
    await player.play();
    const startedId = player.queue.current.identifier;
    audioPlayers[0].simulateNaturalEnd();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(player.queue.some((t) => t.identifier === startedId) || player.queue.current?.identifier === startedId);

    player.queue.clear();
    assert.ok(queueEvents.includes("queueClear"));

    await client.rainlink.destroyAll();
    assert.equal(player.state, STATE_DESTROYED);
    assert.equal(client.rainlink.players.size, 0);
});

test("Rainlink class remains selectable when LAVALINK_ENABLED=true", () => {
    const { Library } = require("rainlink");
    const rl = new Rainlink({
        nodes: [{ name: "TestNode", host: "127.0.0.1", port: 2333, auth: "pass", secure: false, driver: "lavalink/v4/koinu" }],
        library: new Library.DiscordJS({
            on: () => {},
            once: () => {},
            guilds: { cache: new Map() },
            ws: { shards: new Map() },
        }),
        options: {},
    });
    assert.ok(rl instanceof Rainlink);
    assert.equal(rl.rainlinkOptions.nodes.length, 1);
    assert.equal(rl.rainlinkOptions.nodes[0].name, "TestNode");
});

test("youtubeEngine registers Platform.shim.eval to evaluate YouTube player scripts safely in VM", async () => {
    ensureYoutubeJsEvaluator();
    assert.equal(typeof Platform.shim.eval, "function");

    const evaluated = await Platform.shim.eval(
        {
            output: `
                function run(n, sig) {
                    return { n: n + "_deciphered", sig: sig.split("").reverse().join("") };
                }
                return run("abc123", "xyz");
            `,
        },
        {},
    );
    assert.deepEqual(evaluated, { n: "abc123_deciphered", sig: "zyx" });
});

test("soundcloudEngine discovers client_id, searches full tracks before previews, resolves playlists, and opens streams", async () => {
    _resetClientIdCacheForTest();
    let activeClientId = "ScClientIdFirst1234567890123456";

    setScFetchForTest(async (url) => {
        const str = String(url);
        if (str === "https://soundcloud.com/") {
            return new Response(
                `<script crossorigin src="https://a-v2.sndcdn.com/assets/vendor-111.js"></script><script crossorigin src="https://a-v2.sndcdn.com/assets/app-222.js"></script>`,
                { status: 200 },
            );
        }
        if (str.includes("app-222.js")) {
            return new Response(`var cfg={client_id:"${activeClientId}"};`, { status: 200 });
        }
        if (str.includes("/search/tracks")) {
            return Response.json({
                collection: [
                    {
                        id: 101,
                        title: "Hope (Preview)",
                        duration: 30000,
                        full_duration: 210000,
                        policy: "SNIP",
                        permalink_url: "https://soundcloud.com/nf/hope-snip",
                        user: { username: "NF" },
                        media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/101/prog", format: { protocol: "progressive" } }] },
                    },
                    {
                        id: 102,
                        title: "Hope",
                        duration: 210000,
                        full_duration: 210000,
                        policy: "ALLOW",
                        permalink_url: "https://soundcloud.com/nf/hope",
                        user: { username: "NF" },
                        media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/102/prog", format: { protocol: "progressive" } }] },
                    },
                ],
            });
        }
        if (str.includes("/resolve?")) {
            return Response.json({
                kind: "playlist",
                title: "NF Mix",
                tracks: [
                    { id: 102, title: "Hope", duration: 210000, permalink_url: "https://soundcloud.com/nf/hope", user: { username: "NF" }, media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/102/prog", format: { protocol: "progressive" } }] } },
                    { id: 103 },
                ],
            });
        }
        if (str.includes("/tracks?ids=103")) {
            return Response.json([
                {
                    id: 103,
                    title: "The Search",
                    duration: 248000,
                    permalink_url: "https://soundcloud.com/nf/the-search",
                    user: { username: "NF" },
                    media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/103/prog", format: { protocol: "progressive" } }] },
                },
            ]);
        }
        if (str.includes("/tracks/102?")) {
            return Response.json({
                id: 102,
                media: {
                    transcodings: [
                        { url: "https://api-v2.soundcloud.com/media/102/prog", format: { protocol: "progressive", mime_type: "audio/mpeg" } },
                    ],
                },
            });
        }
        if (str.includes("/media/102/prog")) {
            return Response.json({ url: "https://cf-media.sndcdn.com/sample-track.mp3" });
        }
        if (str.includes("cf-media.sndcdn.com/sample-track.mp3")) {
            return new Response(Buffer.from("mp3-bytes-ok"), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
    });

    try {
        const cid = await discoverSoundCloudClientId();
        assert.equal(cid, activeClientId);

        const searchRes = await searchSoundCloudTracks("Hope", { requester: { id: "u-1" } });
        assert.equal(searchRes.tracks.length, 2);
        assert.equal(searchRes.tracks[0].identifier, "102");
        assert.equal(searchRes.tracks[0].source, "soundcloud");

        const playlistRes = await resolveSoundCloudUrl("https://soundcloud.com/nf/sets/mix", { requester: { id: "u-1" } });
        assert.equal(playlistRes.type, "PLAYLIST");
        assert.equal(playlistRes.tracks.length, 2);
        assert.equal(playlistRes.tracks[1].title, "The Search");

        const streamRes = await openSoundCloudStream(searchRes.tracks[0]);
        assert.ok(streamRes.inputStream);
        const chunks = [];
        for await (const c of streamRes.inputStream) chunks.push(c);
        assert.equal(Buffer.concat(chunks).toString("utf8"), "mp3-bytes-ok");
    } finally {
        setScFetchForTest(null);
        _resetClientIdCacheForTest();
    }
});

test("multiSourceEngine interleaves Spotify, YouTube, SoundCloud, YouTube Music, and Deezer while deduplicating YouTube IDs", async () => {
    const spTrack = createDirectTrack({ identifier: "sp1", title: "Hope", author: "NF", uri: "https://open.spotify.com/track/sp1", sourceName: "spotify" });
    const ytTrack = createDirectTrack({ identifier: "yt1", title: "Hope - Official", author: "NF", uri: "https://youtube.com/watch?v=yt1", sourceName: "youtube" });
    const ytmDup = createDirectTrack({ identifier: "yt1", title: "Hope", author: "NF", uri: "https://music.youtube.com/watch?v=yt1", sourceName: "youtubeMusic" });
    const ytmUnique = createDirectTrack({ identifier: "ytm2", title: "Hope (Instrumental)", author: "NF", uri: "https://music.youtube.com/watch?v=ytm2", sourceName: "youtubeMusic" });
    const scTrack = createDirectTrack({ identifier: "sc1", title: "Hope", author: "NF", uri: "https://soundcloud.com/nf/hope", sourceName: "soundcloud" });
    const dzTrack = createDirectTrack({ identifier: "dz1", title: "Hope", author: "NF", uri: "https://www.deezer.com/track/1", sourceName: "deezer" });

    const mixed = await searchMixedTracks("Hope", {
        limit: 10,
        spotifyImpl: async () => ({ tracks: [spTrack] }),
        deezerImpl: async () => ({ tracks: [dzTrack] }),
        searchImpl: async (_q, opts) => {
            if (opts.engine === "youtube") return { tracks: [ytTrack] };
            if (opts.engine === "youtubeMusic") return { tracks: [ytmDup, ytmUnique] };
            if (opts.engine === "soundcloud") return { tracks: [scTrack] };
            return { tracks: [] };
        },
    });

    assert.equal(mixed.tracks.length, 5);
    assert.deepEqual(
        mixed.tracks.map((t) => `${t.source}:${t.identifier}`),
        ["spotify:sp1", "youtube:yt1", "soundcloud:sc1", "youtubeMusic:ytm2", "deezer:dz1"],
    );

    const interleaved = interleaveMixedTracks([[ytTrack], [scTrack]], 4);
    assert.equal(interleaved.length, 2);
});

test("DirectPlayer automatically falls back to playable SoundCloud mirror when primary YouTube Music stream fails", async () => {
    const { deps } = createFakeVoiceDeps();
    const resolveErrorEvents = [];
    const trackStartEvents = [];

    deps.openTrackStream = async (track) => {
        if (track.realUri?.includes("music.youtube.com")) {
            throw new Error("Could not prepare player b485e332 | Video is login required");
        }
        return {
            inputStream: Readable.from([Buffer.from("soundcloud-mirror-bytes")]),
            directUrl: null,
            alreadySeekedInSource: false,
            cleanupExtras: () => {},
        };
    };

    const scMirror = createDirectTrack(
        {
            identifier: "sc-hope-999",
            title: "Hope",
            author: "NF",
            duration: 210000,
            uri: "https://soundcloud.com/nf/hope",
            sourceName: "soundcloud",
        },
        { id: "u-1" },
    );

    const client = createFakeClient({
        deps,
        searchTracksImpl: async (_q, opts) => ({
            playlistName: undefined,
            type: "SEARCH",
            tracks: opts?.engine === "soundcloud" ? [scMirror] : [],
        }),
    });

    client.rainlink.on("trackResolveError", (_p, t, m) => resolveErrorEvents.push({ t, m }));
    client.rainlink.on("trackStart", (_p, t) => trackStartEvents.push(t));

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });

    const failingYtm = createDirectTrack(
        {
            identifier: "KyAcMpQUY5s",
            title: "Hope",
            author: "NF",
            duration: 210000,
            uri: "https://music.youtube.com/watch?v=KyAcMpQUY5s",
            sourceName: "youtubeMusic",
        },
        { id: "u-1" },
    );
    player.queue.add(failingYtm);

    const outcome = await startPlayerIfIdle(client, player, {
        guild: client.guilds.cache.get("guild-1"),
        userId: "u-1",
        command: "play",
        waitForTrackStart: true,
    });

    assert.equal(outcome.ok, true);
    assert.equal(resolveErrorEvents.length, 0);
    assert.equal(trackStartEvents.length, 1);
    assert.equal(trackStartEvents[0].realUri, "https://soundcloud.com/nf/hope");
    assert.equal(trackStartEvents[0].pluginInfo.resolvedVia, "soundcloud");
    await player.destroy();
});

test("trackResolveError snapshots _awaitingInitialTrackStart synchronously to prevent duplicate channel embeds", async () => {
    const sentMessages = [];
    const fakeClient = {
        user: { id: "bot-1" },
        config: { embedColor: "5865F2" },
        guilds: { cache: new Map([["guild-1", { id: "guild-1", name: "Test Guild" }]]) },
        channels: {
            cache: new Map([
                [
                    "text-1",
                    {
                        send: async (payload) => {
                            sentMessages.push(payload);
                        },
                    },
                ],
            ]),
        },
    };
    const fakePlayer = {
        guildId: "guild-1",
        textId: "text-1",
        state: 0,
        sudoDestroy: false,
        playing: false,
        _awaitingInitialTrackStart: true,
        queue: { size: 0, isEmpty: true, clear: () => {} },
        node: { options: { name: "DirectVoice" } },
        stop: async () => {},
    };

    const handlerPromise = trackResolveErrorHandler(fakeClient, fakePlayer, { title: "Hope", requester: { id: "u-1" } }, "Stream failed");
    // Simulate startPlayerIfIdle's synchronous cleanup resetting _awaitingInitialTrackStart before awaits resolve
    fakePlayer._awaitingInitialTrackStart = false;
    await handlerPromise;

    assert.equal(sentMessages.length, 0);
});

test("DirectRainlinkManager.search honors explicit search prefixes even when defaultSearchEngine is mixed", async () => {
    const { deps } = createFakeVoiceDeps();
    const fakeClient = {
        user: { id: "bot-1" },
        ws: { shards: new Map() },
        guilds: { cache: new Map() },
        once: () => {},
    };
    const manager = new DirectRainlinkManager(
        fakeClient,
        { options: { defaultSearchEngine: "mixed" } },
        deps,
    );

    const requestedUrls = [];
    _resetClientIdCacheForTest();
    setScFetchForTest(async (url) => {
        const str = String(url);
        requestedUrls.push(str);
        if (str === "https://soundcloud.com/" || str === "https://soundcloud.com") {
            return new Response('<script src="https://a-v2.sndcdn.com/assets/test.js"></script>', { status: 200 });
        }
        if (str.includes("a-v2.sndcdn.com/assets/test.js")) {
            return new Response('client_id:"1234567890abcdef1234567890abcdef"', { status: 200 });
        }
        if (str.includes("api-v2.soundcloud.com/search/tracks")) {
            return new Response(
                JSON.stringify({
                    collection: [
                        {
                            id: 777,
                            title: "Hope",
                            permalink_url: "https://soundcloud.com/nf/hope",
                            duration: 210000,
                            user: { username: "NF" },
                            media: {
                                transcodings: [
                                    {
                                        preset: "mp3_1_0",
                                        snipped: false,
                                        format: { protocol: "progressive" },
                                        url: "https://api-v2.soundcloud.com/media/sc-777",
                                    },
                                ],
                            },
                        },
                    ],
                }),
                { status: 200 },
            );
        }
        return new Response("Not found", { status: 404 });
    });

    try {
        const res = await manager.search("directSearch=scsearch:Hope", { requester: { id: "u-1" } });
        assert.equal(res.tracks.length, 1);
        assert.equal(res.tracks[0].source, "soundcloud");
        assert.equal(res.tracks[0].title, "Hope");
        assert.ok(requestedUrls.some((u) => u.includes("api-v2.soundcloud.com/search/tracks?q=Hope")));
    } finally {
        setScFetchForTest(null);
        _resetClientIdCacheForTest();
        await manager.destroyAll();
    }
});

test("soundcloudEngine skips 401 client_id candidates and recovers from /tracks 404 via __sc_hydration", async () => {
    _resetClientIdCacheForTest();
    const badClientId = "BadAnalyticsClient12345678901234";
    const validClientId = "ValidSoundCloudId123456789012345";

    setScFetchForTest(async (url) => {
        const str = String(url);
        if (str === "https://soundcloud.com/") {
            return new Response(
                `<script src="https://a-v2.sndcdn.com/assets/bad.js"></script><script src="https://a-v2.sndcdn.com/assets/good.js"></script>`,
                { status: 200 },
            );
        }
        if (str.includes("good.js")) {
            return new Response(`var a={client_id:"${badClientId}"};var b={client_id:"${validClientId}"};`, { status: 200 });
        }
        if (str.includes("bad.js")) {
            return new Response("", { status: 200 });
        }
        if (str.includes("/search/tracks")) {
            if (str.includes(badClientId)) return new Response("Unauthorized", { status: 401 });
            if (str.includes(validClientId)) return Response.json({ collection: [] });
        }
        if (str.includes("/tracks/999") || str.includes("/resolve?")) {
            return new Response("Not Found", { status: 404 });
        }
        if (str === "https://soundcloud.com/artist/recovered-track") {
            const hydration = [
                {
                    hydratable: "sound",
                    data: {
                        id: 999,
                        title: "Recovered Track",
                        media: {
                            transcodings: [
                                {
                                    url: "https://api-v2.soundcloud.com/media/999/prog",
                                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                                },
                            ],
                        },
                    },
                },
            ];
            return new Response(`<script>window.__sc_hydration = ${JSON.stringify(hydration)};</script>`, { status: 200 });
        }
        if (str.includes("/media/999/prog") && str.includes(validClientId)) {
            return Response.json({ url: "https://cf-media.sndcdn.com/hydrated-999.mp3" });
        }
        if (str === "https://cf-media.sndcdn.com/hydrated-999.mp3") {
            return new Response(Buffer.from("sc-hydration-mp3"), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
    });

    try {
        const cid = await discoverSoundCloudClientId();
        assert.equal(cid, validClientId);

        const streamRes = await openSoundCloudStream({
            identifier: "999",
            title: "Recovered Track",
            author: "Artist",
            uri: "https://soundcloud.com/artist/recovered-track",
            realUri: "https://soundcloud.com/artist/recovered-track",
            source: "soundcloud",
        });
        const chunks = [];
        for await (const c of streamRes.inputStream) chunks.push(c);
        assert.equal(Buffer.concat(chunks).toString("utf8"), "sc-hydration-mp3");
    } finally {
        setScFetchForTest(null);
        _resetClientIdCacheForTest();
    }
});

test("openMusicProviders searches and streams Audius and resolves/streams Bandcamp without yt-dlp", async () => {
    resetOpenProvidersCacheForTest();
    setOpenProvidersFetchForTest(async (url) => {
        const str = String(url);
        if (str === "https://api.audius.co") {
            return Response.json({ data: ["https://discoveryprovider.audius.co"] });
        }
        if (str.includes("/v1/tracks/search")) {
            return Response.json({
                data: [
                    {
                        id: "au-42",
                        title: "Hope Remix",
                        duration: 185,
                        permalink: "/dj/hope-remix",
                        is_streamable: true,
                        user: { name: "DJ Test" },
                        artwork: { "480x480": "https://cdn.audius.co/art.jpg" },
                    },
                ],
            });
        }
        if (str.includes("/v1/tracks/au-42/stream")) {
            return new Response(Buffer.from("audius-mp3-stream"), {
                status: 200,
                headers: { "content-type": "audio/mpeg" },
            });
        }
        if (str === "https://artist.bandcamp.com/track/demo") {
            const tralbum = {
                artist: "Indie Band",
                art_id: 12345,
                trackinfo: [
                    {
                        track_id: 555,
                        title: "Demo Song",
                        duration: 140,
                        title_link: "/track/demo",
                        file: { "mp3-128": "https://t4.bcbits.com/stream/demo-128.mp3" },
                    },
                ],
            };
            const escaped = JSON.stringify(tralbum).replace(/"/g, "&quot;");
            return new Response(`<div data-tralbum="${escaped}"></div>`, { status: 200 });
        }
        if (str === "https://t4.bcbits.com/stream/demo-128.mp3") {
            return new Response(Buffer.from("bandcamp-mp3-stream"), {
                status: 200,
                headers: { "content-type": "audio/mpeg" },
            });
        }
        return new Response("Not Found", { status: 404 });
    });

    try {
        const auSearch = await searchAudiusTracks("Hope", { requester: { id: "u-1" } });
        assert.equal(auSearch.tracks.length, 1);
        assert.equal(auSearch.tracks[0].source, "audius");

        const auStream = await openAudiusStream(auSearch.tracks[0]);
        const auChunks = [];
        for await (const c of auStream.inputStream) auChunks.push(c);
        assert.equal(Buffer.concat(auChunks).toString("utf8"), "audius-mp3-stream");

        const bcRes = await resolveBandcampUrl("https://artist.bandcamp.com/track/demo", { requester: { id: "u-1" } });
        assert.equal(bcRes.tracks.length, 1);
        assert.equal(bcRes.tracks[0].source, "bandcamp");

        const bcStream = await openBandcampStream(bcRes.tracks[0]);
        const bcChunks = [];
        for await (const c of bcStream.inputStream) bcChunks.push(c);
        assert.equal(Buffer.concat(bcChunks).toString("utf8"), "bandcamp-mp3-stream");
    } finally {
        setOpenProvidersFetchForTest(null);
        resetOpenProvidersCacheForTest();
    }
});

test("externalConverter opens Cobalt v10 tunnel MP3 streams and rejects HTML or private SSRF targets", async () => {
    resetConverterCacheForTest();
    const savedCobaltUrl = process.env.COBALT_API_URL;
    const savedPublicFallback = process.env.COBALT_PUBLIC_FALLBACK;
    const savedMp3Api = process.env.YT_MP3_API_URL;

    process.env.COBALT_PUBLIC_FALLBACK = "false";
    process.env.COBALT_API_URL = "https://cobalt.example.com";
    delete process.env.YT_MP3_API_URL;

    let mode = "ok";
    setConverterFetchForTest(async (url, init) => {
        const str = String(url);
        if (str === "https://cobalt.example.com/" && init?.method === "POST") {
            if (mode === "ssrf") {
                return Response.json({ status: "tunnel", url: "http://127.0.0.1/evil.mp3" });
            }
            if (mode === "html") {
                return Response.json({ status: "tunnel", url: "https://cdn.example.com/error.html" });
            }
            return Response.json({ status: "tunnel", url: "https://cdn.example.com/18nYb2fw7vU.mp3" });
        }
        if (str === "https://cdn.example.com/error.html") {
            return new Response("<html>Blocked</html>", { status: 200, headers: { "content-type": "text/html" } });
        }
        if (str === "https://cdn.example.com/18nYb2fw7vU.mp3") {
            return new Response(Buffer.from("cobalt-mp3-audio"), {
                status: 200,
                headers: { "content-type": "audio/mpeg" },
            });
        }
        return new Response("Not Found", { status: 404 });
    });

    try {
        const okRes = await openExternalAudioConverterStream("https://www.youtube.com/watch?v=18nYb2fw7vU", { preferOpusDirect: false });
        assert.ok(okRes?.inputStream);
        const chunks = [];
        for await (const c of okRes.inputStream) chunks.push(c);
        assert.equal(Buffer.concat(chunks).toString("utf8"), "cobalt-mp3-audio");

        mode = "html";
        const htmlErrors = [];
        const htmlRes = await openExternalAudioConverterStream("https://www.youtube.com/watch?v=18nYb2fw7vU", { errors: htmlErrors });
        assert.equal(htmlRes, null);
        assert.ok(htmlErrors.some((e) => e.includes("text/html")));

        mode = "ssrf";
        const ssrfErrors = [];
        const ssrfRes = await openExternalAudioConverterStream("https://www.youtube.com/watch?v=18nYb2fw7vU", { errors: ssrfErrors });
        assert.equal(ssrfRes, null);
        assert.ok(ssrfErrors.some((e) => e.includes("Blocked private")));
    } finally {
        setConverterFetchForTest(null);
        resetConverterCacheForTest();
        if (savedCobaltUrl === undefined) delete process.env.COBALT_API_URL;
        else process.env.COBALT_API_URL = savedCobaltUrl;
        if (savedPublicFallback === undefined) delete process.env.COBALT_PUBLIC_FALLBACK;
        else process.env.COBALT_PUBLIC_FALLBACK = savedPublicFallback;
        if (savedMp3Api === undefined) delete process.env.YT_MP3_API_URL;
        else process.env.YT_MP3_API_URL = savedMp3Api;
    }
});

test("DirectPlayer strips Official Music Video noise and falls back to Audius when YouTube and SoundCloud fail", async () => {
    const { deps } = createFakeVoiceDeps();
    const resolveErrorEvents = [];
    const trackStartEvents = [];

    deps.openTrackStream = async (track) => {
        if (track.source === "youtube" || track.realUri?.includes("youtube.com")) {
            throw new Error("Sign in to confirm you're not a bot");
        }
        return {
            inputStream: Readable.from([Buffer.from("audius-fallback-bytes")]),
            directUrl: null,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        };
    };

    const audiusMirror = createDirectTrack(
        {
            identifier: "au-900",
            title: "Ghost",
            author: "Justin Bieber",
            duration: 153000,
            uri: "https://audius.co/justinbieber/ghost",
            sourceName: "audius",
        },
        { id: "u-1" },
    );

    const searchQueriesSeen = [];
    const client = createFakeClient({
        deps,
        searchTracksImpl: async (q, opts) => {
            searchQueriesSeen.push(`${opts?.engine}:${q}`);
            return {
                playlistName: undefined,
                type: "SEARCH",
                tracks: opts?.engine === "audius" ? [audiusMirror] : [],
            };
        },
    });

    client.rainlink.on("trackResolveError", (_p, t, m) => resolveErrorEvents.push({ t, m }));
    client.rainlink.on("trackStart", (_p, t) => trackStartEvents.push(t));

    const player = await getOrCreateGuildPlayer(client, {
        guild: client.guilds.cache.get("guild-1"),
        voiceChannelId: "voice-1",
        textChannelId: "text-1",
    });

    const botBlockedYt = createDirectTrack(
        {
            identifier: "18nYb2fw7vU",
            title: "Justin Bieber - Ghost (Official Music Video)",
            author: "JustinBieberVEVO",
            duration: 153000,
            uri: "https://www.youtube.com/watch?v=18nYb2fw7vU",
            sourceName: "youtube",
        },
        { id: "u-1" },
    );
    player.queue.add(botBlockedYt);

    const outcome = await startPlayerIfIdle(client, player, {
        guild: client.guilds.cache.get("guild-1"),
        userId: "u-1",
        command: "play",
        waitForTrackStart: true,
    });

    assert.equal(outcome.ok, true);
    assert.equal(resolveErrorEvents.length, 0);
    assert.equal(trackStartEvents.length, 1);
    assert.equal(trackStartEvents[0].realUri, "https://audius.co/justinbieber/ghost");
    assert.equal(trackStartEvents[0].pluginInfo.resolvedVia, "audius");
    assert.ok(searchQueriesSeen.some((s) => s.startsWith("audius:") && !s.includes("Official Music Video") && !s.includes("VEVO")));
    await player.destroy();
});

test("resolveFfmpegBinary detects bundled FFmpeg binary cleanly via @ffmpeg-installer/ffmpeg", () => {
    const ffmpegPath = resolveFfmpegBinary(true);
    assert.ok(ffmpegPath && typeof ffmpegPath === "string");
});

test("createCatalogMirrorTrack prefers playable SoundCloud/Audius mirror when VPS IP is bot-flagged on YouTube", async () => {
    _resetYoutubeHealthForTest();
    markYoutubeBotFlagged(60_000);
    assert.equal(isYoutubeBotFlagged(), true);

    try {
        const track = createMetadataBackedTrack(
            {
                identifier: "sp-99",
                title: "Hope",
                author: "NF",
                duration: 210000,
                uri: "https://open.spotify.com/track/sp99",
                originalSource: "spotify",
            },
            { id: "u-1" },
            "direct/voice",
        );

        const ytCand = createDirectTrack(
            {
                identifier: "yt-99",
                title: "Hope",
                author: "NF",
                duration: 210000,
                uri: "https://www.youtube.com/watch?v=yt999999999",
                sourceName: "youtube",
            },
            { id: "u-1" },
        );
        const scCand = createDirectTrack(
            {
                identifier: "sc-99",
                title: "Hope",
                author: "NF",
                duration: 210000,
                uri: "https://soundcloud.com/nfrealmusic/hope",
                sourceName: "soundcloud",
            },
            { id: "u-1" },
        );

        const fakePlayer = {
            node: { isDirect: true, driver: { id: "direct/voice" } },
            search: async (q) => {
                if (q.startsWith("directSearch=scsearch:")) return { tracks: [scCand] };
                if (q.startsWith("directSearch=ytsearch:")) return { tracks: [ytCand] };
                return { tracks: [] };
            },
        };

        await track.resolver(fakePlayer);
        assert.equal(track.realUri, "https://soundcloud.com/nfrealmusic/hope");
        assert.equal(track.pluginInfo.resolvedVia, "soundcloud");
    } finally {
        _resetYoutubeHealthForTest();
    }
});

test("soundcloudEngine falls back from HEAD 405 to GET when resolving on.soundcloud.com short links", async () => {
    _resetClientIdCacheForTest();
    const validCid = "ShortLinkValidClient1234567890";

    setScFetchForTest(async (url, init) => {
        const str = String(url);
        if (str === "https://on.soundcloud.com/abc123") {
            if (init?.method === "HEAD") {
                return new Response("", { status: 405 });
            }
            return {
                ok: true,
                status: 200,
                url: "https://soundcloud.com/artist/short-expanded",
                body: { cancel: async () => {} },
            };
        }
        if (str === "https://soundcloud.com/") {
            return new Response(`<script src="https://a-v2.sndcdn.com/assets/app.js"></script>`, { status: 200 });
        }
        if (str.includes("app.js")) {
            return new Response(`client_id:"${validCid}"`, { status: 200 });
        }
        if (str.includes("/search/tracks") && str.includes(validCid)) {
            return Response.json({ collection: [] });
        }
        if (str.includes("/resolve?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Fshort-expanded")) {
            return Response.json({
                kind: "track",
                id: 888,
                title: "Short Expanded",
                duration: 180000,
                permalink_url: "https://soundcloud.com/artist/short-expanded",
                user: { username: "Artist" },
                media: {
                    transcodings: [
                        { url: "https://api-v2.soundcloud.com/media/888", format: { protocol: "progressive" } },
                    ],
                },
            });
        }
        return new Response("Not found", { status: 404 });
    });

    try {
        const res = await resolveSoundCloudUrl("https://on.soundcloud.com/abc123", { requester: { id: "u-1" } });
        assert.equal(res.tracks.length, 1);
        assert.equal(res.tracks[0].identifier, "888");
        assert.equal(res.tracks[0].title, "Short Expanded");
    } finally {
        setScFetchForTest(null);
        _resetClientIdCacheForTest();
    }
});

test("createPlayableAudioResource rejects 0-byte or corrupt FFmpeg input instead of starting silent playback", async (t) => {
    if (!resolveFfmpegBinary()) {
        t.skip("No FFmpeg binary available in test environment");
        return;
    }

    await assert.rejects(
        () =>
            createPlayableAudioResource({
                inputStream: Readable.from([Buffer.from("not-valid-audio-data")]),
                firstBytesTimeoutMs: 5000,
            }),
        (err) => err instanceof Error && err.message.length > 0,
    );
});

test("soundcloudEngine streams unencrypted HLS playlists in pure Node.js including init map and segments", async () => {
    _resetClientIdCacheForTest();
    const validCid = "HlsStreamClientId12345678901234";

    setScFetchForTest(async (url) => {
        const str = String(url);
        if (str === "https://soundcloud.com/") {
            return new Response(`<script src="https://a-v2.sndcdn.com/assets/app.js"></script>`, { status: 200 });
        }
        if (str.includes("app.js")) {
            return new Response(`client_id:"${validCid}"`, { status: 200 });
        }
        if (str.includes("/tracks/777?")) {
            return Response.json({
                id: 777,
                media: {
                    transcodings: [
                        {
                            url: "https://api-v2.soundcloud.com/media/777/hls",
                            format: { protocol: "hls", mime_type: "audio/mp4" },
                        },
                    ],
                },
            });
        }
        if (str.includes("/media/777/hls")) {
            return Response.json({ url: "https://cf-hls-media.sndcdn.com/playlist/master.m3u8" });
        }
        if (str.includes("master.m3u8")) {
            return new Response("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nhttps://cf-hls-media.sndcdn.com/playlist/media.m3u8\n", {
                status: 200,
            });
        }
        if (str.includes("media.m3u8")) {
            return new Response(
                [
                    "#EXTM3U",
                    '#EXT-X-MAP:URI="init.mp4"',
                    "#EXTINF:10.0,",
                    "seg-1.m4s",
                    "#EXTINF:10.0,",
                    "seg-2.m4s",
                    "#EXT-X-ENDLIST",
                ].join("\n"),
                { status: 200 },
            );
        }
        if (str.endsWith("init.mp4")) return new Response(Buffer.from("INIT|"), { status: 200 });
        if (str.endsWith("seg-1.m4s")) return new Response(Buffer.from("SEG1|"), { status: 200 });
        if (str.endsWith("seg-2.m4s")) return new Response(Buffer.from("SEG2"), { status: 200 });
        return new Response("Not Found", { status: 404 });
    });

    try {
        const scTrack = createDirectTrack(
            {
                identifier: "777",
                title: "HLS Song",
                author: "Artist",
                uri: "https://soundcloud.com/artist/hls-song",
                sourceName: "soundcloud",
            },
            { id: "u-1" },
        );
        const res = await openSoundCloudStream(scTrack, { preferOpusDirect: false });
        assert.equal(res.directUrl, null);
        assert.ok(res.inputStream);
        const chunks = [];
        for await (const c of res.inputStream) chunks.push(c);
        assert.equal(Buffer.concat(chunks).toString("utf8"), "INIT|SEG1|SEG2");
    } finally {
        setScFetchForTest(null);
        _resetClientIdCacheForTest();
    }
});

test("DirectPlayer enforces DAVE E2EE wait, maxMissedFrames tolerance, Buffering->Idle failure isolation, and setMute/setDeaf rejoin", async () => {
    let capturedApOpts = null;
    const rejoinCalls = [];
    const dave = {
        protocolVersion: 1,
        session: { ready: false },
    };
    const networking = new EventEmitter();
    networking.state = { dave };

    const { deps, audioPlayers } = createFakeVoiceDeps();
    const wrappedDeps = {
        ...deps,
        createAudioPlayer: (opts) => {
            capturedApOpts = opts;
            return deps.createAudioPlayer(opts);
        },
        entersState: async (target, status) => {
            target.state = { ...(target.state || {}), status };
            return target;
        },
        joinVoiceChannel: (opts) => {
            const conn = deps.joinVoiceChannel(opts);
            conn.state = {
                status: VoiceConnectionStatus.Ready,
                networking,
            };
            conn.rejoin = (cfg) => {
                rejoinCalls.push(cfg);
                return true;
            };
            setTimeout(() => {
                dave.session.ready = true;
                networking.emit("transitioned", 1);
            }, 30);
            return conn;
        },
        openTrackStream: async () => ({
            inputStream: Readable.from([Buffer.from("fake")]),
            directUrl: null,
            alreadySeekedInSource: false,
            cleanupExtras: null,
        }),
        createPlayableAudioResource: async ({ metadata }) => ({
            resource: {
                metadata,
                playbackDuration: 0,
                started: false,
                volume: { setVolume() {} },
            },
            cleanup() {},
        }),
    };

    const client = {
        guilds: { cache: new Map([["g-dave", { voiceAdapterCreator: () => ({}) }]]) },
        ws: { ping: 20 },
    };
    const manager = new DirectRainlinkManager(client, { options: { defaultVolume: 100 } }, wrappedDeps);
    const trackEnds = [];
    const playerExceptions = [];
    manager.on("trackEnd", (_p, t) => trackEnds.push(t));
    manager.on("playerException", (_p, data) => playerExceptions.push(data));

    const player = await manager.create({ guildId: "g-dave", voiceId: "v-1", textId: "t-1" });
    assert.equal(dave.session.ready, true);
    assert.ok(Number(capturedApOpts?.behaviors?.maxMissedFrames || 0) >= 200);

    player.setMute(true);
    player.setDeaf(false);
    assert.equal(rejoinCalls.length, 2);
    assert.equal(rejoinCalls[1].selfMute, true);
    assert.equal(rejoinCalls[1].selfDeaf, false);

    const track = createDirectTrack({
        identifier: "silent-1",
        title: "Zero Audio Track",
        author: "Tester",
        duration: 180000,
        uri: "https://soundcloud.com/tester/zero",
        sourceName: "soundcloud",
    });
    await player.play(track);

    // Simulate Buffering -> Idle silent stream failure (never played any audio frames)
    const ap = audioPlayers[0];
    const failedResource = player._audioResource;
    ap.state = { status: AudioPlayerStatus.Idle, resource: null };
    ap.emit("stateChange", { status: AudioPlayerStatus.Buffering, resource: failedResource }, { status: AudioPlayerStatus.Idle });
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(trackEnds.length, 0);
    assert.equal(playerExceptions.length, 1);
    assert.match(playerExceptions[0].exception.message, /before producing playable audio frames/i);

    await player.destroy();
});

test("findAutoplayRecommendation prioritizes SoundCloud/Audius over YouTube Mix when YouTube is bot-flagged", async () => {
    _resetYoutubeHealthForTest();
    markYoutubeBotFlagged();
    const searchCalls = [];

    const scFull = createDirectTrack({
        identifier: "sc-full-1",
        title: "Full Track",
        author: "NF",
        duration: 210000,
        uri: "https://soundcloud.com/nf/full-track",
        sourceName: "soundcloud",
    });
    const scSnip = createDirectTrack({
        identifier: "sc-snip-1",
        title: "Snip Track",
        author: "NF",
        duration: 30000,
        uri: "https://soundcloud.com/nf/snip-track",
        sourceName: "soundcloud",
    });
    scSnip.pluginInfo = { ...(scSnip.pluginInfo || {}), scPolicy: "SNIP" };

    const seed = createDirectTrack({
        identifier: "dQw4w9WgXcQ",
        title: "Seed Song",
        author: "NF",
        duration: 200000,
        uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        sourceName: "youtube",
    });

    const fakeClient = {
        user: { id: "bot-1" },
        rainlink: {
            search: async (query, opts) => {
                searchCalls.push({ query, engine: opts?.engine || "url" });
                if (opts?.engine === "soundcloud") {
                    return { tracks: [scSnip, scFull] };
                }
                return { tracks: [] };
            },
        },
    };
    const fakePlayer = {
        guildId: "g-ap",
        node: { isDirect: true },
        queue: { previous: [seed] },
    };

    try {
        const picked = await findAutoplayRecommendation(fakeClient, fakePlayer);
        assert.ok(picked);
        assert.equal(picked.identifier, "sc-full-1");
        assert.equal(searchCalls[0].engine, "soundcloud");
        assert.ok(!searchCalls[0].query.includes("list=RD"));
    } finally {
        _resetYoutubeHealthForTest();
    }
});

test("@discordjs/voice dependency report includes aes-256-gcm, @noble/ciphers, opusscript, and @snazzah/davey", () => {
    const report = generateDependencyReport();
    assert.match(report, /native crypto support for aes-256-gcm:\s*yes/i);
    assert.match(report, /@noble\/ciphers:/i);
    assert.match(report, /opusscript:/i);
    assert.match(report, /@snazzah\/davey:/i);
});

