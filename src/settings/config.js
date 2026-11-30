const { VoicePlugin } = require("rainlink-voice");
require("dotenv").config({ path: "./.env", quiet: true });

const rawAudioEngine = sanitizeEnvValue(process.env.AUDIO_ENGINE).toLowerCase();
const lavalinkEnabled =
    rawAudioEngine === "lavalink"
        ? true
        : rawAudioEngine === "direct" || rawAudioEngine === "standalone" || rawAudioEngine === "nolavalink"
          ? false
          : parseBoolean(process.env.LAVALINK_ENABLED, false);

module.exports = {
    // GENERAL DETAILS
    botName: process.env.BOT_NAME || "666 MUSIC", // Discord bot name
    token: process.env.TOKEN || " ", // your bot token
    dev: [" "], // your Discord user Id & developer user Id
    embedColor: process.env.EMBED_COLOR || "5865F2", // your embeded hex color
    leaveTimeout: parseInt(process.env.LEAVE_TIMEOUT) || 60000, // leave timeout in milliseconds
    defaultVolume: parseInt(process.env.DEFAULT_VOLUME) || 100, // Default volume when bot joins a voice channel
    minVolume: parseInt(process.env.MIN_VOLUME) || 1, // min volume
    maxVolume: parseInt(process.env.MAX_VOLUME) || 100, // max volume
    mongoUri: sanitizeEnvValue(process.env.MONGO_URI) || "", // Direct MongoDB URI (owner/self-hosted mode)
    cloudDb: {
        enabled: parseBoolean(process.env.LAGUKAN_CLOUD_MODE, false),
        apiUrl: sanitizeEnvValue(process.env.LAGUKAN_API_URL),
        installationId: sanitizeEnvValue(process.env.LAGUKAN_INSTALL_ID),
        apiKey: sanitizeEnvValue(process.env.LAGUKAN_API_KEY),
    },
    supportServerUrl: process.env.SUPPORT_SERVER_URL || " ", // your support server url

    // VOICE ACTIVITY LOGGER DETAILS (Logs directly to active Voice Channel Text Chat)
    timezone: validateTimezone(sanitizeEnvValue(process.env.TIMEZONE) || "Asia/Jakarta"),
    voiceLog: {
        enabled: parseBoolean(process.env.VOICE_LOG_ENABLED, true),
    },

    // AUDIO ENGINE MODE: "direct" (built-in @discordjs/voice + DAVE E2EE, no Lavalink) or "lavalink"
    lavalinkEnabled,
    audioEngine: lavalinkEnabled ? "lavalink" : "direct",

    // RAINLINK DETAILS (Used when LAVALINK_ENABLED=true)
    lavalinkSource: process.env.LAVALINK_SOURCE || "sp", // Available Lavalink sources, based on the sources you've enabled in your Lavalink configuration. For example, if you enable the Spotify source, then "sp" will refer to "spsearch". Will be used if "sourceID" option is provided in the play command.
    rainlinkOptions: {
        resume: true, // whether to resume the player after restart
        resumeTimeout: 60, // Lavalink v4 uses seconds
        retryTimeout: 5000, // 5 seconds
        retryCount: Infinity, // infinity or number
        defaultSearchEngine: process.env.DEFAULT_SEARCH_ENGINE || (lavalinkEnabled ? "youtubeMusic" : "mixed"), // default search engine. Available engines: mixed, youtubeMusic, youtube, soundcloud.
        searchFallback: {
            enable: true, // enable search fallback, don't change this if you don't know what you're doing
            engine: process.env.SEARCH_FALLBACK_ENGINE || "youtube", // search fallback engine, this is the engine that will be used when the default search engine fails and the search fallback is enabled. Available engines: youtubeMusic, youtube, and soundcloud
        },
    },
    rainlinkPlugins: [new VoicePlugin()], // rainlink plugins, to add more plugins, just add them to the array. Available plugins: https://github.com/RainyXeon/Rainlink/#-plugins
    rainlinkNodes: [
        {
            name: process.env.LAVALINK_NAME || "Lagukan",
            host: process.env.LAVALINK_HOST || "localhost",
            port: parseInt(process.env.LAVALINK_PORT) || 2333,
            auth: process.env.LAVALINK_PASSWORD || "youshallnotpass",
            secure: parseBoolean(process.env.LAVALINK_SECURE, false),
            driver: process.env.LAVALINK_DRIVER || "lavalink/v4/koinu", // Available drivers based on your Lavalink version: https://github.com/RainyXeon/Rainlink#-drivers
        },
    ],
};

function sanitizeEnvValue(value) {
    if (typeof value !== "string") return "";

    return value
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .trim();
}

function validateTimezone(tz) {
    try {
        Intl.DateTimeFormat("en-GB", { timeZone: tz });
        return tz;
    } catch {
        return "Asia/Jakarta";
    }
}

function parseBoolean(value, defaultValue = false) {
    if (value === undefined || value === null) return defaultValue;
    if (typeof value === "boolean") return value;

    const normalized = sanitizeEnvValue(String(value)).toLowerCase();
    if (!normalized) return defaultValue;

    switch (normalized) {
        case "true":
        case "1":
        case "yes":
        case "on":
            return true;
        case "false":
        case "0":
        case "no":
        case "off":
            return false;
        default:
            return defaultValue;
    }
}

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
