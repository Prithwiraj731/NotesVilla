const RENDER_API_BASE = 'https://notesvilla-sige.onrender.com/api';

async function fetchJsonWithTimeout(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!response.ok) {
      return { ok: false, status: response.status, data: null };
    }
    const data = await response.json();
    return { ok: true, status: response.status, data };
  } catch (err) {
    return { ok: false, status: 504, data: null, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Query notes, folders, and subjects from Render in parallel with an 8s budget
  const [notesRes, foldersRes, subjectsRes] = await Promise.all([
    fetchJsonWithTimeout(`${RENDER_API_BASE}/notes?limit=300`, 8000),
    fetchJsonWithTimeout(`${RENDER_API_BASE}/notes/folders`, 7000),
    fetchJsonWithTimeout(`${RENDER_API_BASE}/notes/subjects`, 7000)
  ]);

  const rawNotes = notesRes.ok
    ? (Array.isArray(notesRes.data) ? notesRes.data : (notesRes.data?.notes || []))
    : [];

  // Never cache empty or failed responses at the Edge CDN
  if (!notesRes.ok || !Array.isArray(rawNotes) || rawNotes.length === 0) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    return res.status(503).json({
      warmingUp: true,
      notes: [],
      folders: [],
      subjects: []
    });
  }

  const folders = foldersRes.ok
    ? (foldersRes.data?.folders || (Array.isArray(foldersRes.data) ? foldersRes.data : []))
    : [];

  let subjects = subjectsRes.ok && Array.isArray(subjectsRes.data) ? subjectsRes.data : [];
  if (subjects.length === 0) {
    const distinct = [...new Set(rawNotes.map(n => n.subjectName?.trim()).filter(Boolean))].sort();
    subjects = distinct.map(name => ({ name }));
  }

  // Edge CDN: fresh for 30s, serve stale instantaneously up to 24h while revalidating in background
  res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=86400');
  res.setHeader('Content-Type', 'application/json');

  return res.status(200).json({
    notes: rawNotes,
    folders,
    subjects,
    fetchedAt: new Date().toISOString()
  });
}
