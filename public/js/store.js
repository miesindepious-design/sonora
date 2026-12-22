// Local persistence + small formatting helpers.

const KEYS = {
  liked: 'sonora.liked.v1',
  recent: 'sonora.recent.v1',
  playlists: 'sonora.playlists.v1',
  prefs: 'sonora.prefs.v1',
  history: 'sonora.history.v1',
};

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const value = JSON.parse(raw);
    return value == null ? fallback : value;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or unavailable — the app still works for this session */
  }
}

export function validTrack(t) {
  return (
    !!t &&
    typeof t === 'object' &&
    typeof t.src === 'string' &&
    typeof t.id === 'string' &&
    typeof t.title === 'string'
  );
}

const storedPrefs = read(KEYS.prefs, {});
const storedPlaylists = read(KEYS.playlists, []);
const storedHistory = read(KEYS.history, []);

export const db = {
  liked: read(KEYS.liked, []).filter(validTrack),
  recent: read(KEYS.recent, []).filter(validTrack),
  playlists: (Array.isArray(storedPlaylists) ? storedPlaylists : [])
    .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
    .map((p) => ({ ...p, tracks: Array.isArray(p.tracks) ? p.tracks.filter(validTrack) : [] })),
  history: (Array.isArray(storedHistory) ? storedHistory : []).filter((h) => typeof h === 'string' && h.trim()).slice(0, 12),
  prefs: storedPrefs && typeof storedPrefs === 'object' ? storedPrefs : {},
};

export function persist(what) {
  if (what === 'liked') write(KEYS.liked, db.liked);
  else if (what === 'recent') write(KEYS.recent, db.recent);
  else if (what === 'playlists') write(KEYS.playlists, db.playlists);
  else if (what === 'prefs') write(KEYS.prefs, db.prefs);
  else if (what === 'history') write(KEYS.history, db.history);
}

export function trackKey(t) {
  return `${t.src}:${t.id}`;
}

export function sameTrack(a, b) {
  return !!a && !!b && a.src === b.src && a.id === b.id;
}

export function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function fmtLong(sec) {
  if (!isFinite(sec) || sec <= 0) return '0 min';
  const total = Math.round(sec / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return `${h} hr ${m} min`;
  return `${Math.max(1, m)} min`;
}

export function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function timeAgo(ts) {
  const seconds = Math.max(0, Math.round((Date.now() - Number(ts || 0)) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 86400 * 30) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(Number(ts)).toLocaleDateString();
}

export function hue(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}
