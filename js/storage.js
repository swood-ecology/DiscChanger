// Small wrapper around localStorage. Every read and write is guarded, because
// storage can be full, disabled, or cleared by the browser at any time.

const PREFIX = "albumShuffle.";

export const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },

  set(key, value) {
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },

  remove(key) {
    try {
      localStorage.removeItem(PREFIX + key);
    } catch {
      /* nothing to do */
    }
  },

  // Removes everything Album Shuffle saved, except the keys listed in `keep`.
  clear({ keep = [] } = {}) {
    try {
      const keepKeys = new Set(keep.map((key) => PREFIX + key));
      Object.keys(localStorage)
        .filter((key) => key.startsWith(PREFIX) && !keepKeys.has(key))
        .forEach((key) => localStorage.removeItem(key));
    } catch {
      /* nothing to do */
    }
  },
};
