// Sonora — frontend application (routing, views, player bar, queue, playlists,
// downloads, now-playing view with lyrics, settings, PWA).

import { icon } from './icons.js';
import { db, persist, trackKey, fmtTime, fmtLong, fmtBytes, timeAgo, hue, esc, uid } from './store.js';
import {
  searchTracks,
  searchArchive,
  fetchFullVersion,
  fetchDownloads,
  downloadTrack,
  deleteDownload,
  uploadLocalFile,
  fetchLyrics,
  setDownloads,
} from './api.js';
import { player } from './player.js';

const $ = (id) => document.getElementById(id);
const sidebar = $('sidebar');
const main = $('main');
const view = $('view');
const topbar = $('topbar');
const searchInput = $('searchInput');
const menuEl = $('menu');
const queuePanel = $('queuePanel');
const nowPlayingEl = $('nowPlaying');
const modalEl = $('modal');
const fileInput = $('localFileInput');
const audio = player.audio;

const SRC_LABEL = { deezer: 'Deezer', itunes: 'iTunes', audius: 'Audius', archive: 'Archive', jamendo: 'Jamendo' };
// Full-length streaming sources (Audius, Internet Archive, optional Jamendo) plus
// the mainstream preview catalogs (Deezer, iTunes).
const ALL_SOURCES = ['deezer', 'itunes', 'audius', 'archive'];

const QUICK_PICKS = [
  { name: 'Lo-fi Beats', sub: 'Chill instrumentals', q: 'lofi', h: 262 },
  { name: 'Synthwave', sub: 'Neon nights', q: 'synthwave', h: 300 },
  { name: 'Afro House', sub: 'Sunset grooves', q: 'afro house', h: 24 },
  { name: 'Hip-Hop', sub: 'Beats & flows', q: 'hip hop', h: 210 },
  { name: 'Jazz', sub: 'Late-night standards', q: 'jazz', h: 190 },
  { name: 'Electronic', sub: 'Club & beyond', q: 'electronic', h: 180 },
  { name: 'Indie', sub: 'Fresh discoveries', q: 'indie', h: 150 },
  { name: 'Ambient', sub: 'Deep focus', q: 'ambient', h: 225 },
  { name: 'R&B', sub: 'Smooth & soulful', q: 'rnb', h: 330 },
  { name: 'Rock', sub: 'Turn it up', q: 'rock', h: 8 },
  { name: 'Piano', sub: 'Solo keys', q: 'piano', h: 240 },
  { name: 'Latin', sub: 'Fiesta ready', q: 'latin', h: 42 },
];

const ui = {
  route: { name: 'home' },
  query: '',
  filterKind: 'all', // 'all' | 'full' | 'preview'
  sourceList: ALL_SOURCES.slice(), // sources the server currently offers
  sources: new Set(ALL_SOURCES),
  results: [],
  counts: {},
  tookMs: 0,
  searchedQuery: '',
  searching: false,
  searchError: null,
  archivePending: false, // phase-2 Internet Archive results still loading
  listContext: { tracks: [], playlistId: null },
  queueOpen: false,
  menu: null,
  ctrl: null,
  dragging: false,
  // offline library
  downloads: [],
  dlBusy: new Set(),
  ephemeral: false, // serverless host: the offline library is temporary (reported by /api/health)
  // streaming helpers (full-version lookup)
  fullBusy: new Set(),
  upgradeTried: new Set(),
  // now playing view
  nowPlaying: false,
  npTab: 'lyrics',
  lyrics: null,
  lyricsCtrl: null,
  // settings / sleep timer / pwa
  modal: null,
  sleepEndsAt: 0,
  sleepTimer: null,
  installEvent: null,
};

let downloadsTotalBytes = 0;
const searchMem = new Map(); // query -> { at, data }
let searchTimer = null;

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  const segs = pathPart.split('/').filter(Boolean);
  const params = new URLSearchParams(queryPart || '');
  if (segs[0] === 'search') return { name: 'search', q: params.get('q') || '' };
  if (segs[0] === 'library') return { name: 'library' };
  if (segs[0] === 'downloads') return { name: 'downloads' };
  if (segs[0] === 'playlist' && segs[1]) return { name: 'playlist', id: decodeURIComponent(segs[1]) };
  return { name: 'home' };
}

function navigate(path) {
  const target = '#' + path;
  if (location.hash === target) onRouteChange();
  else location.hash = path;
}

function goSearch(q) {
  q = (q || '').trim();
  searchInput.value = q;
  navigate('/search' + (q ? `?q=${encodeURIComponent(q)}` : ''));
  searchInput.focus();
}

function focusSearch() {
  searchInput.focus();
  searchInput.select();
}

function onRouteChange() {
  ui.route = parseHash();
  closeMenu();
  if (ui.route.name === 'search') {
    const q = (ui.route.q || '').trim();
    if (searchInput.value.trim() !== q) searchInput.value = q;
    renderSidebar();
    main.scrollTop = 0;
    runSearch(q);
  } else {
    renderAll();
    main.scrollTop = 0;
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function pushHistory(q) {
  q = (q || '').trim();
  if (q.length < 2) return;
  const lower = q.toLowerCase();
  const next = [q, ...db.history.filter((h) => String(h).toLowerCase() !== lower)].slice(0, 12);
  if (next.length === db.history.length && next.every((h, i) => h === db.history[i])) return;
  db.history = next;
  persist('history');
}

async function runSearch(q) {
  q = (q || '').trim();
  ui.query = q;
  if (q.length < 2) {
    ui.results = [];
    ui.counts = {};
    ui.searchedQuery = '';
    ui.searching = false;
    ui.searchError = null;
    ui.archivePending = false;
    renderView();
    return;
  }

  const lower = q.toLowerCase();
  const cached = searchMem.get(lower);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) {
    ui.archivePending = false;
    applySearch(cached.data, cached.archive || null);
    return;
  }

  if (ui.ctrl) ui.ctrl.abort();
  ui.searching = true;
  ui.searchError = null;
  ui.archivePending = true;
  renderView();

  const ctrl = new AbortController();
  ui.ctrl = ctrl;
  // Phase 2: the Internet Archive needs a metadata round-trip per item, so it runs
  // alongside the main search and its full-length CC tracks are appended when ready.
  const archivePromise = searchArchive(q, ctrl.signal).then(
    (data) => data,
    () => null
  );
  try {
    const data = await searchTracks(q, ctrl.signal);
    if (ctrl.signal.aborted) return;
    const entry = { at: Date.now(), data, archive: null };
    searchMem.set(lower, entry);
    if (searchMem.size > 40) searchMem.delete(searchMem.keys().next().value);
    applySearch(data, undefined);
    archivePromise.then((archive) => {
      if (ctrl.signal.aborted) return;
      const tracks = archive && Array.isArray(archive.tracks) ? archive.tracks : [];
      entry.archive = tracks;
      ui.archivePending = false;
      mergeArchive(lower, tracks);
    });
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    ui.searching = false;
    ui.archivePending = false;
    ui.searchError = (err && err.message) || 'Search failed';
    ui.results = [];
    ui.searchedQuery = q;
    renderView();
  }
}

/** Append phase-2 (Internet Archive) results when they arrive, if the user is still on that query. */
function mergeArchive(lower, tracks) {
  const stillHere = ui.route.name === 'search' && !ui.searching && ui.searchedQuery.toLowerCase() === lower && ui.query.trim().toLowerCase() === lower;
  if (!stillHere) return;
  const have = new Set(ui.results.map((t) => t.key || trackKey(t)));
  const fresh = [];
  for (const t of tracks) {
    const k = t.key || trackKey(t);
    if (have.has(k)) continue;
    have.add(k);
    fresh.push(t);
  }
  ui.results = ui.results.concat(fresh);
  ui.counts = { ...ui.counts, archive: fresh.length };
  renderView();
}

function applySearch(data, archiveTracks) {
  ui.results = Array.isArray(data.tracks) ? data.tracks.slice() : [];
  ui.counts = { ...(data.counts || {}) };
  // Keep the source chips in sync with what the server actually offers (e.g. Jamendo only with a key).
  if (Array.isArray(data.sources) && data.sources.length) {
    const active = data.sources.filter((s) => SRC_LABEL[s]);
    const next = ALL_SOURCES.filter((s) => active.includes(s)).concat(active.filter((s) => !ALL_SOURCES.includes(s)));
    const changed = next.length !== ui.sourceList.length || next.some((s, i) => s !== ui.sourceList[i]);
    if (changed) {
      for (const s of next) if (!ui.sourceList.includes(s)) ui.sources.add(s);
      for (const s of [...ui.sources]) if (!next.includes(s)) ui.sources.delete(s);
      ui.sourceList = next;
    }
  }
  if (Array.isArray(archiveTracks)) {
    const have = new Set(ui.results.map((t) => t.key || trackKey(t)));
    let added = 0;
    for (const t of archiveTracks) {
      const k = t.key || trackKey(t);
      if (have.has(k)) continue;
      have.add(k);
      ui.results.push(t);
      added++;
    }
    ui.counts.archive = added;
  } else if (archiveTracks === null) {
    ui.counts.archive = 0;
  }
  ui.tookMs = data.tookMs || 0;
  ui.searchedQuery = data.query || ui.query;
  ui.searching = false;
  ui.searchError = null;
  pushHistory(ui.searchedQuery);
  renderView();
}

function visibleResults() {
  return ui.results.filter((t) => {
    if (!ui.sources.has(t.src)) return false;
    if (ui.filterKind === 'full') return !!t.full;
    if (ui.filterKind === 'preview') return !t.full;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Offline library helpers
// ---------------------------------------------------------------------------

function dlFor(track) {
  if (!track) return null;
  const key = track.key || trackKey(track);
  return ui.downloads.find((d) => d.key === key) || null;
}

function isDownloaded(track) {
  return !!dlFor(track);
}

function downloadsAsTracks() {
  return ui.downloads.map((d) => ({
    src: d.src,
    id: d.id,
    key: d.key,
    title: d.title,
    artist: d.artist,
    album: d.album,
    art: d.art,
    duration: d.duration,
    full: d.full,
    genre: d.genre,
  }));
}

async function loadDownloads() {
  try {
    const data = await fetchDownloads();
    ui.downloads = Array.isArray(data.items) ? data.items : [];
    downloadsTotalBytes = Number(data.totalBytes) || 0;
  } catch {
    ui.downloads = [];
    downloadsTotalBytes = 0;
  }
  setDownloads(ui.downloads);
}

function refreshDownloadsState() {
  downloadsTotalBytes = ui.downloads.reduce((sum, d) => sum + (Number(d.size) || 0), 0);
  setDownloads(ui.downloads);
}

function syncDownloadUI(track) {
  const key = track.key || trackKey(track);
  const dl = !!dlFor(track);
  const busy = ui.dlBusy.has(key);
  document.querySelectorAll(`.dl-tag[data-dlkey="${CSS.escape(key)}"]`).forEach((el) => {
    el.hidden = !(dl || busy);
    el.innerHTML = busy ? '<span class="mini-spin"></span>' : icon('downloadDone', 15);
    el.title = busy ? 'Downloading…' : dl ? 'Downloaded — plays offline' : '';
  });
}

async function startDownload(track) {
  const key = track.key || trackKey(track);
  if (ui.dlBusy.has(key)) return;
  if (isDownloaded(track)) {
    toast('Already downloaded');
    return;
  }
  ui.dlBusy.add(key);
  syncDownloadUI(track);
  toast(`Downloading “${track.title}”…`);
  try {
    const item = await downloadTrack(track);
    if (!ui.downloads.some((d) => d.dlId === item.dlId)) {
      ui.downloads.unshift(item);
      refreshDownloadsState();
    }
    toast(item.full ? `Downloaded “${item.title}” for offline play` : `Saved 30-second preview of “${item.title}”`);
  } catch (err) {
    toast((err && err.message) || 'Download failed');
  } finally {
    ui.dlBusy.delete(key);
    syncDownloadUI(track);
    renderSidebar();
    if (ui.route.name === 'downloads') renderView();
    if (ui.modal) renderSettings();
  }
}

async function removeDownload(dlId) {
  const entry = ui.downloads.find((d) => d.dlId === dlId);
  if (!entry) return;
  try {
    await deleteDownload(dlId);
    ui.downloads = ui.downloads.filter((d) => d.dlId !== dlId);
    refreshDownloadsState();
    toast(entry.src === 'local' ? `Removed local file “${entry.title}”` : `Removed download “${entry.title}”`);
    document.querySelectorAll(`.dl-tag[data-dlkey="${CSS.escape(entry.key)}"]`).forEach((el) => {
      el.hidden = true;
      el.innerHTML = '';
    });
    renderSidebar();
    if (ui.route.name === 'downloads') renderView();
    if (ui.modal) renderSettings();
  } catch (err) {
    toast((err && err.message) || 'Could not remove download');
  }
}

async function handleLocalFiles(fileList) {
  const files = [...fileList].filter((f) => f && f.size > 0);
  if (!files.length) return;
  let ok = 0;
  const errors = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    toast(`Uploading ${i + 1} of ${files.length}: ${f.name}…`);
    try {
      const item = await uploadLocalFile(f);
      ui.downloads.unshift(item);
      refreshDownloadsState();
      ok++;
    } catch (err) {
      errors.push(`${f.name}: ${(err && err.message) || 'failed'}`);
    }
  }
  renderSidebar();
  if (ui.route.name === 'downloads') renderView();
  if (ui.modal) renderSettings();
  if (ok) toast(`Added ${ok} local file${ok === 1 ? '' : 's'} to your library`);
  if (errors.length) toast(errors[0]);
}

// ---------------------------------------------------------------------------
// Shared HTML builders
// ---------------------------------------------------------------------------

function artHTML(track, cls, fallbackSize = 18) {
  const art = track.art
    ? `<img src="${esc(track.art)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">`
    : '';
  return `<div class="art ${cls}" style="--h:${hue(track.title + track.artist)}"><span class="art-fallback">${icon('music', fallbackSize)}</span>${art}</div>`;
}

function isLiked(t) {
  return db.liked.some((x) => x.src === t.src && x.id === t.id);
}

function sourceBadgeHTML(t) {
  if (t.src === 'local') return '<span class="badge local">Local file</span>';
  if (t.full) return '<span class="badge full">Full track</span>';
  return '<span class="badge preview">Preview · 30s</span>';
}

function trackRowHTML(t, i, opts = {}) {
  const key = t.key || trackKey(t);
  const liked = isLiked(t);
  const album = t.album || t.genre || '';
  const dl = dlFor(t);
  const busy = ui.dlBusy.has(key);
  const albumCell = opts.meta
    ? `<span class="dim truncate">${esc(opts.meta(t))}</span>`
    : album
    ? `<button class="link truncate" type="button" data-action="search-album" title="Search “${esc(album)}”">${esc(album)}</button>`
    : '<span class="dim">—</span>';

  return `
  <div class="track-row" role="listitem" data-idx="${i}" data-key="${esc(key)}">
    <div class="col-idx">
      <span class="idx-num">${i + 1}</span>
      <button class="row-play icon-btn" type="button" data-action="play-row" title="Play ${esc(t.title)}" aria-label="Play ${esc(t.title)}">${icon('play', 18)}</button>
      <span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
    </div>
    <div class="col-main">
      ${artHTML(t, 'sm', 18)}
      <div class="col-text">
        <div class="t-title-row">
          <span class="t-title truncate">${esc(t.title)}</span>
          <span class="dl-tag" data-dlkey="${esc(key)}" ${dl || busy ? '' : 'hidden'} title="${busy ? 'Downloading…' : 'Downloaded — plays offline'}">${busy ? '<span class="mini-spin"></span>' : icon('downloadDone', 15)}</span>
        </div>
        <button class="t-artist link truncate" type="button" data-action="search-artist" title="More from ${esc(t.artist)}">${esc(t.artist)}</button>
      </div>
    </div>
    <div class="col-album">${albumCell}</div>
    <div class="col-badge">${sourceBadgeHTML(t)}</div>
    <div class="col-dur">${fmtTime(t.duration)}</div>
    <div class="col-actions">
      <button class="icon-btn like-btn ${liked ? 'is-liked' : ''}" type="button" data-action="like" data-key="${esc(key)}" title="${liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}" aria-label="Like">${icon(liked ? 'heartFilled' : 'heartOutline', 18)}</button>
      <button class="icon-btn" type="button" data-action="menu" title="More options" aria-label="More options">${icon('more', 20)}</button>
    </div>
  </div>`;
}

function trackListHTML(tracks, opts = {}) {
  ui.listContext = { tracks, playlistId: opts.playlistId || null };
  return `
    <div class="track-list" role="list">
      <div class="track-head" aria-hidden="true">
        <div class="col-idx">#</div>
        <div class="col-main">Title</div>
        <div class="col-album">${esc(opts.colAlbum || 'Album')}</div>
        <div class="col-badge">Source</div>
        <div class="col-dur">${icon('clock', 15)}</div>
        <div class="col-actions"></div>
      </div>
      ${tracks.map((t, i) => trackRowHTML(t, i, opts)).join('')}
    </div>`;
}

function skeletonList(n = 7) {
  const row = `
    <div class="track-row skel-row" aria-hidden="true">
      <div class="col-idx"><span class="skel" style="width:14px;height:14px"></span></div>
      <div class="col-main"><span class="skel" style="width:44px;height:44px;border-radius:8px"></span><span class="skel" style="width:38%;height:14px"></span></div>
      <div class="col-album"><span class="skel" style="width:60%;height:12px"></span></div>
      <div class="col-badge"><span class="skel" style="width:82px;height:20px;border-radius:999px"></span></div>
      <div class="col-dur"><span class="skel" style="width:32px;height:12px"></span></div>
      <div></div>
    </div>`;
  return `<div class="track-list">${row.repeat(n)}</div>`;
}

function picksHTML() {
  return `<div class="pick-grid">${QUICK_PICKS.map(
    (p) => `
    <button class="pick-card" type="button" data-q="${esc(p.q)}" style="--h:${p.h}">
      <span class="pick-orb" aria-hidden="true">${icon('wave', 20)}</span>
      <span class="pick-text"><span class="pick-name">${esc(p.name)}</span><span class="pick-sub">${esc(p.sub)}</span></span>
      <span class="pick-go" aria-hidden="true">${icon('arrow', 18)}</span>
    </button>`
  ).join('')}</div>`;
}

function likedCardHTML() {
  return `<a class="tcard" href="#/playlist/liked">
    <div class="tcard-art liked-cover"><span class="liked-cover-ic">${icon('heartFilled', 40)}</span></div>
    <div class="tcard-title">Liked Songs</div>
    <div class="tcard-sub">${db.liked.length} song${db.liked.length === 1 ? '' : 's'}</div>
  </a>`;
}

function playlistCardHTML(p) {
  const cover = p.tracks.find((t) => t.art);
  return `<a class="tcard" href="#/playlist/${p.id}">
    <div class="tcard-art art" style="--h:${hue(p.name)}">
      <span class="art-fallback">${icon('music', 30)}</span>
      ${cover ? `<img src="${esc(cover.art)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    </div>
    <div class="tcard-title truncate">${esc(p.name)}</div>
    <div class="tcard-sub">${p.tracks.length} song${p.tracks.length === 1 ? '' : 's'}</div>
  </a>`;
}

function recentCardHTML(t, i) {
  return `<button class="tcard tcard-btn" type="button" data-card-idx="${i}" data-card-ctx="recent">
    <div class="tcard-art art" style="--h:${hue(t.title + t.artist)}">
      <span class="art-fallback">${icon('music', 30)}</span>
      ${t.art ? `<img src="${esc(t.art)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
      <span class="tcard-play" aria-hidden="true">${icon('play', 22)}</span>
    </div>
    <div class="tcard-title truncate">${esc(t.title)}</div>
    <div class="tcard-sub truncate">${esc(t.artist)}</div>
  </button>`;
}

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

function renderSidebar() {
  const route = ui.route;
  const navItems = [
    { name: 'home', href: '#/', label: 'Home', ic: 'home' },
    { name: 'search', href: '#/search', label: 'Search', ic: 'search' },
    { name: 'library', href: '#/library', label: 'Your Library', ic: 'library' },
    { name: 'downloads', href: '#/downloads', label: 'Downloads', ic: 'download', badge: ui.downloads.length },
  ];
  sidebar.innerHTML = `
    <a class="brand" href="#/" aria-label="Sonora home">
      <span class="brand-mark">${icon('wave', 22)}</span>
      <span class="brand-name">Sonora</span>
    </a>
    <nav class="nav" aria-label="Main">
      ${navItems
        .map(
          (it) =>
            `<a class="nav-item ${route.name === it.name ? 'active' : ''}" href="${it.href}">${icon(it.ic, 20)}<span>${it.label}</span>${
              it.badge ? `<span class="count">${it.badge}</span>` : ''
            }</a>`
        )
        .join('')}
    </nav>
    <div class="side-block">
      <div class="side-head"><span>Your collection</span></div>
      <a class="nav-item liked-link ${route.name === 'playlist' && route.id === 'liked' ? 'active' : ''}" href="#/playlist/liked">
        <span class="liked-ic">${icon('heartFilled', 16)}</span>
        <span class="grow">Liked Songs</span>
        ${db.liked.length ? `<span class="count">${db.liked.length}</span>` : ''}
      </a>
      <div class="pl-list">
        ${
          db.playlists
            .map(
              (p) =>
                `<a class="nav-item pl-link ${route.name === 'playlist' && route.id === p.id ? 'active' : ''}" href="#/playlist/${p.id}">
                  ${icon('music', 16)}<span class="grow truncate">${esc(p.name)}</span><span class="count">${p.tracks.length}</span>
                </a>`
            )
            .join('') || '<div class="side-empty">No playlists yet</div>'
        }
      </div>
      <button class="btn-ghost side-new" id="newPlaylistBtn" type="button">${icon('plus', 18)}<span>New playlist</span></button>
    </div>
    <div class="side-bottom">
      <button class="nav-item side-settings" id="openSettings" type="button" title="Settings">${icon('settings', 20)}<span>Settings</span></button>
      <div class="side-foot">
        <div class="side-foot-title">${icon('sparkles', 14)} Streamed via Sonora</div>
        <p>Full-length streams from Audius &amp; the Internet Archive, 30-second previews via Deezer &amp; iTunes, lyrics via LRCLIB. Downloads, likes and playlists stay on this machine.</p>
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function renderView() {
  const r = ui.route;
  if (r.name === 'search') return renderSearch();
  if (r.name === 'library') return renderLibrary();
  if (r.name === 'downloads') return renderDownloads();
  if (r.name === 'playlist') return renderPlaylist(r.id);
  return renderHome();
}

function renderAll() {
  renderSidebar();
  renderView();
  syncPlayer();
  renderQueuePanel();
}

function heroBars() {
  const heights = [38, 62, 44, 78, 54, 92, 48, 70, 86, 40, 66, 96, 58, 74, 46, 88, 52, 68, 42, 80, 60, 90, 50, 72];
  return `<div class="bars">${heights
    .map((h, i) => `<i style="--h:${h}%;--d:${((i % 7) * 0.11).toFixed(2)}s;--o:${(0.35 + (i % 5) * 0.13).toFixed(2)}"></i>`)
    .join('')}</div>`;
}

function renderHome() {
  const hour = new Date().getHours();
  const greet = hour < 5 ? 'Good night' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const recent = db.recent.slice(0, 6);
  const playlists = db.playlists.slice(0, 5);

  view.innerHTML = `
    <section class="hero">
      <div class="hero-copy">
        <span class="eyebrow">${icon('sparkles', 14)} Search · stream · collect</span>
        <h1>${greet}.</h1>
        <p>Type any song, artist, or album. Sonora finds it online in real time and streams it through your own server — full-length wherever the open catalogs have it, official previews for the rest. On a preview, ⋯ → “Play full version” finds a full stream when one exists.</p>
        <div class="hero-actions">
          <button class="btn-primary" id="heroSearch" type="button">${icon('search', 18)} Find something to play</button>
          <button class="btn-ghost" id="heroSurprise" type="button">${icon('shuffle', 18)} Surprise me</button>
        </div>
      </div>
      <div class="hero-art" aria-hidden="true">${heroBars()}</div>
    </section>

    ${
      recent.length
        ? `<section class="section">
            <div class="section-head"><h2>Jump back in</h2><span class="section-sub">Recently played</span></div>
            <div class="card-grid">${recent.map((t, i) => recentCardHTML(t, i)).join('')}</div>
          </section>`
        : ''
    }

    <section class="section">
      <div class="section-head"><h2>Quick picks</h2><span class="section-sub">One tap starts a live search</span></div>
      ${picksHTML()}
    </section>

    <section class="section">
      <div class="section-head"><h2>Your playlists</h2><span class="section-sub">Saved in this browser</span></div>
      <div class="card-grid">
        ${likedCardHTML()}
        ${playlists.map(playlistCardHTML).join('')}
        <button class="tcard tcard-btn tcard-new" id="homeNewPlaylist" type="button">
          <div class="tcard-art new-cover">${icon('plus', 30)}</div>
          <div class="tcard-title">New playlist</div>
          <div class="tcard-sub">Build your own mix</div>
        </button>
      </div>
    </section>
  `;
  ui.listContext = { tracks: [], playlistId: null };
}

function renderSearch() {
  const q = ui.query;
  const showQuery = q.length >= 2;
  let body = '';

  if (!showQuery) {
    const history = db.history.slice(0, 10);
    const historyHTML = history.length
      ? `<div class="history-row">
          <span class="history-label">${icon('history', 15)} Recent searches</span>
          ${history.map((h) => `<button class="chip hist-chip" type="button" data-quick="${esc(h)}">${esc(h)}</button>`).join('')}
          <button class="chip hist-clear" type="button" id="clearHistory" title="Clear recent searches">${icon('close', 14)} Clear</button>
        </div>`
      : '';
    body = `
      ${historyHTML}
      <p class="lede">Search four live catalogs at once — full-length streams from Audius and the Internet Archive (Creative Commons) plus 30-second previews of the mainstream catalog. On a preview, ⋯ → “Play full version” looks for a full-length version. Try a song title, an artist, or start with a mood:</p>
      <div class="picks-wrap">${picksHTML()}</div>`;
  } else if (ui.searching) {
    body = skeletonList(7);
  } else if (ui.searchError) {
    body = `<div class="state-box error">
      <div class="state-ic">${icon('music', 28)}</div>
      <h3>Couldn't reach the music sources</h3>
      <p>${esc(ui.searchError)}</p>
      <button class="btn-primary" id="retrySearch" type="button">${icon('repeat', 18)} Try again</button>
    </div>`;
  } else if (ui.searchedQuery && ui.results.length === 0) {
    body = `<div class="state-box">
      <div class="state-ic">${icon('search', 28)}</div>
      <h3>No tracks found for “${esc(ui.searchedQuery)}”</h3>
      <p>Check the spelling, try a shorter query, or search for the artist instead. Or try one of these:</p>
      <div class="state-picks">${['lofi', 'synthwave', 'jazz', 'afro house', 'indie', 'piano']
        .map((s) => `<button class="chip" type="button" data-quick="${esc(s)}">${esc(s)}</button>`)
        .join('')}</div>
    </div>`;
  } else if (ui.searchedQuery) {
    const list = visibleResults();
    if (!list.length) {
      body = `<div class="state-box">
        <div class="state-ic">${icon('disc', 28)}</div>
        <h3>Nothing matches these filters</h3>
        <p>Your current filters hide all ${ui.results.length} results for this search.</p>
        <button class="btn-ghost" id="resetFilters" type="button">${icon('close', 16)} Reset filters</button>
      </div>`;
    } else {
      body =
        `<div class="results-meta">${list.length} track${list.length === 1 ? '' : 's'}${
          list.length !== ui.results.length ? ` (filtered from ${ui.results.length})` : ''
        } · ${ui.tookMs} ms</div>` + trackListHTML(list, {});
    }
  }

  view.innerHTML = `
    <div class="view-head">
      <h1>${showQuery ? `Results for <span class="q">“${esc(ui.query)}”</span>` : 'Search'}</h1>
    </div>
    ${showQuery ? searchChipsHTML() : ''}
    ${body}
  `;
  if (!showQuery) ui.listContext = { tracks: [], playlistId: null };
}

function searchChipsHTML() {
  const counts = ui.counts || {};
  const ready = !ui.searching && !ui.searchError && ui.searchedQuery;
  const kindBtn = (k, label, ic) =>
    `<button class="chip ${ui.filterKind === k ? 'active' : ''}" type="button" data-filter="${k}">${ic || ''}${label}</button>`;
  return `<div class="chips" role="group" aria-label="Filter results">
    ${kindBtn('all', 'All')}
    ${kindBtn('full', 'Full tracks', icon('disc', 15))}
    ${kindBtn('preview', '30s previews', icon('clock', 15))}
    <span class="chips-sep" aria-hidden="true"></span>
    ${ui.sourceList.map(
      (s) =>
        `<button class="chip src-chip ${ui.sources.has(s) ? 'active' : ''}" type="button" data-source="${s}" title="Toggle ${SRC_LABEL[s]} results">
          <i class="src-dot ${s}"></i>${SRC_LABEL[s]}${ready ? `<span class="chip-n">${s === 'archive' && ui.archivePending ? '…' : (counts[s] ?? 0)}</span>` : ''}
        </button>`
    ).join('')}
  </div>`;
}

function renderLibrary() {
  const rec = db.recent.slice(0, 12);
  view.innerHTML = `
    <div class="view-head">
      <h1>Your Library</h1>
      <div class="view-sub">${db.liked.length} liked · ${db.playlists.length} playlist${db.playlists.length === 1 ? '' : 's'} · ${ui.downloads.length} downloaded</div>
    </div>
    <div class="card-grid lib-grid">
      ${likedCardHTML()}
      ${db.playlists.map(playlistCardHTML).join('')}
      <button class="tcard tcard-btn tcard-new" id="libNewPlaylist" type="button">
        <div class="tcard-art new-cover">${icon('plus', 30)}</div>
        <div class="tcard-title">New playlist</div>
        <div class="tcard-sub">Build your own mix</div>
      </button>
    </div>
    <section class="section">
      <div class="section-head">
        <h2>Recently played</h2>
        ${rec.length ? `<button class="btn-ghost sm" id="clearRecent" type="button">${icon('trash', 15)} Clear</button>` : ''}
      </div>
      ${
        rec.length
          ? trackListHTML(rec, {})
          : `<div class="state-box sm"><div class="state-ic">${icon('clock', 24)}</div><h3>Nothing played yet</h3><p>Anything you play shows up here so you can jump back in.</p></div>`
      }
    </section>
  `;
  if (!rec.length) ui.listContext = { tracks: [], playlistId: null };
}

function renderDownloads() {
  const items = ui.downloads;
  const tracks = downloadsAsTracks();
  const meta = (t) => {
    const d = dlFor(t);
    return d ? `${fmtBytes(d.size)} · ${timeAgo(d.downloadedAt)}` : '';
  };

  view.innerHTML = `
    <div class="view-head">
      <h1>Downloads</h1>
      <div class="view-sub">${items.length} item${items.length === 1 ? '' : 's'} · ${fmtBytes(downloadsTotalBytes)} stored on this server · playable without internet${ui.ephemeral ? ' · hosted demo: the offline library is temporary and may reset at any time' : ''}</div>
    </div>
    <div class="dl-toolbar">
      <button class="btn-primary" id="dlPlay" type="button" ${items.length ? '' : 'disabled'}>${icon('play', 18)} Play all</button>
      <button class="btn-ghost" id="dlShuffle" type="button" ${items.length ? '' : 'disabled'}>${icon('shuffle', 18)} Shuffle</button>
      <button class="btn-ghost" id="dlAddFiles" type="button">${icon('upload', 18)} Add local files</button>
      <span class="dl-hint">${icon('sparkles', 14)} Full tracks, saved 30-second previews and your own audio files live here.</span>
    </div>
    ${
      items.length
        ? trackListHTML(tracks, { meta, colAlbum: 'Details' })
        : `<div class="state-box">
            <div class="state-ic">${icon('download', 28)}</div>
            <h3>No downloads yet</h3>
            <p>Open the ⋯ menu on any track and choose <b>Download</b> to keep it here for offline listening. You can also add your own MP3, M4A, WAV, FLAC or OGG files.</p>
            <button class="btn-primary" id="dlAddFiles2" type="button">${icon('upload', 18)} Add local files</button>
          </div>`
    }
  `;
  if (!items.length) ui.listContext = { tracks: [], playlistId: null };
}

function renderPlaylist(id) {
  const isLiked = id === 'liked';
  const pl = isLiked ? { id: 'liked', name: 'Liked Songs', tracks: db.liked } : db.playlists.find((p) => p.id === id);
  if (!pl) {
    view.innerHTML = `<div class="state-box">
      <div class="state-ic">${icon('music', 28)}</div>
      <h3>Playlist not found</h3>
      <p>It may have been deleted from this browser.</p>
      <a class="btn-primary" href="#/library">Back to library</a>
    </div>`;
    ui.listContext = { tracks: [], playlistId: null };
    return;
  }

  const tracks = pl.tracks;
  const total = tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
  const meta = `${tracks.length} song${tracks.length === 1 ? '' : 's'}${tracks.length ? ' · ' + fmtLong(total) : ''}`;
  const cover = !isLiked ? tracks.find((t) => t.art) : null;

  const coverHTML = isLiked
    ? `<div class="pl-cover liked-cover"><span class="liked-cover-ic">${icon('heartFilled', 72)}</span></div>`
    : `<div class="pl-cover art" style="--h:${hue(pl.name)}">
        <span class="art-fallback">${icon('music', 64)}</span>
        ${cover ? `<img src="${esc(cover.art)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
      </div>`;

  view.innerHTML = `
    <section class="pl-head">
      ${coverHTML}
      <div class="pl-info">
        <span class="eyebrow">${isLiked ? 'Collection' : 'Playlist'}</span>
        <div class="pl-title-row">
          <h1 class="pl-name" id="plName">${esc(pl.name)}</h1>
          ${isLiked ? '' : `<button class="icon-btn" id="plRename" type="button" title="Rename playlist" aria-label="Rename playlist">${icon('edit', 18)}</button>`}
        </div>
        <div class="pl-meta">${meta}</div>
        <div class="pl-actions">
          <button class="btn-primary" id="plPlay" type="button" ${tracks.length ? '' : 'disabled'}>${icon('play', 18)} Play</button>
          <button class="btn-ghost" id="plShuffle" type="button" ${tracks.length ? '' : 'disabled'}>${icon('shuffle', 18)} Shuffle</button>
          ${isLiked ? '' : `<button class="btn-ghost danger" id="plDelete" type="button">${icon('trash', 16)} Delete</button>`}
        </div>
      </div>
    </section>
    ${
      tracks.length
        ? trackListHTML(tracks, { playlistId: isLiked ? null : pl.id })
        : `<div class="state-box">
            <div class="state-ic">${icon(isLiked ? 'heartOutline' : 'playlistAdd', 28)}</div>
            <h3>${isLiked ? 'No liked songs yet' : 'This playlist is empty'}</h3>
            <p>${
              isLiked
                ? 'Tap the heart on any track and it lands here.'
                : 'Search for something you like, open the ⋯ menu on a track and choose “Add to playlist”.'
            }</p>
            <button class="btn-primary" id="plFind" type="button">${icon('search', 18)} Find songs</button>
          </div>`
    }
  `;
  if (!tracks.length) ui.listContext = { tracks: [], playlistId: isLiked ? null : pl.id };
}

// ---------------------------------------------------------------------------
// Queue panel
// ---------------------------------------------------------------------------

function queueRowHTML(t, qi, isCur) {
  return `<div class="q-row ${isCur ? 'is-current' : ''}" data-qi="${qi}" data-key="${esc(t.key || trackKey(t))}" role="button" tabindex="0">
    ${artHTML(t, 'xs', 14)}
    <div class="q-text">
      <div class="t-title truncate">${esc(t.title)}</div>
      <div class="q-sub truncate">${esc(t.artist)}</div>
    </div>
    <span class="badge ${t.src === 'local' ? 'local' : t.full ? 'full' : 'preview'}">${t.src === 'local' ? 'Local' : t.full ? 'Full' : '30s'}</span>
    <button class="icon-btn q-rm" type="button" data-qremove="${qi}" title="Remove from queue" aria-label="Remove from queue">${icon('close', 15)}</button>
  </div>`;
}

function renderQueuePanel() {
  queuePanel.classList.toggle('open', ui.queueOpen);
  const cur = player.current();
  const upNext = player.queue.slice(player.index + 1);

  queuePanel.innerHTML = `
    <div class="q-head">
      <h2>Queue</h2>
      <div class="q-head-actions">
        ${player.queue.length ? `<button class="btn-ghost sm" id="qClear" type="button">${icon('trash', 15)} Clear</button>` : ''}
        <button class="icon-btn" id="qClose" type="button" title="Close queue" aria-label="Close queue">${icon('close', 20)}</button>
      </div>
    </div>
    <div class="q-body">
      ${
        cur
          ? `<div class="q-label">Now playing</div>${queueRowHTML(cur, player.index, true)}`
          : `<div class="state-box sm"><div class="state-ic">${icon('queue', 24)}</div><h3>Queue is empty</h3><p>Play a track or use ⋯ → “Add to queue”.</p></div>`
      }
      ${
        upNext.length
          ? `<div class="q-label">Next up <span>${upNext.length}</span></div>${upNext
              .map((t, i) => queueRowHTML(t, player.index + 1 + i, false))
              .join('')}`
          : cur
          ? `<div class="q-label">Next up</div><div class="q-end">End of queue — autoplay will pick similar tracks when this one ends, or add more with the ⋯ menu.</div>`
          : ''
      }
    </div>
  `;
}

function toggleQueue(open) {
  ui.queueOpen = typeof open === 'boolean' ? open : !ui.queueOpen;
  renderQueuePanel();
  $('pQueue').classList.toggle('active', ui.queueOpen);
}

// ---------------------------------------------------------------------------
// Context menu
// ---------------------------------------------------------------------------

function openMenu(track, x, y, opts = {}) {
  ui.menu = { track, x, y, sub: null, playlistId: opts.playlistId || null };
  renderMenu();
}

function closeMenu() {
  if (!ui.menu && menuEl.hidden) return;
  ui.menu = null;
  menuEl.hidden = true;
  menuEl.innerHTML = '';
}

function renderMenu() {
  if (!ui.menu) {
    menuEl.hidden = true;
    menuEl.innerHTML = '';
    return;
  }
  const { track, x, y, sub, playlistId } = ui.menu;
  const liked = isLiked(track);
  const key = track.key || trackKey(track);
  const dl = dlFor(track);
  const busy = ui.dlBusy.has(key);
  const inPlaylist = (p) => p.tracks.some((t) => t.src === track.src && t.id === track.id);

  menuEl.hidden = false;
  menuEl.innerHTML =
    sub === 'playlists'
      ? `<div class="menu-head"><button class="menu-back icon-btn" type="button" data-mact="back" aria-label="Back">${icon('back', 18)}</button><span class="truncate">Add to playlist</span></div>
         <div class="menu-list">
           ${db.playlists
             .map(
               (p) =>
                 `<button class="menu-item" type="button" data-mact="addto" data-pid="${p.id}">${icon('music', 16)}<span class="grow truncate">${esc(p.name)}</span>${inPlaylist(p) ? icon('check', 16) : ''}</button>`
             )
             .join('')}
           <button class="menu-item accent" type="button" data-mact="newpl">${icon('plus', 16)}<span class="grow">New playlist</span></button>
         </div>`
      : `<div class="menu-head"><span class="truncate">${esc(track.title)}</span></div>
         <div class="menu-list">
           ${
             !track.full && track.src !== 'local'
               ? `<button class="menu-item accent" type="button" data-mact="full"><span class="grow">Play full version</span>${ui.fullBusy.has(key) ? '<span class="mini-spin"></span>' : icon('wave', 16)}</button>`
               : ''
           }
           <button class="menu-item" type="button" data-mact="playnext">${icon('next', 18)}<span class="grow">Play next</span></button>
           <button class="menu-item" type="button" data-mact="queue">${icon('queue', 18)}<span class="grow">Add to queue</span></button>
           <button class="menu-item" type="button" data-mact="playlists">${icon('playlistAdd', 18)}<span class="grow">Add to playlist</span>${icon('arrow', 16)}</button>
           ${
             dl
               ? `<button class="menu-item danger" type="button" data-mact="removedl">${icon('trash', 16)}<span class="grow">Remove download</span></button>`
               : `<button class="menu-item" type="button" data-mact="download" ${busy ? 'disabled' : ''}>${icon('download', 18)}<span class="grow">${busy ? 'Downloading…' : 'Download'}</span></button>`
           }
           <div class="menu-sep"></div>
           <button class="menu-item" type="button" data-mact="like">${icon(liked ? 'heartFilled' : 'heartOutline', 18)}<span class="grow">${liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}</span></button>
           ${playlistId ? `<button class="menu-item danger" type="button" data-mact="removepl">${icon('trash', 16)}<span class="grow">Remove from this playlist</span></button>` : ''}
           <div class="menu-sep"></div>
           <button class="menu-item" type="button" data-mact="artist">${icon('search', 18)}<span class="grow">Go to artist</span></button>
           ${track.album ? `<button class="menu-item" type="button" data-mact="album">${icon('disc', 18)}<span class="grow">Go to album</span></button>` : ''}
         </div>`;

  const rect = menuEl.getBoundingClientRect();
  const pad = 10;
  let left = Math.min(x, window.innerWidth - rect.width - pad);
  let top = y;
  if (top + rect.height > window.innerHeight - 96 - pad) top = Math.max(pad, window.innerHeight - 96 - rect.height - pad);
  menuEl.style.left = Math.max(pad, left) + 'px';
  menuEl.style.top = Math.max(pad, top) + 'px';
}

// ---------------------------------------------------------------------------
// Likes / playlists / recents
// ---------------------------------------------------------------------------

function syncLikeButtons(track) {
  const key = track.key || trackKey(track);
  const liked = isLiked(track);
  document.querySelectorAll(`.like-btn[data-key="${CSS.escape(key)}"]`).forEach((btn) => {
    btn.classList.toggle('is-liked', liked);
    btn.innerHTML = icon(liked ? 'heartFilled' : 'heartOutline', 18);
    btn.title = liked ? 'Remove from Liked Songs' : 'Add to Liked Songs';
  });
  syncPlayer();
  syncNowPlaying();
}

function toggleLike(track) {
  const key = trackKey(track);
  const i = db.liked.findIndex((t) => trackKey(t) === key);
  if (i >= 0) {
    db.liked.splice(i, 1);
    toast('Removed from Liked Songs');
  } else {
    db.liked.unshift({ ...track });
    toast('Added to Liked Songs');
  }
  persist('liked');
  syncLikeButtons(track);
  renderSidebar();
  if (ui.route.name === 'playlist' && ui.route.id === 'liked') renderView();
}

function createPlaylist(name, tracks = []) {
  const pl = { id: uid(), name, createdAt: Date.now(), tracks: tracks.map((t) => ({ ...t })) };
  db.playlists.unshift(pl);
  persist('playlists');
  renderSidebar();
  return pl;
}

function nextPlaylistName() {
  let n = db.playlists.length + 1;
  let name = `My Playlist #${n}`;
  while (db.playlists.some((p) => p.name === name)) {
    n++;
    name = `My Playlist #${n}`;
  }
  return name;
}

function addToPlaylist(pl, track) {
  const key = trackKey(track);
  if (pl.tracks.some((t) => trackKey(t) === key)) {
    toast(`Already in “${pl.name}”`);
    return;
  }
  pl.tracks.push({ ...track });
  persist('playlists');
  renderSidebar();
  toast(`Added to “${pl.name}”`);
  if (ui.route.name === 'playlist' && ui.route.id === pl.id) renderView();
}

function deleteCurrentPlaylist() {
  const pl = db.playlists.find((p) => p.id === ui.route.id);
  if (!pl) return;
  if (!window.confirm(`Delete playlist “${pl.name}”? This can't be undone.`)) return;
  db.playlists = db.playlists.filter((p) => p.id !== pl.id);
  persist('playlists');
  toast('Playlist deleted');
  navigate('/library');
}

function startRename() {
  const h1 = $('plName');
  const pl = db.playlists.find((p) => p.id === ui.route.id);
  if (!h1 || !pl) return;

  const input = document.createElement('input');
  input.className = 'pl-name-input';
  input.value = pl.name;
  input.maxLength = 60;
  input.setAttribute('aria-label', 'Playlist name');
  h1.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) {
      const value = input.value.trim();
      if (value && value !== pl.name) {
        pl.name = value;
        persist('playlists');
        renderSidebar();
        toast('Playlist renamed');
      }
    }
    renderView();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
}

function pushRecent(t) {
  if (!t) return;
  const key = trackKey(t);
  db.recent = [{ ...t }, ...db.recent.filter((x) => trackKey(x) !== key)].slice(0, 40);
  persist('recent');
  if (ui.route.name === 'home') renderView();
}

// ---------------------------------------------------------------------------
// Now Playing view (full-screen player with lyrics + queue)
// ---------------------------------------------------------------------------

function openNowPlaying() {
  if (!player.current()) return;
  ui.nowPlaying = true;
  closeMenu();
  nowPlayingEl.hidden = false;
  document.body.classList.add('np-open');
  renderNowPlaying();
  syncNowPlaying();
}

function closeNowPlaying() {
  ui.nowPlaying = false;
  nowPlayingEl.hidden = true;
  nowPlayingEl.innerHTML = '';
  document.body.classList.remove('np-open');
}

function renderNowPlaying() {
  const t = player.current();
  if (!t) {
    closeNowPlaying();
    return;
  }
  const key = t.key || trackKey(t);
  const liked = isLiked(t);
  const dl = isDownloaded(t);
  const busy = ui.dlBusy.has(key);

  nowPlayingEl.innerHTML = `
    <div class="np-bg" aria-hidden="true" style="--h:${hue(t.title + t.artist)}">
      ${t.art ? `<img src="${esc(t.art)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    </div>
    <header class="np-top">
      <button class="icon-btn np-close" id="npClose" type="button" title="Close (Esc)" aria-label="Close now playing view">${icon('chevronDown', 26)}</button>
      <span class="np-eyebrow">Now playing</span>
      <span class="np-top-spacer"></span>
    </header>
    <div class="np-body">
      <div class="np-left">
        <div class="np-art art" style="--h:${hue(t.title + t.artist)}">
          <span class="art-fallback">${icon('music', 72)}</span>
          ${t.art ? `<img src="${esc(t.art)}" alt="${esc(t.title)}" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
        </div>
        <div class="np-info">
          <div class="np-titles">
            <div class="np-text">
              <h2 class="np-title" id="npTitle">${esc(t.title)}</h2>
              <div class="np-artist" id="npArtist">${esc(t.artist)}${t.album ? ` · ${esc(t.album)}` : ''}</div>
            </div>
            <button class="icon-btn np-like ${liked ? 'is-liked' : ''}" id="npLike" type="button" title="${liked ? 'Remove from Liked Songs' : 'Add to Liked Songs'}" aria-label="Like">${icon(liked ? 'heartFilled' : 'heartOutline', 26)}</button>
          </div>
          <div class="np-progress">
            <span class="p-time" id="npCur">0:00</span>
            <input type="range" id="npSeek" class="range seek" min="0" max="1000" step="1" value="0" aria-label="Seek">
            <span class="p-time" id="npDur">--:--</span>
          </div>
          <div class="np-controls">
            <button class="icon-btn" id="npShuffle" type="button" title="Shuffle" aria-label="Shuffle">${icon('shuffle', 22)}</button>
            <button class="icon-btn" id="npPrev" type="button" title="Previous" aria-label="Previous">${icon('prev', 32)}</button>
            <button class="play-btn np-play" id="npPlay" type="button" title="Play" aria-label="Play">${icon('play', 34)}</button>
            <button class="icon-btn" id="npNext" type="button" title="Next" aria-label="Next">${icon('next', 32)}</button>
            <button class="icon-btn" id="npRepeat" type="button" title="Repeat" aria-label="Repeat">${icon('repeat', 22)}</button>
          </div>
          <div class="np-tags">
            ${sourceBadgeHTML(t)}
            ${dl ? `<span class="badge offline">${icon('downloadDone', 12)} Offline</span>` : ''}
            ${busy ? '<span class="badge offline"><span class="mini-spin"></span> Downloading…</span>' : ''}
          </div>
        </div>
      </div>
      <aside class="np-side">
        <div class="np-tabs" role="tablist">
          <button class="np-tab ${ui.npTab === 'lyrics' ? 'active' : ''}" type="button" data-nptab="lyrics" role="tab">${icon('mic', 16)} Lyrics</button>
          <button class="np-tab ${ui.npTab === 'queue' ? 'active' : ''}" type="button" data-nptab="queue" role="tab">${icon('queue', 16)} Queue <span class="np-tab-n" id="npQueueN">${Math.max(0, player.queue.length - player.index - 1)}</span></button>
        </div>
        <div class="np-panel" id="npPanel"></div>
      </aside>
    </div>
  `;

  bindNowPlaying();
  renderNpPanel();
  loadLyrics(t);
}

function bindNowPlaying() {
  const on = (id, fn) => {
    const el = $(id);
    if (el) el.addEventListener('click', fn);
  };
  on('npClose', closeNowPlaying);
  on('npPlay', () => player.toggle());
  on('npNext', () => player.next());
  on('npPrev', () => player.prev());
  on('npShuffle', () => player.setShuffle(!player.shuffle));
  on('npRepeat', () => player.cycleRepeat());
  on('npLike', () => {
    const t = player.current();
    if (t) toggleLike(t);
  });

  const seekNp = $('npSeek');
  if (seekNp) {
    seekNp.addEventListener('pointerdown', () => {
      ui.dragging = true;
    });
    seekNp.addEventListener('input', () => {
      const d = currentDuration();
      const v = Number(seekNp.value) / 1000;
      const pct = (v * 100).toFixed(2) + '%';
      seekNp.style.setProperty('--p', pct);
      seek.value = seekNp.value;
      seek.style.setProperty('--p', pct);
      if (d > 0) {
        try {
          audio.currentTime = v * d;
        } catch {
          /* not seekable yet */
        }
      }
      const npCur = $('npCur');
      if (npCur) npCur.textContent = fmtTime(v * d);
    });
  }

  nowPlayingEl.querySelectorAll('[data-nptab]').forEach((btn) => {
    btn.addEventListener('click', () => setNpTab(btn.dataset.nptab));
  });

  const panel = $('npPanel');
  if (panel) {
    panel.addEventListener('click', (e) => {
      const rm = e.target.closest('[data-qremove]');
      if (rm) {
        e.stopPropagation();
        player.removeAt(Number(rm.dataset.qremove));
        return;
      }
      const line = e.target.closest('.lyr-line');
      if (line) {
        const at = Number(line.dataset.t);
        if (isFinite(at)) {
          player.seek(at + 0.05);
          if (audio.paused) player.play();
        }
        return;
      }
      const row = e.target.closest('.q-row');
      if (row) player.jumpTo(Number(row.dataset.qi));
    });
  }
}

function setNpTab(tab) {
  ui.npTab = tab === 'queue' ? 'queue' : 'lyrics';
  nowPlayingEl.querySelectorAll('[data-nptab]').forEach((b) => b.classList.toggle('active', b.dataset.nptab === ui.npTab));
  renderNpPanel();
  const t = player.current();
  if (ui.npTab === 'lyrics' && t) loadLyrics(t);
}

function renderNpPanel() {
  const panel = $('npPanel');
  if (!panel) return;
  const t = player.current();
  if (!t) return;

  if (ui.npTab === 'queue') {
    const upNext = player.queue.slice(player.index + 1);
    panel.innerHTML = `<div class="np-q">
      ${queueRowHTML(t, player.index, true)}
      ${
        upNext.length
          ? `<div class="q-label">Next up <span>${upNext.length}</span></div>${upNext.map((x, i) => queueRowHTML(x, player.index + 1 + i, false)).join('')}`
          : '<div class="q-end">Nothing queued. Use ⋯ → “Play next” or “Add to queue”, or let autoplay pick similar tracks when this one ends.</div>'
      }
    </div>`;
    syncActiveRows();
    return;
  }

  renderLyricsInto(panel);
}

async function loadLyrics(t) {
  const key = t.key || trackKey(t);
  if (ui.lyrics && ui.lyrics.key === key && !ui.lyrics.error) return; // loaded or loading
  if (ui.lyricsCtrl) ui.lyricsCtrl.abort();
  const ctrl = new AbortController();
  ui.lyricsCtrl = ctrl;
  ui.lyrics = { key, loading: true, synced: null, plain: null, error: null, active: -1 };
  if (ui.nowPlaying && ui.npTab === 'lyrics') renderLyricsInto($('npPanel'));

  try {
    const data = await fetchLyrics(t, ctrl.signal);
    if (ctrl.signal.aborted) return;
    ui.lyrics = { key, loading: false, synced: data.synced || null, plain: data.plain || null, error: null, active: -1 };
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    ui.lyrics = { key, loading: false, synced: null, plain: null, error: 'Lyrics lookup failed', active: -1 };
  }

  if (ui.nowPlaying && ui.npTab === 'lyrics' && player.current() && trackKey(player.current()) === key) {
    renderLyricsInto($('npPanel'));
    syncLyricsHighlight(true);
  }
}

function renderLyricsInto(panel) {
  if (!panel) return;
  const t = player.current();
  if (!t) return;
  const key = t.key || trackKey(t);
  const ly = ui.lyrics && ui.lyrics.key === key ? ui.lyrics : null;

  if (!ly || ly.loading) {
    const widths = [58, 72, 46, 80, 64, 52, 76, 60, 40];
    panel.innerHTML = `<div class="lyr-skel" aria-hidden="true">${widths
      .map((w) => `<span class="skel" style="width:${w}%;height:18px;margin:15px 0;display:block"></span>`)
      .join('')}</div>`;
    return;
  }

  if (ly.synced && ly.synced.length) {
    panel.innerHTML = `<div class="lyr-list" id="lyrList">${ly.synced
      .map((l, i) => `<button class="lyr-line" type="button" data-t="${l.t}" data-i="${i}">${esc(l.text)}</button>`)
      .join('')}</div><div class="lyr-foot">Lyrics via LRCLIB · click any line to jump there</div>`;
    ly.active = -1;
    syncLyricsHighlight(true);
    return;
  }

  if (ly.plain) {
    panel.innerHTML = `<div class="lyr-plain">${esc(ly.plain)}</div><div class="lyr-foot">Lyrics via LRCLIB</div>`;
    return;
  }

  panel.innerHTML = `<div class="lyr-empty">
    <div class="state-ic">${icon('mic', 24)}</div>
    <h3>${ly.error ? 'Couldn’t load lyrics' : 'No lyrics found'}</h3>
    <p>${
      ly.error
        ? 'Check your connection and try again in a moment.'
        : `LRCLIB has no lyrics for “${esc(t.title)}” by ${esc(t.artist)}.`
    }</p>
  </div>`;
}

function syncLyricsHighlight(force = false) {
  if (!ui.nowPlaying || ui.npTab !== 'lyrics') return;
  const ly = ui.lyrics;
  const panel = $('npPanel');
  if (!ly || !ly.synced || !ly.synced.length || !panel) return;
  const lines = panel.querySelectorAll('.lyr-line');
  if (!lines.length) return;

  const now = (audio.currentTime || 0) + 0.25;
  let lo = 0;
  let hi = ly.synced.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ly.synced[mid].t <= now) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!force && idx === ly.active) return;
  ly.active = idx;
  lines.forEach((el, i) => {
    el.classList.toggle('is-active', i === idx);
    el.classList.toggle('is-past', i < idx);
  });
  if (idx >= 0) {
    const el = lines[idx];
    const top = el.offsetTop - panel.clientHeight / 2 + el.offsetHeight / 2;
    try {
      panel.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    } catch {
      panel.scrollTop = Math.max(0, top);
    }
  }
}

function syncNowPlaying() {
  if (!ui.nowPlaying) return;
  const t = player.current();
  if (!t) {
    closeNowPlaying();
    return;
  }
  const set = (id, html) => {
    const el = $(id);
    if (el) el.innerHTML = html;
  };
  set('npPlay', player.playing ? icon('pause', 34) : icon('play', 34));
  const npPlay = $('npPlay');
  if (npPlay) {
    npPlay.title = player.playing ? 'Pause' : 'Play';
    npPlay.setAttribute('aria-label', player.playing ? 'Pause' : 'Play');
  }
  const sh = $('npShuffle');
  if (sh) sh.classList.toggle('active', player.shuffle);
  const rp = $('npRepeat');
  if (rp) {
    rp.classList.toggle('active', player.repeat !== 'off');
    rp.innerHTML = icon(player.repeat === 'one' ? 'repeatOne' : 'repeat', 22);
    rp.title = 'Repeat: ' + player.repeat;
  }
  const lk = $('npLike');
  if (lk) {
    const liked = isLiked(t);
    lk.classList.toggle('is-liked', liked);
    lk.innerHTML = icon(liked ? 'heartFilled' : 'heartOutline', 26);
    lk.title = liked ? 'Remove from Liked Songs' : 'Add to Liked Songs';
  }
  const qn = $('npQueueN');
  if (qn) qn.textContent = String(Math.max(0, player.queue.length - player.index - 1));
  updateSeekUI();
}

// ---------------------------------------------------------------------------
// Settings modal + sleep timer
// ---------------------------------------------------------------------------

function openSettings() {
  ui.modal = 'settings';
  closeMenu();
  renderSettings();
  modalEl.hidden = false;
  document.body.classList.add('modal-open');
}

function closeSettings() {
  ui.modal = null;
  modalEl.hidden = true;
  modalEl.innerHTML = '';
  document.body.classList.remove('modal-open');
}

function renderSettings() {
  if (ui.modal !== 'settings') return;
  const autoplay = db.prefs.autoplay !== false;
  const preferFull = db.prefs.preferFull !== false;
  const mediaSession = db.prefs.mediaSession !== false;
  const sleepOn = !!ui.sleepEndsAt;
  const sleepLeft = sleepOn && ui.sleepEndsAt > 0 ? fmtTime(Math.max(0, (ui.sleepEndsAt - Date.now()) / 1000)) : '';
  const sleepMins = sleepOn && ui.sleepEndsAt > 0 ? Math.round((ui.sleepEndsAt - Date.now()) / 60000) : 0;

  modalEl.innerHTML = `
    <div class="modal-backdrop" data-close="1"></div>
    <div class="modal-card" role="dialog" aria-modal="true" aria-label="Settings">
      <div class="modal-head">
        <h2>${icon('settings', 20)} Settings</h2>
        <button class="icon-btn" id="modalClose" type="button" title="Close" aria-label="Close">${icon('close', 20)}</button>
      </div>
      <div class="modal-body">
        <section class="set-block">
          <h3>Playback</h3>
          <label class="set-row">
            <span class="set-text">
              <span class="set-title">Autoplay similar tracks</span>
              <span class="set-sub">When the queue runs out, keep the music going with tracks like the one that just finished.</span>
            </span>
            <input type="checkbox" id="setAutoplay" class="switch" ${autoplay ? 'checked' : ''}>
          </label>
          <label class="set-row">
            <span class="set-text">
              <span class="set-title">Sleep timer</span>
              <span class="set-sub">${sleepOn ? (ui.sleepEndsAt === -1 ? 'Playback will pause at the end of the current track.' : `Playback pauses in ${sleepLeft}.`) : 'Pause playback automatically after a while.'}</span>
            </span>
            <select id="setSleep" class="select">
              <option value="0" ${!sleepOn ? 'selected' : ''}>Off</option>
              ${[5, 15, 30, 45, 60, 90].map((n) => `<option value="${n}" ${sleepMins === n ? 'selected' : ''}>${n} min</option>`).join('')}
              <option value="end" ${ui.sleepEndsAt === -1 ? 'selected' : ''}>End of track</option>
            </select>
          </label>
          <label class="set-row">
            <span class="set-text">
              <span class="set-title">Prefer full-length streams</span>
              <span class="set-sub">When a 30-second preview starts, switch to a full-length original from Audius or the Internet Archive if one exists. The ⋯ menu’s “Play full version” also finds remixes, covers and live takes.</span>
            </span>
            <input type="checkbox" id="setPreferFull" class="switch" ${preferFull ? 'checked' : ''}>
          </label>
          <label class="set-row">
            <span class="set-text">
              <span class="set-title">Show in system media controls</span>
              <span class="set-sub">Off hides the song from the phone notification, lock screen and hardware media keys. On keeps the title, artwork and play/pause controls there.</span>
            </span>
            <input type="checkbox" id="setMediaSession" class="switch" ${mediaSession ? 'checked' : ''}>
          </label>
        </section>
        <section class="set-block">
          <h3>Offline storage</h3>
          <div class="set-row static">
            <span class="set-text">
              <span class="set-title">${ui.downloads.length} item${ui.downloads.length === 1 ? '' : 's'} · ${fmtBytes(downloadsTotalBytes)}</span>
              <span class="set-sub">Saved in <code>data/files</code> on this server. Downloaded tracks play from disk, even with no internet.</span>
            </span>
            <button class="btn-ghost sm" id="setOpenDownloads" type="button">Open downloads</button>
          </div>
        </section>
        <section class="set-block">
          <h3>Search &amp; data</h3>
          <div class="set-row static">
            <span class="set-text">
              <span class="set-title">Recent searches</span>
              <span class="set-sub">${db.history.length} saved in this browser.</span>
            </span>
            <button class="btn-ghost sm" id="setClearHistory" type="button" ${db.history.length ? '' : 'disabled'}>Clear</button>
          </div>
        </section>
        <section class="set-block">
          <h3>Keyboard shortcuts</h3>
          <div class="keys-grid">
            <span><kbd>/</kbd> Search</span>
            <span><kbd>Space</kbd> Play / pause</span>
            <span><kbd>←</kbd><kbd>→</kbd> Seek 5 seconds</span>
            <span><kbd>Shift</kbd> + <kbd>←</kbd><kbd>→</kbd> Previous / next</span>
            <span><kbd>M</kbd> Mute</span>
            <span><kbd>Esc</kbd> Close overlays</span>
          </div>
        </section>
        <p class="set-foot">Sonora streams all audio through your own server. Full-length music streams live from Audius, the Internet Archive (Creative Commons)${ui.sourceList.includes('jamendo') ? ' and Jamendo' : ''} and files you add yourself; mainstream catalog tracks come from Deezer and iTunes as their official 30-second previews. When a preview has no full-length match, ⋯ → “Play full version” shows similar full-length versions instead. Lyrics by LRCLIB.</p>
      </div>
    </div>`;

  $('modalClose').addEventListener('click', closeSettings);
  modalEl.querySelector('[data-close]').addEventListener('click', closeSettings);
  $('setAutoplay').addEventListener('change', (e) => {
    db.prefs.autoplay = e.target.checked;
    persist('prefs');
    toast(e.target.checked ? 'Autoplay on — similar tracks will keep playing' : 'Autoplay off');
  });
  $('setPreferFull').addEventListener('change', (e) => {
    db.prefs.preferFull = e.target.checked;
    persist('prefs');
    toast(e.target.checked ? 'Prefer full-length streams on' : 'Prefer full-length streams off — previews play as-is');
  });
  $('setMediaSession').addEventListener('change', (e) => {
    db.prefs.mediaSession = e.target.checked;
    persist('prefs');
    applyMediaSessionPref();
    toast(e.target.checked ? 'System media controls on' : 'System media controls off — playback stays inside Sonora');
  });
  $('setSleep').addEventListener('change', (e) => {
    const v = e.target.value;
    if (v === 'end') setSleepEndOfTrack();
    else setSleepMinutes(Number(v));
    renderSettings();
  });
  $('setOpenDownloads').addEventListener('click', () => {
    closeSettings();
    navigate('/downloads');
  });
  $('setClearHistory').addEventListener('click', () => {
    db.history = [];
    persist('history');
    toast('Search history cleared');
    renderSettings();
    if (ui.route.name === 'search') renderView();
  });
}

function setSleepMinutes(min) {
  if (ui.sleepTimer) {
    clearInterval(ui.sleepTimer);
    ui.sleepTimer = null;
  }
  ui.sleepEndsAt = 0;
  if (!min || min <= 0) {
    updateSleepPill();
    toast('Sleep timer off');
    return;
  }
  ui.sleepEndsAt = Date.now() + min * 60 * 1000;
  ui.sleepTimer = setInterval(tickSleep, 1000);
  updateSleepPill();
  toast(`Sleep timer set for ${min} minutes`);
}

function setSleepEndOfTrack() {
  if (ui.sleepTimer) {
    clearInterval(ui.sleepTimer);
    ui.sleepTimer = null;
  }
  ui.sleepEndsAt = -1;
  updateSleepPill();
  toast('Sleep timer: playback will pause at the end of this track');
}

function clearSleep() {
  if (ui.sleepTimer) {
    clearInterval(ui.sleepTimer);
    ui.sleepTimer = null;
  }
  ui.sleepEndsAt = 0;
  updateSleepPill();
}

function tickSleep() {
  if (!ui.sleepEndsAt || ui.sleepEndsAt < 0) return;
  if (ui.sleepEndsAt - Date.now() <= 0) {
    player.pause();
    clearSleep();
    toast('Sleep timer ended — playback paused');
    if (ui.modal) renderSettings();
    return;
  }
  updateSleepPill();
}

function updateSleepPill() {
  const pill = $('sleepPill');
  if (!pill) return;
  if (!ui.sleepEndsAt) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  if (ui.sleepEndsAt === -1) {
    pill.innerHTML = `${icon('timer', 15)}<span>Sleep: end of track</span>`;
  } else {
    const left = Math.max(0, Math.round((ui.sleepEndsAt - Date.now()) / 1000));
    pill.innerHTML = `${icon('timer', 15)}<span>Sleep ${fmtTime(left)}</span>`;
  }
}

// ---------------------------------------------------------------------------
// Player bar
// ---------------------------------------------------------------------------

const seek = $('pSeek');
const vol = $('pVol');

function currentDuration() {
  return isFinite(audio.duration) && audio.duration > 0 ? audio.duration : player.duration || 0;
}

function updateSeekUI() {
  const d = currentDuration();
  const c = audio.currentTime || 0;
  const pct = d > 0 ? Math.min(1, c / d) : 0;
  if (!ui.dragging) {
    const val = Math.round(pct * 1000);
    const p = (pct * 100).toFixed(2) + '%';
    seek.value = val;
    seek.style.setProperty('--p', p);
    $('pCur').textContent = fmtTime(c);
    const npSeek = $('npSeek');
    if (npSeek) {
      npSeek.value = val;
      npSeek.style.setProperty('--p', p);
      const npCur = $('npCur');
      if (npCur) npCur.textContent = fmtTime(c);
    }
  }
  const durTxt = d > 0 ? fmtTime(d) : '--:--';
  $('pDur').textContent = durTxt;
  const npDur = $('npDur');
  if (npDur) npDur.textContent = durTxt;
}

function syncPlayer() {
  const t = player.current();
  const art = $('pArt');
  const img = art.querySelector('img');

  if (t) {
    art.style.setProperty('--h', hue(t.title + t.artist));
    if (t.art) {
      if (img.getAttribute('src') !== t.art) img.src = t.art;
      img.hidden = false;
      img.onerror = () => {
        img.hidden = true;
      };
    } else {
      img.hidden = true;
      img.removeAttribute('src');
    }
    $('pTitle').textContent = t.title;
    $('pTitle').title = t.title + ' — open now playing';
    $('pArtist').textContent = t.artist + (t.album ? ' · ' + t.album : '');
    $('pArtist').title = $('pArtist').textContent;
    $('pLike').disabled = false;
    $('pLike').classList.toggle('is-liked', isLiked(t));
    $('pLike').innerHTML = icon(isLiked(t) ? 'heartFilled' : 'heartOutline', 18);
    $('pLike').title = isLiked(t) ? 'Remove from Liked Songs' : 'Add to Liked Songs';
  } else {
    img.hidden = true;
    img.removeAttribute('src');
    $('pTitle').textContent = 'Nothing playing';
    $('pTitle').removeAttribute('title');
    $('pArtist').textContent = 'Pick a track to start';
    $('pArtist').removeAttribute('title');
    $('pLike').disabled = true;
    $('pLike').classList.remove('is-liked');
    $('pLike').innerHTML = icon('heartOutline', 18);
  }

  $('pPlay').innerHTML = player.playing ? icon('pause', 22) : icon('play', 22);
  $('pPlay').title = player.playing ? 'Pause' : 'Play';
  $('pPlay').setAttribute('aria-label', player.playing ? 'Pause' : 'Play');
  $('pPlay').disabled = !t;
  $('pPrev').disabled = !t;
  $('pNext').disabled = !t;
  $('pShuffle').disabled = !t;
  $('pRepeat').disabled = !t;
  $('pShuffle').classList.toggle('active', player.shuffle);

  const rep = $('pRepeat');
  rep.classList.toggle('active', player.repeat !== 'off');
  rep.innerHTML = icon(player.repeat === 'one' ? 'repeatOne' : 'repeat', 18);
  rep.title = 'Repeat: ' + player.repeat;

  $('pMute').innerHTML = icon(player.muted || player.volume === 0 ? 'volumeMute' : 'volume', 18);
  $('pMute').title = player.muted ? 'Unmute' : 'Mute';

  const volVal = Math.round((player.muted ? 0 : player.volume) * 100);
  vol.value = volVal;
  vol.style.setProperty('--p', volVal + '%');

  $('pQueue').classList.toggle('active', ui.queueOpen);
  seek.disabled = !t;

  const loading = player.buffering && !audio.paused;
  $('pBuffer').hidden = !loading;
  $('player').classList.toggle('is-loading', loading);
  updateSeekUI();
}

function syncActiveRows() {
  const cur = player.current();
  const curKey = cur ? cur.key || trackKey(cur) : null;
  document.querySelectorAll('#view .track-row[data-key], #queuePanel .q-row[data-key], #npPanel .q-row[data-key]').forEach((el) => {
    const isCur = !!curKey && el.dataset.key === curKey;
    el.classList.toggle('is-current', isCur);
    el.classList.toggle('is-playing', isCur && player.playing);
  });
}

function updateMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  try {
    // Settings → "Show in system media controls": when off, clear the session
    // metadata so the OS notification / lock-screen card never shows a song.
    if (!t || db.prefs.mediaSession === false) {
      navigator.mediaSession.metadata = null;
      return;
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title,
      artist: t.artist,
      album: t.album || 'Sonora',
      artwork: t.art ? [{ src: t.art, sizes: '512x512', type: 'image/jpeg' }] : [],
    });
  } catch {
    /* MediaMetadata unavailable */
  }
}

function applyMediaSessionPref() {
  if (!('mediaSession' in navigator)) return;
  if (db.prefs.mediaSession === false) {
    updateMediaSession(null);
    // Nothing for the system to show: drop action handlers too.
    for (const action of ['play', 'pause', 'previoustrack', 'nexttrack', 'stop', 'seekbackward', 'seekforward', 'seekto']) {
      try {
        navigator.mediaSession.setActionHandler(action, null);
      } catch {
        /* unsupported */
      }
    }
  } else {
    updateMediaSession(player.current());
    setupMediaSession();
  }
}

function setupMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const safe = (action, handler) => {
    try {
      ms.setActionHandler(action, handler);
    } catch {
      /* action not supported in this browser */
    }
  };
  safe('play', () => player.play());
  safe('pause', () => player.pause());
  safe('previoustrack', () => player.prev());
  safe('nexttrack', () => player.next());
  safe('stop', () => player.stop());
  safe('seekbackward', () => player.seek(audio.currentTime - 10));
  safe('seekforward', () => player.seek(audio.currentTime + 10));
  safe('seekto', (d) => {
    if (d && typeof d.seekTime === 'number') player.seek(d.seekTime);
  });
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function toast(message) {
  const wrap = $('toasts');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  wrap.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 260);
  }, 2600);
  while (wrap.children.length > 3) wrap.firstChild.remove();
}

// ---------------------------------------------------------------------------
// Autoplay provider (similar tracks when the queue runs out)
// ---------------------------------------------------------------------------

async function autoplayProvider(cur, queue) {
  if (db.prefs.autoplay === false) return [];
  const seen = new Set(queue.map((t) => trackKey(t)));
  const queries = [];
  if (cur.artist && cur.artist !== 'Local file') queries.push(cur.artist);
  if (cur.genre) queries.push(cur.genre);
  if (!queries.length && cur.title) queries.push(cur.title);
  for (const q of queries) {
    try {
      const data = await searchTracks(q);
      const picks = (data.tracks || []).filter(
        (t) => t && t.src !== 'local' && !seen.has(trackKey(t)) && !(t.src === cur.src && t.id === cur.id)
      );
      if (picks.length) return picks.slice(0, 5);
    } catch {
      /* try the next query */
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Streaming: find & play full-length versions of preview tracks
// ---------------------------------------------------------------------------

/** Replace a queued track with its full-length counterpart, keeping its slot. */
function replaceQueueTrack(oldKey, full, autoplay = true) {
  const idx = player.queue.findIndex((x) => (x.key || trackKey(x)) === oldKey);
  if (idx < 0) return false;
  player.queue[idx] = full;
  player.baseQueue = player.baseQueue.map((x) => ((x.key || trackKey(x)) === oldKey ? full : x));
  player.loadTrack(idx, autoplay);
  return true;
}

function matchLabel(full) {
  const kind = (full.match && full.match.kind) || 'version';
  const from = SRC_LABEL[full.src] || full.src;
  if (kind === 'original') return `full-length original from ${from}`;
  const words = { remix: 'remix', cover: 'cover', live: 'live version', version: 'version' };
  return `full-length ${words[kind] || 'version'} by ${full.artist} (${from})`;
}

/**
 * "Play full version": look for a full-length stream of a preview track and play
 * it in place (same queue slot) or on its own. Accepts remixes/covers/live takes.
 */
async function playFullVersion(track) {
  if (!track) return;
  const key = track.key || trackKey(track);
  if (ui.fullBusy.has(key)) return;
  ui.fullBusy.add(key);
  toast(`Looking for a full-length stream of “${track.title}”…`);
  try {
    const data = await fetchFullVersion(track);
    const best = (data.candidates || [])[0];
    if (!best) {
      toast(`No full-length stream found for “${track.title}”. Try the Full tracks filter for related songs.`);
      return;
    }
    const full = { ...best };
    if (!replaceQueueTrack(key, full, true)) player.playList([full], 0, { shuffle: false });
    toast(`Streaming ${matchLabel(full)}`);
  } catch {
    toast('Could not look up full-length versions right now');
  } finally {
    ui.fullBusy.delete(key);
  }
}

/**
 * Seamless upgrade: when a preview is playing and a full-length original of the
 * same song exists, swap the stream into the current queue slot and keep the
 * playback position (player.swapCurrent). No visible track change, no restart.
 * Returns the full-length track or null.
 */
async function swapToFullLength(track, opts = {}) {
  if (!track || track.full || track.src === 'local') return null;
  const key = track.key || trackKey(track);
  if (dlFor(track)) return null; // an explicitly saved preview stays as it is
  let data;
  try {
    data = await fetchFullVersion(track);
  } catch {
    return null;
  }
  const cur = player.current();
  if (!cur || (cur.key || trackKey(cur)) !== key) return null; // user moved on
  const best = (data.candidates || []).find((c) => c.match && c.match.kind === 'original' && c.match.score >= 0.85);
  if (!best) return null;
  if (cur.match && cur.match.kind === 'original') return null;
  // Don't swap behind the user's back: only while the same preview is actually playing.
  if (audio.paused && !opts.force) return null;
  const full = { ...best };
  // Seamless: the stream swaps inside the current queue slot and the position is kept.
  // If the swap can't happen (queue changed under us), fall back to replacing the pending entry.
  if (!player.swapCurrent(full, { play: !audio.paused })) {
    const idx = player.queue.findIndex((x) => (x.key || trackKey(x)) === key);
    if (idx < 0) return null;
    player.queue[idx] = full;
    player.baseQueue = player.baseQueue.map((x) => ((x.key || trackKey(x)) === key ? full : x));
    player.loadTrack(idx, !audio.paused);
  }
  return full;
}

/**
 * Called when a preview starts playing (setting: "Prefer full-length streams").
 * If a full-length ORIGINAL by the same artist exists, swap it into the queue
 * slot transparently. Remixes/covers are never swapped automatically.
 */
async function upgradeToFull(track) {
  // Only catalog previews get auto-upgraded; full-length tracks, local files and other sources are left alone.
  if (!track || track.full || track.src === 'local') return null;
  if (track.src !== 'deezer' && track.src !== 'itunes') return null;
  if (db.prefs.preferFull === false) return null;
  const key = track.key || trackKey(track);
  if (ui.upgradeTried.has(key)) return null;
  ui.upgradeTried.add(key);
  if (ui.upgradeTried.size > 300) ui.upgradeTried.delete(ui.upgradeTried.values().next().value);
  const full = await swapToFullLength(track);
  if (!full) return null;
  toast(`Switched to the ${matchLabel(full)}`);
  return full;
}

// ---------------------------------------------------------------------------
// PWA (installable standalone app + offline app shell)
// ---------------------------------------------------------------------------

function setupPWA() {
  const installBtn = $('installBtn');
  if (installBtn) installBtn.innerHTML = `${icon('download', 14)}<span>Install app</span>`;
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    ui.installEvent = e;
    if (installBtn) installBtn.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    ui.installEvent = null;
    if (installBtn) installBtn.hidden = true;
    toast('Sonora installed — open it from your Start menu or dock');
  });
  if (installBtn) {
    installBtn.addEventListener('click', async () => {
      const ev = ui.installEvent;
      if (!ev) return;
      ui.installEvent = null;
      installBtn.hidden = true;
      try {
        const p = ev.prompt();
        if (p && typeof p.then === 'function') await p.catch(() => {});
        const choice = await ev.userChoice.catch(() => null);
        if (choice && choice.outcome === 'accepted') toast('Installing Sonora…');
      } catch {
        /* prompt unavailable */
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function bindStatic() {
  $('navBack').innerHTML = icon('back', 20);
  $('navFwd').innerHTML = icon('forward', 20);
  $('searchboxIc').innerHTML = icon('search', 18);
  $('pArtFallback').innerHTML = icon('music', 22);
  $('pShuffle').innerHTML = icon('shuffle', 18);
  $('pPrev').innerHTML = icon('prev', 22);
  $('pNext').innerHTML = icon('next', 22);
  $('pRepeat').innerHTML = icon('repeat', 18);
  $('pQueue').innerHTML = icon('queue', 20);
  $('pExpand').innerHTML = icon('chevronUp', 20);
  $('pMute').innerHTML = icon('volume', 18);
  $('pPlay').innerHTML = icon('play', 22);
  $('pLike').innerHTML = icon('heartOutline', 18);

  $('navBack').addEventListener('click', () => history.back());
  $('navFwd').addEventListener('click', () => history.forward());

  // --- player bar
  $('pPlay').addEventListener('click', () => player.toggle());
  $('pNext').addEventListener('click', () => player.next());
  $('pPrev').addEventListener('click', () => player.prev());
  $('pShuffle').addEventListener('click', () => player.setShuffle(!player.shuffle));
  $('pRepeat').addEventListener('click', () => player.cycleRepeat());
  $('pMute').addEventListener('click', () => player.toggleMute());
  $('pQueue').addEventListener('click', () => toggleQueue());
  $('pExpand').addEventListener('click', openNowPlaying);
  $('pArt').addEventListener('click', openNowPlaying);
  $('pTitle').addEventListener('click', openNowPlaying);
  $('pLike').addEventListener('click', () => {
    const t = player.current();
    if (t) toggleLike(t);
  });

  const sleepPill = $('sleepPill');
  if (sleepPill) {
    sleepPill.addEventListener('click', () => {
      clearSleep();
      toast('Sleep timer cancelled');
      if (ui.modal) renderSettings();
    });
  }

  seek.addEventListener('pointerdown', () => {
    ui.dragging = true;
  });
  window.addEventListener('pointerup', () => {
    if (ui.dragging) {
      ui.dragging = false;
      updateSeekUI();
    }
  });
  window.addEventListener('pointercancel', () => {
    ui.dragging = false;
  });
  seek.addEventListener('input', () => {
    const d = currentDuration();
    const v = Number(seek.value) / 1000;
    seek.style.setProperty('--p', (v * 100).toFixed(2) + '%');
    $('pCur').textContent = fmtTime(v * d);
    if (d > 0) {
      try {
        audio.currentTime = v * d;
      } catch {
        /* not seekable yet */
      }
    }
  });
  vol.addEventListener('input', () => {
    player.setVolume(Number(vol.value) / 100);
  });

  // --- local file picker
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      const files = [...fileInput.files];
      fileInput.value = '';
      handleLocalFiles(files);
    });
  }

  // --- search input
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim();
    const target = q ? `#/search?q=${encodeURIComponent(q)}` : '#/search';
    if (ui.route.name !== 'search') {
      history.replaceState(null, '', target);
      ui.route = { name: 'search', q };
      closeMenu();
      renderSidebar();
      main.scrollTop = 0;
    } else {
      history.replaceState(null, '', target);
      ui.route.q = q;
    }

    clearTimeout(searchTimer);
    if (q.length < 2) {
      if (ui.ctrl) ui.ctrl.abort();
      ui.query = q;
      ui.results = [];
      ui.counts = {};
      ui.searchedQuery = '';
      ui.searching = false;
      ui.searchError = null;
      renderView();
      return;
    }
    if (ui.query !== q) {
      ui.query = q;
      ui.searching = true;
      ui.searchError = null;
      renderView();
    }
    searchTimer = setTimeout(() => runSearch(q), 320);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchTimer);
      runSearch(searchInput.value.trim());
    } else if (e.key === 'Escape') {
      searchInput.blur();
    }
  });

  // --- sidebar
  sidebar.addEventListener('click', (e) => {
    if (e.target.closest('#newPlaylistBtn')) {
      const pl = createPlaylist(nextPlaylistName());
      navigate(`/playlist/${pl.id}`);
    } else if (e.target.closest('#openSettings')) {
      openSettings();
    }
  });

  // --- main scroll (topbar shadow + close menu)
  main.addEventListener(
    'scroll',
    () => {
      topbar.classList.toggle('scrolled', main.scrollTop > 6);
      closeMenu();
    },
    { passive: true }
  );

  // --- view delegation
  view.addEventListener('click', (e) => {
    const target = e.target;

    const chip = target.closest('.chip');
    if (chip) {
      handleChip(chip);
      return;
    }

    const quick = target.closest('[data-quick]');
    if (quick) {
      goSearch(quick.dataset.quick);
      return;
    }

    const pick = target.closest('.pick-card');
    if (pick) {
      goSearch(pick.dataset.q);
      return;
    }

    if (target.closest('#heroSearch')) {
      focusSearch();
      return;
    }
    if (target.closest('#heroSurprise')) {
      goSearch(QUICK_PICKS[Math.floor(Math.random() * QUICK_PICKS.length)].q);
      return;
    }
    if (target.closest('#homeNewPlaylist') || target.closest('#libNewPlaylist')) {
      const pl = createPlaylist(nextPlaylistName());
      navigate(`/playlist/${pl.id}`);
      return;
    }
    if (target.closest('#retrySearch')) {
      searchMem.delete(ui.query.toLowerCase());
      runSearch(ui.query);
      return;
    }
    if (target.closest('#resetFilters')) {
      ui.filterKind = 'all';
      ui.sources = new Set(ui.sourceList);
      renderView();
      return;
    }
    if (target.closest('#clearRecent')) {
      db.recent = [];
      persist('recent');
      renderView();
      return;
    }
    if (target.closest('#clearHistory')) {
      db.history = [];
      persist('history');
      toast('Search history cleared');
      renderView();
      return;
    }

    // downloads view
    if (target.closest('#dlPlay')) {
      const tracks = ui.listContext.tracks;
      if (tracks.length) player.playList(tracks, 0, { shuffle: false });
      return;
    }
    if (target.closest('#dlShuffle')) {
      const tracks = ui.listContext.tracks;
      if (tracks.length) player.playList(tracks, 0, { shuffle: true });
      return;
    }
    if (target.closest('#dlAddFiles') || target.closest('#dlAddFiles2')) {
      if (fileInput) fileInput.click();
      return;
    }

    const card = target.closest('[data-card-idx]');
    if (card) {
      const i = Number(card.dataset.cardIdx);
      if (card.dataset.cardCtx === 'recent' && db.recent.length) player.playList(db.recent, i);
      return;
    }

    if (target.closest('#plPlay')) {
      const tracks = ui.listContext.tracks;
      if (tracks.length) player.playList(tracks, 0, { shuffle: false });
      return;
    }
    if (target.closest('#plShuffle')) {
      const tracks = ui.listContext.tracks;
      if (tracks.length) player.playList(tracks, 0, { shuffle: true });
      return;
    }
    if (target.closest('#plDelete')) {
      deleteCurrentPlaylist();
      return;
    }
    if (target.closest('#plRename')) {
      startRename();
      return;
    }
    if (target.closest('#plFind')) {
      focusSearch();
      return;
    }

    const row = target.closest('.track-row');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const tracks = ui.listContext.tracks;
    const track = tracks[idx];
    if (!track) return;

    const actEl = target.closest('[data-action]');
    const action = actEl ? actEl.dataset.action : 'play-row';

    if (action === 'like') {
      toggleLike(track);
      return;
    }
    if (action === 'menu') {
      e.stopPropagation();
      const r = actEl.getBoundingClientRect();
      openMenu(track, r.right - 252, r.bottom + 6, { playlistId: ui.listContext.playlistId });
      return;
    }
    if (action === 'search-artist') {
      goSearch(track.artist);
      return;
    }
    if (action === 'search-album') {
      goSearch(track.album);
      return;
    }
    player.playList(tracks, idx);
  });

  // keyboard activation for rows in the queue panel
  queuePanel.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.q-row');
    if (row) {
      e.preventDefault();
      player.jumpTo(Number(row.dataset.qi));
    }
  });

  // --- queue panel
  queuePanel.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-qremove]');
    if (rm) {
      player.removeAt(Number(rm.dataset.qremove));
      return;
    }
    if (e.target.closest('#qClear')) {
      player.clearQueue();
      toast('Queue cleared');
      return;
    }
    if (e.target.closest('#qClose')) {
      toggleQueue(false);
      return;
    }
    const row = e.target.closest('.q-row');
    if (row) player.jumpTo(Number(row.dataset.qi));
  });

  // --- context menu
  menuEl.addEventListener('click', (e) => {
    const item = e.target.closest('[data-mact]');
    if (!item || !ui.menu) return;
    const act = item.dataset.mact;
    const track = ui.menu.track;
    const playlistId = ui.menu.playlistId;

    switch (act) {
      case 'back':
        ui.menu.sub = null;
        renderMenu();
        return;
      case 'playlists':
        ui.menu.sub = 'playlists';
        renderMenu();
        return;
      case 'playnext':
        player.addToQueue(track, { next: true });
        toast('Playing next');
        break;
      case 'queue':
        player.addToQueue(track);
        toast('Added to queue');
        break;
      case 'full':
        closeMenu();
        playFullVersion(track);
        return;
      case 'download':
        startDownload(track);
        break;
      case 'removedl': {
        const d = dlFor(track);
        if (d) removeDownload(d.dlId);
        break;
      }
      case 'addto': {
        const pl = db.playlists.find((p) => p.id === item.dataset.pid);
        if (pl) addToPlaylist(pl, track);
        break;
      }
      case 'newpl': {
        const pl = createPlaylist(nextPlaylistName(), [track]);
        toast(`Added to “${pl.name}”`);
        break;
      }
      case 'like':
        toggleLike(track);
        break;
      case 'removepl': {
        const pl = db.playlists.find((p) => p.id === playlistId);
        if (pl) {
          pl.tracks = pl.tracks.filter((t) => !(t.src === track.src && t.id === track.id));
          persist('playlists');
          renderSidebar();
          renderView();
          toast(`Removed from “${pl.name}”`);
        }
        break;
      }
      case 'artist':
        closeMenu();
        goSearch(track.artist);
        return;
      case 'album':
        closeMenu();
        goSearch(track.album);
        return;
      default:
        break;
    }
    closeMenu();
  });

  // close menu on outside pointerdown (capture phase)
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (!ui.menu) return;
      if (e.target.closest('#menu') || e.target.closest('[data-action="menu"]')) return;
      closeMenu();
    },
    true
  );

  window.addEventListener('resize', closeMenu);
  window.addEventListener('hashchange', onRouteChange);

  // --- keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    const el = e.target;
    const tag = el && el.tagName ? el.tagName.toLowerCase() : '';
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || (el && el.isContentEditable);

    if (e.key === 'Escape') {
      if (ui.modal) {
        closeSettings();
        return;
      }
      if (ui.menu) {
        closeMenu();
        return;
      }
      if (ui.nowPlaying) {
        closeNowPlaying();
        return;
      }
      if (ui.queueOpen) {
        toggleQueue(false);
        return;
      }
      if (typing && el === searchInput) el.blur();
      return;
    }
    if (typing) return;

    if (e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) {
      e.preventDefault();
      focusSearch();
      return;
    }
    if (e.code === 'Space') {
      e.preventDefault();
      player.toggle();
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (e.shiftKey) player.next();
      else player.seek(audio.currentTime + 5);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (e.shiftKey) player.prev();
      else player.seek(audio.currentTime - 5);
      return;
    }
    if (e.key === 'm' || e.key === 'M') {
      player.toggleMute();
    }
  });
}

function handleChip(chip) {
  // Suggestion / history chips carry a query, not a filter.
  if (chip.dataset.quick) {
    goSearch(chip.dataset.quick);
    return;
  }
  if (chip.dataset.filter) {
    ui.filterKind = chip.dataset.filter;
    renderView();
    return;
  }
  if (chip.dataset.source) {
    const s = chip.dataset.source;
    if (ui.sources.has(s)) {
      if (ui.sources.size <= 1) {
        toast('Keep at least one source switched on');
        return;
      }
      ui.sources.delete(s);
    } else {
      ui.sources.add(s);
    }
    renderView();
  }
}

function bindPlayerEvents() {
  player.on('track', (t) => {
    syncPlayer();
    syncActiveRows();
    updateMediaSession(t);
    if (ui.nowPlaying) {
      if (t) renderNowPlaying();
      else closeNowPlaying();
    }
  });
  player.on('state', () => {
    syncPlayer();
    syncActiveRows();
    syncNowPlaying();
  });
  player.on('time', () => {
    if (!ui.dragging) updateSeekUI();
    syncLyricsHighlight();
  });
  player.on('mode', () => {
    syncPlayer();
    syncNowPlaying();
  });
  player.on('queue', () => {
    renderQueuePanel();
    if (ui.nowPlaying) {
      const qn = $('npQueueN');
      if (qn) qn.textContent = String(Math.max(0, player.queue.length - player.index - 1));
      if (ui.npTab === 'queue') renderNpPanel();
      syncActiveRows();
    }
  });
  player.on('started', (t) => {
    pushRecent(t);
    // Prefer full-length streams: upgrade a preview to a same-artist original if one exists.
    upgradeToFull(t).catch(() => {});
  });
  player.on('error', (t) => {
    if (!t) return;
    toast(`Couldn't play “${t.title}”. It may be unavailable or blocked.`);
  });
  player.on('ended', () => {
    if (ui.sleepEndsAt === -1) {
      player._suppressAdvance = true;
      clearSleep();
      toast('Sleep timer: paused at the end of the track');
      if (ui.modal) renderSettings();
    }
  });
}

async function init() {
  bindStatic();
  bindPlayerEvents();
  setupMediaSession();
  setupPWA();
  await loadDownloads();
  // Serverless hosts (Vercel) keep the offline library in /tmp — tell the user in Downloads.
  fetch('/api/health', { headers: { Accept: 'application/json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((h) => {
      if (!h || !h.ephemeral) return;
      ui.ephemeral = true;
      if (ui.route.name === 'downloads') renderDownloads();
    })
    .catch(() => {});
  player.autoplayProvider = autoplayProvider;
  player.init();
  syncPlayer();
  onRouteChange();
  renderQueuePanel();
  updateSeekUI();
  updateSleepPill();
  // Debug handle (handy in DevTools): inspect player/queue/storage state.
  window.__sonora = { player, db, ui, autoplayProvider, upgradeToFull, swapToFullLength, applyMediaSessionPref };
}

init();
