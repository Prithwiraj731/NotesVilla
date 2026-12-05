import API from '../services/api';
import { getCachedData, setCachedData } from './cacheUtils';

let activeCycle = null;
const dataListeners = new Set();
const statusListeners = new Set();

function isLocalEnvironment() {
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

function deriveSubjectsFromNotes(notesList) {
  if (!Array.isArray(notesList)) return [];
  const seen = new Set();
  notesList.forEach(n => {
    if (n?.subjectName && n.subjectName.trim()) {
      seen.add(n.subjectName.trim());
    }
  });
  return Array.from(seen).sort().map(name => ({ name }));
}

function mergeLocalFolders(apiFolders) {
  let localFolders = [];
  try {
    localFolders = JSON.parse(localStorage.getItem('custom_folders') || '[]');
  } catch (e) {}

  const map = new Map();
  [...(Array.isArray(apiFolders) ? apiFolders : []), ...localFolders].forEach(f => {
    if (f && f.name && f.subjectName) {
      map.set(`${f.subjectName.toLowerCase()}:::${f.name.toLowerCase()}`, f);
    }
  });
  return Array.from(map.values());
}

export function getLatestSnapshot() {
  const notes = getCachedData('notes_all') || [];
  const rawSubjects = getCachedData('subjects_list') || [];
  const folders = mergeLocalFolders(getCachedData('folders_all') || []);
  return {
    notes: Array.isArray(notes) ? notes : [],
    subjects: Array.isArray(rawSubjects) ? rawSubjects : [],
    folders
  };
}

function notifyData(payload) {
  dataListeners.forEach(fn => {
    try {
      fn(payload);
    } catch (e) {}
  });
}

function notifyStatus(status) {
  statusListeners.forEach(fn => {
    try {
      fn(status);
    } catch (e) {}
  });
}

export function subscribePreloader({ onData, onStatus }) {
  if (onData) dataListeners.add(onData);
  if (onStatus) statusListeners.add(onStatus);
  return () => {
    if (onData) dataListeners.delete(onData);
    if (onStatus) statusListeners.delete(onStatus);
  };
}

async function fetchEdgeBundle() {
  if (isLocalEnvironment()) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const res = await fetch('/api/edge-notes', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      return null;
    }
    const json = await res.json();
    const notes = Array.isArray(json?.notes) ? json.notes : [];
    if (notes.length === 0) return null;

    const subjects = (Array.isArray(json?.subjects) && json.subjects.length > 0)
      ? json.subjects
      : deriveSubjectsFromNotes(notes);
    const folders = mergeLocalFolders(json?.folders || []);

    setCachedData('notes_all', notes);
    if (subjects.length > 0) setCachedData('subjects_list', subjects);
    if (Array.isArray(json?.folders) && json.folders.length > 0) {
      setCachedData('folders_all', json.folders);
    }

    return { notes, subjects, folders, source: 'edge' };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLiveFromRenderWithRetries(maxAttempts = 6) {
  const retryDelays = [1500, 2500, 4000, 5000, 6000];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const [notesRes, foldersRes, subjectsRes] = await Promise.allSettled([
        API.get('/notes?limit=300', { timeout: 65000 }),
        API.get('/notes/folders', { timeout: 25000 }),
        API.get('/notes/subjects', { timeout: 25000 })
      ]);

      if (notesRes.status === 'fulfilled') {
        const rawData = notesRes.value?.data;
        const notes = Array.isArray(rawData) ? rawData : (rawData?.notes || []);
        const apiFolders = foldersRes.status === 'fulfilled'
          ? (foldersRes.value?.data?.folders || (Array.isArray(foldersRes.value?.data) ? foldersRes.value.data : []))
          : (getCachedData('folders_all') || []);
        const apiSubjects = subjectsRes.status === 'fulfilled' && Array.isArray(subjectsRes.value?.data) && subjectsRes.value.data.length > 0
          ? subjectsRes.value.data
          : deriveSubjectsFromNotes(notes);

        const folders = mergeLocalFolders(apiFolders);

        if (Array.isArray(notes) && notes.length > 0) {
          setCachedData('notes_all', notes);
        }
        if (Array.isArray(apiSubjects) && apiSubjects.length > 0) {
          setCachedData('subjects_list', apiSubjects);
        }
        if (Array.isArray(apiFolders) && apiFolders.length > 0) {
          setCachedData('folders_all', apiFolders);
        }

        return { notes, subjects: apiSubjects, folders, source: 'render' };
      }

      // Check if error is a non-retryable client error (e.g. 400/404 on /notes itself)
      const status = notesRes.reason?.response?.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw notesRes.reason;
      }
    } catch (fatalErr) {
      throw fatalErr;
    }

    if (attempt < maxAttempts - 1) {
      const waitMs = retryDelays[Math.min(attempt, retryDelays.length - 1)];
      await new Promise(r => setTimeout(r, waitMs));
    }
  }

  throw new Error('Could not reach notes server after retries.');
}

/**
 * Races Vercel Edge cache (~80ms) with live Render origin sync (cold-start tolerant).
 * Deduplicates concurrent calls across App, Home, Notes, and NoteDetails.
 */
export function preloadNotesBundle({ force = false } = {}) {
  if (activeCycle && !force) {
    return activeCycle;
  }

  let settledFast = false;
  const slowTimer = setTimeout(() => {
    if (!settledFast) {
      notifyStatus({ slowWakeup: true });
    }
  }, 3500);

  const cyclePromise = (async () => {
    notifyStatus({ loading: true, error: '', slowWakeup: false });

    const edgePromise = force
      ? Promise.resolve(null)
      : fetchEdgeBundle().then(edgeData => {
          if (edgeData) {
            settledFast = true;
            clearTimeout(slowTimer);
            notifyData(edgeData);
            notifyStatus({ loading: false, error: '', slowWakeup: false });
          }
          return edgeData;
        });

    const renderPromise = fetchLiveFromRenderWithRetries()
      .then(renderData => {
        settledFast = true;
        clearTimeout(slowTimer);
        notifyData(renderData);
        notifyStatus({ loading: false, error: '', slowWakeup: false });
        return renderData;
      })
      .catch(async err => {
        clearTimeout(slowTimer);
        const edgeFallback = await edgePromise;
        const snapshot = getLatestSnapshot();
        if (edgeFallback || snapshot.notes.length > 0) {
          notifyStatus({ loading: false, error: '', slowWakeup: false });
          return edgeFallback || { ...snapshot, source: 'cache' };
        }
        notifyStatus({
          loading: false,
          slowWakeup: false,
          error: 'Could not reach the academic server. Please check your internet connection and tap Retry.'
        });
        throw err;
      });

    try {
      const firstResult = await Promise.race([
        edgePromise.then(d => d || renderPromise),
        renderPromise
      ]);
      return firstResult;
    } finally {
      clearTimeout(slowTimer);
      // Wait for live Render sync to finish before releasing activeCycle so fresh updates land cleanly
      renderPromise.catch(() => {}).finally(() => {
        if (activeCycle === cyclePromise) {
          activeCycle = null;
        }
      });
    }
  })();

  activeCycle = cyclePromise;
  return cyclePromise;
}
