const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const { PassThrough, Readable } = require("node:stream");
const test = require("node:test");

const { AudioPlayerStatus, VoiceConnectionStatus, generateDependencyReport } = require("@discordjs/voice");
const { Rainlink, RainlinkTrack } = require("rainlink");

const {
    FILTER_PRESETS,
    buildFfmpegFilterArgs,
    clampVolumeRatio,
    waitForReadableFirstBytes,
} = require("../src/functions/directAudio/audioPipeline.js");
const {
    createDirectTrack,
    encodeDirectToken,
    parseYoutubeUrl,
} = require("../src/functions/directAudio/youtubeEngine.js");
const {
    DirectRainlinkManager,
    STATE_CONNECTED,
    STATE_DESTROYED,
} = require("../src/functions/directAudio/directManager.js");
const { fetchNodeCapabilities, getAnyConnectedNode, nodeSupportsFilter, nodeSupportsSource } = require("../src/functions/nodeHealthManager.js");
const { getOrCreateGuildPlayer, startPlayerIfIdle } = require("../src/functions/musicPermissions.js");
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

    const loadFreshConfig = () => {
        delete require.cache[configPath];
        return require(configPath);
    };

    try {
        delete process.env.LAVALINK_ENABLED;
        delete process.env.AUDIO_ENGINE;
        process.env.LAVALINK_HOST = "localhost";
        const defCfg = loadFreshConfig();
        assert.equal(defCfg.lavalinkEnabled, false);
        assert.equal(defCfg.audioEngine, "direct");

        process.env.LAVALINK_ENABLED = "true";
        delete process.env.AUDIO_ENGINE;
        const lavaCfg = loadFreshConfig();
        assert.equal(lavaCfg.lavalinkEnabled, true);
        assert.equal(lavaCfg.audioEngine, "lavalink");

        process.env.LAVALINK_ENABLED = "false";
        process.env.AUDIO_ENGINE = "lavalink";
        const engineLavaCfg = loadFreshConfig();
        assert.equal(engineLavaCfg.lavalinkEnabled, true);

        process.env.LAVALINK_ENABLED = "true";
        process.env.AUDIO_ENGINE = "direct";
        const overrideDirectCfg = loadFreshConfig();
        assert.equal(overrideDirectCfg.lavalinkEnabled, false);
        assert.equal(overrideDirectCfg.audioEngine, "direct");
    } finally {
        if (savedLavalinkEnabled === undefined) delete process.env.LAVALINK_ENABLED;
        else process.env.LAVALINK_ENABLED = savedLavalinkEnabled;
        if (savedAudioEngine === undefined) delete process.env.AUDIO_ENGINE;
        else process.env.AUDIO_ENGINE = savedAudioEngine;
        if (savedHost === undefined) delete process.env.LAVALINK_HOST;
        else process.env.LAVALINK_HOST = savedHost;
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
    const client = createFakeClient({ deps });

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
