// Playback engine: owns the single <audio> element, the queue, shuffle/repeat and persistence.
// The app listens to events via player.on(event, handler).

import { streamUrl } from './api.js';
import { db, persist, validTrack, sameTrack, clamp } from './store.js';

const audio = new Audio();
audio.preload = 'auto';

const listeners = new Map();

function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export const player = {
  audio,
  queue: [], // active play order (what next/prev walk through)
  baseQueue: [], // unshuffled order
  index: -1,
  playing: false,
  buffering: false,
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'one'
  volume: 0.85,
  muted: false,
  currentTime: 0,
  duration: 0,
  _counted: false,
  _wantPlay: false,
  _lastTimeSave: 0,
  _opToken: 0,
  _suppressAdvance: false,
  /** Mid-session stream swap: { key, prevTime } — the next load keeps the position. */
  _resumeFrom: null,
  /** Optional async (currentTrack, queue) => Track[] used to keep music going when the queue ends. */
  autoplayProvider: null,

  on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(handler);
  },

  emit(event, data) {
    const set = listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(data);
      } catch (err) {
        console.error(err);
      }
    }
  },

  current() {
    return this.index >= 0 && this.index < this.queue.length ? this.queue[this.index] : null;
  },

  // ---------------------------------------------------------------- init ----

  init() {
    const p = db.prefs || {};
    this.volume = clamp(typeof p.volume === 'number' ? p.volume : 0.85, 0, 1);
    this.muted = !!p.muted;
    this.shuffle = !!p.shuffle;
    this.repeat = ['off', 'all', 'one'].includes(p.repeat) ? p.repeat : 'off';
    audio.volume = this.volume;
    audio.muted = this.muted;

    audio.addEventListener('loadedmetadata', () => {
      if (isFinite(audio.duration)) this.duration = audio.duration;
      // A stream was swapped mid-playback (e.g. preview -> full-length): keep the position.
      const resume = this._resumeFrom;
      if (resume) {
        this._resumeFrom = null;
        const cur = this.current();
        if (cur && (cur.key || '') === resume.key && isFinite(audio.duration) && audio.duration > 0) {
          const want = Math.max(0, resume.prevTime);
          // Only resume if the new stream is clearly longer than what was already heard.
          if (want < audio.duration - 2) {
            try {
              audio.currentTime = want;
            } catch {
              /* noop */
            }
          }
        }
      }
      this.emit('time');
    });
    audio.addEventListener('durationchange', () => {
      if (isFinite(audio.duration) && audio.duration > 0) {
        this.duration = audio.duration;
        this.emit('time');
      }
    });
    audio.addEventListener('timeupdate', () => {
      this.currentTime = audio.currentTime;
      this.emit('time');
      if (this.playing && Date.now() - this._lastTimeSave > 4000) {
        this._lastTimeSave = Date.now();
        this.persistPrefs();
      }
    });
    audio.addEventListener('play', () => {
      this.playing = true;
      this.emit('state');
    });
    audio.addEventListener('pause', () => {
      this.playing = false;
      this.emit('state');
      this.persistPrefs();
    });
    audio.addEventListener('waiting', () => {
      if (!this.buffering) {
        this.buffering = true;
        this.emit('state');
      }
    });
    audio.addEventListener('playing', () => {
      this.buffering = false;
      this.playing = true;
      this.emit('state');
      if (!this._counted) {
        this._counted = true;
        this.emit('started', this.current());
      }
    });
    audio.addEventListener('canplay', () => {
      if (this.buffering) {
        this.buffering = false;
        this.emit('state');
      }
    });
    audio.addEventListener('ended', () => {
      this.emit('ended', this.current());
      if (this._suppressAdvance) {
        // Sleep timer asked us to stop at the end of this track.
        this._suppressAdvance = false;
        this._wantPlay = false;
        this.playing = false;
        this.buffering = false;
        this.emit('state');
        this.persistPrefs();
        return;
      }
      if (this.repeat === 'one') {
        try {
          audio.currentTime = 0;
        } catch {
          /* noop */
        }
        this.play();
      } else {
        this.next();
      }
    });
    audio.addEventListener('error', () => {
      if (!audio.getAttribute('src')) return; // src was cleared on purpose
      const wanted = this._wantPlay;
      this._wantPlay = false;
      this.buffering = false;
      this.playing = false;
      this.emit('state');
      if (wanted && this.current()) this.emit('error', this.current());
    });

    // Restore the last session (paused, at the saved position).
    const savedQueue = Array.isArray(p.queue) ? p.queue.filter(validTrack) : [];
    const savedBase = Array.isArray(p.baseQueue) ? p.baseQueue.filter(validTrack) : [];
    if (savedQueue.length) {
      this.queue = savedQueue;
      this.baseQueue = savedBase.length ? savedBase : savedQueue.slice();
      this.index = clamp(Number.isInteger(p.index) ? p.index : 0, 0, savedQueue.length - 1);
      const t = this.current();
      this.duration = t.duration || 0;
      const restoreTime = Number(p.time) || 0;
      if (restoreTime > 0) {
        audio.addEventListener(
          'loadedmetadata',
          () => {
            if (isFinite(audio.duration) && audio.duration > 0) {
              try {
                audio.currentTime = clamp(restoreTime, 0, Math.max(0, audio.duration - 1));
              } catch {
                /* noop */
              }
            }
          },
          { once: true }
        );
      }
      audio.src = streamUrl(t);
      audio.load();
      this.emit('track', t);
      this.emit('queue');
      this.emit('time');
    }
  },

  persistPrefs() {
    // Merge with existing prefs: app-level settings (autoplay, …) live in the
    // same object and must survive every playback-state save.
    db.prefs = {
      ...db.prefs,
      volume: this.volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      queue: this.queue.slice(0, 200),
      baseQueue: this.baseQueue.slice(0, 200),
      index: this.index,
      time: isFinite(audio.currentTime) ? audio.currentTime : 0,
    };
    persist('prefs');
  },

  // ------------------------------------------------------------ transport ----

  play() {
    const t = this.current();
    if (!t) return;
    if (!audio.getAttribute('src')) audio.src = streamUrl(t);
    this._wantPlay = true;
    const p = audio.play();
    if (p && typeof p.catch === 'function') {
      p.catch((err) => {
        if (err && err.name === 'AbortError') return; // interrupted by a newer load/pause
        if (err && err.name === 'NotSupportedError') return; // element 'error' event handles it
        const wanted = this._wantPlay;
        this._wantPlay = false;
        this.playing = false;
        this.buffering = false;
        this.emit('state');
        if (wanted) this.emit('error', t);
      });
    }
  },

  pause() {
    this._wantPlay = false;
    audio.pause();
  },

  toggle() {
    if (!this.current()) return;
    if (audio.paused) this.play();
    else this.pause();
  },

  loadTrack(index, autoplay = true) {
    if (index < 0 || index >= this.queue.length) return;
    this._opToken++;
    this._suppressAdvance = false;
    this.index = index;
    this._counted = false;
    const t = this.queue[index];
    const resume = this._resumeFrom;
    this._resumeFrom = null;
    this.currentTime = resume && (t.key || '') === resume.key ? resume.prevTime : 0;
    this.duration = t.duration || 0;
    this.buffering = autoplay;
    if (!autoplay) this.playing = false;
    audio.src = streamUrl(t);
    audio.load();
    this.emit('track', t);
    this.emit('queue');
    this.emit('state');
    this.emit('time');
    if (autoplay) this.play();
    this.persistPrefs();
  },

  /** Replace the queue with `tracks` and start at `start`. Respects the current shuffle state unless overridden. */
  playList(tracks, start = 0, opts = {}) {
    if (!Array.isArray(tracks) || !tracks.length) return;
    start = clamp(start, 0, tracks.length - 1);
    const useShuffle = typeof opts.shuffle === 'boolean' ? opts.shuffle : this.shuffle;
    this.baseQueue = tracks.slice();
    this.shuffle = useShuffle;
    if (useShuffle) {
      const first = this.baseQueue[start];
      const rest = this.baseQueue.filter((_, i) => i !== start);
      this.queue = [first, ...shuffled(rest)];
      this.index = 0;
    } else {
      this.queue = this.baseQueue.slice();
      this.index = start;
    }
    this.loadTrack(this.index, true);
    this.emit('mode');
  },

  next() {
    if (!this.queue.length) return;
    if (this.index < this.queue.length - 1) {
      this.loadTrack(this.index + 1, true);
      return;
    }
    if (this.repeat === 'all') {
      this.loadTrack(0, true);
      return;
    }
    this._autoContinue();
  },

  /** End of queue: ask the autoplay provider for similar tracks, or stop. */
  async _autoContinue() {
    const cur = this.current();
    const provider = this.autoplayProvider;
    if (cur && typeof provider === 'function') {
      const token = ++this._opToken;
      this.buffering = true;
      this.emit('state');
      let more = [];
      try {
        more = await provider(cur, this.queue.slice());
      } catch {
        more = [];
      }
      if (token !== this._opToken) return; // the user changed something while we were fetching
      if (Array.isArray(more) && more.length) {
        this.queue.push(...more);
        this.baseQueue.push(...more);
        this.loadTrack(this.index + 1, true);
        return;
      }
    }
    audio.pause();
    try {
      audio.currentTime = 0;
    } catch {
      /* noop */
    }
    this.playing = false;
    this.buffering = false;
    this.emit('state');
    this.persistPrefs();
  },

  prev() {
    if (!this.queue.length) return;
    if (audio.currentTime > 3) {
      try {
        audio.currentTime = 0;
      } catch {
        /* noop */
      }
      return;
    }
    if (this.index > 0) {
      this.loadTrack(this.index - 1, true);
      return;
    }
    if (this.repeat === 'all') {
      this.loadTrack(this.queue.length - 1, true);
      return;
    }
    try {
      audio.currentTime = 0;
    } catch {
      /* noop */
    }
  },

  seek(seconds) {
    if (!isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = clamp(seconds, 0, Math.max(0, audio.duration - 0.05));
  },

  // ---------------------------------------------------------------- modes ----

  setShuffle(on) {
    const cur = this.current();
    this.shuffle = !!on;
    if (this.shuffle) {
      // Keep the current track first, shuffle everything else — removing only the
      // current occurrence so intentional duplicates in the queue survive.
      const rest = this.baseQueue.slice();
      if (cur) {
        const i = rest.findIndex((t) => sameTrack(t, cur));
        if (i >= 0) rest.splice(i, 1);
      }
      this.queue = cur ? [cur, ...shuffled(rest)] : shuffled(rest);
      this.index = cur ? 0 : -1;
    } else {
      this.queue = this.baseQueue.slice();
      this.index = cur ? Math.max(0, this.queue.findIndex((t) => sameTrack(t, cur))) : -1;
    }
    this.emit('mode');
    this.emit('queue');
    this.persistPrefs();
  },

  cycleRepeat() {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    this.emit('mode');
    this.persistPrefs();
  },

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    this.muted = false;
    audio.volume = this.volume;
    audio.muted = false;
    this.emit('mode');
    this.persistPrefs();
  },

  toggleMute() {
    this.muted = !this.muted;
    audio.muted = this.muted;
    this.emit('mode');
    this.persistPrefs();
  },

  // ---------------------------------------------------------------- queue ----

  addToQueue(tracks, opts = {}) {
    const arr = (Array.isArray(tracks) ? tracks : [tracks]).filter(Boolean);
    if (!arr.length) return;
    const next = !!opts.next;

    if (!this.queue.length || this.index < 0) {
      this.baseQueue = arr.slice();
      this.queue = arr.slice();
      this.loadTrack(0, true);
      return;
    }

    if (next) {
      this.queue.splice(this.index + 1, 0, ...arr);
      const cur = this.current();
      const bi = this.baseQueue.findIndex((t) => sameTrack(t, cur));
      this.baseQueue.splice(bi >= 0 ? bi + 1 : this.baseQueue.length, 0, ...arr);
    } else {
      this.queue.push(...arr);
      this.baseQueue.push(...arr);
    }
    this.emit('queue');
    this.persistPrefs();
  },

  removeAt(i) {
    if (i < 0 || i >= this.queue.length) return;
    const wasCurrent = i === this.index;
    const [removed] = this.queue.splice(i, 1);
    const bi = this.baseQueue.findIndex((t) => sameTrack(t, removed));
    if (bi >= 0) this.baseQueue.splice(bi, 1);

    if (wasCurrent) {
      if (!this.queue.length) {
        this.stop();
        return;
      }
      const shouldPlay = !audio.paused || this.playing;
      this.loadTrack(Math.min(i, this.queue.length - 1), shouldPlay);
      return;
    }
    if (i < this.index) this.index--;
    this.emit('queue');
    this.persistPrefs();
  },

  jumpTo(i) {
    this.loadTrack(i, true);
  },

  /**
   * Swap the track in the current queue slot for a different stream without
   * disturbing playback state: the new track starts at the point the old one
   * had reached. Used when a preview is upgraded to its full-length version.
   */
  swapCurrent(full, opts = {}) {
    const idx = this.index;
    if (idx < 0 || idx >= this.queue.length) return false;
    const wasPlaying = opts.play !== false;
    const prevTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    this._resumeFrom = { key: full.key || '', prevTime };
    this.queue[idx] = full;
    this.baseQueue = this.baseQueue.map((x) => (sameTrack(x, full) ? full : x));
    this.loadTrack(idx, wasPlaying);
    return true;
  },

  stop() {
    this._wantPlay = false;
    this._opToken++;
    this._suppressAdvance = false;
    audio.pause();
    audio.removeAttribute('src');
    try {
      audio.load();
    } catch {
      /* noop */
    }
    this.queue = [];
    this.baseQueue = [];
    this.index = -1;
    this._counted = false;
    this._resumeFrom = null;
    this.playing = false;
    this.buffering = false;
    this.currentTime = 0;
    this.duration = 0;
    this.emit('track', null);
    this.emit('state');
    this.emit('queue');
    this.emit('time');
    this.persistPrefs();
  },

  clearQueue() {
    this.stop();
  },
};
