# Sonora

A self-hosted music app: search any song, artist, or album and Sonora finds it across live public catalogs, then **streams it through your own server** — every audio byte is proxied by `server.js`, never hotlinked from the browser. Full-length streams come from Audius, Internet Archive (CC / live), optional Jamendo and your own files; mainstream hits play as official 30-second previews, with **Play full version** to swap in the closest full-length match. Save tracks for offline listening if you want, add your own audio files, follow synced lyrics in a full-screen now-playing view, and install it as a standalone desktop app (its own window and taskbar icon — no browser chrome).

No build step, no npm dependencies, no API keys required (one optional free key adds Jamendo). Just Node 18+.

```
npm start          # → http://127.0.0.1:4173
```

No `npm install` needed. Requires Node 18+.

---

## What it does

- **Live search** across four catalogs at once (plus optional Jamendo):
  | Source | What you get | How |
  |---|---|---|
  | **Deezer** | 30-second previews of the mainstream catalog | public search API → signed MP3 preview |
  | **iTunes / Apple Music** | 30-second previews of the mainstream catalog | public Search API → AAC preview |
  | **Audius** | **Full-length** tracks from independent artists | public API → MP3 stream |
  | **Internet Archive** | **Full-length** CC-licensed music and live concert recordings (etree) | advancedsearch + metadata API → MP3 |
  | **Jamendo** *(optional)* | **Full-length** tracks from independent artists | needs a free `JAMENDO_CLIENT_ID` env var |
  Archive results are fetched in a second parallel request (`/api/archive`) because Archive metadata is slow; they merge into the list a couple of seconds after the fast sources, and the Archive chip shows `…` while loading.
- **Play full version** — the `⋯` menu on any 30-second preview has **Play full version**. It asks `/api/full` for full-length streams matching the same title/artist (Audius originals, remixes, covers; Internet Archive CC recordings), ranked by a match score, and swaps the stream into the queue without changing the queue length. The toast says what kind of match it found (e.g. "full-length remix by …").
- **Prefer full-length streams** *(Settings, on by default)* — when a preview starts playing, Sonora looks for a full-length **original** match (score ≥ 0.85) and, if found, swaps it into the queue slot **in place** at the same playback position, so it sounds like one continuous track ("Switched to the full-length original"). Turn it off to always hear previews as-is.
- **Proxied playback** — the browser's `<audio>` only ever talks to `/api/stream?src=…&id=…`. The server resolves the real URL, follows redirects, forwards `Range` headers (so seeking works), and pipes the audio back. Upstream URLs are never exposed or accepted from the client (no open proxy). No embedded YouTube/Chrome player — just one hidden audio engine. Everything streams live; nothing is saved to disk unless you explicitly download it.
- **Downloads (offline library)** — the `⋯` menu on any track has **Download**. The server fetches the audio once, stores it in `data/files/`, and from then on the track plays from disk through `/api/offline/<file>` (with `Range` support), even with no internet. Full tracks (Audius) are saved in full; mainstream tracks save their official 30-second preview (the toast tells you which). The sidebar **Downloads** page lists everything with size, saved time, Play all / Shuffle, and per-track remove.
- **Local files** — *Downloads → Add local files* uploads your own MP3, M4A, AAC, WAV, FLAC, OGG/OPUS or WebM (up to 150 MB per file) to the server and plays them like any other track.
- **Now Playing view** — click the artwork, the title, or the ⤢ button in the player bar. Full-screen artwork, blurred cover backdrop, large controls, progress seek, like, and two tabs: **Lyrics** and **Queue**.
- **Synced lyrics** — fetched on demand from [LRCLIB](https://lrclib.net) (no key). Timed lines highlight in sync with playback, scroll automatically, and are clickable to jump to that moment. Falls back to plain lyrics, or a clear "no lyrics" state.
- **Autoplay** — when the queue runs out, Sonora searches for more tracks by the same artist / genre and keeps playing. Toggle it in Settings.
- **Sleep timer** — Settings → Sleep timer: 5/15/30/45/60/90 minutes or *End of track*. A pill in the top bar counts down; click it to cancel. "End of track" pauses instead of advancing/autoplaying.
- **Search history** — recent searches are saved locally (up to 12) and shown as chips on the empty search page; click to re-run, or clear them.
- **Installable app (PWA)** — `manifest.webmanifest` + a service worker that caches the app shell. In Chrome/Edge click **Install app** in the top bar (or the install icon in the address bar) to get Sonora in its own window with its own icon and taskbar entry. On a phone: Share → Add to Home Screen.
- **Player** — play/pause, next/prev, seek, volume/mute, shuffle, repeat (off → all → one), buffering indicator, media-key support via the Media Session API.
- **Queue** — play a result list, add to queue, play next, queue panel (and a Queue tab inside Now Playing) with jump/remove/clear.
- **Library** (saved in `localStorage`): liked songs, recently played, custom playlists (create, rename, delete, add/remove tracks).
- **Search filters** — All / Full tracks / 30s previews, plus per-source toggles with result counts.
- **Home** — time-based greeting, quick-pick mood cards that trigger live searches, "jump back in", playlists.
- **System media controls toggle** — Settings → **Show in system media controls**. On (default) Sonora publishes the current title, artist and artwork through the Media Session API, so the phone notification, lock screen, desktop media popup and hardware media keys show the song. Off clears the metadata and action handlers, so nothing appears in the system notification/lock screen and playback stays inside Sonora. (Browsers still route the audio stream itself to the phone's media session at the OS level — that last step can't be switched off from a web page; the toggle hides the song info and controls.)
- **Settings** — autoplay toggle, prefer full-length streams, system media controls toggle, sleep timer, offline storage summary, clear search history, keyboard shortcut reference.
- **Session restore** — queue, position, volume, shuffle/repeat and the current search survive a reload; downloads are reloaded from the server.
- **Responsive** — icon-rail sidebar on tablets, compact top nav + two-row player on phones; the Now Playing view and Settings modal adapt to phone screens.

### Keyboard shortcuts

| Key | Action |
|---|---|
| `/` or `Ctrl/Cmd + K` | Focus search |
| `Space` | Play / pause (when not typing) |
| `←` / `→` | Seek −5s / +5s |
| `Shift + ←` / `Shift + →` | Previous / next track |
| `M` | Mute |
| `Esc` | Close settings / menu / now playing / queue / leave search box |

---

## Architecture

```
 Browser (vanilla ES modules, public/js)
 ┌──────────────────────────────────────────────────────────────┐
 │  app.js     routing, views, player-bar sync, queue panel,    │
 │             downloads UI, now playing, lyrics, settings, PWA │
 │  player.js  single <audio>, queue/shuffle/repeat, autoplay,  │
 │             persist                                          │
 │  store.js   localStorage (likes, playlists, recents, prefs,  │
 │             search history) + formatters                     │
 │  api.js     search / stream / downloads / upload / lyrics    │
 │  icons.js   inline SVG icon set                              │
 └───────────────┬───────────────────────────┬──────────────────┘
                 │ /api/search /api/stream   │ /api/downloads /api/local
                 │ /api/lyrics               │ /api/offline/<file>
                 ▼                           ▼
 Node server (server.js, zero dependencies)
 ┌──────────────────────────────────────────────────────────────┐
 │  /api/search    → Deezer + iTunes + Audius (+Jamendo)         │
 │                   in parallel → normalise → dedupe → cache   │
 │  /api/archive   → Internet Archive CC audio + etree (slow,   │
 │                   so fetched in parallel by the browser)     │
 │  /api/full      → match title/artist → ranked full-length    │
 │                   streams (Audius, Archive, Jamendo)         │
 │  /api/stream    → resolve real URL (cached) → fetch w/ Range │
 │                   → retry on stale/expired links → pipe      │
 │  /api/downloads → save audio to data/files, index in JSON    │
 │  /api/offline   → serve saved files with Range (206/416)     │
 │  /api/local     → accept uploaded audio files                │
 │  /api/lyrics    → LRCLIB search → parse LRC → cache 6h       │
 │  static files   → /public (incl. manifest, sw.js, icons)     │
 └───────┬──────────────────┬──────────────────┬────────────────┘
         ▼                  ▼                  ▼
   api.deezer.com     itunes.apple.com     api.audius.co      lrclib.net
         │                  │                  │
         ▼                  ▼                  ▼
   preview MP3        preview M4A        full-track MP3 (CDN)
   archive.org (CC full MP3) · api.jamendo.com (full, optional key)
```

### API

| Endpoint | Description |
|---|---|
| `GET /api/health` | `{ ok, app, uptime, sources[] }` |
| `GET /api/search?q=<query>&limit=10` | `{ query, tracks[], counts{deezer,itunes,audius,jamendo}, sources[], tookMs }` — `tracks` are normalised: `{ src, id, key, title, artist, album, art, duration, full, genre }` |
| `GET /api/archive?q=<query>&limit=6` | `{ query, tracks[], tookMs, error }` — full-length Internet Archive tracks (`id` is `<identifier>~<fileName>`), cached 10 min |
| `GET /api/full?title=&artist=&duration=&limit=6` | `{ title, artist, candidates[] }` — full-length streams matched to a preview, each with `match { kind: original\|remix\|cover\|live\|version, titleScore, artistScore, score }`, ranked by score |
| `GET /api/stream?src=deezer\|itunes\|audius\|archive\|jamendo&id=<trackId>` | Audio stream, supports `Range`. `src`/`id` are whitelisted/validated. |
| `GET /api/downloads` | `{ items[], count, totalBytes }` — the offline library index |
| `POST /api/downloads` | Body `{ src, id, title, artist, album, art, duration, full, genre }` → fetches the audio server-side and stores it. `201 { item }`, or `200 { item, existed: true }` if already saved. |
| `DELETE /api/downloads/<dlId>` | Removes the entry and deletes the file from disk |
| `POST /api/local` | Raw audio body, filename in the `X-File-Name` header (URL-encoded). Extension whitelist, 150 MB cap → `201 { item }` |
| `GET/HEAD /api/offline/<file>` | Serves a saved/uploaded file from `data/files` with `Range` support (206 / 416) |
| `GET /api/lyrics?title=&artist=&duration=` | `{ source: 'lrclib', synced: [{t, text}] \| null, plain: string \| null, matched }` |

### Project layout

```
server.js              zero-dependency Node server (static + API + proxy + offline store + lyrics);
                       exports handleRequest for serverless hosts, listens only when run directly
api/index.js           Vercel serverless entry point (wraps handleRequest, DATA_DIR=/tmp on Vercel)
vercel.json            Vercel config: static /public + one function + rewrite everything else to /api
package.json           npm start / npm run smoke / npm run icons
data/                  created at runtime: downloads.json + files/ (the offline library)
public/
  index.html           app shell
  styles.css           design system + responsive layout (incl. now playing, modal, lyrics)
  favicon.svg
  manifest.webmanifest PWA manifest
  sw.js                service worker (app-shell cache; never caches /api)
  icons/               icon-192 / icon-512 / icon-maskable-512 / icon-180 (apple-touch)
  js/
    app.js             routing, rendering, events, now playing, lyrics, settings, PWA
    player.js          playback engine + queue + autoplay
    store.js           persistence + helpers
    api.js             search/stream/downloads/upload/lyrics client
    icons.js           inline SVG icon set
scripts/
  smoke.mjs            end-to-end test driving real Chrome over CDP (no deps)
  make-icons.mjs       regenerates the PNG icons from the waveform mark (no deps)
```

---

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `4173` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` to expose on your LAN (no auth — only do this on a network you trust) |
| `DATA_DIR` | `./data` | Where the offline library lives (`downloads.json` + `files/`). Point it at a drive with room for your downloads. |
| `JAMENDO_CLIENT_ID` | *(empty)* | Optional free key from [developer.jamendo.com](https://developer.jamendo.com). When set, Jamendo joins search, `/api/full`, and `/api/stream` as a full-length source. |

Notes:

- **Service worker updates** — when you change files in `public/`, bump `VERSION` in `public/sw.js` (e.g. `sonora-shell-v3`) so installed apps pick up the new shell on next launch. Static assets are served stale-while-revalidate; navigations are network-first.
- **Installing** — the "Install app" button appears in Chromium browsers once the PWA criteria are met (served from `localhost`/`127.0.0.1` or HTTPS). Installing from a LAN IP over plain HTTP won't offer it; the app still works in a normal tab.

---

## Deploy

### GitHub

```bash
git init && git add -A && git commit -m "Sonora v3"
gh repo create sonora --public --source=. --push
```

### Vercel

The repo is ready to deploy as-is: `vercel.json` serves `public/` as static files and rewrites every other request to one Node function (`api/index.js`) that wraps the same `handleRequest` as `server.js`.

```bash
npx vercel            # preview deploy (first run asks you to log in)
npx vercel --prod     # production deploy
```

Or import the GitHub repo at [vercel.com/new](https://vercel.com/new) — no build command, no framework preset needed.

**Serverless caveats (Vercel):**

- **Downloads / local uploads are ephemeral and per-instance.** Vercel's filesystem is read-only except `/tmp`, so the offline library is written to `/tmp/sonora-data`. It disappears when the function instance recycles, and concurrent requests can land on different instances that don't share it — so a download can seem to vanish. The Downloads page says so when the server reports `ephemeral: true` from `/api/health`. Streaming, search, full-version lookup and lyrics are stateless and work normally. For a persistent offline library run `npm start` on your own machine or a VPS.
- **Deployment notes.** Vercel's Node builder picks `server.js` (the `main` in `package.json`) as the root entrypoint and requires it to export a request handler, which it does (`module.exports = handleRequest`, listening only when run directly). `vercel.json` serves `public/` statically and adds `includeFiles: "public/**"` so the function can also serve the shell itself.
- **Long tracks and function duration.** Streaming is proxied through the function, so a track longer than the function's `maxDuration` (set to 300 s in `vercel.json`; lower it if your plan rejects that value) gets cut off. 30-second previews are unaffected.
- **Datacenter IPs.** Some upstream catalogs (notably Deezer) occasionally rate-limit or block cloud IPs. If a source comes back empty on Vercel, that's usually why — the other sources still work.
- **Optional Jamendo key.** Add `JAMENDO_CLIENT_ID` in the Vercel project's Environment Variables.

---

## About full songs vs. previews — read this

Sonora deliberately uses **legal, public endpoints**:

- **Audius** tracks are full-length and free to stream, and download in full.
- **Internet Archive** items that are CC-licensed (or live concert recordings in the etree collection) are full-length and free to stream. They're matched by search; **Play full version** and **Prefer full-length streams** look here too.
- **Jamendo** (when you add a free key) is full-length and free to stream.
- **Deezer / iTunes** results are the official **30-second previews** that those services publish for search. That's the ceiling for mainstream hits without a licensing deal — downloading one saves that 30-second preview, and the app says so.
- **Local files** you add are yours; they play in full and stay on your own disk.
- The server does **not** download, extract, or rip audio from YouTube or any other service. The `30s` badge on preview tracks is honest about what you're hearing.

**The honest answer about streaming mainstream hits in full:** there is no legal, key-free way for an app like this to stream the official studio masters of current chart songs. Those recordings are licensed exclusively to the streaming services; Deezer/iTunes only publish 30-second previews, and Audius/Archive/Jamendo only carry what their artists uploaded. What Sonora *can* do — and does — is:

1. **Stream in full, live, with zero downloads** for anything on Audius, Internet Archive (CC / live), Jamendo (with a key), and your own local files.
2. For a mainstream preview, **find the closest full-length stream** (often an Audius remix, cover, or live/CC version) with **Play full version**, and auto-swap to a full-length original when one exists (**Prefer full-length streams** — the swap is seamless: same queue slot, same position). If nothing matches, it honestly says so and plays the official preview.

**Why some mainstream tracks still stop at 30 seconds:** Deezer and iTunes publish only a 30-second preview for catalog tracks, and the original studio master is not available from any key-free legal source. For most chart hits (e.g. *Blinding Lights*, *Shape of You*) Audius has no official upload — only remixes, covers and fan "lyric video" rips by other users. Sonora will not swap those in automatically, because they are not the original recording. For those tracks the full-length alternatives are: the **Full tracks** filter (Audius originals, Internet Archive CC, Jamendo), **Play full version** (remixes/covers/live takes), or adding your own files.

**About the phone notification:** the browser plays audio through the device's media session, so Android/Chrome may show a media card while sound is coming out. Sonora's Settings → **Show in system media controls** toggle stops it from publishing a title/artist/artwork card there and removes its play/pause handlers; to remove the browser's own media card entirely, open Chrome → Settings → Site settings → Sonora → Sound (or Block) / close the tab. A page cannot disable the OS-level media session itself.

If you need the actual studio masters of mainstream songs, the legitimate routes are a licensed catalog (7digital, Beatport, etc.), your own uploaded library, or YouTube's official IFrame Player API — which plays inside Google's player, exactly the "Chrome shows the player" experience Sonora avoids by design, so it is not integrated.

Nothing in Sonora uses Spotify's name, logo, or proprietary assets, and the app ships no music of its own.

---

## Testing

```bash
npm start                 # terminal 1
npm run smoke             # terminal 2 — drives Chrome headless over CDP
```

The smoke test covers: API checks (`/api/health` sources, fast `/api/search` with Archive excluded, `/api/archive` full tracks + Range stream + bad-id rejection, `/api/full` validation and ranked candidates), home render, live search, two-phase Archive merge into the results grid, playback through the proxy, time advancing, seeking, keyboard shortcuts, likes, context menu, queue operations, shuffle/repeat, playlist create/rename/add/remove, library, liked songs, filters, search history chips, **Play full version** on a preview (streams a full-length match through `/api/stream`, queue length unchanged), **Prefer full-length streams** auto-upgrade and its off switch (persisted), downloading a track to the server, offline playback via `/api/offline`, now-playing view, synced lyrics (highlight + click-to-seek), queue tab, local WAV upload (duration/size parsed, plays offline), settings modal, autoplay toggle persistence, sleep timer (countdown pill, cancel, end-of-track stops playback), autoplay provider + real end-of-queue autoplay, download removal (file gone from disk), PWA manifest/service worker/cache/icons, reload persistence (queue, likes, playlists, downloads), mobile layout for home/search/now-playing/settings, and cleanup of test downloads. Set `CHROME_PATH` if Chrome isn't at the default Windows location.

`node scripts/make-icons.mjs` regenerates the PWA PNG icons if you want to restyle the mark in `scripts/make-icons.mjs` (or `public/favicon.svg`).

---

## Ideas for later

- **Accounts + sync** across devices (swap `localStorage` for a small database + auth; downloads already live on the server).
- **Playlist import/export** as JSON, drag-to-reorder queue, drag-to-reorder playlists.
- **Gapless / crossfade playback** via Web Audio, and an equalizer.
- **Lyrics offset control** and full-screen lyrics mode on mobile.
- **Deploy** to a host so friends can use it (note: some catalogs may rate-limit datacenter IPs; downloads are per-server so each instance keeps its own library).
