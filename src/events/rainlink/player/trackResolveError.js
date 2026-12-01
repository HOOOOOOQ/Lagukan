const { EmbedBuilder } = require("discord.js");
const {
    PLAYER_STATE_DESTROYED,
    isGuildManuallyDisconnected,
    isGuildLeavingInProgress,
} = require("../../../functions/voiceSessionManager.js");
const { recordPlaybackFailure } = require("../../../functions/nodeHealthManager.js");
const { cleanupNowPlayingMessage } = require("../../../functions/nowPlayingManager.js");
const { onTrackSessionFailed } = require("../../../functions/musicStatsEngine.js");
const Logger = require("../../../utils/logger");

/**
 * Turns the raw extractor error into a short, actionable sentence for Discord users.
 * Raw errors can be hundreds of characters long (one entry per extractor tier).
 */
function buildActionableFailureReason(message) {
    const raw = String(message || "").trim();
    if (!raw) return "Unknown audio extraction error.";

    if (/not a bot|bot check|sign in to confirm|login_required/i.test(raw)) {
        return "YouTube memblokir IP server ini (bot check). Admin: set `YTDLP_COOKIES_FILE` (cookies YouTube) atau `YTDLP_PROXY`/`YOUTUBE_PROXY`, lalu coba lagi.";
    }
    if (/no stream extractor available|yt-dlp is not installed|yt-dlp tidak/i.test(raw)) {
        return "yt-dlp belum terpasang di server. Jalankan `pip install -U yt-dlp` (Termux: `pkg install python && pip install -U yt-dlp`) lalu restart bot.";
    }
    if (/ffmpeg missing|ffmpeg is not installed/i.test(raw)) {
        return "FFmpeg belum terpasang di server. Install dengan `apt install ffmpeg` / `pkg install ffmpeg` lalu restart bot.";
    }
    if (/age[- ]restricted|confirm your age/i.test(raw)) {
        return "Video ini dibatasi umur. Gunakan cookies akun YouTube yang sudah terverifikasi.";
    }
    if (/unavailable|private video|removed by the uploader/i.test(raw)) {
        return "Video ini tidak tersedia, privat, atau sudah dihapus.";
    }
    if (/timed out|timeout/i.test(raw)) {
        return "Server audio timeout. Coba lagi atau pilih sumber lain (SoundCloud/Audius).";
    }

    const firstSentence = raw
        .split(/\s\[tried:/)[0]
        .replace(/^yt-dlp(?: -g)?:\s*/i, "")
        .trim();
    return firstSentence.length > 220 ? `${firstSentence.slice(0, 217)}...` : firstSentence;
}

module.exports = async (client, player, track, message) => {
    if (
        !player ||
        player.state === PLAYER_STATE_DESTROYED ||
        player.sudoDestroy ||
        isGuildManuallyDisconnected(client, player.guildId) ||
        isGuildLeavingInProgress(player.guildId)
    ) {
        return;
    }

    const wasAwaitingInitialStart = Boolean(player._awaitingInitialTrackStart);
    const guild = client.guilds.cache.get(player.guildId);
    Logger.music("error", `Track resolve error in ${guild?.name || "Unknown"}`, {
        guildId: player.guildId,
        userId: track?.requester?.id,
        command: "trackResolveError",
        playerStatus: `playing=${player.playing},queue=${player.queue?.size || 0}`,
        nodeStatus: player.node?.options?.name || "Lavalink",
        errorMessage: message || "Track load/resolve failed",
    });

    await onTrackSessionFailed(client, player, track).catch(() => {});
    await cleanupNowPlayingMessage(player, true);

    const breaker = recordPlaybackFailure(player.guildId, client.user?.id);
    const channel = client.channels.cache.get(player.textId);
    const embed = new EmbedBuilder().setColor(client.config.embedColor);

    if (breaker.tripped) {
        player.queue.clear();
        embed.setDescription("Too many consecutive tracks failed to resolve. Queue has been stopped safely.");
        if (channel) await channel.send({ embeds: [embed] }).catch(() => {});
        if (player.state !== PLAYER_STATE_DESTROYED && !player.sudoDestroy) {
            await Promise.resolve(player.stop()).catch(() => {});
        }
        return;
    }

    // Note: RainlinkPlayer#play() automatically advances to the next track or emits queueEmpty on trackResolveError
    if (wasAwaitingInitialStart && player.queue.isEmpty) {
        return;
    }

    const reason = buildActionableFailureReason(message);
    if (!player.queue.isEmpty) {
        embed.setDescription(
            `Could not resolve audio for **${track?.title || "track"}**. Advancing to the next song...\n> ${reason}`,
        );
        if (channel) await channel.send({ embeds: [embed] }).catch(() => {});
    } else {
        embed.setDescription(`Could not resolve audio for **${track?.title || "track"}** and queue is empty.\n> ${reason}`);
        if (channel) await channel.send({ embeds: [embed] }).catch(() => {});
    }
};

module.exports.buildActionableFailureReason = buildActionableFailureReason;

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
