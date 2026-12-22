'use strict';

/**
 * Sonora — a self-hosted music search & streaming app.
 * Zero-dependency Node server:
 *   - serves the static frontend from /public
 *   - /api/search    aggregates live results from Deezer, iTunes, Audius,
 *                    Internet Archive (CC-licensed audio) and optionally Jamendo
 *   - /api/full      finds full-length versions of a track across the full-length
 *                    sources (Audius, Internet Archive, Jamendo)
 *   - /api/stream    resolves a track and proxies the audio through this server
 *                    (supports HTTP Range so seeking works)
 *   - /api/downloads offline library stored on disk (+ /api/offline/:file)
 *   - /api/local     upload your own audio files into the offline library
 *   - /api/lyrics    synced lyrics via LRCLIB
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

// Serverless hosts (Vercel) set VERCEL=1: bind on all interfaces, use their port,
// and keep the writable offline library in the OS temp dir (/tmp) because the
// deployment bundle itself is read-only there.
const IS_VERCEL = !!process.env.VERCEL;
const PORT = Number(process.env.PORT) || (IS_VERCEL ? 3000 : 4173);
const HOST = process.env.HOST || (IS_VERCEL ? '0.0.0.0' : '127.0.0.1');
const PUBLIC_DIR = path.join(__dirname, 'public');
const APP_NAME = 'Sonora';
// Optional: a free Jamendo developer client id unlocks their CC-licensed catalog.
const JAMENDO_CLIENT_ID = (process.env.JAMENDO_CLIENT_ID || '').trim();
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

async function fetchJson(url, { timeout = 7000 } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

// ---------------------------------------------------------------------------
// Search sources
// ---------------------------------------------------------------------------

async function searchDeezer(q, limit) {
  const data = await fetchJson(
    `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}`
  );
  const rows = Array.isArray(data.data) ? data.data : [];
  return rows
    .filter((d) => d && d.id && d.preview)
    .map((d) => ({
      src: 'deezer',
      id: String(d.id),
      key: `deezer:${d.id}`,
      title: cleanText(d.title) || 'Untitled',
      artist: cleanText(d.artist && d.artist.name) || 'Unknown artist',
      album: cleanText(d.album && d.album.title),
      art: (d.album && (d.album.cover_big || d.album.cover_medium || d.album.cover)) || '',
      duration: Number(d.duration) || 0,
      full: false,
      genre: '',
    }));
}

async function searchItunes(q, limit) {
  const data = await fetchJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&limit=${limit}`
  );
  const rows = Array.isArray(data.results) ? data.results : [];
  return rows
    .filter((t) => t && t.trackId && t.previewUrl)
    .map((t) => ({
      src: 'itunes',
      id: String(t.trackId),
      key: `itunes:${t.trackId}`,
      title: cleanText(t.trackName) || 'Untitled',
      artist: cleanText(t.artistName) || 'Unknown artist',
      album: cleanText(t.collectionName),
      art: cleanText(t.artworkUrl100).replace(/\/\d+x\d+bb/, '/600x600bb'),
      duration: Math.round((Number(t.trackTimeMillis) || 0) / 1000),
      full: false,
      genre: cleanText(t.primaryGenreName),
    }));
}

async function searchAudius(q, limit) {
  const data = await fetchJson(
    `https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&limit=${limit}&app_name=${APP_NAME}`
  );
  const rows = Array.isArray(data.data) ? data.data : [];
  return rows
    .filter((t) => t && t.id && t.is_streamable !== false && !t.is_delete)
    .map((t) => {
      const art = t.artwork || {};
      return {
        src: 'audius',
        id: String(t.id),
        key: `audius:${t.id}`,
        title: cleanText(t.title) || 'Untitled',
        artist: cleanText(t.user && t.user.name) || 'Unknown artist',
        album: '',
        art: art['480x480'] || art['1000x1000'] || art['150x150'] || '',
        duration: Number(t.duration) || 0,
        full: true,
        genre: cleanText(t.genre),
      };
    });
}

// --- Match scoring (used by /api/full and by the archive picker) -------------

/** Lowercase, strip punctuation/brackets and filler words: "The Weeknd - Blinding Lights (Remix)" -> "weeknd blinding lights remix". */
function normText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\b(feat|ft|featuring|the)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokensOf(value) {
  return normText(value).split(' ').filter(Boolean);
}

/** 0..1 similarity of a wanted title against a candidate title. */
function titleScore(want, candidate) {
  const a = tokensOf(want);
  const b = tokensOf(candidate);
  if (!a.length || !b.length) return 0;
  const na = a.join(' ');
  const nb = b.join(' ');
  if (na === nb) return 1;
  if (nb.includes(na) || na.includes(nb)) return 0.85;
  const setB = new Set(b);
  const matched = a.filter((t) => setB.has(t)).length;
  const contain = matched / a.length;
  const jaccard = matched / new Set([...a, ...b]).size;
  return +(0.75 * contain + 0.25 * jaccard).toFixed(2);
}

/** 0..1 similarity of the wanted artist against a candidate artist (title mentions count as a hint). */
function artistScore(artist, candArtist, candTitle) {
  const a = tokensOf(artist);
  const c = tokensOf(candArtist);
  if (!a.length) return 0.5;
  const na = a.join(' ');
  if (!c.length) return normText(candTitle).includes(na) ? 0.6 : 0.3;
  const nc = c.join(' ');
  if (na === nc) return 1;
  if (nc.includes(na) || na.includes(nc)) return 0.9;
  const setC = new Set(c);
  const matched = a.filter((t) => setC.has(t)).length;
  const direct = matched / Math.max(a.length, c.length);
  const hint = normText(candTitle).includes(na) ? 0.55 : 0;
  return +Math.max(direct, hint).toFixed(2);
}

/** Label what kind of full-length version a candidate is. */
function classifyKind(title, tScore, aScore) {
  const t = String(title || '').toLowerCase();
  if (/\b(live|concert|unplugged|session)\b/.test(t)) return 'live';
  if (/\b(remix|bootleg|mashup|flip|nightcore|sped up|speed up|slowed|reverb|8d|club mix|extended mix|dj mix|mix|edit)\b/.test(t)) {
    return 'remix';
  }
  if (/\b(cover|tribute|instrumental|karaoke|piano version|acoustic|parody)\b/.test(t)) return 'cover';
  return aScore >= 0.85 && tScore >= 0.85 ? 'original' : 'version';
}

// --- Internet Archive (Creative Commons audio + etree live recordings) ------

const ARCHIVE_SEARCH = 'https://archive.org/advancedsearch.php';
const ARCHIVE_META = 'https://archive.org/metadata/';
const archiveMetaCache = new Map(); // identifier -> { exp, item }
const ARCHIVE_META_TTL = 60 * 60 * 1000;

function parseArchiveLength(value) {
  if (typeof value === 'number') return Math.round(value);
  const s = String(value || '').trim();
  if (!s) return 0;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  const m = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (!m) return 0;
  return m[3] ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number(m[1]) * 60 + Number(m[2]);
}

function cleanTitleFromFile(name) {
  return cleanText(
    String(name || '')
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/_/g, ' ')
      .replace(/^\d{1,3}[\s.\-]+/, '')
  );
}

async function getArchiveItem(identifier) {
  const hit = archiveMetaCache.get(identifier);
  if (hit && hit.exp > Date.now()) return hit.item;
  const data = await fetchJson(ARCHIVE_META + encodeURIComponent(identifier), { timeout: 5000 });
  const meta = (data && data.metadata) || {};
  const item = {
    identifier,
    title: cleanText(Array.isArray(meta.title) ? meta.title[0] : meta.title),
    creator: cleanText(Array.isArray(meta.creator) ? meta.creator[0] : meta.creator),
    licenseurl: cleanText(Array.isArray(meta.licenseurl) ? meta.licenseurl[0] : meta.licenseurl),
    collection: [].concat(meta.collection || []).map(String),
    files: Array.isArray(data && data.files) ? data.files : [],
  };
  archiveMetaCache.set(identifier, { exp: Date.now() + ARCHIVE_META_TTL, item });
  if (archiveMetaCache.size > 400) archiveMetaCache.delete(archiveMetaCache.keys().next().value);
  return item;
}

/** Playable MP3 files of an archive item (skips clips, giant mixes and odd names). */
function archiveMp3Files(item) {
  const out = [];
  for (const f of item.files || []) {
    const name = cleanText(f && f.name);
    if (!/\.mp3$/i.test(name)) continue;
    if (name.includes('~') || name.includes('\\') || name.includes('..')) continue;
    const len = parseArchiveLength(f.length);
    if (!len || len < 45 || len > 20 * 60) continue;
    if (/sample|snippet|preview|teaser/i.test(name) && len < 120) continue;
    out.push({ name, len, title: cleanText(f.title), format: cleanText(f.format), size: Number(f.size) || 0 });
  }
  return out;
}

function pickArchiveFile(files, want, wantArtist) {
  const na = normText(wantArtist);
  let best = null;
  let bestScore = -Infinity;
  for (const f of files) {
    const hay = `${f.title || ''} ${f.name}`;
    let s = titleScore(want, f.title || cleanTitleFromFile(f.name)) + titleScore(want, hay) * 0.5;
    if (na && normText(hay).includes(na)) s += 0.2;
    if (/vbr mp3/i.test(f.format)) s += 0.25;
    else if (/^mp3$/i.test(f.format)) s += 0.15;
    if (/64kbps|128kbps/i.test(f.name)) s -= 0.2;
    if (s > bestScore) {
      bestScore = s;
      best = f;
    }
  }
  return best;
}

function archiveTrackFromItem(item, want) {
  // Skip spoken-word / radio collections: this is a music app.
  const skip = new Set(['librivoxaudio', 'audio_bookspoetry', 'podcasts', 'oldtimeradio', 'radioprograms']);
  if (item.collection.some((c) => skip.has(String(c).toLowerCase()))) return null;
  const files = archiveMp3Files(item);
  if (!files.length) return null;
  const file = pickArchiveFile(files, want, item.creator);
  if (!file) return null;
  const rel = Math.max(titleScore(want, file.title || cleanTitleFromFile(file.name)), titleScore(want, item.title));
  if (rel < 0.5) return null;
  const title = file.title || cleanTitleFromFile(file.name) || item.title || 'Untitled';
  // Skip production tools and gimmick uploads that aren't really songs.
  if (/\b(type beat|beat tape|sample pack|loop kit|acapella|a cappella|karaoke|8d audio|bass boosted|slowed \+ reverb|drum kit|stems)\b/i.test(`${title} ${item.title}`)) {
    return null;
  }
  const album = item.title && normText(item.title) !== normText(title) ? item.title : '';
  return {
    src: 'archive',
    id: `${item.identifier}~${file.name}`,
    key: `archive:${item.identifier}~${file.name}`,
    title,
    artist: item.creator || 'Internet Archive',
    album,
    art: `https://archive.org/services/img/${encodeURIComponent(item.identifier)}`,
    duration: file.len,
    full: true,
    genre: '',
  };
}

/**
 * Full-length Creative Commons audio from archive.org. Only items that carry an
 * explicit license (or belong to the band-sanctioned etree live collection) are
 * included, so results stay on the legal side of the archive.
 */
async function searchArchive(q, limit) {
  const s = String(q || '').replace(/["\\]/g, ' ').trim();
  if (!s) return [];
  const rows = clamp(limit, 1, 8);
  const query = `((title:("${s}") OR creator:("${s}")) AND mediatype:(audio) AND (licenseurl:(*) OR collection:(etree)))`;
  const url =
    `${ARCHIVE_SEARCH}?q=${encodeURIComponent(query)}` +
    `&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=downloads&sort[]=downloads+desc&rows=${rows}&page=1&output=json`;
  const data = await fetchJson(url, { timeout: 8000 });
  const docs = data && data.response && Array.isArray(data.response.docs) ? data.response.docs : [];
  const settled = await Promise.allSettled(
    docs.map(async (doc) => {
      const identifier = String((doc && doc.identifier) || '');
      if (!/^[A-Za-z0-9_.-]{1,120}$/.test(identifier)) return null;
      const item = await getArchiveItem(identifier);
      return archiveTrackFromItem(item, s);
    })
  );
  const out = [];
  for (const r of settled) if (r.status === 'fulfilled' && r.value) out.push(r.value);
  return out.slice(0, rows);
}

// --- Jamendo (optional: needs a free JAMENDO_CLIENT_ID) ----------------------

async function searchJamendo(q, limit) {
  if (!JAMENDO_CLIENT_ID) return [];
  const url =
    `https://api.jamendo.com/v3.0/tracks/?client_id=${encodeURIComponent(JAMENDO_CLIENT_ID)}` +
    `&format=json&limit=${clamp(limit, 1, 20)}&search=${encodeURIComponent(q)}&audioformat=mp32&include=musicinfo`;
  const data = await fetchJson(url, { timeout: 8000 });
  const rows = data && Array.isArray(data.results) ? data.results : [];
  return rows
    .filter((t) => t && t.id && t.audio)
    .map((t) => ({
      src: 'jamendo',
      id: String(t.id),
      key: `jamendo:${t.id}`,
      title: cleanText(t.name) || 'Untitled',
      artist: cleanText(t.artist_name) || 'Unknown artist',
      album: cleanText(t.album_name),
      art: cleanText(t.image) || cleanText(t.album_image),
      duration: Number(t.duration) || 0,
      full: true,
      genre: '',
    }));
}

/** Normalised title|artist|kind, used to drop duplicate previews across catalogs. */
function dedupeKey(t) {
  const title = t.title
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/\s*-\s*(remaster(ed)?|radio edit|single version|album version).*$/i, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const artist = (t.artist || '')
    .toLowerCase()
    .split(/,|&|feat|ft\./)[0]
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return `${title}|${artist}|${t.full ? 'full' : 'preview'}`;
}

const searchCache = new Map(); // key -> { exp, payload }
const SEARCH_TTL = 10 * 60 * 1000;

/** Resolve with `{ value, timedOut }` after at most `ms`; the source keeps running and warms its caches. */
function withBudget(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, value: [] }), ms);
  });
  const work = promise.then((value) => ({ timedOut: false, value })).catch(() => ({ timedOut: false, value: [] }));
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function handleSearch(url, res) {
  const q = cleanText(url.searchParams.get('q') || '').slice(0, 120);
  const limit = clamp(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 1, 20);

  if (q.length < 2) {
    return sendJson(res, 200, { query: q, tracks: [], counts: {}, tookMs: 0 });
  }

  const cacheKey = `${q.toLowerCase()}|${limit}`;
  const hit = searchCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.payload);

  const started = Date.now();
  const names = ['deezer', 'itunes', 'audius', 'jamendo'];
  const settled = await Promise.allSettled([
    searchDeezer(q, limit),
    searchItunes(q, limit),
    searchAudius(q, limit),
    searchJamendo(q, limit),
  ]);

  const lists = [];
  const counts = {};
  const errors = {};
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      const value = result.value || [];
      lists.push(value);
      counts[names[i]] = value.length;
    } else {
      counts[names[i]] = 0;
      errors[names[i]] = String((result.reason && result.reason.message) || result.reason);
    }
  });

  if (lists.length === 0) {
    return sendJson(res, 502, {
      error: 'All music sources are unreachable right now. Check your connection and try again.',
      errors,
    });
  }

  // Interleave sources (mainstream previews first, then full-length indie tracks)
  // and drop duplicates between the two preview catalogs.
  const seen = new Set();
  const tracks = [];
  const maxLen = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < maxLen; i++) {
    for (const list of lists) {
      const t = list[i];
      if (!t) continue;
      const dk = dedupeKey(t);
      if (seen.has(dk)) continue;
      seen.add(dk);
      tracks.push(t);
    }
  }

  const payload = {
    query: q,
    tracks,
    counts,
    sources: ['deezer', 'itunes', 'audius', 'archive', ...(JAMENDO_CLIENT_ID ? ['jamendo'] : [])],
    errors: Object.keys(errors).length ? errors : undefined,
    tookMs: Date.now() - started,
  };

  searchCache.set(cacheKey, { exp: Date.now() + SEARCH_TTL, payload });
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);

  return sendJson(res, 200, payload);
}

/**
 * Second search phase for the Internet Archive: its search needs a metadata call
 * per item (seconds, not milliseconds), so the client requests it in parallel
 * and appends these full-length CC tracks when they arrive.
 */
async function handleArchiveSearch(url, res) {
  const q = cleanText(url.searchParams.get('q') || '').slice(0, 120);
  const limit = clamp(parseInt(url.searchParams.get('limit') || '5', 10) || 5, 1, 8);
  if (q.length < 2) return sendJson(res, 200, { query: q, tracks: [], tookMs: 0 });

  const cacheKey = `archive|${q.toLowerCase()}|${limit}`;
  const hit = searchCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.payload);

  const started = Date.now();
  let tracks = [];
  let error;
  try {
    tracks = await searchArchive(q, limit);
  } catch (err) {
    error = String((err && err.message) || err);
  }
  const payload = { query: q, tracks, tookMs: Date.now() - started, error };
  if (!error) {
    searchCache.set(cacheKey, { exp: Date.now() + SEARCH_TTL, payload });
    if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value);
  }
  return sendJson(res, 200, payload);
}

// ---------------------------------------------------------------------------
// /api/full — find full-length versions of a (preview) track
// ---------------------------------------------------------------------------

const fullCache = new Map(); // key -> { exp, payload }
const FULL_TTL = 60 * 60 * 1000;

async function findFullCandidates(title, artist, duration, limit) {
  const q = `${title} ${artist}`.trim();
  const settled = await Promise.allSettled([
    searchAudius(q, 10),
    withBudget(searchArchive(q, 6), 4500),
    searchJamendo(q, 10),
  ]);
  const lists = settled
    .filter((r) => r.status === 'fulfilled')
    .map((r) => {
      const v = r.value;
      return Array.isArray(v) ? v : (v && v.value) || [];
    });
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const t of list) {
      if (!t || !t.full) continue;
      if (t.duration && t.duration < 60) continue; // clips aren't full songs
      const tScore = titleScore(title, t.title);
      if (tScore < 0.55) continue;
      const aScore = artistScore(artist, t.artist, t.title);
      const kind = classifyKind(t.title, tScore, aScore);
      let score = 0.7 * tScore + 0.3 * aScore;
      if (duration && t.duration && Math.abs(t.duration - duration) <= Math.max(20, duration * 0.25)) score += 0.05;
      if (kind === 'original') score += 0.05;
      const dk = `${normText(t.title)}|${normText(t.artist)}`;
      if (seen.has(dk)) continue;
      seen.add(dk);
      out.push({ ...t, match: { kind, titleScore: tScore, artistScore: aScore, score: +Math.min(1, score).toFixed(2) } });
    }
  }
  out.sort((a, b) => b.match.score - a.match.score || (b.duration || 0) - (a.duration || 0));
  return out.slice(0, clamp(limit, 1, 10));
}

async function handleFull(url, res) {
  const title = cleanText(url.searchParams.get('title') || '').slice(0, 120);
  const artist = cleanText(url.searchParams.get('artist') || '').slice(0, 120);
  const duration = Number(url.searchParams.get('duration')) || 0;
  const limit = clamp(parseInt(url.searchParams.get('limit') || '6', 10) || 6, 1, 10);
  if (title.length < 2) return sendJson(res, 400, { error: 'title is required' });

  const cacheKey = `${normText(title)}|${normText(artist)}|${limit}`;
  const hit = fullCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.payload);

  const started = Date.now();
  const candidates = await findFullCandidates(title, artist, duration, limit);
  const payload = { title, artist, candidates, tookMs: Date.now() - started };
  fullCache.set(cacheKey, { exp: Date.now() + FULL_TTL, payload });
  if (fullCache.size > 400) fullCache.delete(fullCache.keys().next().value);
  return sendJson(res, 200, payload);
}

// ---------------------------------------------------------------------------
// Stream resolution + proxy
// ---------------------------------------------------------------------------

const streamCache = new Map(); // "src:id" -> { url, exp }
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ARCHIVE_ID_RE = /^[A-Za-z0-9_.-]{1,120}~[^\u0000-\u001f~\\]{1,220}$/;
const JAMENDO_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const SOURCES = new Set(['deezer', 'itunes', 'audius', 'archive', 'jamendo']);

/** Per-source track-id validation (archive ids are "identifier~filename"). */
function validId(src, id) {
  if (typeof id !== 'string') return false;
  if (src === 'archive') return ARCHIVE_ID_RE.test(id) && !id.slice(id.indexOf('~') + 1).includes('..');
  if (src === 'jamendo') return JAMENDO_ID_RE.test(id);
  return ID_RE.test(id);
}

async function resolveStream(src, id, force = false) {
  const key = `${src}:${id}`;
  const hit = streamCache.get(key);
  if (!force && hit && hit.exp > Date.now()) return hit.url;

  let streamUrl = '';
  let ttl = 20 * 60 * 1000;

  if (src === 'audius') {
    streamUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(id)}/stream?app_name=${APP_NAME}`;
    ttl = 30 * 60 * 1000;
  } else if (src === 'archive') {
    const sep = id.indexOf('~');
    const identifier = id.slice(0, sep);
    const fileName = id.slice(sep + 1);
    streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${fileName
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    ttl = 60 * 60 * 1000;
  } else if (src === 'jamendo') {
    if (!JAMENDO_CLIENT_ID) {
      const err = new Error('Jamendo is not configured on this server (set JAMENDO_CLIENT_ID)');
      err.statusCode = 404;
      throw err;
    }
    const data = await fetchJson(
      `https://api.jamendo.com/v3.0/tracks/?client_id=${encodeURIComponent(JAMENDO_CLIENT_ID)}&format=json&id=${encodeURIComponent(id)}&audioformat=mp32`,
      { timeout: 8000 }
    );
    const row = data && Array.isArray(data.results) ? data.results[0] : null;
    streamUrl = row && row.audio;
    ttl = 30 * 60 * 1000;
  } else if (src === 'itunes') {
    const data = await fetchJson(`https://itunes.apple.com/lookup?id=${encodeURIComponent(id)}&entity=song`);
    const row = Array.isArray(data.results) ? data.results[0] : null;
    streamUrl = row && row.previewUrl;
    ttl = 60 * 60 * 1000;
  } else if (src === 'deezer') {
    const data = await fetchJson(`https://api.deezer.com/track/${encodeURIComponent(id)}`);
    streamUrl = data && data.preview;
    ttl = 8 * 60 * 1000; // Deezer preview links are signed and expire
  }

  if (!streamUrl) {
    const err = new Error('No stream is available for this track');
    err.statusCode = 404;
    throw err;
  }

  streamCache.set(key, { url: streamUrl, exp: Date.now() + ttl });
  if (streamCache.size > 500) streamCache.delete(streamCache.keys().next().value);
  return streamUrl;
}

function normalizeAudioType(contentType, url) {
  const ct = (contentType || '').toLowerCase();
  const pathname = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (ct.includes('mpeg') || ct.includes('mp3')) return 'audio/mpeg';
  if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('m4p') || ct.includes('aac')) {
    return 'audio/mp4';
  }
  if (pathname.endsWith('.mp3')) return 'audio/mpeg';
  if (pathname.endsWith('.m4a') || pathname.endsWith('.mp4')) return 'audio/mp4';
  return contentType || 'application/octet-stream';
}

async function handleStream(req, res, url) {
  const src = url.searchParams.get('src') || '';
  const id = url.searchParams.get('id') || '';
  if (!SOURCES.has(src) || !validId(src, id)) {
    return sendJson(res, 400, { error: 'Invalid stream request' });
  }

  let upstream = null;
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let target;
    try {
      target = await resolveStream(src, id, attempt > 0);
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { error: err.message || 'Stream lookup failed' });
    }

    const headers = { 'User-Agent': UA, Accept: '*/*' };
    if (req.headers.range) headers.Range = req.headers.range;

    try {
      upstream = await fetch(target, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      upstream = null;
      if (attempt === maxAttempts - 1) {
        return sendJson(res, 502, { error: 'Upstream audio source is unreachable' });
      }
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    if (upstream.ok || upstream.status === 206 || upstream.status === 416) break;

    // Signed URL probably expired or a mirror node hiccuped: drop cache and resolve again.
    streamCache.delete(`${src}:${id}`);
    if (attempt === maxAttempts - 1) {
      return sendJson(res, 502, { error: `Upstream audio source responded ${upstream.status}` });
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  if (!upstream) return sendJson(res, 502, { error: 'Stream unavailable' });

  if (upstream.status === 416) {
    res.writeHead(416, {
      'Content-Range': upstream.headers.get('content-range') || 'bytes */*',
      'Accept-Ranges': 'bytes',
    });
    return res.end();
  }

  if (!upstream.ok && upstream.status !== 206) {
    return sendJson(res, 502, { error: `Upstream audio source responded ${upstream.status}` });
  }

  const outHeaders = {
    'Content-Type': normalizeAudioType(upstream.headers.get('content-type'), upstream.url || ''),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  const contentLength = upstream.headers.get('content-length');
  if (contentLength) outHeaders['Content-Length'] = contentLength;
  const contentRange = upstream.headers.get('content-range');
  if (contentRange) outHeaders['Content-Range'] = contentRange;

  res.writeHead(upstream.status, outHeaders);

  if (!upstream.body) return res.end();

  const nodeStream = Readable.fromWeb(upstream.body);
  const cleanup = () => {
    try {
      nodeStream.destroy();
    } catch {
      /* already closed */
    }
  };
  res.on('close', cleanup);
  nodeStream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* noop */
    }
  });
  nodeStream.pipe(res);
}

// ---------------------------------------------------------------------------
// Offline library (downloads + local files) and lyrics
// ---------------------------------------------------------------------------

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : IS_VERCEL
    ? path.join(os.tmpdir(), 'sonora-data')
    : path.join(__dirname, 'data');
const FILES_DIR = path.join(DATA_DIR, 'files');
const DB_FILE = path.join(DATA_DIR, 'downloads.json');
const MAX_STORE_BYTES = 150 * 1024 * 1024;

fs.mkdirSync(FILES_DIR, { recursive: true });

let downloads = [];
try {
  const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (Array.isArray(parsed)) downloads = parsed.filter((d) => d && d.dlId && d.file && d.key);
} catch {
  downloads = [];
}

function saveDownloads() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(downloads, null, 2));
  } catch (err) {
    console.error('[downloads] failed to save index', err);
  }
}

function downloadsPayload() {
  return {
    items: downloads,
    count: downloads.length,
    totalBytes: downloads.reduce((sum, d) => sum + (Number(d.size) || 0), 0),
  };
}

function randomId(prefix) {
  return prefix + crypto.randomBytes(6).toString('hex');
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const AUDIO_EXT = {
  mp3: 'mp3',
  m4a: 'm4a',
  mp4: 'm4a',
  aac: 'aac',
  wav: 'wav',
  ogg: 'ogg',
  oga: 'ogg',
  opus: 'opus',
  flac: 'flac',
  webm: 'webm',
};

const EXT_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
};

/** Download a catalog track into data/files so it can be played without internet. */
async function handleDownloadCreate(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}');
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { error: err.statusCode ? err.message : 'Invalid JSON body' });
  }

  const src = String(body.src || '');
  const id = String(body.id || '');
  if (!SOURCES.has(src) || !validId(src, id)) return sendJson(res, 400, { error: 'Invalid track' });
  const key = `${src}:${id}`;

  const existing = downloads.find((d) => d.key === key);
  if (existing) return sendJson(res, 200, { item: existing, existed: true });

  let upstream = null;
  for (let attempt = 0; attempt < 3 && !upstream; attempt++) {
    let target;
    try {
      target = await resolveStream(src, id, attempt > 0);
    } catch (err) {
      return sendJson(res, err.statusCode || 502, { error: err.message || 'Stream lookup failed' });
    }
    try {
      const r = await fetch(target, {
        headers: { 'User-Agent': UA, Accept: '*/*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(180000),
      });
      if (r.ok || r.status === 206) upstream = r;
      else streamCache.delete(key);
    } catch {
      /* retry with a fresh resolve */
    }
  }
  if (!upstream) return sendJson(res, 502, { error: 'Could not fetch the audio for this track' });

  const declared = Number(upstream.headers.get('content-length') || 0);
  if (declared > MAX_STORE_BYTES) {
    try {
      await upstream.body?.cancel();
    } catch {
      /* noop */
    }
    return sendJson(res, 413, { error: 'Track is too large to store' });
  }

  let buf;
  try {
    buf = Buffer.from(await upstream.arrayBuffer());
  } catch {
    return sendJson(res, 502, { error: 'Download was interrupted' });
  }
  if (!buf.length) return sendJson(res, 502, { error: 'Upstream returned no audio' });
  if (buf.length > MAX_STORE_BYTES) return sendJson(res, 413, { error: 'Track is too large to store' });

  const ct = normalizeAudioType(upstream.headers.get('content-type'), upstream.url || '');
  const ext = ct === 'audio/mp4' ? 'm4a' : ct === 'audio/mpeg' ? 'mp3' : 'bin';
  const dlId = randomId('dl_');
  const file = `${dlId}.${ext}`;
  await fsp.writeFile(path.join(FILES_DIR, file), buf);

  const item = {
    dlId,
    key,
    src,
    id,
    title: cleanText(body.title) || 'Untitled',
    artist: cleanText(body.artist) || 'Unknown artist',
    album: cleanText(body.album),
    art: cleanText(body.art),
    duration: Number(body.duration) || 0,
    full: !!body.full,
    genre: cleanText(body.genre),
    file,
    size: buf.length,
    downloadedAt: Date.now(),
  };
  downloads.unshift(item);
  saveDownloads();
  return sendJson(res, 201, { item });
}

/** Store a user-supplied audio file (raw binary body, filename in X-File-Name). */
async function handleLocalUpload(req, res) {
  let rawName = 'audio';
  try {
    rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'audio'));
  } catch {
    rawName = 'audio';
  }
  const base = path.basename(rawName).replace(/[\\/:*?"<>|]/g, '_').slice(0, 160) || 'audio';
  const extRaw = (base.includes('.') ? base.split('.').pop() : '').toLowerCase();
  const ext = AUDIO_EXT[extRaw];
  if (!ext) {
    return sendJson(res, 400, { error: 'Unsupported file type. Use mp3, m4a, wav, ogg, flac, opus or webm.' });
  }

  let buf;
  try {
    buf = await readBody(req, MAX_STORE_BYTES);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, { error: err.message || 'Upload failed' });
  }
  if (!buf.length) return sendJson(res, 400, { error: 'Empty file' });

  const title = base.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim() || 'Local track';
  let duration = 0;
  if (ext === 'wav' && buf.length > 44) {
    const byteRate = buf.readUInt32LE(28);
    if (byteRate > 0) duration = Math.round((buf.length - 44) / byteRate);
  }

  const dlId = randomId('local_');
  const file = `${dlId}.${ext}`;
  await fsp.writeFile(path.join(FILES_DIR, file), buf);

  const item = {
    dlId,
    key: `local:${dlId}`,
    src: 'local',
    id: dlId,
    title,
    artist: 'Local file',
    album: '',
    art: '',
    duration,
    full: true,
    genre: '',
    file,
    size: buf.length,
    downloadedAt: Date.now(),
  };
  downloads.unshift(item);
  saveDownloads();
  return sendJson(res, 201, { item });
}

/** Serve a stored file from disk with Range support (offline playback + seeking). */
async function handleOffline(req, res, file) {
  if (!/^[A-Za-z0-9_.-]+$/.test(file)) return sendText(res, 404, 'Not found');
  const entry = downloads.find((d) => d.file === file);
  if (!entry) return sendText(res, 404, 'Not found');

  const filePath = path.join(FILES_DIR, file);
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return sendText(res, 404, 'Not found');
  }

  const ext = file.split('.').pop().toLowerCase();
  const type = EXT_MIME[ext] || 'application/octet-stream';
  const total = stat.size;
  const baseHeaders = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start = m[1] === '' ? null : parseInt(m[1], 10);
      let end = m[2] === '' ? null : parseInt(m[2], 10);
      if (start === null) {
        start = Math.max(0, total - end);
        end = total - 1;
      } else if (end === null || end >= total) {
        end = total - 1;
      }
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1,
      });
      if (req.method === 'HEAD') return res.end();
      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => res.destroy());
      stream.pipe(res);
      return;
    }
  }

  res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function handleDownloadDelete(req, res, dlId) {
  const i = downloads.findIndex((d) => d.dlId === dlId);
  if (i < 0) return sendJson(res, 404, { error: 'Download not found' });
  const [entry] = downloads.splice(i, 1);
  saveDownloads();
  try {
    await fsp.unlink(path.join(FILES_DIR, entry.file));
  } catch {
    /* file already gone */
  }
  return sendJson(res, 200, { ok: true, removed: entry.dlId });
}

// --- Lyrics (LRCLIB: free, open, no key) -----------------------------------

const lyricsCache = new Map(); // key -> { exp, payload }

function parseLrc(lrc) {
  const out = [];
  for (const raw of String(lrc).split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!text) continue;
    for (const m of stamps) {
      const frac = m[3] || '';
      const ms = frac ? (frac.length === 1 ? Number(frac) * 100 : frac.length === 2 ? Number(frac) * 10 : Number(frac)) : 0;
      out.push({ t: Number(m[1]) * 60 + Number(m[2]) + ms / 1000, text });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

async function handleLyrics(url, res) {
  const title = cleanText(url.searchParams.get('title') || '').slice(0, 160);
  const artist = cleanText(url.searchParams.get('artist') || '').slice(0, 160);
  const duration = Number(url.searchParams.get('duration')) || 0;
  if (!title) return sendJson(res, 400, { error: 'Missing title' });

  const cacheKey = `${title.toLowerCase()}|${artist.toLowerCase()}`;
  const hit = lyricsCache.get(cacheKey);
  if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.payload);

  // Lyrics databases index the original release, so strip remix/remaster noise.
  const baseTitle =
    title
      .replace(/\(.*?\)|\[.*?\]/g, ' ')
      .replace(/\s*-\s*(remaster(ed)?|radio edit|single version|album version|live|acoustic|remix|sped up|slowed).*$/i, ' ')
      .replace(/\s+/g, ' ')
      .trim() || title;
  const baseArtist = (artist.split(/,|&|feat|ft\./i)[0] || artist).trim();

  const queries = [];
  const p1 = new URLSearchParams({ track_name: baseTitle });
  if (baseArtist) p1.set('artist_name', baseArtist);
  queries.push(`https://lrclib.net/api/search?${p1.toString()}`);
  queries.push(`https://lrclib.net/api/search?${new URLSearchParams({ q: `${baseTitle} ${baseArtist}`.trim() }).toString()}`);

  let candidates = [];
  for (const q of queries) {
    try {
      const data = await fetchJson(q, { timeout: 6000 });
      if (Array.isArray(data) && data.length) {
        candidates = data;
        break;
      }
    } catch {
      /* try the next query shape */
    }
  }

  const score = (c) => {
    let s = 0;
    if (c.syncedLyrics) s += 100;
    else if (c.plainLyrics) s += 20;
    if (duration && c.duration) s -= Math.min(40, Math.abs(c.duration - duration));
    return s;
  };
  candidates = candidates
    .filter((c) => c && (c.syncedLyrics || c.plainLyrics) && !c.instrumental)
    .sort((x, y) => score(y) - score(x));
  const best = candidates[0] || null;

  const payload = best
    ? {
        source: 'lrclib',
        id: best.id,
        synced: best.syncedLyrics ? parseLrc(best.syncedLyrics) : null,
        plain: best.plainLyrics || null,
        matched: { title: best.trackName, artist: best.artistName, duration: best.duration },
      }
    : { source: 'lrclib', synced: null, plain: null };

  lyricsCache.set(cacheKey, { exp: Date.now() + 6 * 60 * 60 * 1000, payload });
  if (lyricsCache.size > 300) lyricsCache.delete(lyricsCache.keys().next().value);
  return sendJson(res, 200, payload);
}

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');

  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (rel === '/' || rel === '') rel = '/index.html';

  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return sendText(res, 404, 'Not found');
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch {
    return sendText(res, 404, 'Not found');
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  try {
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        app: APP_NAME,
        uptime: Math.round(process.uptime()),
        sources: ['deezer', 'itunes', 'audius', 'archive', ...(JAMENDO_CLIENT_ID ? ['jamendo'] : [])],
        // true on serverless hosts (Vercel): the offline library lives in /tmp and is not durable
        ephemeral: IS_VERCEL,
      });
    }
    if (url.pathname === '/api/search') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleSearch(url, res);
    }
    if (url.pathname === '/api/full') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleFull(url, res);
    }
    if (url.pathname === '/api/archive') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleArchiveSearch(url, res);
    }
    if (url.pathname === '/api/stream') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      return await handleStream(req, res, url);
    }
    if (url.pathname === '/api/downloads') {
      if (req.method === 'GET') return sendJson(res, 200, downloadsPayload());
      if (req.method === 'POST') return await handleDownloadCreate(req, res);
      return sendJson(res, 405, { error: 'Method not allowed' });
    }
    if (url.pathname.startsWith('/api/downloads/') && req.method === 'DELETE') {
      let dlId;
      try {
        dlId = decodeURIComponent(url.pathname.slice('/api/downloads/'.length));
      } catch {
        return sendJson(res, 400, { error: 'Invalid download id' });
      }
      return await handleDownloadDelete(req, res, dlId);
    }
    if (url.pathname === '/api/local') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleLocalUpload(req, res);
    }
    if (url.pathname.startsWith('/api/offline/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      let file;
      try {
        file = decodeURIComponent(url.pathname.slice('/api/offline/'.length));
      } catch {
        return sendText(res, 400, 'Bad request');
      }
      return await handleOffline(req, res, file);
    }
    if (url.pathname === '/api/lyrics') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      return await handleLyrics(url, res);
    }
    if (url.pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Unknown API route' });
    }
    return await serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    else res.destroy();
  }
}

// Exported for serverless hosts. Vercel's root-entrypoint loader expects the
// module's export itself to be a request handler (or an http.Server), so the
// function is the default export; `handleRequest` stays reachable as a named
// property for api/index.js and other wrappers.
module.exports = handleRequest;
module.exports.handleRequest = handleRequest;

// Run as a standalone server only when executed directly (`node server.js`).
if (require.main === module) {
  const server = http.createServer(handleRequest);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Start with a different port, e.g. PORT=4180 npm start`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`\n  ${APP_NAME} is running at  http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}\n`);
    console.log(`  Full-length streams: Audius + Internet Archive (CC)${JAMENDO_CLIENT_ID ? ' + Jamendo' : ''}`);
    console.log('  Previews: Deezer + iTunes (30s) · /api/full finds full versions of previews');
    console.log('  Audio is proxied through /api/stream with Range support.');
    console.log(`  Offline library: ${downloads.length} item(s) in ${DATA_DIR}\n`);
  });
}
