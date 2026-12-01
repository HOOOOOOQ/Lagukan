#!/usr/bin/env node
/**
 * Installs (or repairs) the yt-dlp binary used by the Direct audio engine.
 *
 * Usage:
 *   npm run setup:ytdlp
 */

const { ensureYtDlpBinary, getYtDlpStatus, logYtDlpStatus } = require("../src/functions/directAudio/ytdlpEngine.js");

(async () => {
    const binary = await ensureYtDlpBinary({ allowDownload: true });
    if (!binary) {
        logYtDlpStatus();
        console.error("\n❌ yt-dlp belum bisa dipasang otomatis.");
        console.error("   Pasang manual lalu jalankan ulang perintah ini:");
        console.error("     • Linux  : sudo apt install -y yt-dlp   (atau pip install -U yt-dlp)");
        console.error("     • Termux : pkg install python && pip install -U yt-dlp");
        console.error("     • Docker : sudah otomatis ada di image resmi");
        process.exit(1);
    }

    console.log(`\n✅ yt-dlp siap: ${binary}`);
    const status = logYtDlpStatus();
    console.log(`   versi          : ${status.version || "unknown"}`);
    console.log(`   player clients : ${status.playerClients}`);
    console.log(`   cookies        : ${status.cookies}`);
    console.log(`   proxy          : ${status.proxy ? "on" : "off"}`);
    if (status.cookies === "none") {
        console.log(
            "\n💡 Jika YouTube menolak IP server (\"Sign in to confirm you're not a bot\"), set YTDLP_COOKIES_FILE.",
        );
    }
})();

/**
 * Project: Lagukan Music Bot
 * Repository: https://github.com/HOOOOOOQ/Lagukan
 */
