// Thin client for the Sonora backend. All search, audio and offline-library traffic
// goes through our own server.

let offlineFiles = new Map(); // track key -> stored file name

/** Register the offline library so streamUrl() can route downloaded tracks to disk. */
export function setDownloads(list) {
  offlineFiles = new Map((list || []).map((d) => [d.key, d.file]));
}

export function isOffline(track) {
  return offlineFiles.has(track.key || `${track.src}:${track.id}`);
}

export async function searchTracks(q, signal) {
  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, {
    signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    let message = `Search failed (${res.status})`;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch {
      /* keep default message */
    }
    throw new Error(message);
  }
  return res.json();
}

/** Downloaded tracks play from /api/offline (works without internet); everything else is proxied live. */
export function streamUrl(track) {
  const key = track.key || `${track.src}:${track.id}`;
  const file = offlineFiles.get(key);
  if (file) return `/api/offline/${encodeURIComponent(file)}`;
  return `/api/stream?src=${encodeURIComponent(track.src)}&id=${encodeURIComponent(track.id)}`;
}

/**
 * Phase-2 search for Internet Archive full-length CC tracks. The archive needs a
 * metadata round-trip per item, so this runs alongside searchTracks() and the
 * caller merges the tracks in when they arrive.
 */
export async function searchArchive(q, signal) {
  const res = await fetch(`/api/archive?q=${encodeURIComponent(q)}`, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Archive search failed (${res.status})`);
  return res.json();
}

/**
 * Ask the server for full-length versions of a track (Audius, Internet Archive,
 * Jamendo). Returns candidates ranked by match quality, each with a `match`
 * object: { kind: 'original' | 'remix' | 'cover' | 'live' | 'version', score }.
 */
export async function fetchFullVersion(track, signal) {
  const params = new URLSearchParams({
    title: track.title || '',
    artist: track.artist || '',
    duration: String(track.duration || 0),
  });
  const res = await fetch(`/api/full?${params.toString()}`, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Full-version lookup failed (${res.status})`);
  return res.json();
}

// --- Offline library -------------------------------------------------------

export async function fetchDownloads() {
  const res = await fetch('/api/downloads', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Could not load downloads');
  return res.json();
}

export async function downloadTrack(track) {
  const res = await fetch('/api/downloads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      src: track.src,
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      art: track.art,
      duration: track.duration,
      full: track.full,
      genre: track.genre,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Download failed (${res.status})`);
  return data.item;
}

export async function deleteDownload(dlId) {
  const res = await fetch(`/api/downloads/${encodeURIComponent(dlId)}`, { method: 'DELETE' });
  if (!res.ok) {
    let message = `Could not remove download (${res.status})`;
    try {
      const data = await res.json();
      if (data && data.error) message = data.error;
    } catch {
      /* keep default */
    }
    throw new Error(message);
  }
  return res.json();
}

export async function uploadLocalFile(file) {
  const res = await fetch('/api/local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return data.item;
}

// --- Lyrics ----------------------------------------------------------------

export async function fetchLyrics(track, signal) {
  const params = new URLSearchParams({
    title: track.title || '',
    artist: track.artist || '',
    duration: String(track.duration || 0),
  });
  const res = await fetch(`/api/lyrics?${params.toString()}`, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error('Lyrics unavailable');
  return res.json();
}
