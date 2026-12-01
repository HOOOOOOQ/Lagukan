const test = require("node:test");
const assert = require("node:assert/strict");
const ChildProcess = require("node:child_process");
const Fs = require("node:fs");
const Os = require("node:os");
const Path = require("node:path");

const tmpRoot = Fs.mkdtempSync(Path.join(Os.tmpdir(), "lagukan-ytdlp-"));
const fakeBin = Path.join(tmpRoot, "yt-dlp");
const dataDir = Path.join(tmpRoot, "data");

const FAKE_SCRIPT = `#!/usr/bin/env node
const args = process.argv.slice(2);
const out = (text) => process.stdout.write(text);
const err = (text) => process.stderr.write(text);

if (args.includes("--version")) {
    out("2026.01.15\\n");
    process.exit(0);
}

if (process.env.FAKE_UNSUPPORTED_JS === "1" && args.includes("--js-runtimes")) {
    err("no such option: --js-runtimes\\n");
    process.exit(2);
}

if (process.env.FAKE_BOT_CHECK === "1") {
    err("ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. Use --cookies for the authentication.\\n");
    process.exit(1);
}

if (args.includes("--dump-single-json")) {
    if (args.includes("--flat-playlist")) {
        out(JSON.stringify({
            entries: [
                { id: "abc12345678", title: "Fake Song", uploader: "Fake Artist", duration: 210, webpage_url: "https://www.youtube.com/watch?v=abc12345678" },
                { id: "def98765432", title: "Second Song", uploader: "Other Artist", duration: 180, webpage_url: "https://www.youtube.com/watch?v=def98765432" },
            ],
        }));
    } else {
        out(JSON.stringify({ id: "abc12345678", title: "Fake Song", uploader: "Fake Artist", duration: 210, thumbnail: "https://img.example/1.jpg" }));
    }
    process.exit(0);
}

if (args.includes("-g")) {
    if (process.env.FAKE_NO_URL === "1") {
        err("ERROR: [youtube] abc: Unsupported URL\\n");
        process.exit(1);
    }
    out("https://rr1.googlevideo.com/videoplayback?expire=1\\n");
    process.exit(0);
}

if (args.includes("-o") && args.includes("-")) {
    out("FAKE_AUDIO_BYTES");
    setTimeout(() => process.exit(0), 20);
    process.exit(0);
}

out("");
process.exit(0);
`;

Fs.mkdirSync(tmpRoot, { recursive: true });
Fs.writeFileSync(fakeBin, FAKE_SCRIPT, { mode: 0o755 });
Fs.chmodSync(fakeBin, 0o755);

process.env.YTDLP_PATH = fakeBin;
process.env.YTDLP_DATA_DIR = dataDir;
process.env.YTDLP_AUTO_INSTALL = "false";

const ytdlp = require("../src/functions/directAudio/ytdlpEngine.js");

function resetEnv() {
    delete process.env.YTDLP_COOKIES;
    delete process.env.YTDLP_COOKIES_FILE;
    delete process.env.YTDLP_EXTRACTOR_ARGS;
    delete process.env.YTDLP_EXTRA_ARGS;
    delete process.env.YTDLP_PROXY;
    delete process.env.YOUTUBE_PROXY;
    delete process.env.YOUTUBE_COOKIE;
    delete process.env.FAKE_BOT_CHECK;
    delete process.env.FAKE_NO_URL;
    delete process.env.FAKE_UNSUPPORTED_JS;
    ytdlp.__resetForTest();
}

test.after(() => {
    try {
        Fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
        // Ignore cleanup failure
    }
});

test("ytdlpEngine resolves an installed yt-dlp binary and reports its version", () => {
    resetEnv();
    assert.equal(ytdlp.resolveYtDlpPath(), fakeBin);
    assert.equal(ytdlp.getYtDlpVersion(), "2026.01.15");
    const status = ytdlp.getYtDlpStatus();
    assert.equal(status.available, true);
    assert.equal(status.version, "2026.01.15");
    assert.equal(status.cookies, "none");
    assert.match(status.playerClients, /tv/);
});

test("ytdlpEngine builds hardened arguments with player clients, cookies, and proxy", () => {
    resetEnv();
    process.env.YTDLP_PLAYER_CLIENTS = "tv, web_embedded";
    const cookieText = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t9999999999\tSID\tabc\n";
    process.env.YTDLP_COOKIES = Buffer.from(cookieText).toString("base64");
    process.env.YTDLP_PROXY = "http://127.0.0.1:8080";
    ytdlp.__resetForTest();

    const cookiePath = ytdlp.resolveYtDlpCookieFile();
    assert.ok(cookiePath && Fs.existsSync(cookiePath), "inline cookies should be written to disk");
    assert.match(Fs.readFileSync(cookiePath, "utf8"), /Netscape HTTP Cookie File/);

    const args = ytdlp.buildYtDlpArgs(["-f", "bestaudio", "-g", "https://www.youtube.com/watch?v=abc"]);
    assert.equal(args[args.indexOf("--extractor-args") + 1], "youtube:player_client=tv,web_embedded");
    assert.equal(args[args.indexOf("--cookies") + 1], cookiePath);
    assert.equal(args[args.indexOf("--proxy") + 1], "http://127.0.0.1:8080");
    assert.ok(args.includes("--no-warnings"));
    assert.ok(args.includes("--retries"));
    assert.equal(args[args.length - 1], "https://www.youtube.com/watch?v=abc");
});

test("ytdlpEngine search returns parsed entries and preserves errors", async () => {
    resetEnv();
    const ok = await ytdlp.searchYtDlp("fake song", { limit: 2 });
    assert.equal(ok.error, null);
    assert.equal(ok.entries.length, 2);
    assert.equal(ok.entries[0].title, "Fake Song");

    process.env.FAKE_BOT_CHECK = "1";
    const blocked = await ytdlp.searchYtDlp("fake song", { limit: 2 });
    assert.equal(blocked.entries.length, 0);
    assert.equal(blocked.error.code, "BOT_CHECK");
    assert.match(blocked.error.hint, /cookies/i);
});

test("ytdlpEngine opens a seekable direct media URL through -g before piping", async () => {
    resetEnv();
    const opened = await ytdlp.openYtDlpAudioStream("https://www.youtube.com/watch?v=abc", {
        startTimeMs: 5000,
        deadline: Date.now() + 15000,
    });
    assert.equal(opened.viaYtDlp, true);
    assert.equal(opened.inputStream, null);
    assert.match(opened.directUrl, /^https:\/\/rr1\.googlevideo\.com\//);

    process.env.FAKE_NO_URL = "1";
    ytdlp.__resetForTest();
    const piped = await ytdlp.openYtDlpAudioStream("https://www.youtube.com/watch?v=abc", {
        startTimeMs: 0,
        deadline: Date.now() + 15000,
    });
    assert.equal(piped.directUrl, null);
    assert.equal(piped.alreadySeekedInSource, false);
    const chunks = [];
    for await (const chunk of piped.inputStream) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString("utf8"), "FAKE_AUDIO_BYTES");
    piped.cleanupExtras();
});

test("ytdlpEngine surfaces bot-check errors with an actionable hint", async () => {
    resetEnv();
    process.env.FAKE_BOT_CHECK = "1";
    ytdlp.__resetForTest();
    await assert.rejects(
        () =>
            ytdlp.openYtDlpAudioStream("https://www.youtube.com/watch?v=abc", {
                deadline: Date.now() + 15000,
            }),
        (err) => {
            assert.equal(err.code, "BOT_CHECK");
            assert.match(err.hint, /YTDLP_COOKIES_FILE|YOUTUBE_PROXY/);
            return true;
        },
    );

    const summarized = ytdlp.describeYtDlpFailure([
        "yt-dlp: Sign in to confirm you're not a bot",
        "ytdl-core: Sign in to confirm you're not a bot",
    ]);
    assert.match(summarized, /YTDLP_COOKIES_FILE/);
    assert.doesNotMatch(summarized, /\|/);
});

test("ytdlpEngine retries without flags unsupported by older binaries", async () => {
    resetEnv();
    process.env.FAKE_UNSUPPORTED_JS = "1";
    ytdlp.__resetForTest();

    const args = ytdlp.buildYtDlpArgs(["-g", "https://www.youtube.com/watch?v=abc"]);
    assert.ok(args.includes("--js-runtimes"), "new binaries should get the node JS runtime flag");

    const result = await ytdlp.runYtDlp(args, { timeoutMs: 10000 });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /googlevideo/);
});

test("ytdlpEngine classifies common extractor failures", () => {
    resetEnv();
    assert.equal(ytdlp.parseYtDlpError("ERROR: [youtube] x: Sign in to confirm you're not a bot").code, "BOT_CHECK");
    assert.equal(ytdlp.parseYtDlpError("ERROR: [youtube] x: Video unavailable").code, "UNAVAILABLE");
    assert.equal(ytdlp.parseYtDlpError("ERROR: [youtube] x: This video is age-restricted").code, "AGE_RESTRICTED");
    assert.equal(ytdlp.parseYtDlpError("ERROR: requested format is not available").code, "NO_FORMAT");
    assert.equal(ytdlp.parseYtDlpError("ERROR: Unable to download webpage: timed out").code, "NETWORK");
    assert.equal(ytdlp.parseYtDlpError("ERROR: Unsupported URL: foo").code, "UNSUPPORTED_URL");
    assert.equal(ytdlp.parseYtDlpError("ERROR: something else").code, "UNKNOWN");
});

test("trackResolveError turns raw extractor walls of text into short actionable reasons", () => {
    const { buildActionableFailureReason } = require("../src/events/rainlink/player/trackResolveError.js");
    const botCheck = buildActionableFailureReason(
        "Unable to open YouTube audio stream: YouTube blocked this server's IP (bot check) [tried: ytdl-core: Sign in to confirm you're not a bot]",
    );
    assert.match(botCheck, /YTDLP_COOKIES_FILE/);
    assert.ok(botCheck.length < 300);

    const unavailable = buildActionableFailureReason("Unable to open YouTube audio stream (Video unavailable)");
    assert.match(unavailable, /tidak tersedia/i);

    const install = buildActionableFailureReason(
        "No stream extractor available for non-YouTube URL (deezer). Install yt-dlp to stream it directly.",
    );
    assert.match(install, /pip install -U yt-dlp/);

    const long = buildActionableFailureReason(`${"x".repeat(500)}`);
    assert.ok(long.length <= 220);
});
