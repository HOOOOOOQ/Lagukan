<p align="center">
<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&height=200&section=header&text=666%20MUSIC&fontSize=80&fontAlignY=35&animation=twinkling&fontColor=gradient"/>
</p>

<h1 align="center">666 MUSIC</h1>

<p align="center">
  Shard-ready Discord music bot powered by a built-in Direct Voice Engine (no Lavalink required) or optional Lavalink v4, built with Discord.js v14.
</p>

<p align="center">

[![Version][version-shield]][version-url] [![MIT License][license-shield]][license-url] [![Contributors][contributors-shield]][contributors-url] [![Stargazers][stars-shield]][stars-url] [![Forks][forks-shield]][forks-url] [![Watchers][watchers-shield]][watchers-url] [![Issues][issues-shield]][issues-url] [![Node Version][node-shield]](#-requirements) [![Discord.js][discordjs-shield]](https://discord.js.org/#/docs/discord.js/main/general/welcome) [![Rainlink][rainlink-shield]](https://www.npmjs.com/package/rainlink)

</p>

## `🧭` Table of Contents

- [Quick Start](#-quick-start)
- [Main Features](#-main-features)
- [Requirements](#-requirements)
- [Command Overview](#-command-overview)
- [Environment Variables](#-environment-variables)
- [Configuration Notes](#-configuration-notes)
- [Installation (Local)](#-installation-local)
- [Installation (Docker)](#-installation-docker)
- [Permissions Needed](#-permissions-needed)
- [Troubleshooting](#-troubleshooting)
- [Contributing](#-contributing)
- [Contributors](#-contributors)
- [Support the Project](#-support-the-project)
- [License](#-license)

## `⚡` Quick Start

1. Clone and install:

```bash
git clone https://github.com/HOOOOOOQ/Lagukan.git
cd Lagukan
npm install
```

2. Create env file:

```bash
cp .env.example .env
```

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

3. Fill all required keys in `.env` (`TOKEN`, `MONGO_URI`, etc. — **no Lavalink server required by default!**).
4. Add your dev ID in `src/settings/config.js`.
5. Start MongoDB (or use Cloud Mode via `web-installer/`).
6. Run **666 MUSIC**:

```bash
npm start
```

## `📢` Main Features

- ☑️ Discord.js v14 + `discord-hybrid-sharding` architecture (auto shard/cluster mode)
- ☑️ **Built-in Direct Voice Engine (`AUDIO_ENGINE=direct` / `LAVALINK_ENABLED=false`, default)** — streams directly via `@discordjs/voice` with Discord **DAVE E2EE (`@snazzah/davey`)**, FFmpeg audio filters/seeking, multi-source `mixed` discovery (Spotify, YouTube, SoundCloud, YouTube Music, Deezer, Audius, Bandcamp), BotGuard PO-token minting, Invidious/Piped edge streaming, external MP3/Cobalt converter fallback, and automatic cross-platform mirror fallback without needing Java or an external Lavalink server
- ☑️ Optional external Lavalink mode (`LAVALINK_ENABLED=true`) via Rainlink (`v3` / `v4`)
- ☑️ Full slash command music suite: play, queue, skip, loop, filter, seek, volume, etc.
- ☑️ Interactive now-playing controller with buttons (pause/resume, volume, loop, shuffle, previous, skip, stop)
- ☑️ Queue pagination with button-based navigation
- ☑️ automatic 24/7 mode with reconnect persistence per bot and guild
- ☑️ Autoplay toggle (`/autoplay`) with YouTube recommendation fallback behavior
- ☑️ Per-user ban system and maintenance mode (developer `@BotMention` commands)
- ☑️ MongoDB-backed guild/user state with periodic sync
- ☑️ Lyrics lookup for current song (`/lyric`)
- ☑️ Voice Channel Activity Logger (`Joined` & `Leaving` directly in active Voice Channel Text Chat) with per-guild settings (`/voicelog`)
- ☑️ Automatic voice channel status for the current track (requires `Set Voice Channel Status`)
- ☑️ Multi-bot safe architecture (zero shared text prefixes; slash commands & interactions scoped strictly per bot application)
- ☑️ Termux Android Standalone Mode (`npm run start:termux`) & Web Installer (`web-installer/`)
- ☑️ Auto-leave timeout when inactive/alone (configurable)

## `📌` Requirements

- Node.js **20.19+** (LTS) ([Download / Docs](https://nodejs.org/en/download))
- **FFmpeg** (strongly recommended for seeking, 16 real-time audio filters, and AAC/MP3/MP4 playback — bundled optionally via `ffmpeg-static` or installed via system `apt` / `brew` / `pkg install ffmpeg`)
- MongoDB **5+** ([MongoDB Community Download](https://www.mongodb.com/try/download/community)) or Cloud DB via `web-installer/`
- Discord bot token ([Discord Developer Portal Guide](https://discordjs.guide/preparations/setting-up-a-bot-application.html))
- **yt-dlp** (recommended for Direct mode — the bot auto-downloads it to `./bin/yt-dlp` on first run, or install it with `pip install -U yt-dlp` / `sudo apt install yt-dlp` / `pkg install yt-dlp`)
- **Lavalink server + Java 17+** *(Optional — only needed if you set `LAVALINK_ENABLED=true`)*

## `🎛️` Command Overview

| Group | Commands |
| --- | --- |
| General | `/help`, `/ping` |
| Music | `/play`, `/search`, `/queue`, `/nowplaying`, `/skip`, `/previous`, `/pause`, `/resume`, `/stop`, `/seek`, `/remove`, `/clear`, `/shuffle`, `/loop`, `/filter`, `/volume`, `/join`, `/leave`, `/lyric`, `/lyrics`, `/radio`, `/sleep`, `/musicparty` |
| Playlist & Profile | `/playlist`, `/favorite`, `/history`, `/musicprofile`, `/musicrank`, `/wrapped`, `/musicleaderboard` |
| Games & Premium | `/guessthesong`, `/musicbattle`, `/premium` |
| Settings & DJ | `/autoplay`, `/dj`, `/musicconfig`, `/musicrequest-config`, `/voicelog` |

### Developer Mention Commands (Ops)

- `@Bot ban`, `@Bot unban`, `@Bot maintenance`, `@Bot lavalink`, `@Bot eval`, `@Bot restart`
- Loaded from `src/commands/message/dev` (addressed explicitly by mentioning a specific bot so multiple bots never respond simultaneously)
- Intended for developer/admin use only (requires your Discord user ID in `dev` array in `src/settings/config.js`)

## `🔧` Environment Variables

Create a `.env` file from `.env.example`.

### General

| Key                  | Default     | Purpose                                   |
| -------------------- | ----------- | ----------------------------------------- |
| `BOT_NAME`           | `666 MUSIC` | Discord bot name                          |
| `TOKEN`              | -           | Discord bot token                         |
| `EMBED_COLOR`        | `5865F2`    | Embed hex color (without `#`)             |
| `LEAVE_TIMEOUT`      | `60000`     | Inactivity timeout before leaving VC (ms) |
| `DEFAULT_VOLUME`     | `100`       | Initial player volume                     |
| `MIN_VOLUME`         | `1`         | Minimum volume                            |
| `MAX_VOLUME`         | `100`       | Maximum volume                            |
| `MONGO_URI`          | -           | MongoDB connection string                 |
| `SUPPORT_SERVER_URL` | -           | Support button URL                        |
| `DEBUG`              | `false`     | Enable debug logs when `true`             |

### Voice Activity Logger

| Key                 | Default        | Purpose                                                                            |
| ------------------- | -------------- | ---------------------------------------------------------------------------------- |
| `VOICE_LOG_ENABLED` | `true`         | Enable/disable Voice Activity Logger in active Voice Channel Chat (`true`/`false`) |
| `TIMEZONE`          | `Asia/Jakarta` | Timezone for voice log timestamps (e.g. WIB)                                       |

### Audio Engine & Optional Lavalink Connection

| Key                 | Default             | Purpose                                                                     |
| ------------------- | ------------------- | --------------------------------------------------------------------------- |
| `AUDIO_ENGINE`      | `direct`            | Audio engine mode: `direct` (no Lavalink needed) or `lavalink`              |
| `LAVALINK_ENABLED`  | `false`             | Enable external Lavalink server instead of built-in Direct Voice Engine     |
| `LAVALINK_NAME`     | `Lagukan`           | Node name (only used when `LAVALINK_ENABLED=true`)                          |
| `LAVALINK_HOST`     | `localhost`         | Lavalink host (only used when `LAVALINK_ENABLED=true`)                      |
| `LAVALINK_PORT`     | `2333`              | Lavalink port (only used when `LAVALINK_ENABLED=true`)                      |
| `LAVALINK_PASSWORD` | `youshallnotpass`   | Lavalink password (only used when `LAVALINK_ENABLED=true`)                  |
| `LAVALINK_SECURE`   | `false`             | Use secure connection (`true` / `false`)                                    |
| `LAVALINK_DRIVER`   | `lavalink/v4/koinu` | Rainlink driver for your Lavalink version                                   |

### Rainlink Search

| Key                      | Default        | Purpose                           |
| ------------------------ | -------------- | --------------------------------- |
| `LAVALINK_SOURCE`        | `sp`           | Source ID used for `/play` search |
| `DEFAULT_SEARCH_ENGINE`  | `mixed`        | Primary search engine (`mixed`, `youtube`, `youtubeMusic`, `soundcloud`, `audius`) |
| `SEARCH_FALLBACK_ENGINE` | `youtube`      | Fallback search engine            |

### Optional Direct Voice Anti-Bot & Converter Settings

| Key                    | Default | Purpose                                                                             |
| ---------------------- | ------- | ----------------------------------------------------------------------------------- |
| `YTDLP_PATH`           | -       | Explicit yt-dlp binary path (auto-detected / auto-downloaded to `./bin/yt-dlp`)     |
| `YTDLP_AUTO_INSTALL`   | `true`  | Download the official yt-dlp binary automatically when it is missing               |
| `YTDLP_COOKIES_FILE`   | -       | **Recommended on VPS**: Netscape `cookies.txt` used by yt-dlp to clear bot checks   |
| `YTDLP_COOKIES`        | -       | Raw Netscape cookie text (or its base64) written to `./data/yt-dlp-cookies.txt`     |
| `YTDLP_PLAYER_CLIENTS` | `tv,android_vr,web_embedded,mweb` | YouTube player clients tried by yt-dlp                    |
| `YTDLP_PROXY`          | -       | HTTP/HTTPS/SOCKS proxy used by yt-dlp (falls back to `YOUTUBE_PROXY`)               |
| `YTDLP_EXTRA_ARGS`     | -       | Extra yt-dlp CLI flags (e.g. a PO-token provider extractor-args string)             |
| `YOUTUBE_COOKIE`       | -       | Optional YouTube cookie header string or Netscape `cookies.txt` path                |
| `YOUTUBE_PROXY`        | -       | Optional HTTP/HTTPS proxy URL if your hosting VPS IP triggers YouTube bot checks   |
| `COBALT_API_URL`       | -       | Optional self-hosted or authorized Cobalt v10 instance URL for audio conversion     |
| `COBALT_API_KEY`       | -       | Optional Cobalt API key (`Api-Key` or `Bearer` token)                               |
| `YT_MP3_API_URL`       | -       | Optional external YouTube-to-MP3 API endpoint (`{url}` placeholder or `?url=...`)   |
| `SOUNDCLOUD_CLIENT_ID` | -       | Optional explicit SoundCloud v2 `client_id` (auto-discovered and validated if empty) |

> Notes:
>
> - Spotify/Apple/Deezer/Others source support depends on your Lavalink plugins and Lavalink server configuration.

## `⚙️` Configuration Notes

### 1) Developer IDs

Edit `src/settings/config.js`:

```js
dev: ["123456789012345678"],
```

These IDs can access developer-only flows and bypass maintenance lock.

### 2) Emoji Mapping

Customize player and pagination emojis in `src/settings/emoji.js`.

### 3) Lavalink Source IDs

`LAVALINK_SOURCE` should match source IDs enabled in Lavalink.

Examples:

- `yt` -> YouTube search (`ytsearch`)
- `ytm` -> YouTube Music search (`ytmsearch`)
- `sc` -> SoundCloud search (`scsearch`)
- `sp` -> Spotify search (`spsearch`) when plugin/source is enabled
- `am` -> Apple Music search (`amsearch`) when plugin/source is enabled
- `dz` -> Deezer search (`dzsearch`) when plugin/source is enabled

> Use only IDs supported by your Lavalink server/plugins.
>
> LavaSrc reference (supported URLs & queries): [https://github.com/topi314/LavaSrc?tab=readme-ov-file#supported-urls-and-queries](https://github.com/topi314/LavaSrc?tab=readme-ov-file#supported-urls-and-queries)

## `🚀` Installation (Local)

1. Clone repository:

```bash
git clone https://github.com/HOOOOOOQ/Lagukan.git
cd Lagukan
```

2. Install dependencies:

```bash
npm install
```

3. Configure environment:

```bash
cp .env.example .env
```

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

4. Fill all required keys in `.env`
5. Configure developer IDs in `src/settings/config.js`
6. Start MongoDB (and Lavalink only if `LAVALINK_ENABLED=true`)
7. Start **666 MUSIC**:

```bash
npm start
```

## `🐳` Installation (Docker)

This repository includes:

- `Dockerfile` for the 666 MUSIC bot image (with FFmpeg pre-installed for Direct Voice playback)
- `docker-compose.yml` for 666 MUSIC bot + MongoDB

### Important

- By default (`LAVALINK_ENABLED=false`), **666 MUSIC runs standalone without any Lavalink container or server**.
- To optionally connect an external Lavalink server, set `LAVALINK_ENABLED=true` and `LAVALINK_HOST` (`host.docker.internal` is used as compose default).

### Run

```bash
docker compose up -d --build
```

### Stop

```bash
docker compose down
```

### Automatic voice channel music status

The bot shows the playing track in its voice channel status and updates it when paused or resumed. This replaces an existing channel status when playback starts. The default emoji is `:Spotify1:`: the bot looks for it in the current server first, then among its cached emojis if there is exactly one match. Set `VOICE_STATUS_EMOJI` to another name (such as `:music:`) or a full Discord custom emoji such as `<a:music:123456789012345678>` to select an exact emoji. If no unique match is available or Discord rejects the custom emoji with a validation error, the bot uses 🎵. The emoji must be usable by the bot (including external emoji permissions where applicable), and custom emoji rendering in voice status depends on Discord. Set `VOICE_STATUS_ENABLED=false` to disable the feature. The bot needs **Set Voice Channel Status**; **Manage Channels** is additionally required when clearing a status after it has disconnected. The bot attempts to clear only its own status when a queue ends or the player leaves, and skips clearing if it cannot verify the latest status via Discord's gateway. Coordination between independent bot processes is not guaranteed.

## `🔐` Permissions Needed

At minimum, ensure **666 MUSIC** can:

- `ViewChannel`
- `SendMessages`
- `EmbedLinks`
- `ReadMessageHistory`
- `Connect`
- `Speak`

For stage channels, also allow:

- `RequestToSpeak`
- `PrioritySpeaker`

## `🧪` Troubleshooting

- **Bot offline**: verify `TOKEN` and intents in Discord Developer Portal
- **No music playback / filters unavailable**: ensure `ffmpeg` is installed (`ffmpeg -version`), or if `LAVALINK_ENABLED=true`, verify Lavalink host/port/password/driver and Java/Lavalink logs
- **`Sign in to confirm you're not a bot` / `Unable to open YouTube audio stream`**: YouTube blocks datacenter/VPS IPs. Fix it (in order):
  1. `pip install -U yt-dlp` (or let the bot auto-install it), then restart — yt-dlp is the primary extractor and rotates player clients automatically.
  2. Export a `cookies.txt` from a throwaway YouTube account (browser extension "Get cookies.txt"), put it on the server, and set `YTDLP_COOKIES_FILE=/path/cookies.txt`.
  3. Use a residential/mobile proxy: `YTDLP_PROXY=http://user:pass@host:port` (or `YOUTUBE_PROXY`).
  4. Prefer open sources that never bot-check: `DEFAULT_SEARCH_ENGINE = soundcloud` (or `audius`). `/play` also falls back to SoundCloud/Audius mirrors automatically when YouTube fails.
- **`yt-dlp is not installed`**: run `pip install -U yt-dlp` (Termux: `pkg install python && pip install -U yt-dlp`), or check that `./bin/yt-dlp` exists and is executable.
- **Autoplay not working**: autoplay currently depends on YouTube track context
- **Leaves VC too quickly**: increase `LEAVE_TIMEOUT` or configure automatic 24/7
- **No DB persistence**: verify `MONGO_URI` connectivity
- **Missing debug output**: set `DEBUG=true`

## 💖 Support the Project

If you find **666 MUSIC** useful, consider starring the repository and supporting continued development:

<p align="center">
  <a href="https://github.com/HOOOOOOQ/Lagukan">
    <img src="https://img.shields.io/badge/GitHub-Star_Repository-181717?style=for-the-badge&logo=github" alt="Star Repository"/>
  </a>
  <a href="https://github.com/sponsors/HOOOOOOQ">
    <img src="https://img.shields.io/badge/GitHub_Sponsors-Support-ea4aaa?style=for-the-badge&logo=github-sponsors" alt="GitHub Sponsors"/>
  </a>
</p>

## `🤝` Contributing

Contributions are welcome.

- Read [CONTRIBUTING.md](CONTRIBUTING.md) for contribution flow and standards.
- Open an issue before major changes.
- Keep pull requests focused and clearly described.

## `👥` Contributors

<a href="https://github.com/HOOOOOOQ/Lagukan/graphs/contributors">
  <img src="https://contributors-img.web.app/image?repo=HOOOOOOQ/Lagukan" />
</a>

## `🔐` License

This project is licensed under the [MIT License](https://github.com/HOOOOOOQ/Lagukan/blob/main/LICENSE).

---

<p align="center">
  <b>666 MUSIC</b><br/>
  <sub>666 MUSIC • Built for Excellence</sub>
</p>

<p align="center">
<img src="https://capsule-render.vercel.app/api?type=waving&color=gradient&height=100&section=footer"/>
</p>

[version-shield]: https://img.shields.io/github/package-json/v/HOOOOOOQ/Lagukan?style=for-the-badge
[contributors-shield]: https://img.shields.io/github/contributors/HOOOOOOQ/Lagukan.svg?style=for-the-badge
[contributors-url]: https://github.com/HOOOOOOQ/Lagukan/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/HOOOOOOQ/Lagukan.svg?style=for-the-badge
[forks-url]: https://github.com/HOOOOOOQ/Lagukan/network/members
[watchers-shield]: https://img.shields.io/github/watchers/HOOOOOOQ/Lagukan?style=for-the-badge
[watchers-url]: https://github.com/HOOOOOOQ/Lagukan
[stars-shield]: https://img.shields.io/github/stars/HOOOOOOQ/Lagukan.svg?style=for-the-badge
[stars-url]: https://github.com/HOOOOOOQ/Lagukan/stargazers
[issues-shield]: https://img.shields.io/github/issues/HOOOOOOQ/Lagukan.svg?style=for-the-badge
[issues-url]: https://github.com/HOOOOOOQ/Lagukan/issues
[license-shield]: https://img.shields.io/github/license/HOOOOOOQ/Lagukan.svg?style=for-the-badge
[license-url]: https://github.com/HOOOOOOQ/Lagukan/blob/main/LICENSE
[version-url]: https://github.com/HOOOOOOQ/Lagukan/blob/main/package.json
[node-shield]: https://img.shields.io/badge/Node-18%2B-43853d?logo=node.js&logoColor=white&style=for-the-badge
[discordjs-shield]: https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white&style=for-the-badge
[rainlink-shield]: https://img.shields.io/badge/Lavalink%20Client-Rainlink-00bcd4?style=for-the-badge

### Automatic 24/7 voice

Existing enabled `Auto247Config` records are retained and loaded by bot application ID and guild ID. To provision a new bot, set `AUTO247_CHANNELS` in **that bot's** environment to a JSON object mapping guild IDs to voice channel IDs, for example `AUTO247_CHANNELS={"123456789012345678":"234567890123456789"}`. The bot stores these mappings in MongoDB with auto-reconnect enabled on startup. Each bot must use its own voice channel configuration. Remove or edit the corresponding database record to disable or change it; if the environment variable is still present, it provisions the record again on the next sync. MongoDB and the bot hosting process must remain available. After fast 24/7 reconnect attempts fail, retries continue every 5 minutes; closed Lavalink nodes also retry in bounded bursts after a cooldown. Playback queues are not persisted across process restarts.

### Image-based Discord messages

Bot messages and slash-command responses are rendered as PNG cards. Joined and Leaving voice activity logs remain native Discord embeds and require **Embed Links** in voice chat. Grant the bot **Attach Files** wherever it sends PNG cards. Interactive buttons, select menus, modal inputs, and Discord's own UI remain native Discord components. Text inside the generated image cannot be copied, searched, or clicked; each generated attachment includes a limited text description for screen readers. If rendering fails or the Discord attachment limit is exceeded, the original text/embed is used as a fallback. Technical logs remain in server logs.

The Black × Crimson cards use local Inter fonts. Joined and Leaving cards display the user's Discord avatar when it can be fetched; otherwise they show a generic user icon. Avatar images are fetched only from Discord's CDN, and animated avatars appear as a static image. The player, profile, and leaderboard cards combine their details into one image when possible, so Discord does not display two image tiles side by side. PNGs are static: animations and hover effects are not available inside the image. The player image is refreshed with the existing dashboard updates (progress updates are throttled to at least 15 seconds), not animated continuously. Queue artwork is fetched only from supported HTTPS artwork CDNs and falls back to a music icon when unavailable.
