// Client-side in-memory & localStorage cache utility for instantaneous rendering (SWR pattern)

const memoryStore = new Map();
const DEFAULT_FRESH_TTL_MS = 5 * 60 * 1000; // 5 minutes fresh window
const DEFAULT_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days stale-while-revalidate window

function readRawItem(key) {
  const memItem = memoryStore.get(key);
  if (memItem) return memItem;

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const raw = localStorage.getItem(`nv_cache_${key}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.data !== undefined && parsed.timestamp) {
          memoryStore.set(key, parsed);
          return parsed;
        }
      }
    } catch (e) {
      // Storage access or parse error
    }
  }
  return null;
}

export function getCachedData(key, { allowStale = true, maxStaleMs = DEFAULT_STALE_TTL_MS } = {}) {
  const item = readRawItem(key);
  if (!item) return null;

  const age = Date.now() - item.timestamp;
  const freshTtl = item.ttl || DEFAULT_FRESH_TTL_MS;

  if (age < freshTtl) {
    return item.data;
  }

  if (allowStale && age < maxStaleMs) {
    return item.data;
  }

  return null;
}

export function isCacheFresh(key) {
  const item = readRawItem(key);
  if (!item) return false;
  return Date.now() - item.timestamp < (item.ttl || DEFAULT_FRESH_TTL_MS);
}

export function setCachedData(key, data, ttl = DEFAULT_FRESH_TTL_MS) {
  const item = { data, timestamp: Date.now(), ttl };
  memoryStore.set(key, item);

  // Save in localStorage for instant render on refresh
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      localStorage.setItem(`nv_cache_${key}`, JSON.stringify(item));
    } catch (e) {
      // Quota exceeded or private browsing
    }
  }
}

export function removeCachedData(key) {
  memoryStore.delete(key);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      localStorage.removeItem(`nv_cache_${key}`);
    } catch (e) {}
  }
}

export function clearAllNotesCache() {
  memoryStore.clear();
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const keysToRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('nv_cache_')) {
          keysToRemove.push(k);
        }
      }
      keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch (e) {}
  }
}
