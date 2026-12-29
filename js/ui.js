// ============================================================
//  VOTIFY: shared page helpers
//  Escaping, song thumbnails, toasts, icons and YouTube search
// ============================================================

// ── Escaping ──────────────────────────────────────────────────
// Safe for both element text and quoted attributes.
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// ── YouTube ids and thumbnails ────────────────────────────────
export function extractYoutubeId(value) {
  const raw = String(value || '').trim();
  const match = raw.match(/(?:v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
  if (match) return match[1];
  const candidate = raw.split(/[?&]/)[0].split('/').pop();
  return /^[A-Za-z0-9_-]{11}$/.test(candidate) ? candidate : '';
}

const youtubeThumb = (id) => (id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '');

export function thumbImg(song, className) {
  const id = extractYoutubeId(song.youtube_id);
  const url = /^https?:\/\//.test(song.thumbnail_url || '') ? song.thumbnail_url : youtubeThumb(id);
  return `<img class="${className}" src="${escapeHtml(url)}" data-yt="${id}" alt="" loading="lazy" />`;
}

// A thumbnail that fails to load is retried from YouTube once, then hidden.
// This is one listener instead of inline onerror code, so song data never
// ends up inside a script.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !('yt' in img.dataset)) return;
  const fallback = youtubeThumb(img.dataset.yt);
  if (fallback && !img.dataset.retried && img.src !== fallback) {
    img.dataset.retried = 'true';
    img.src = fallback;
  } else {
    img.style.visibility = 'hidden';
  }
}, true);

// ── Queue order ───────────────────────────────────────────────
export const netScore = (song) => (song.upvotes || 0) - (song.downvotes || 0);

// Highest net score first, then whichever was added first.
export function sortQueue(songs) {
  return [...songs].sort((a, b) =>
    netScore(b) - netScore(a) || new Date(a.created_at) - new Date(b.created_at));
}

// ── Motion ────────────────────────────────────────────────────
// Only position and opacity are animated, which phones and TVs can do smoothly.
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(0.2, 0.8, 0.3, 1)';

// Replaces a list's rows. Rows (matched by data-id) glide from their old place
// to the new one, and new rows fade in.
export function updateList(list, html) {
  const rows = () => [...list.children].filter((el) => el.dataset.id);
  const before = new Map(rows().map((el) => [el.dataset.id, el.getBoundingClientRect().top]));
  const scroll = list.scrollTop;
  list.innerHTML = html;
  list.scrollTop = scroll;
  if (calm.matches) return;
  for (const el of rows()) {
    const old = before.get(el.dataset.id);
    if (old === undefined) {
      el.animate([{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: EASE });
      continue;
    }
    const shift = old - el.getBoundingClientRect().top;
    if (Math.abs(shift) > 1) {
      el.animate([{ transform: `translateY(${shift}px)` }, { transform: 'none' }], { duration: 420, easing: EASE });
    }
  }
}

// Changes text with a short fade. Does nothing if the text is the same.
export function swapText(el, text) {
  if (el.dataset.text === text) return;
  el.dataset.text = text;
  el.textContent = text;
  if (!calm.matches) {
    el.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 380, easing: EASE });
  }
}

// ── Toast ─────────────────────────────────────────────────────
export function showToast(msg, type = 'info') {
  const container = document.getElementById('toast-container');
  while (container.children.length >= 2) container.firstElementChild.remove();
  const t = document.createElement('div');
  t.className = `toast toast-${type}`;
  t.setAttribute('role', 'status');
  t.textContent = msg;
  container.appendChild(t);
  setTimeout(() => { t.classList.add('toast-exit'); setTimeout(() => t.remove(), 300); }, 3500);
}

// ── Icons ─────────────────────────────────────────────────────
const icon = (body) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
export const ICONS = {
  up:    icon('<path d="M5 15l7-7 7 7"/>'),
  down:  icon('<path d="M5 9l7 7 7-7"/>'),
  plus:  icon('<path d="M12 5v14M5 12h14"/>'),
  check: icon('<path d="M5 12.5l4.5 4.5L19 7"/>'),
  close: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
  door:  icon('<path d="M13 4H6v16h7M10 12h10M16 8l4 4-4 4"/>'),
  block: icon('<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>'),
};

// ── Skeleton rows for search results ──────────────────────────
export const searchSkeleton = (rows) => Array(rows).fill(`
  <div class="result-skeleton">
    <div class="skeleton skeleton-thumb"></div>
    <div class="skeleton-info">
      <div class="skeleton skeleton-text"></div>
      <div class="skeleton skeleton-text short"></div>
    </div>
  </div>`).join('');

// ── YouTube search ────────────────────────────────────────────
// Public Piped servers first, then Invidious. These are volunteer-run and
// come and go, so each is tried in turn.
const PIPED_INSTANCES = [
  'https://api.piped.private.coffee',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.tokhmi.xyz',
  'https://pipedapi.syncpundit.io',
];
const INVIDIOUS_INSTANCES = [
  'https://inv.thepixora.com',
  'https://invidious.nerdvpn.de',
  'https://inv.nadeko.net',
  'https://invidious.jing.rocks',
];

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const fromPiped = (data) => (data?.items || [])
  .filter((v) => v.type === 'stream')
  .map((v) => ({
    youtube_id: extractYoutubeId(v.url) || extractYoutubeId(v.videoId),
    title: v.title,
    thumbnail_url: v.thumbnail,
    author: v.uploaderName || '',
  }));

const fromInvidious = (data) => (Array.isArray(data) ? data : [])
  .filter((v) => v.type === 'video')
  .map((v) => ({
    youtube_id: extractYoutubeId(v.videoId),
    title: v.title,
    thumbnail_url: v.videoThumbnails?.find((t) => t.quality === 'medium')?.url || v.videoThumbnails?.[0]?.url,
    author: v.author || '',
  }));

export async function searchYouTube(query, limit = 8) {
  const q = encodeURIComponent(query);
  const sources = [
    ...PIPED_INSTANCES.map((host) => [`${host}/search?q=${q}&filter=videos`, fromPiped]),
    ...INVIDIOUS_INSTANCES.map((host) => [`${host}/api/v1/search?q=${q}&type=video`, fromInvidious]),
  ];
  let answered = false;
  for (const [url, parse] of sources) {
    try {
      const data = await getJson(url);
      answered = true;
      const songs = parse(data).filter((s) => s.youtube_id).slice(0, limit);
      if (songs.length) return songs;
    } catch { /* try the next server */ }
  }
  if (!answered) throw new Error('All search servers failed');
  return [];
}
