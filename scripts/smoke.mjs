// End-to-end smoke test for Sonora.
// Drives the locally installed Chrome over the DevTools Protocol (no npm dependencies).
// Usage: node scripts/smoke.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const CDP_PORT = 9333;
const APP_URL = process.env.APP_URL || 'http://127.0.0.1:4173/';
const OUT = path.resolve('.workbuddy-ai/screenshots');
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failures = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonora-chrome-'));
const chrome = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userDir}`,
    '--window-size=1440,900',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    'about:blank',
  ],
  { stdio: 'ignore' }
);

let ws;
let nextId = 1;
const pending = new Map();
const consoleErrors = [];
const exceptions = [];

async function connect() {
  let target = null;
  for (let i = 0; i < 80 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {
      /* not up yet */
    }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error('Chrome DevTools endpoint did not come up');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP websocket failed'));
  });
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
      return;
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      exceptions.push(d.exception?.description || d.text);
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    }
  };
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalJS(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('Eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  }
  return r.result.value;
}

async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

async function waitFor(expression, timeout = 15000, interval = 250) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await evalJS(expression)) return true;
    } catch {
      /* page may be navigating */
    }
    await sleep(interval);
  }
  return false;
}

async function key(key, code, vk) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
}

// Attach real files to an <input type="file"> the way a file picker would.
async function setFiles(selector, files) {
  const r = await send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(selector)})` });
  if (r.exceptionDetails) throw new Error('setFiles: element not found ' + selector);
  await send('DOM.setFileInputFiles', { files, objectId: r.result.objectId });
}

// Write a small mono 16-bit PCM WAV tone (used to test local uploads + playback).
function makeWav(file, seconds = 3, rate = 22050) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const fade = Math.min(1, i / 400, (n - i) / 400);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000 * fade), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
  return buf.length;
}

// Ask the live catalog for a full-length "original" match (same title + artist)
// so the auto-upgrade test doesn't depend on one particular song staying online.
async function findOriginalPair() {
  for (const q of ['lofi', 'piano', 'jazz', 'chill', 'electronic']) {
    let s;
    try {
      s = await (await fetch(new URL('/api/search?q=' + encodeURIComponent(q), APP_URL))).json();
    } catch {
      continue;
    }
    const aud = (s.tracks || []).filter((t) => t.src === 'audius' && t.full && t.duration >= 90).slice(0, 5);
    for (const a of aud) {
      try {
        const f = await (
          await fetch(new URL('/api/full?title=' + encodeURIComponent(a.title) + '&artist=' + encodeURIComponent(a.artist), APP_URL))
        ).json();
        const top = (f.candidates || [])[0];
        if (top && top.match && top.match.kind === 'original' && top.match.score >= 0.85) return { source: a, full: top };
      } catch {
        /* try the next one */
      }
    }
  }
  return null;
}

async function main() {
  await connect();
  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // Start from an empty offline library so download assertions are deterministic.
  try {
    const existing = await (await fetch(new URL('/api/downloads', APP_URL))).json();
    for (const it of existing.items || []) {
      await fetch(new URL('/api/downloads/' + it.dlId, APP_URL), { method: 'DELETE' });
    }
  } catch {
    /* server not reachable yet — the page load below will surface it */
  }

  // ---------------------------------------------------- API (v3 streaming) ----
  const health = await (await fetch(new URL('/api/health', APP_URL))).json();
  check(
    'Health lists the full-length sources (Audius + Archive)',
    Array.isArray(health.sources) && health.sources.includes('audius') && health.sources.includes('archive'),
    JSON.stringify(health.sources)
  );
  const tSearch0 = Date.now();
  const apiSearch = await (await fetch(new URL('/api/search?q=' + encodeURIComponent('jazz'), APP_URL))).json();
  check(
    'Search responds without waiting on the slow Archive metadata',
    Date.now() - tSearch0 < 8000 && (apiSearch.tracks || []).length > 5 && (apiSearch.sources || []).includes('archive') && !('archive' in (apiSearch.counts || {})),
    JSON.stringify({ ms: Date.now() - tSearch0, counts: apiSearch.counts })
  );
  const apiArch = await (await fetch(new URL('/api/archive?q=' + encodeURIComponent('jazz') + '&limit=5', APP_URL))).json();
  const archTracks = apiArch.tracks || [];
  check(
    'Archive endpoint returns full-length CC tracks',
    archTracks.length > 0 && archTracks.every((t) => t.src === 'archive' && t.full === true && t.duration >= 45 && /^[^~]+~.+\.mp3$/i.test(t.id)),
    JSON.stringify(archTracks.slice(0, 3).map((t) => ({ title: t.title, artist: t.artist, dur: t.duration })))
  );
  if (archTracks[0]) {
    const r = await fetch(new URL('/api/stream?src=archive&id=' + encodeURIComponent(archTracks[0].id), APP_URL), { headers: { Range: 'bytes=0-2047' } });
    const bytes = (await r.arrayBuffer()).byteLength;
    check(
      'Archive tracks stream through /api/stream with Range support',
      r.status === 206 && /audio\/mpeg/.test(r.headers.get('content-type') || '') && bytes === 2048 && /^bytes 0-2047\//.test(r.headers.get('content-range') || ''),
      JSON.stringify({ status: r.status, range: r.headers.get('content-range'), bytes })
    );
  }
  for (const bad of ['..%2Fetc~passwd', 'someid~..%2F..%2Fx', 'nope~', 'a%5Cb~c']) {
    const r = await fetch(new URL('/api/stream?src=archive&id=' + bad, APP_URL));
    check(`Archive stream id rejected: ${bad}`, r.status === 400, String(r.status));
  }
  const apiFullBad = await fetch(new URL('/api/full?title=', APP_URL));
  check('/api/full requires a title', apiFullBad.status === 400, String(apiFullBad.status));
  const apiFull = await (
    await fetch(new URL('/api/full?title=' + encodeURIComponent('Blinding Lights') + '&artist=' + encodeURIComponent('The Weeknd') + '&duration=200', APP_URL))
  ).json();
  const cands = apiFull.candidates || [];
  check(
    '/api/full finds full-length versions with match labels, ranked by score',
    cands.length > 0 &&
      cands.every((c) => c.full === true && c.duration >= 60 && c.match && ['original', 'remix', 'cover', 'live', 'version'].includes(c.match.kind) && c.match.score >= 0.5) &&
      cands[0].match.score >= cands[cands.length - 1].match.score,
    JSON.stringify(cands.slice(0, 3).map((c) => ({ src: c.src, title: c.title.slice(0, 30), kind: c.match.kind, score: c.match.score })))
  );
  const origPair = await findOriginalPair();
  check(
    'Catalog offers a same-artist full-length original for the auto-upgrade test',
    !!origPair,
    origPair ? JSON.stringify({ title: origPair.full.title, artist: origPair.full.artist, src: origPair.full.src }) : 'none found'
  );

  // ---------------------------------------------------------------- home ----
  await send('Page.navigate', { url: APP_URL });
  await waitFor(`!!window.__sonora && document.querySelectorAll('#sidebar .nav-item').length >= 3 && document.querySelectorAll('.pick-card').length > 0`, 20000);
  await sleep(400);

  const home = await evalJS(`(() => ({
    hero: document.querySelector('.hero h1')?.textContent || '',
    navItems: document.querySelectorAll('#sidebar .nav-item').length,
    picks: document.querySelectorAll('.pick-card').length,
    playerTitle: document.getElementById('pTitle').textContent,
    debug: !!window.__sonora,
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
  }))()`);
  check('Home renders hero + sidebar + quick picks', !!home.hero && home.navItems >= 3 && home.picks === 12, JSON.stringify(home));
  check('Debug handle exposed', home.debug);
  check('No horizontal overflow on home', !home.overflowX);
  await shot('01-home');

  // -------------------------------------------------------------- search ----
  await evalJS(`(() => { const el = document.getElementById('searchInput'); el.focus(); el.select(); return true; })()`);
  await send('Input.insertText', { text: 'blinding lights' });
  const gotResults = await waitFor(`document.querySelectorAll('#view .track-row[data-idx]').length > 0`, 20000);
  const search = await evalJS(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    return {
      hash: location.hash,
      heading: document.querySelector('.view-head h1')?.textContent || '',
      rows: rows.length,
      first: rows[0]?.querySelector('.t-title')?.textContent || '',
      full: rows.filter(r => r.querySelector('.badge.full')).length,
      preview: rows.filter(r => r.querySelector('.badge.preview')).length,
      chips: document.querySelectorAll('.chips .chip').length,
      results: window.__sonora.ui.results.length,
      searching: window.__sonora.ui.searching,
    };
  })()`);
  check('Search returns results for "blinding lights"', gotResults && search.rows > 3, JSON.stringify(search));
  check('Results mix full tracks and previews', search.full > 0 && search.preview > 0, `full=${search.full} preview=${search.preview}`);
  check('URL reflects query', search.hash.includes('q=blinding'), search.hash);
  await sleep(700); // let artwork load
  await shot('02-search');

  // --------------------------------------------------------------- play ----
  // Count the rows at click time: phase-2 Archive results may append a moment later.
  const playRows = await evalJS(`(() => {
    document.getElementById('searchInput').blur();
    const n = document.querySelectorAll('#view .track-row[data-idx]').length;
    document.querySelector('#view .track-row[data-idx] .row-play').click();
    return n;
  })()`);
  const playing = await waitFor(`window.__sonora.player.playing && window.__sonora.player.audio.currentTime > 0.3`, 25000);
  await sleep(1200);
  const playState = await evalJS(`(() => {
    const p = window.__sonora.player; const a = p.audio;
    return { playing: p.playing, paused: a.paused, t: +a.currentTime.toFixed(2), dur: +(a.duration || 0).toFixed(2), ready: a.readyState, src: a.currentSrc, title: document.getElementById('pTitle').textContent, cur: document.getElementById('pCur').textContent, durTxt: document.getElementById('pDur').textContent, isPlayingRow: !!document.querySelector('#view .track-row.is-playing'), buffering: p.buffering, queueLen: p.queue.length };
  })()`);
  check('First track plays through /api/stream', playing && playState.t > 0.3, JSON.stringify(playState));
  check('Audio src is routed through our proxy', String(playState.src).includes('/api/stream?'), playState.src);
  check('Player bar + active row update', playState.title === search.first && playState.isPlayingRow && playState.cur !== '0:00', `${playState.title} / ${playState.cur} / ${playState.durTxt}`);
  check('Playing a result queues the whole visible list', playState.queueLen === playRows, `queue=${playState.queueLen} rows=${playRows}`);
  await sleep(1000);
  const t2 = await evalJS(`+window.__sonora.player.audio.currentTime.toFixed(2)`);
  check('Playback time advances', t2 > playState.t, `${playState.t}s -> ${t2}s`);
  await shot('03-playing');

  // --------------------------------------------------------------- seek ----
  const seekInfo = await evalJS(`(() => {
    const s = document.getElementById('pSeek');
    s.value = 600; s.dispatchEvent(new Event('input', { bubbles: true }));
    const a = window.__sonora.player.audio;
    return { t: +a.currentTime.toFixed(2), dur: +(a.duration || 0).toFixed(2) };
  })()`);
  check('Seek bar jumps playback position', Math.abs(seekInfo.t - seekInfo.dur * 0.6) < 1.5, JSON.stringify(seekInfo));

  // ------------------------------------------------------- keyboard ctrl ----
  await evalJS(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
  await key(' ', 'Space', 32);
  await sleep(400);
  const pausedAfterSpace = await evalJS(`window.__sonora.player.audio.paused`);
  check('Space toggles pause', pausedAfterSpace === true);
  await key(' ', 'Space', 32);
  await sleep(700);
  const resumed = await evalJS(`!window.__sonora.player.audio.paused`);
  check('Space toggles play again', resumed === true);
  const beforeLeft = await evalJS(`window.__sonora.player.audio.currentTime`);
  await key('ArrowLeft', 'ArrowLeft', 37);
  await sleep(250);
  const afterLeft = await evalJS(`window.__sonora.player.audio.currentTime`);
  check('ArrowLeft seeks back 5s', afterLeft < beforeLeft - 3 || beforeLeft < 5.2, `${beforeLeft.toFixed(1)} -> ${afterLeft.toFixed(1)}`);

  // --------------------------------------------------------------- like ----
  await evalJS(`document.querySelector('#view .track-row[data-idx] .like-btn').click()`);
  await sleep(300);
  const likeState = await evalJS(`(() => ({ liked: window.__sonora.db.liked.length, sidebar: document.querySelector('.liked-link .count')?.textContent || '', btn: document.querySelector('#view .track-row[data-idx] .like-btn')?.classList.contains('is-liked'), playerLike: document.getElementById('pLike').classList.contains('is-liked') }))()`);
  check('Like updates storage, row, sidebar and player', likeState.liked === 1 && likeState.btn && likeState.playerLike && likeState.sidebar === '1', JSON.stringify(likeState));

  // --------------------------------------------------------------- menu ----
  await evalJS(`document.querySelector('#view .track-row[data-idx] [data-action="menu"]').click()`);
  await sleep(250);
  const menu = await evalJS(`(() => { const m = document.getElementById('menu'); const r = m.getBoundingClientRect(); return { hidden: m.hidden, items: m.querySelectorAll('.menu-item').length, inViewport: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; })()`);
  check('Context menu opens inside viewport', !menu.hidden && menu.items >= 6 && menu.inViewport, JSON.stringify(menu));
  await shot('04-menu');

  await evalJS(`document.querySelector('#menu [data-mact="queue"]').click()`);
  await sleep(250);
  const q1 = await evalJS(`(() => ({ len: window.__sonora.player.queue.length, hidden: document.getElementById('menu').hidden }))()`);
  check('"Add to queue" appends and closes menu', q1.len === playRows + 1 && q1.hidden, JSON.stringify(q1));

  // add second result "play next"
  await evalJS(`document.querySelectorAll('#view .track-row[data-idx]')[1].querySelector('[data-action="menu"]').click()`);
  await sleep(200);
  await evalJS(`document.querySelector('#menu [data-mact="playnext"]').click()`);
  await sleep(250);
  const q2 = await evalJS(`(() => { const p = window.__sonora.player; return { len: p.queue.length, idx: p.index, nextTitle: p.queue[p.index + 1]?.title || '', secondTitle: window.__sonora.ui.listContext.tracks[1].title }; })()`);
  check('"Play next" inserts right after current track', q2.len === playRows + 2 && q2.nextTitle === q2.secondTitle, JSON.stringify(q2));

  await evalJS(`document.getElementById('pQueue').click()`);
  await sleep(500);
  const queueUI = await evalJS(`(() => ({ open: document.getElementById('queuePanel').classList.contains('open'), rows: document.querySelectorAll('#queuePanel .q-row').length, total: window.__sonora.player.queue.length }))()`);
  check('Queue panel opens with all rows', queueUI.open && queueUI.rows === queueUI.total && queueUI.total === playRows + 2, JSON.stringify(queueUI));
  await shot('05-queue');
  await key('Escape', 'Escape', 27);
  await sleep(350);
  check('Escape closes queue panel', (await evalJS(`!document.getElementById('queuePanel').classList.contains('open')`)) === true);

  // --------------------------------------------------------------- next ----
  const beforeTitle = await evalJS(`document.getElementById('pTitle').textContent`);
  await evalJS(`document.getElementById('pNext').click()`);
  const nextPlayed = await waitFor(`(() => { const p = window.__sonora.player; return p.playing && p.current() && p.current().title !== ${JSON.stringify(beforeTitle)} && p.audio.currentTime > 0.15; })()`, 30000);
  const nextState = await evalJS(`(() => { const p = window.__sonora.player; return { title: p.current()?.title || '', src: p.current()?.src || '', t: +p.audio.currentTime.toFixed(2) }; })()`);
  check('Next button advances to the queued track and plays it', nextPlayed, JSON.stringify(nextState));

  // test shuffle + repeat toggles
  await evalJS(`document.getElementById('pShuffle').click()`);
  await sleep(200);
  const shuf = await evalJS(`(() => { const p = window.__sonora.player; return { shuffle: p.shuffle, len: p.queue.length, curFirst: p.index === 0, active: document.getElementById('pShuffle').classList.contains('active') }; })()`);
  check('Shuffle reorders queue keeping current track first', shuf.shuffle && shuf.len === playRows + 2 && shuf.curFirst && shuf.active, JSON.stringify(shuf));
  await evalJS(`document.getElementById('pShuffle').click()`);
  await evalJS(`document.getElementById('pRepeat').click()`);
  await sleep(150);
  const rep = await evalJS(`(() => ({ repeat: window.__sonora.player.repeat, active: document.getElementById('pRepeat').classList.contains('active') }))()`);
  check('Repeat cycles to "all"', rep.repeat === 'all' && rep.active, JSON.stringify(rep));

  // ----------------------------------------------------------- playlist ----
  await evalJS(`document.getElementById('newPlaylistBtn').click()`);
  await sleep(500);
  const plView = await evalJS(`(() => ({ hash: location.hash, name: document.querySelector('.pl-name')?.textContent || '', empty: !!document.querySelector('.state-box'), playlists: window.__sonora.db.playlists.length }))()`);
  check('New playlist opens its page', plView.hash.startsWith('#/playlist/') && plView.name.startsWith('My Playlist #') && plView.empty && plView.playlists === 1, JSON.stringify(plView));
  await shot('06-playlist-empty');

  // rename
  await evalJS(`document.getElementById('plRename').click()`);
  await sleep(200);
  await evalJS(`(() => { const i = document.querySelector('.pl-name-input'); i.value = 'Late Night Drive'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  await sleep(400);
  const renamed = await evalJS(`(() => ({ name: window.__sonora.db.playlists[0].name, shown: document.querySelector('.pl-name')?.textContent || '', side: document.querySelector('.pl-link .grow')?.textContent || '' }))()`);
  check('Rename playlist updates view + sidebar', renamed.name === 'Late Night Drive' && renamed.shown === 'Late Night Drive' && renamed.side === 'Late Night Drive', JSON.stringify(renamed));

  // add a track via search menu
  await evalJS(`location.hash = '#/search?q=lofi'`);
  const lofi = await waitFor(`document.querySelectorAll('#view .track-row[data-idx]').length > 0 && window.__sonora.ui.searchedQuery === 'lofi'`, 20000);
  check('Hash navigation triggers a new search', lofi, await evalJS(`JSON.stringify({ q: window.__sonora.ui.query, n: window.__sonora.ui.results.length })`));
  await evalJS(`document.querySelector('#view .track-row[data-idx] [data-action="menu"]').click()`);
  await sleep(200);
  await evalJS(`document.querySelector('#menu [data-mact="playlists"]').click()`);
  await sleep(250);
  const submenu = await evalJS(`(() => ({ head: document.querySelector('#menu .menu-head')?.textContent || '', items: [...document.querySelectorAll('#menu .menu-item')].map(b => b.textContent.trim()) }))()`);
  check('"Add to playlist" submenu lists playlists + new', submenu.items.some((x) => x.includes('Late Night Drive')) && submenu.items.some((x) => x.includes('New playlist')), JSON.stringify(submenu));
  await evalJS(`document.querySelector('#menu [data-mact="addto"]').click()`);
  await sleep(300);
  const added = await evalJS(`(() => ({ count: window.__sonora.db.playlists[0].tracks.length, side: document.querySelector('.pl-link .count')?.textContent || '', toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '' }))()`);
  check('Track added to playlist', added.count === 1 && added.side === '1' && added.toast.includes('Added'), JSON.stringify(added));

  // open playlist and play from it
  await evalJS(`location.hash = '#/playlist/' + window.__sonora.db.playlists[0].id`);
  await sleep(600);
  const plFull = await evalJS(`(() => ({ rows: document.querySelectorAll('#view .track-row[data-idx]').length, meta: document.querySelector('.pl-meta')?.textContent || '', coverImg: !!document.querySelector('.pl-cover img') }))()`);
  check('Playlist page lists its track with cover art', plFull.rows === 1 && plFull.coverImg, JSON.stringify(plFull));
  await shot('07-playlist');

  await evalJS(`document.getElementById('plPlay').click()`);
  const plPlaying = await waitFor(`window.__sonora.player.playing && window.__sonora.player.current()?.title === window.__sonora.ui.listContext.tracks[0].title`, 15000);
  check('Play button on playlist starts playback', plPlaying);

  // remove from playlist via menu
  await evalJS(`document.querySelector('#view .track-row[data-idx] [data-action="menu"]').click()`);
  await sleep(200);
  const hasRemove = await evalJS(`!!document.querySelector('#menu [data-mact="removepl"]')`);
  check('Menu offers "Remove from this playlist"', hasRemove);
  if (hasRemove) {
    await evalJS(`document.querySelector('#menu [data-mact="removepl"]').click()`);
    await sleep(400);
    const removed = await evalJS(`(() => ({ count: window.__sonora.db.playlists[0].tracks.length, empty: !!document.querySelector('.state-box') }))()`);
    check('Removing track empties the playlist view', removed.count === 0 && removed.empty, JSON.stringify(removed));
  }

  // ---------------------------------------------------------- library ----
  await evalJS(`location.hash = '#/library'`);
  await sleep(700);
  const lib = await evalJS(`(() => ({ heading: document.querySelector('.view-head h1')?.textContent || '', cards: document.querySelectorAll('#view .card-grid .tcard').length, recentRows: document.querySelectorAll('#view .track-row[data-idx]').length, recent: window.__sonora.db.recent.length }))()`);
  check('Library shows liked songs, playlist and recently played', lib.heading === 'Your Library' && lib.cards >= 3 && lib.recentRows >= 1, JSON.stringify(lib));
  await shot('08-library');

  // ----------------------------------------------------- liked playlist ----
  await evalJS(`location.hash = '#/playlist/liked'`);
  await sleep(600);
  const likedView = await evalJS(`(() => ({ name: document.querySelector('.pl-name')?.textContent || '', rows: document.querySelectorAll('#view .track-row[data-idx]').length, deleteBtn: !!document.getElementById('plDelete') }))()`);
  check('Liked Songs page lists liked tracks', likedView.name === 'Liked Songs' && likedView.rows === 1 && !likedView.deleteBtn, JSON.stringify(likedView));

  // ------------------------------------------------- filter + source chips ----
  await evalJS(`location.hash = '#/search?q=blinding%20lights'`);
  await waitFor(`document.querySelectorAll('#view .track-row[data-idx]').length > 0`, 15000);
  const beforeFilter = await evalJS(`document.querySelectorAll('#view .track-row[data-idx]').length`);
  await evalJS(`document.querySelector('.chip[data-filter="full"]').click()`);
  await sleep(250);
  const afterFull = await evalJS(`(() => ({ rows: document.querySelectorAll('#view .track-row[data-idx]').length, allFull: [...document.querySelectorAll('#view .track-row[data-idx]')].every(r => r.querySelector('.badge.full')) }))()`);
  check('"Full tracks" filter shows only full tracks', afterFull.rows > 0 && afterFull.allFull && afterFull.rows < beforeFilter, `before=${beforeFilter} after=${afterFull.rows}`);
  await evalJS(`document.querySelector('.chip[data-filter="preview"]').click()`);
  await sleep(250);
  const afterPrev = await evalJS(`(() => ({ rows: document.querySelectorAll('#view .track-row[data-idx]').length, allPrev: [...document.querySelectorAll('#view .track-row[data-idx]')].every(r => r.querySelector('.badge.preview')) }))()`);
  check('"30s previews" filter shows only previews', afterPrev.rows > 0 && afterPrev.allPrev, `rows=${afterPrev.rows}`);
  await evalJS(`document.querySelector('.chip[data-filter="all"]').click()`);
  await sleep(200);
  await shot('09-search-filters');

  // ======================================================== v2 FEATURES ====
  // --------------------------------------------------- search history ----
  await evalJS(`location.hash = '#/search'`);
  await sleep(600);
  const hist = await evalJS(`(() => ({
    chips: [...document.querySelectorAll('.history-row .hist-chip')].map((b) => b.textContent.trim()),
    clear: !!document.getElementById('clearHistory'),
    stored: window.__sonora.db.history.length,
  }))()`);
  check(
    'Empty search page lists recent searches as chips',
    hist.chips.length >= 2 && hist.chips.some((c) => /blinding lights/i.test(c)) && hist.clear && hist.stored >= hist.chips.length,
    JSON.stringify(hist)
  );
  await shot('10-search-history');
  await evalJS(`document.querySelector('.history-row .hist-chip').click()`);
  const histRan = await waitFor(
    `window.__sonora.ui.searchedQuery.length > 0 && document.querySelectorAll('#view .track-row[data-idx]').length > 0`,
    20000
  );
  const histState = await evalJS(
    `(() => ({ q: window.__sonora.ui.searchedQuery, input: document.getElementById('searchInput').value, hash: location.hash }))()`
  );
  check(
    'Clicking a history chip re-runs that search',
    histRan && histState.input === histState.q && histState.hash.includes('q='),
    JSON.stringify(histState)
  );

  // -------------------------------------------------------- downloads ----
  await evalJS(`location.hash = '#/search?q=blinding%20lights'`);
  await waitFor(
    `document.querySelectorAll('#view .track-row[data-idx]').length > 0 && window.__sonora.ui.searchedQuery === 'blinding lights'`,
    20000
  );
  await sleep(500);
  const dlTarget = await evalJS(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const tracks = window.__sonora.ui.listContext.tracks;
    let idx = rows.findIndex((r) => /weeknd/i.test(r.querySelector('.t-artist')?.textContent || '') && r.querySelector('.badge.preview'));
    if (idx < 0) idx = rows.findIndex((r) => r.querySelector('.badge.preview'));
    if (idx < 0) idx = 0;
    rows[idx].querySelector('[data-action="menu"]').click();
    const t = tracks[idx];
    return { idx, key: t.key, title: t.title, artist: t.artist, src: t.src, full: t.full };
  })()`);
  await sleep(300);
  const dlMenu = await evalJS(
    `(() => { const b = document.querySelector('#menu [data-mact="download"]'); return { has: !!b, label: b?.textContent.trim() || '' }; })()`
  );
  check('Track menu offers Download', dlMenu.has && /download/i.test(dlMenu.label), JSON.stringify(dlMenu));
  await evalJS(`document.querySelector('#menu [data-mact="download"]').click()`);
  const dlDone = await waitFor(`window.__sonora.ui.downloads.length === 1 && window.__sonora.ui.dlBusy.size === 0`, 40000);
  const dlState = await evalJS(`(() => {
    const ui = window.__sonora.ui; const d = ui.downloads[0] || {};
    const tag = document.querySelector('.track-row[data-key="' + CSS.escape(${JSON.stringify(dlTarget.key)}) + '"] .dl-tag');
    return {
      count: ui.downloads.length, src: d.src, key: d.key, file: d.file, size: d.size, full: d.full, title: d.title,
      tagShown: !!tag && !tag.hidden, tagKey: tag?.dataset.dlkey || '',
      badge: document.querySelector('#sidebar a[href="#/downloads"] .count')?.textContent || '',
      toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '',
    };
  })()`);
  check(
    'Download saves the track on the server',
    dlDone && dlState.count === 1 && dlState.key === dlTarget.key && dlState.size > 10000 && /\.(mp3|m4a)$/.test(dlState.file || ''),
    JSON.stringify(dlState)
  );
  check('Row shows downloaded tag and sidebar badge', dlState.tagShown && dlState.badge === '1', JSON.stringify({ tag: dlState.tagShown, badge: dlState.badge }));
  check('Download toast explains what was saved', /Downloaded|Saved 30-second preview/.test(dlState.toast), dlState.toast);

  await evalJS(`location.hash = '#/downloads'`);
  await sleep(700);
  const dlView = await evalJS(`(() => ({
    heading: document.querySelector('.view-head h1')?.textContent || '',
    rows: document.querySelectorAll('#view .track-row[data-idx]').length,
    playDisabled: document.getElementById('dlPlay')?.disabled,
    addBtn: !!document.getElementById('dlAddFiles'),
    title: document.querySelector('#view .track-row .t-title')?.textContent || '',
    meta: document.querySelector('#view .track-row .col-album')?.textContent || '',
    tagShown: !!document.querySelector('#view .track-row .dl-tag:not([hidden])'),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  check(
    'Downloads page lists the saved track with play + add-file controls',
    dlView.heading === 'Downloads' && dlView.rows === 1 && dlView.playDisabled === false && dlView.addBtn && dlView.title === dlTarget.title && dlView.tagShown,
    JSON.stringify(dlView)
  );
  check(
    'Downloads page shows size + saved time and fits the viewport',
    /\d+(\.\d+)?\s?(KB|MB|B)/.test(dlView.meta) && /just now|ago/.test(dlView.meta) && !dlView.overflowX,
    dlView.meta
  );
  await shot('11-downloads');

  // "Play all" must stream from the offline store, not the network proxy.
  await evalJS(`document.getElementById('dlPlay').click()`);
  const offPlaying = await waitFor(
    `(() => { const p = window.__sonora.player; return p.playing && p.audio.currentTime > 0.25; })()`,
    20000
  );
  await sleep(400);
  const offState = await evalJS(`(() => { const p = window.__sonora.player; const a = p.audio; return { playing: p.playing, src: a.currentSrc, t: +a.currentTime.toFixed(2), dur: +(a.duration || 0).toFixed(2), title: document.getElementById('pTitle').textContent, bar: !!document.querySelector('.dl-tag') }; })()`);
  check(
    '"Play all" streams the download from /api/offline (no network)',
    offPlaying && String(offState.src).includes('/api/offline/') && offState.t > 0.25,
    JSON.stringify(offState)
  );
  check('Offline playback title matches the download', offState.title === dlTarget.title, offState.title);

  // --------------------------------------------- now playing + lyrics ----
  await evalJS(`document.getElementById('pExpand').click()`);
  await sleep(500);
  const np = await evalJS(`(() => ({
    open: !document.getElementById('nowPlaying').hidden && document.body.classList.contains('np-open'),
    title: document.getElementById('npTitle')?.textContent || '',
    hasArt: !!document.querySelector('.np-art'),
    hasBg: !!document.querySelector('.np-bg'),
    tabs: [...document.querySelectorAll('.np-tab')].map((b) => b.dataset.nptab),
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }))()`);
  check(
    'Now-playing view opens full screen with artwork and tabs',
    np.open && np.title === dlTarget.title && np.hasArt && np.hasBg && np.tabs.join(',') === 'lyrics,queue' && !np.overflowX,
    JSON.stringify(np)
  );
  const lyrLoaded = await waitFor(
    `document.querySelectorAll('#npPanel .lyr-line').length > 0 || !!document.querySelector('#npPanel .lyr-empty, #npPanel .lyr-plain')`,
    20000
  );
  const lyr = await evalJS(`(() => ({
    synced: document.querySelectorAll('#npPanel .lyr-line').length,
    plain: !!document.querySelector('#npPanel .lyr-plain'),
    empty: !!document.querySelector('#npPanel .lyr-empty'),
    foot: document.querySelector('#npPanel .lyr-foot')?.textContent || '',
    first: [...document.querySelectorAll('#npPanel .lyr-line')].slice(0, 3).map((b) => b.textContent),
  }))()`);
  const expectSynced = /weeknd/i.test(dlTarget.artist);
  check(
    expectSynced ? 'Synced lyrics load for the playing track' : 'Lyrics panel resolves to synced, plain or empty state',
    lyrLoaded && (expectSynced ? lyr.synced > 10 : lyr.synced > 0 || lyr.plain || lyr.empty),
    JSON.stringify(lyr)
  );

  if (lyr.synced > 0) {
    await evalJS(`(() => { window.__sonora.player.seek(14.3); return true; })()`);
    const hl = await waitFor(
      `(() => { const a = document.querySelector('#npPanel .lyr-line.is-active'); return !!a && a.dataset.i === '0'; })()`,
      6000,
      150
    );
    const hlState = await evalJS(`(() => ({
      active: document.querySelector('#npPanel .lyr-line.is-active')?.textContent || '',
      idx: document.querySelector('#npPanel .lyr-line.is-active')?.dataset.i ?? null,
      t: +window.__sonora.player.audio.currentTime.toFixed(2),
      past: document.querySelectorAll('#npPanel .lyr-line.is-past').length,
    }))()`);
    check('Current lyric line is highlighted and synced to playback', hl && hlState.idx === '0', JSON.stringify(hlState));
    await shot('12-now-playing-lyrics');

    // Pause, then click a later lyric line: playback must jump to its timestamp.
    await evalJS(`window.__sonora.player.pause()`);
    await sleep(250);
    const clickLine = await evalJS(`(() => {
      const lines = [...document.querySelectorAll('#npPanel .lyr-line')];
      const pick = lines.find((l) => Number(l.dataset.t) > 20 && Number(l.dataset.t) < 27.6) || lines[1];
      if (!pick) return null;
      const t = Number(pick.dataset.t);
      if (!(t < 28.5)) return { skipped: true, t };
      pick.click();
      return { t, text: pick.textContent, i: pick.dataset.i };
    })()`);
    await sleep(700);
    const afterClick = await evalJS(`(() => ({ t: +window.__sonora.player.audio.currentTime.toFixed(2), paused: window.__sonora.player.audio.paused, active: document.querySelector('#npPanel .lyr-line.is-active')?.textContent || '' }))()`);
    await evalJS(`window.__sonora.player.pause()`);
    if (clickLine && !clickLine.skipped) {
      check(
        'Clicking a lyric line seeks playback to that timestamp',
        Math.abs(afterClick.t - clickLine.t) < 1.5 && afterClick.active === clickLine.text,
        JSON.stringify({ clickLine, afterClick })
      );
    } else {
      check('Clicking a lyric line seeks playback to that timestamp', true, 'skipped — no lyric line inside the preview window');
    }
  }

  await evalJS(`document.querySelector('.np-tab[data-nptab="queue"]').click()`);
  await sleep(400);
  const npQueue = await evalJS(`(() => ({
    rows: document.querySelectorAll('#npPanel .q-row').length,
    cur: document.querySelector('#npPanel .q-row.is-current .t-title')?.textContent || '',
    total: window.__sonora.player.queue.length,
    tabActive: document.querySelector('.np-tab[data-nptab="queue"]').classList.contains('active'),
  }))()`);
  check(
    'Now-playing queue tab lists current track + up next',
    npQueue.tabActive && npQueue.rows === npQueue.total && npQueue.cur === dlTarget.title,
    JSON.stringify(npQueue)
  );
  await shot('13-now-playing-queue');
  await key('Escape', 'Escape', 27);
  await sleep(400);
  check(
    'Escape closes the now-playing view',
    (await evalJS(`document.getElementById('nowPlaying').hidden && !document.body.classList.contains('np-open')`)) === true
  );

  // ---------------------------------------------- local file upload ----
  await evalJS(`location.hash = '#/downloads'`);
  await sleep(500);
  const wavPath = path.join(userDir, 'Sonora Test Tone.wav');
  const wavBytes = makeWav(wavPath, 3);
  await setFiles('#localFileInput', [wavPath]);
  const upDone = await waitFor(`window.__sonora.ui.downloads.length === 2`, 20000);
  const upState = await evalJS(`(() => {
    const ui = window.__sonora.ui; const d = ui.downloads.find((x) => x.src === 'local') || {};
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const row = rows.find((r) => r.querySelector('.t-title')?.textContent === 'Sonora Test Tone');
    return {
      count: ui.downloads.length, title: d.title, artist: d.artist, full: d.full, duration: d.duration, size: d.size,
      rows: rows.length, localBadge: !!row?.querySelector('.badge.local'),
      toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '',
      badge: document.querySelector('#sidebar a[href="#/downloads"] .count')?.textContent || '',
    };
  })()`);
  check(
    'Uploading a local audio file adds it to Downloads',
    upDone && upState.count === 2 && upState.title === 'Sonora Test Tone' && upState.artist === 'Local file' && upState.localBadge && upState.rows === 2,
    JSON.stringify(upState)
  );
  check(
    'Server parsed WAV duration and stored the exact byte size',
    upState.duration === 3 && upState.size === wavBytes,
    JSON.stringify({ dur: upState.duration, size: upState.size, expected: wavBytes })
  );
  check(
    'Upload toast + sidebar count update',
    /Added 1 local file/.test(upState.toast) && upState.badge === '2',
    JSON.stringify({ toast: upState.toast, badge: upState.badge })
  );
  await shot('14-downloads-with-local');

  await evalJS(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const row = rows.find((r) => r.querySelector('.badge.local'));
    row.querySelector('.row-play').click();
    return true;
  })()`);
  const localPlaying = await waitFor(
    `(() => { const p = window.__sonora.player; return p.playing && /\\/api\\/offline\\/local_/.test(p.audio.currentSrc) && p.audio.currentTime > 0.15; })()`,
    15000
  );
  const localState = await evalJS(`(() => { const p = window.__sonora.player; return { src: p.audio.currentSrc, t: +p.audio.currentTime.toFixed(2), dur: +(p.audio.duration || 0).toFixed(2), title: p.current()?.title || '' }; })()`);
  check(
    'Local file plays through /api/offline with its real duration',
    localPlaying && localState.title === 'Sonora Test Tone' && Math.abs(localState.dur - 3) < 0.6,
    JSON.stringify(localState)
  );
  await evalJS(`window.__sonora.player.pause()`);

  // ---------------------------------------------------- settings modal ----
  await evalJS(`document.getElementById('openSettings').click()`);
  await sleep(500);
  const set1 = await evalJS(`(() => ({
    open: !document.getElementById('modal').hidden && !!document.querySelector('.modal-card'),
    autoplay: document.getElementById('setAutoplay')?.checked,
    sleepOpts: [...document.querySelectorAll('#setSleep option')].map((o) => o.value),
    storage: document.querySelectorAll('.set-block')[1]?.querySelector('.set-title')?.textContent || '',
    shortcuts: document.querySelectorAll('.keys-grid kbd').length,
    historyBtn: document.getElementById('setClearHistory')?.disabled,
    overflowX: (() => { const c = document.querySelector('.modal-card'); return c.scrollWidth > c.clientWidth + 1; })(),
  }))()`);
  check(
    'Settings modal opens with playback, storage, data and shortcut sections',
    set1.open && set1.autoplay === true && set1.sleepOpts.join(',') === '0,5,15,30,45,60,90,end' && /2 items/.test(set1.storage) && set1.shortcuts >= 6 && set1.historyBtn === false && !set1.overflowX,
    JSON.stringify(set1)
  );
  await shot('15-settings');

  await evalJS(`(() => { const c = document.getElementById('setAutoplay'); c.click(); return c.checked; })()`);
  await sleep(250);
  const apOff = await evalJS(`(() => ({
    pref: window.__sonora.db.prefs.autoplay,
    saved: JSON.parse(localStorage.getItem('sonora.prefs.v1') || '{}').autoplay,
    toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '',
  }))()`);
  check(
    'Autoplay toggle persists to localStorage',
    apOff.pref === false && apOff.saved === false && /Autoplay off/.test(apOff.toast),
    JSON.stringify(apOff)
  );

  await evalJS(`(() => { const s = document.getElementById('setSleep'); s.value = '5'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(400);
  const sleep1 = await evalJS(`(() => ({
    endsAt: window.__sonora.ui.sleepEndsAt,
    pillHidden: document.getElementById('sleepPill').hidden,
    pill: document.getElementById('sleepPill').textContent.trim(),
    selected: document.getElementById('setSleep').value,
    sub: document.querySelectorAll('.set-row .set-sub')[1]?.textContent || '',
  }))()`);
  check(
    'Sleep timer (5 min) shows a countdown pill and settings state',
    sleep1.endsAt > Date.now() && sleep1.pillHidden === false && /Sleep 4:5\d|Sleep 5:00/.test(sleep1.pill) && sleep1.selected === '5',
    JSON.stringify(sleep1)
  );
  await evalJS(`document.getElementById('sleepPill').click()`);
  await sleep(300);
  const sleep2 = await evalJS(`(() => ({
    endsAt: window.__sonora.ui.sleepEndsAt,
    pillHidden: document.getElementById('sleepPill').hidden,
    toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '',
    modalOpen: !document.getElementById('modal').hidden,
  }))()`);
  check(
    'Clicking the sleep pill cancels the timer',
    sleep2.endsAt === 0 && sleep2.pillHidden === true && /cancelled/.test(sleep2.toast) && sleep2.modalOpen,
    JSON.stringify(sleep2)
  );

  // "End of track" must really pause at the end instead of advancing / autoplaying.
  await evalJS(`(() => {
    const ui = window.__sonora.ui; const p = window.__sonora.player;
    const d = ui.downloads.find((x) => x.src === 'local');
    const track = { src: d.src, id: d.id, key: d.key, title: d.title, artist: d.artist, album: d.album, art: d.art, duration: d.duration, full: true };
    p.playList([track], 0, { shuffle: false });
    const s = document.getElementById('setSleep'); s.value = 'end'; s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(900);
  const eotMid = await evalJS(`(() => ({ playing: window.__sonora.player.playing, t: +window.__sonora.player.audio.currentTime.toFixed(2), endsAt: window.__sonora.ui.sleepEndsAt, pill: document.getElementById('sleepPill').textContent.trim() }))()`);
  const eotEnded = await waitFor(`(() => { const p = window.__sonora.player; return !p.playing && p.audio.ended; })()`, 9000, 150);
  const eot = await evalJS(`(() => { const p = window.__sonora.player; return { playing: p.playing, ended: p.audio.ended, queue: p.queue.length, index: p.index, endsAt: window.__sonora.ui.sleepEndsAt, pillHidden: document.getElementById('sleepPill').hidden, toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '' }; })()`);
  check(
    'Sleep timer "End of track" pauses when the track ends (no autoplay)',
    eotMid.playing && eotMid.endsAt === -1 && /end of track/i.test(eotMid.pill) && eotEnded && eot.queue === 1 && eot.index === 0 && eot.endsAt === 0 && eot.pillHidden && /paused at the end of the track/i.test(eot.toast),
    JSON.stringify({ eotMid, eot })
  );

  // With autoplay off, finishing the last queued track simply stops.
  // (Repeat is still "all" from an earlier check — put it back to "off" first,
  // otherwise the player would loop the single track instead of ending.)
  await evalJS(`(() => {
    const ui = window.__sonora.ui; const p = window.__sonora.player;
    let n = 0;
    while (p.repeat !== 'off' && n++ < 4) document.getElementById('pRepeat').click();
    const d = ui.downloads.find((x) => x.src === 'local');
    const track = { src: d.src, id: d.id, key: d.key, title: d.title, artist: d.artist, album: d.album, art: d.art, duration: d.duration, full: true };
    p.playList([track], 0, { shuffle: false });
    return { repeat: p.repeat, shuffle: p.shuffle };
  })()`);
  const offStarted = await waitFor(`(() => { const p = window.__sonora.player; return p.playing && p.audio.currentTime > 0.3; })()`, 8000, 100);
  // The stop happens within one microtask of 'ended', so poll for the settled
  // state (paused, rewound, queue untouched) instead of the brief 'ended' flag.
  const offStopped = await waitFor(`(() => { const p = window.__sonora.player; return !p.playing && p.queue.length === 1 && p.index === 0 && p.audio.currentTime === 0 && !p.buffering; })()`, 9000, 120);
  await sleep(900); // make sure nothing appends tracks afterwards
  const offEnd = await evalJS(`(() => { const p = window.__sonora.player; return { playing: p.playing, ended: p.audio.ended, t: +p.audio.currentTime.toFixed(2), queue: p.queue.length, index: p.index, buffering: p.buffering, title: p.current()?.title || '' }; })()`);
  check(
    'With autoplay off, the queue stops at the end of the last track (and rewinds)',
    offStarted && offStopped && offEnd.playing === false && offEnd.queue === 1 && offEnd.index === 0 && offEnd.buffering === false && offEnd.t === 0,
    JSON.stringify(offEnd)
  );

  const providerOff = await evalJS(`(async () => {
    const s = window.__sonora; const d = s.ui.downloads.find((x) => x.src !== 'local');
    const track = { src: d.src, id: d.id, key: d.key, title: d.title, artist: d.artist, album: d.album, art: d.art, duration: d.duration, full: d.full };
    return (await s.autoplayProvider(track, [track])).length;
  })()`);
  check('Autoplay provider returns nothing while autoplay is off', providerOff === 0, String(providerOff));

  // Turn autoplay back on through the UI and close the modal.
  await evalJS(`(() => { const c = document.getElementById('setAutoplay'); if (!c.checked) c.click(); document.getElementById('modalClose').click(); return true; })()`);
  await sleep(400);
  const apOn = await evalJS(`(() => ({ pref: window.__sonora.db.prefs.autoplay, modalHidden: document.getElementById('modal').hidden }))()`);
  check('Autoplay toggle back on closes settings', apOn.pref === true && apOn.modalHidden === true, JSON.stringify(apOn));

  // ------------------------------------------- autoplay at end of queue ----
  const preAuto = await evalJS(`(() => {
    const p = window.__sonora.player;
    let n = 0;
    while (p.repeat !== 'off' && n++ < 4) document.getElementById('pRepeat').click();
    if (p.shuffle) document.getElementById('pShuffle').click();
    const d = window.__sonora.ui.downloads.find((x) => x.src !== 'local');
    const track = { src: d.src, id: d.id, key: d.key, title: d.title, artist: d.artist, album: d.album, art: d.art, duration: d.duration, full: d.full };
    p.playList([track], 0, { shuffle: false });
    return { repeat: p.repeat, shuffle: p.shuffle, title: track.title, artist: track.artist };
  })()`);
  await waitFor(`(() => { const p = window.__sonora.player; return p.playing && isFinite(p.audio.duration) && p.audio.duration > 5; })()`, 15000);
  const providerOn = await evalJS(`(async () => {
    const s = window.__sonora; const cur = s.player.current();
    const picks = await s.autoplayProvider(cur, [cur]);
    return { n: picks.length, keys: picks.map((t) => t.key), same: picks.some((t) => t.key === cur.key), titles: picks.map((t) => t.title + ' — ' + t.artist) };
  })()`);
  check(
    'Autoplay provider suggests up to 5 similar tracks, excluding the current one',
    providerOn.n > 0 && providerOn.n <= 5 && !providerOn.same && new Set(providerOn.keys).size === providerOn.keys.length,
    JSON.stringify(providerOn)
  );
  await evalJS(`(() => { const p = window.__sonora.player; p.audio.currentTime = Math.max(0, (p.audio.duration || 30) - 1.2); return true; })()`);
  const autoPlayed = await waitFor(
    `(() => { const p = window.__sonora.player; return p.queue.length > 1 && p.index === 1 && p.playing && p.audio.currentTime > 0.2; })()`,
    30000
  );
  const autoState = await evalJS(`(() => { const p = window.__sonora.player; return { queue: p.queue.length, index: p.index, playing: p.playing, title: p.current()?.title || '', artist: p.current()?.artist || '', src: p.current()?.src || '', bar: document.getElementById('pTitle').textContent, buffering: p.buffering, t: +p.audio.currentTime.toFixed(2) }; })()`);
  check(
    'When the queue runs out, autoplay appends similar tracks and keeps playing',
    autoPlayed && autoState.queue > 1 && autoState.queue <= 6 && autoState.index === 1 && autoState.title !== preAuto.title && autoState.bar === autoState.title,
    JSON.stringify(autoState)
  );

  // ------------------------------------------------- remove a download ----
  await evalJS(`location.hash = '#/downloads'`);
  await sleep(700);
  const removedSrc = await evalJS(`(() => {
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const row = rows.find((r) => r.querySelector('.t-title')?.textContent === ${JSON.stringify(dlTarget.title)} && !r.querySelector('.badge.local')) || rows.find((r) => !r.querySelector('.badge.local'));
    if (!row) return '';
    row.querySelector('[data-action="menu"]').click();
    const d = window.__sonora.ui.downloads.find((x) => x.src !== 'local');
    return d ? '/api/offline/' + d.file : '';
  })()`);
  await sleep(300);
  const rmMenu = await evalJS(`!!document.querySelector('#menu [data-mact="removedl"]')`);
  check('Track menu shows "Remove download" for saved tracks', rmMenu && !!removedSrc);
  await evalJS(`document.querySelector('#menu [data-mact="removedl"]').click()`);
  const rmDone = await waitFor(`window.__sonora.ui.downloads.length === 1 && window.__sonora.ui.downloads.every((d) => d.src === 'local')`, 8000);
  const rmState = await evalJS(`(async () => {
    const res = await fetch(${JSON.stringify(removedSrc)});
    return {
      count: window.__sonora.ui.downloads.length,
      badge: document.querySelector('#sidebar a[href="#/downloads"] .count')?.textContent || '',
      rows: document.querySelectorAll('#view .track-row[data-idx]').length,
      goneStatus: res.status,
      toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '',
    };
  })()`);
  check(
    'Removing a download deletes the file on disk and updates the UI',
    rmDone && rmState.count === 1 && rmState.rows === 1 && rmState.goneStatus === 404 && rmState.badge === '1' && /Removed download/.test(rmState.toast),
    JSON.stringify(rmState)
  );

  // ------------------------------------------------------------ PWA ----
  const pwa = await evalJS(`(async () => {
    const link = document.querySelector('link[rel="manifest"]');
    const manifest = await (await fetch(link.href)).json();
    let reg = 'serviceWorker' in navigator ? await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 8000))]) : null;
    for (let i = 0; i < 20 && reg && !navigator.serviceWorker.controller; i++) await new Promise((r) => setTimeout(r, 150));
    const keys = 'caches' in window ? await caches.keys() : [];
    const shell = keys.length ? await (await caches.open(keys[0])).keys() : [];
    const icon = await fetch('/icons/icon-192.png');
    const iconBuf = await icon.arrayBuffer();
    const b = new Uint8Array(iconBuf.slice(0, 8));
    return {
      manifestName: manifest.name, display: manifest.display, start: manifest.start_url,
      icons: (manifest.icons || []).map((i) => i.sizes + ':' + i.purpose),
      shortcuts: (manifest.shortcuts || []).length,
      swState: reg ? (reg.active?.state || reg.waiting?.state || reg.installing?.state || 'none') : 'none',
      controlled: !!navigator.serviceWorker.controller,
      caches: keys,
      cached: shell.length,
      cachedPaths: shell.map((r) => new URL(r.url).pathname),
      iconType: icon.headers.get('content-type'), iconBytes: iconBuf.byteLength,
      pngSig: [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v),
      appleIcon: document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href') || '',
      standaloneMeta: !!document.querySelector('meta[name="apple-mobile-web-app-capable"]'),
    };
  })()`);
  check(
    'Manifest is installable (name, standalone, 192/512/maskable icons, shortcuts)',
    String(pwa.manifestName).startsWith('Sonora') && pwa.display === 'standalone' && pwa.start === '/' && pwa.icons.some((s) => s.startsWith('192x192')) && pwa.icons.some((s) => s.startsWith('512x512:any')) && pwa.icons.some((s) => s.includes('maskable')) && pwa.shortcuts >= 2,
    JSON.stringify({ name: pwa.manifestName, display: pwa.display, icons: pwa.icons, shortcuts: pwa.shortcuts })
  );
  check(
    'Service worker activates, controls the page and caches the app shell (never /api)',
    pwa.swState === 'activated' && pwa.controlled && pwa.caches.some((k) => k.startsWith('sonora-shell')) && pwa.cached >= 9 && !pwa.cachedPaths.some((p) => p.startsWith('/api/')),
    JSON.stringify({ state: pwa.swState, controlled: pwa.controlled, caches: pwa.caches, cached: pwa.cached })
  );
  check(
    'PWA icons are real PNGs and Apple meta tags are present',
    pwa.pngSig && /image\/png/.test(pwa.iconType || '') && pwa.iconBytes > 5000 && pwa.appleIcon === '/icons/icon-180.png' && pwa.standaloneMeta,
    JSON.stringify({ type: pwa.iconType, bytes: pwa.iconBytes, apple: pwa.appleIcon })
  );

  // -------------------------------------------- clear history (UI) ----
  await evalJS(`document.getElementById('openSettings').click()`);
  await sleep(350);
  await evalJS(`document.getElementById('setClearHistory').click()`);
  await sleep(350);
  const cleared = await evalJS(`(() => ({ stored: window.__sonora.db.history.length, saved: JSON.parse(localStorage.getItem('sonora.history.v1') || '[]').length, btnDisabled: document.getElementById('setClearHistory')?.disabled, toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '' }))()`);
  await evalJS(`document.getElementById('modalClose').click()`);
  await sleep(250);
  await evalJS(`location.hash = '#/search'`);
  await sleep(500);
  const clearedUI = await evalJS(`(() => ({ historyRow: !!document.querySelector('.history-row'), chips: document.querySelectorAll('.hist-chip').length }))()`);
  check(
    'Clearing search history empties storage and removes the chips',
    cleared.stored === 0 && cleared.saved === 0 && cleared.btnDisabled === true && /cleared/i.test(cleared.toast) && !clearedUI.historyRow && clearedUI.chips === 0,
    JSON.stringify({ cleared, clearedUI })
  );

  // Back to a search page for the reload test below.
  await evalJS(`location.hash = '#/search?q=blinding%20lights'`);
  await waitFor(`document.querySelectorAll('#view .track-row[data-idx]').length > 0 && window.__sonora.ui.searchedQuery === 'blinding lights'`, 20000);

  // ================================================ v3 — FULL-LENGTH STREAMING ====
  // --- phase-2 Internet Archive rows
  const archMerged = await waitFor(
    `(() => { const ui = window.__sonora.ui; return !ui.archivePending && ui.results.some((t) => t.src === 'archive'); })()`,
    25000
  );
  const archUi = await evalJS(`(() => {
    const ui = window.__sonora.ui;
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const chip = document.querySelector('.src-chip[data-source="archive"]');
    const archKeys = new Set(ui.results.filter((t) => t.src === 'archive').map((t) => t.key));
    return {
      archiveResults: archKeys.size,
      archiveRows: rows.filter((r) => archKeys.has(r.dataset.key)).length,
      allFull: rows.filter((r) => archKeys.has(r.dataset.key)).every((r) => !!r.querySelector('.badge.full')),
      chipLabel: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '',
      chipActive: chip ? chip.classList.contains('active') : false,
      countsArchive: ui.counts.archive,
      pending: ui.archivePending,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  })()`);
  check(
    'Phase-2 Internet Archive tracks merge into search results',
    archMerged &&
      archUi.archiveResults > 0 &&
      archUi.archiveRows === archUi.archiveResults &&
      archUi.allFull &&
      archUi.chipActive &&
      archUi.countsArchive === archUi.archiveResults &&
      /Archive\s*\d+/.test(archUi.chipLabel) &&
      archUi.chipLabel.includes(String(archUi.archiveResults)),
    JSON.stringify(archUi)
  );
  await shot('16-archive-results');

  // --- stream an Archive track through the proxy
  await evalJS(`(() => {
    const ui = window.__sonora.ui;
    const keys = new Set(ui.results.filter((t) => t.src === 'archive').map((t) => t.key));
    const row = [...document.querySelectorAll('#view .track-row[data-idx]')].find((r) => keys.has(r.dataset.key));
    row.querySelector('.row-play').click();
    return true;
  })()`);
  const archPlaying = await waitFor(
    `(() => { const p = window.__sonora.player; return p.playing && p.current()?.src === 'archive' && p.audio.currentTime > 0.3; })()`,
    30000
  );
  await sleep(400);
  const archPlayState = await evalJS(`(() => { const p = window.__sonora.player; const c = p.current(); return { src: c.src, title: c.title, artist: c.artist, full: c.full, currentSrc: p.audio.currentSrc, t: +p.audio.currentTime.toFixed(2), dur: +(p.audio.duration || 0).toFixed(2), queue: p.queue.length, index: p.index }; })()`);
  check(
    'Internet Archive full-length track streams through the proxy',
    archPlaying && archPlayState.full === true && String(archPlayState.currentSrc).includes('/api/stream?src=archive') && archPlayState.t > 0.3 && archPlayState.dur > 60,
    JSON.stringify(archPlayState)
  );

  // --- context menu: "Play full version" on a preview
  const beforeFull = await evalJS(`(() => {
    const p = window.__sonora.player;
    const rows = [...document.querySelectorAll('#view .track-row[data-idx]')];
    const row = rows.find((r) => /weeknd/i.test(r.querySelector('.t-artist')?.textContent || '') && r.querySelector('.badge.preview'));
    if (!row) return null;
    row.querySelector('[data-action="menu"]').click();
    return { key: row.dataset.key, queue: p.queue.length, index: p.index };
  })()`);
  await sleep(300);
  const fullMenu = await evalJS(`(() => { const b = document.querySelector('#menu [data-mact="full"]'); return { has: !!b, label: b?.textContent.trim() || '', accent: b?.classList.contains('accent') || false }; })()`);
  check('Preview track menu offers "Play full version"', !!beforeFull && fullMenu.has && /Play full version/.test(fullMenu.label) && fullMenu.accent, JSON.stringify({ beforeFull, fullMenu }));
  await evalJS(`(() => {
    // Record every toast that appears from now on, so the assertion can't miss a
    // toast that fades before the new stream starts playing.
    window.__fullToasts = [];
    const w = document.getElementById('toasts');
    new MutationObserver(() => {
      for (const el of w.children) {
        if (el.classList.contains('toast') && !el.__seen) {
          el.__seen = true;
          window.__fullToasts.push(el.textContent);
        }
      }
    }).observe(w, { childList: true });
  })()`);
  await evalJS(`document.querySelector('#menu [data-mact="full"]').click()`);
  // The previous track is already a full-length "Blinding Lights" (an Archive
  // row), so wait for the "Streaming full-length …" toast as well — it is only
  // shown once the lookup has resolved and the match replaced the preview.
  const fullPlayed = await waitFor(
    `(() => { const p = window.__sonora.player; const c = p.current(); return !!(c && c.full === true && c.match && /blinding lights/i.test(c.title) && p.playing && p.audio.currentTime > 0.2 && (window.__fullToasts || []).some((x) => /Streaming full-length/.test(x))); })()`,
    30000
  );
  const fullState = await evalJS(`(() => {
    const p = window.__sonora.player; const c = p.current(); const ui = window.__sonora.ui;
    return {
      src: c.src, title: c.title, artist: c.artist, kind: (c.match && c.match.kind) || '', full: c.full,
      t: +p.audio.currentTime.toFixed(2), dur: +(p.audio.duration || 0).toFixed(2),
      queue: p.queue.length, index: p.index, currentSrc: p.audio.currentSrc,
      toast: (window.__fullToasts || []).filter((x) => /Streaming full-length/.test(x)).at(-1) || '',
      offline: ui.downloads.some((d) => d.key === c.key),
    };
  })()`);
  check(
    '"Play full version" streams a full-length version through the proxy',
    fullPlayed && ['audius', 'archive'].includes(fullState.src) && ['original', 'remix', 'cover', 'live', 'version'].includes(fullState.kind) && fullState.full === true && fullState.dur > 60 && String(fullState.currentSrc).includes('/api/stream?src=' + fullState.src) && /Streaming full-length/.test(fullState.toast) && !fullState.offline,
    JSON.stringify(fullState)
  );
  check('Full-version swap keeps the queue slot and length', !!beforeFull && fullState.queue === beforeFull.queue, JSON.stringify({ before: beforeFull.queue, after: fullState.queue }));
  await shot('17-play-full-version');

  // --- "Prefer full-length streams": a preview auto-swaps to a same-artist original
  if (origPair) {
    const origTitle = origPair.source.title;
    const origArtist = origPair.source.artist;
    const origFullKey = origPair.full.key;
    const origFullSrc = origPair.full.src;
    await evalJS(`(() => {
      const ui = window.__sonora.ui; const p = window.__sonora.player;
      window.__fullToasts = []; // toast log installed by the "Play full version" check keeps recording
      const prev = ui.results.find((t) => !t.full && (t.src === 'deezer' || t.src === 'itunes'));
      const fake = { ...prev, key: 'test:preview-upgrade', title: ${JSON.stringify(origTitle)}, artist: ${JSON.stringify(origArtist)}, duration: ${Number(origPair.source.duration) || 0}, full: false };
      p.playList([fake], 0, { shuffle: false });
      return true;
    })()`);
    const upgraded = await waitFor(
      `(() => { const p = window.__sonora.player; const c = p.current(); return p.queue.length === 1 && c && c.full === true && c.key === ${JSON.stringify(origFullKey)} && p.playing && p.audio.currentTime > 0.15; })()`,
      30000
    );
    const upState = await evalJS(`(() => {
      const p = window.__sonora.player; const c = p.current();
      return { key: c.key, src: c.src, title: c.title, artist: c.artist, full: c.full, t: +p.audio.currentTime.toFixed(2), dur: +(p.audio.duration || 0).toFixed(2), queue: p.queue.length, toast: (window.__fullToasts || []).filter((x) => /Switched to the full-length original/.test(x)).at(-1) || '', pref: window.__sonora.db.prefs.preferFull };
    })()`);
    check(
      'Prefer full-length: a playing preview auto-swaps to the same-artist original',
      upgraded && upState.full === true && upState.src === origFullSrc && upState.queue === 1 && upState.pref !== false && /Switched to the full-length original/.test(upState.toast),
      JSON.stringify(upState)
    );
  } else {
    check('Prefer full-length: a playing preview auto-swaps to the same-artist original', false, 'skipped — no original pair found in the live catalog');
  }

  // --- turn the preference off: previews stay previews
  await evalJS(`document.getElementById('openSettings').click()`);
  await sleep(450);
  const setFull1 = await evalJS(`(() => ({ has: !!document.getElementById('setPreferFull'), checked: document.getElementById('setPreferFull')?.checked }))()`);
  check('Settings has "Prefer full-length streams" enabled by default', setFull1.has && setFull1.checked === true, JSON.stringify(setFull1));
  await evalJS(`document.getElementById('setPreferFull').click()`);
  await sleep(250);
  const setFull2 = await evalJS(`(() => ({ pref: window.__sonora.db.prefs.preferFull, saved: JSON.parse(localStorage.getItem('sonora.prefs.v1') || '{}').preferFull, toast: [...document.querySelectorAll('.toast')].at(-1)?.textContent || '' }))()`);
  check('Turning the preference off persists to localStorage', setFull2.pref === false && setFull2.saved === false && /off/i.test(setFull2.toast), JSON.stringify(setFull2));
  await shot('18-settings-prefer-full');
  await evalJS(`document.getElementById('modalClose').click()`);
  await sleep(300);
  const offTitle = origPair ? origPair.source.title : 'Lofi Type Beat Love me';
  const offArtist = origPair ? origPair.source.artist : 'Beats Love';
  await evalJS(`(() => {
    const ui = window.__sonora.ui; const p = window.__sonora.player;
    const prev = ui.results.find((t) => !t.full && (t.src === 'deezer' || t.src === 'itunes'));
    const fake = { ...prev, key: 'test:preview-no-upgrade', title: ${JSON.stringify(offTitle)}, artist: ${JSON.stringify(offArtist)}, full: false };
    p.playList([fake], 0, { shuffle: false });
    return true;
  })()`);
  const previewStarted = await waitFor(
    `(() => { const p = window.__sonora.player; const c = p.current(); return p.playing && c && c.key === 'test:preview-no-upgrade' && p.audio.currentTime > 0.25; })()`,
    15000
  );
  await sleep(3500);
  const noUp = await evalJS(`(() => { const p = window.__sonora.player; const c = p.current(); return { key: c.key, full: c.full, playing: p.playing, queue: p.queue.length, pref: window.__sonora.db.prefs.preferFull, t: +p.audio.currentTime.toFixed(2) }; })()`);
  check(
    'With the preference off, a preview keeps playing as a preview',
    previewStarted && noUp.key === 'test:preview-no-upgrade' && noUp.full === false && noUp.playing === true && noUp.queue === 1,
    JSON.stringify(noUp)
  );
  await evalJS(`document.getElementById('openSettings').click()`);
  await sleep(300);
  await evalJS(`(() => { const c = document.getElementById('setPreferFull'); if (!c.checked) c.click(); return true; })()`);
  await sleep(250);
  await evalJS(`document.getElementById('modalClose').click()`);
  await sleep(250);
  const restored = await evalJS(`({ pref: window.__sonora.db.prefs.preferFull, saved: JSON.parse(localStorage.getItem('sonora.prefs.v1') || '{}').preferFull })`);
  check('Turning the preference back on persists', restored.pref === true && restored.saved === true, JSON.stringify(restored));

  // ------------------------------------------------------------- reload ----
  await sleep(600);
  const beforeReload = await evalJS(`(() => { const p = window.__sonora.player; return { title: p.current()?.title || '', liked: window.__sonora.db.liked.length, playlists: window.__sonora.db.playlists.length, vol: p.volume }; })()`);
  await send('Page.reload');
  await sleep(2200);
  const afterReload = await evalJS(`(() => { const p = window.__sonora.player; const ui = window.__sonora.ui; return { title: document.getElementById('pTitle').textContent, paused: p.audio.paused, t: +p.audio.currentTime.toFixed(2), liked: window.__sonora.db.liked.length, playlists: window.__sonora.db.playlists.length, hash: location.hash, rows: document.querySelectorAll('#view .track-row[data-idx]').length, queue: p.queue.length, downloads: ui.downloads.length, dlBadge: document.querySelector('#sidebar a[href="#/downloads"] .count')?.textContent || '', sw: !!navigator.serviceWorker.controller }; })()`);
  check('Reload restores queue, likes, playlists and current search', afterReload.title === beforeReload.title && afterReload.liked === beforeReload.liked && afterReload.playlists === beforeReload.playlists && afterReload.queue > 0 && afterReload.hash.includes('search'), JSON.stringify(afterReload));
  check('Restored session stays paused', afterReload.paused === true);
  check('Reload restores the offline library from the server', afterReload.downloads === 1 && afterReload.dlBadge === '1' && afterReload.sw === true, JSON.stringify({ downloads: afterReload.downloads, badge: afterReload.dlBadge, controlled: afterReload.sw }));

  // --------------------------------------------------------- mobile view ----
  await evalJS(`location.hash = '#/'`);
  await sleep(600);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(600);
  const mobile = await evalJS(`(() => ({ overflowX: document.documentElement.scrollWidth > window.innerWidth + 1, sidebarVisible: getComputedStyle(document.getElementById('sidebar')).display !== 'none', playerVisible: getComputedStyle(document.getElementById('player')).display !== 'none', cols: getComputedStyle(document.getElementById('app')).gridTemplateColumns }))()`);
  check('Mobile layout has no horizontal overflow', !mobile.overflowX && mobile.sidebarVisible && mobile.playerVisible, JSON.stringify(mobile));
  await shot('20-mobile-home');
  await evalJS(`location.hash = '#/search?q=lofi'`);
  await waitFor(`document.querySelectorAll('#view .track-row[data-idx]').length > 0`, 15000);
  await sleep(800);
  const mobileSearch = await evalJS(`(() => ({ overflowX: document.documentElement.scrollWidth > window.innerWidth + 1, rows: document.querySelectorAll('#view .track-row[data-idx]').length }))()`);
  check('Mobile search results fit the screen', !mobileSearch.overflowX && mobileSearch.rows > 0, JSON.stringify(mobileSearch));
  await shot('21-mobile-search');

  // Mobile now-playing view + settings modal must fit a phone screen too.
  await evalJS(`document.querySelector('#view .track-row[data-idx] .row-play').click()`);
  await waitFor(`window.__sonora.player.playing && window.__sonora.player.audio.currentTime > 0.2`, 20000);
  await evalJS(`document.getElementById('pExpand').click()`);
  await sleep(700);
  const mobileNp = await evalJS(`(() => { const np = document.getElementById('nowPlaying'); const r = np.querySelector('.np-body')?.getBoundingClientRect(); return { open: !np.hidden, overflowX: document.documentElement.scrollWidth > window.innerWidth + 1, bodyW: r ? Math.round(r.width) : 0, vw: window.innerWidth, panelH: Math.round(np.querySelector('.np-panel')?.getBoundingClientRect().height || 0) }; })()`);
  check('Mobile now-playing view fits the screen', mobileNp.open && !mobileNp.overflowX && mobileNp.bodyW > 0 && mobileNp.bodyW <= mobileNp.vw, JSON.stringify(mobileNp));
  await shot('22-mobile-now-playing');
  await evalJS(`document.getElementById('npClose').click()`);
  await sleep(350);
  await evalJS(`document.getElementById('openSettings').click()`);
  await sleep(500);
  const mobileSet = await evalJS(`(() => { const c = document.querySelector('.modal-card'); const r = c.getBoundingClientRect(); return { open: !document.getElementById('modal').hidden, overflowX: document.documentElement.scrollWidth > window.innerWidth + 1, inView: r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0, h: Math.round(r.height), vh: window.innerHeight }; })()`);
  check('Mobile settings modal fits the screen', mobileSet.open && !mobileSet.overflowX && mobileSet.inView, JSON.stringify(mobileSet));
  await shot('23-mobile-settings');
  await evalJS(`document.getElementById('modalClose').click()`);

  // ------------------------------------------------------- cleanup data ----
  const left = await (await fetch(new URL('/api/downloads', APP_URL))).json();
  for (const it of left.items || []) {
    await fetch(new URL('/api/downloads/' + it.dlId, APP_URL), { method: 'DELETE' });
  }
  const cleaned = await (await fetch(new URL('/api/downloads', APP_URL))).json();
  check('Smoke test cleans its downloads from the data dir', cleaned.count === 0, JSON.stringify({ before: left.count, after: cleaned.count }));

  // ------------------------------------------------------------- report ----
  console.log('\n--- console errors:', consoleErrors.length, JSON.stringify(consoleErrors.slice(0, 8)));
  console.log('--- page exceptions:', exceptions.length, JSON.stringify(exceptions.slice(0, 8)));
  check('No uncaught page exceptions', exceptions.length === 0);
  check('No console errors', consoleErrors.length === 0);

  console.log(`\nSUMMARY: ${results.length - failures}/${results.length} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error('SMOKE TEST ERROR:', err);
    process.exitCode = 2;
  })
  .finally(async () => {
    try {
      if (ws) ws.close();
    } catch {
      /* noop */
    }
    try {
      chrome.kill();
    } catch {
      /* noop */
    }
    await sleep(300);
    try {
      fs.rmSync(userDir, { recursive: true, force: true });
    } catch {
      /* noop */
    }
    process.exit(process.exitCode || 0);
  });
