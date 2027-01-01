'use strict';
/* muzzON — личный плеер. Каталог: публичный API iTunes/Apple Music (превью 30 сек, без ключа, CORS разрешён).
   Чарт: RSS «Top Songs» RU + lookup для получения previewUrl. */

const $ = (s) => document.querySelector(s);
const esc = (s = '') => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (s) => {
  s = Math.round(+s || 0);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- хранилище ---------- */
const KEY = 'muzzon-state-v1';
let state = { liked: [], playlists: [], history: [], queries: [], fullOnly: false };
try { state = { ...state, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch (e) { /* ignore */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ } };

const isLiked = (id) => state.liked.some((t) => t.id === id);
function toggleLike(track) {
  if (isLiked(track.id)) {
    state.liked = state.liked.filter((t) => t.id !== track.id);
    toast('Удалено из «Мне нравится»');
  } else {
    state.liked.unshift(track);
    toast('Добавлено в «Мне нравится» ♡');
  }
  save(); syncHearts(); renderLibrary();
  if (currentView === 'playlist') renderPlaylistDetail(currentDetail);
  if (currentView === 'home' && chartsReady) renderHome();
}
function pushHistory(track) {
  state.history = [track, ...state.history.filter((t) => t.id !== track.id)].slice(0, 30);
  save();
}

/* ---------- дистанционное обновление установленного приложения ----------
   При запуске проверяем последний релиз на GitHub (Releases API). Если версия
   новее — баннер «Обновить»: нативный плагин AppUpdater скачивает APK прямо
   в приложении (с прогрессом) и открывает системный установщик.
   В старых сборках без плагина кнопка просто ведёт на страницу релиза.
   Релиз: поднять APP_VERSION здесь и version в version.json, тег vX.Y.Z. */
const APP_VERSION = '1.4.0';
const RELEASES_API = 'https://api.github.com/repos/sergeyflxx78-hue/muzzON/releases/latest';
function semverGreater(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}
function isNativeApp() {
  try { return !!(window.Capacitor?.isNativePlatform?.()); } catch (e) { return false; }
}
/* Статус-бар: тёмно-фиолетовый фон, светлые иконки, WebView не залезает под него.
   Дополняется CSS padding-top: env(safe-area-inset-top) на .phone. */
async function applyStatusBar() {
  const SB = window.Capacitor?.Plugins?.StatusBar;
  if (!SB) return;
  try {
    await SB.setStyle({ style: 'LIGHT' });
    await SB.setBackgroundColor({ color: '#150826' });
    await SB.setOverlaysWebView({ overlay: false });
  } catch (e) { /* старый WebView — поможет CSS safe-area */ }
}
async function checkForRemoteUpdate() {
  if (!isNativeApp()) return; // в обычном браузере уже открыта актуальная веб-версия
  let rel;
  try {
    const r = await fetch(RELEASES_API, { headers: { 'Accept': 'application/vnd.github+json' } });
    if (!r.ok) return;
    rel = await r.json();
  } catch (e) { return; } // офлайн — просто работаем дальше
  const latest = String(rel.tag_name || '').replace(/^v/, '');
  if (!latest || !semverGreater(latest, APP_VERSION)) return;
  let dismissed = '';
  try { dismissed = localStorage.getItem('muzzon-dismissed-update') || ''; } catch (e) { /* ignore */ }
  if (dismissed === latest) return;
  const asset = (rel.assets || []).find((a) => a.name === 'app-debug.apk') || (rel.assets || [])[0];
  const bar = $('#update-bar');
  const btn = $('#update-btn');
  $('#update-text').textContent = `Доступна новая версия muzzON ${latest} (у тебя ${APP_VERSION})`;
  bar.hidden = false;
  btn.disabled = false;
  btn.textContent = 'Обновить';
  btn.onclick = async () => {
    const P = window.Capacitor?.Plugins?.AppUpdater;
    const url = asset?.browser_download_url;
    if (P && url) {
      btn.disabled = true;
      btn.textContent = 'Скачивание…';
      let handle = null;
      try {
        handle = await P.addListener('downloadProgress', (ev) => { btn.textContent = `Скачивание ${ev.percent}%`; });
        await P.updateFromUrl({ url });
        btn.textContent = 'Открываем установщик…';
      } catch (e) {
        toast('Не удалось скачать обновление: ' + (e?.message || e));
        btn.disabled = false;
        btn.textContent = 'Обновить';
      } finally {
        try { await handle?.remove(); } catch (e) { /* ignore */ }
      }
    } else {
      location.href = rel.html_url || 'https://github.com/sergeyflxx78-hue/muzzON/releases/latest';
    }
  };
  $('#update-dismiss').onclick = () => {
    bar.hidden = true;
    try { localStorage.setItem('muzzon-dismissed-update', latest); } catch (e) { /* ignore */ }
  };
}

/* ---------- локальные файлы с телефона (IndexedDB) ---------- */
let idbDb = null;
function idbOpen() {
  return new Promise((resolve, reject) => {
    if (idbDb) return resolve(idbDb);
    if (!('indexedDB' in window)) return reject(new Error('no indexedDB'));
    const req = indexedDB.open('muzzon-files', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('files');
    req.onsuccess = () => { idbDb = req.result; resolve(idbDb); };
    req.onerror = () => reject(req.error);
  });
}
async function idbPut(id, blob) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put(blob, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function idbGet(id) {
  try {
    const db = await idbOpen();
    return await new Promise((resolve, reject) => {
      const r = db.transaction('files').objectStore('files').get(id);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
  } catch (e) { return null; }
}
async function idbDel(id) {
  try {
    const db = await idbOpen();
    await new Promise((resolve) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch (e) { /* ignore */ }
}
const fileReferenced = (fid) =>
  state.liked.some((t) => t.fileId === fid) || state.playlists.some((p) => p.tracks.some((t) => t.fileId === fid));
async function cleanupFile(fid) {
  if (!fid || fileReferenced(fid)) return;
  await idbDel(fid);
  await idbDel(fid + ':cover');
  const u = coverUrlCache.get(fid + ':cover');
  if (u) { URL.revokeObjectURL(u); coverUrlCache.delete(fid + ':cover'); }
}
const localUrls = new Map();
const coverUrlCache = new Map(); // coverFileId -> blob: URL (обложки локальных файлов)
async function srcForTrack(track) {
  if (!track.fileId) return track.preview || null;
  if (localUrls.has(track.fileId)) return localUrls.get(track.fileId);
  const blob = await idbGet(track.fileId);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  localUrls.set(track.fileId, url);
  return url;
}
function probeDuration(file) {
  return new Promise((resolve, reject) => {
    const a = new Audio();
    const u = URL.createObjectURL(file);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { const d = a.duration; URL.revokeObjectURL(u); isFinite(d) ? resolve(Math.round(d)) : reject(new Error('no duration')); };
    a.onerror = () => { URL.revokeObjectURL(u); reject(new Error('bad audio')); };
    a.src = u;
  });
}

/* ---------- метаданные локальных файлов: обложка и теги из самого файла ----------
   Парсим ID3v2 (MP3), Vorbis-картинку (FLAC) и covr-атом (M4A/MP4) — только
   первые/последние мегабайты файла, сам трек целиком в память не грузим. */
const _u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const _synchsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
function _decodeText(bytes, enc) {
  try {
    if (enc === 3) return new TextDecoder('utf-8').decode(bytes);
    if (enc === 0) return new TextDecoder('iso-8859-1').decode(bytes);
    if (enc === 1 || enc === 2) return new TextDecoder('utf-16le').decode(bytes).replace(/^\uFEFF/, '');
  } catch (e) { /* ignore */ }
  return '';
}
function _cstr(bytes, start, end, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = start; i + 1 < end; i += 2) if (!bytes[i] && !bytes[i + 1]) return { text: _decodeText(bytes.slice(start, i), enc), next: i + 2 };
    return { text: _decodeText(bytes.slice(start, end), enc), next: end };
  }
  for (let i = start; i < end; i++) if (!bytes[i]) return { text: _decodeText(bytes.slice(start, i), enc), next: i + 1 };
  return { text: _decodeText(bytes.slice(start, end), enc), next: end };
}
async function _parseID3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return null;
  const major = head[3];
  const tagSize = _synchsafe(head, 6);
  const limit = Math.min(file.size, 10 + tagSize, 10 + 8 * 1024 * 1024);
  const buf = new Uint8Array(await file.slice(0, limit).arrayBuffer());
  const tags = {};
  let cover = null;
  const frame = (id, s, e) => {
    if (id === 'APIC' || id === 'PIC') {
      const enc = buf[s];
      let p = s + 1;
      let mime = 'image/jpeg';
      if (id === 'APIC') {
        const m = _cstr(buf, p, e, 0); mime = m.text || mime; p = m.next;
      } else {
        const fmt = String.fromCharCode(buf[p] || 0, buf[p + 1] || 0, buf[p + 2] || 0).toUpperCase();
        mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg'; p += 3;
      }
      p += 1; // тип картинки
      p = _cstr(buf, p, e, enc).next; // описание
      if (p < e) cover = new Blob([buf.slice(p, e)], { type: mime });
    } else if (id === 'TIT2' || id === 'TT2') {
      tags.title = _decodeText(buf.slice(s + 1, e), buf[s]).replace(/\0.*$/s, '').trim();
    } else if (id === 'TPE1' || id === 'TP1') {
      tags.artist = _decodeText(buf.slice(s + 1, e), buf[s]).replace(/\0.*$/s, '').trim();
    } else if (id === 'TALB' || id === 'TAL') {
      tags.album = _decodeText(buf.slice(s + 1, e), buf[s]).replace(/\0.*$/s, '').trim();
    }
  };
  let off = 10;
  if (major === 2) {
    while (off + 6 <= buf.length) {
      const id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2]);
      const sz = (buf[off + 3] << 16) | (buf[off + 4] << 8) | buf[off + 5];
      if (!sz) break;
      frame(id, off + 6, Math.min(buf.length, off + 6 + sz));
      off += 6 + sz;
    }
  } else {
    while (off + 10 <= buf.length) {
      const id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
      if (!id.trim()) break;
      const sz = major === 4 ? _synchsafe(buf, off + 4) : _u32be(buf, off + 4);
      if (!sz) break;
      frame(id, off + 10, Math.min(buf.length, off + 10 + sz));
      off += 10 + sz;
    }
  }
  return { tags, cover };
}
async function _parseFLAC(file) {
  const buf = new Uint8Array(await file.slice(0, Math.min(file.size, 4 * 1024 * 1024)).arrayBuffer());
  if (buf.length < 8 || buf[0] !== 0x66 || buf[1] !== 0x4c || buf[2] !== 0x61 || buf[3] !== 0x43) return null;
  const tags = {};
  let cover = null;
  let off = 4;
  while (off + 4 <= buf.length) {
    const last = buf[off] & 0x80;
    const type = buf[off] & 0x7f;
    const len = (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
    const s = off + 4, e = Math.min(buf.length, s + len);
    if (type === 4) { // Vorbis-комментарий
      let p = s;
      const rd32 = () => { const v = (buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16) | (buf[p + 3] << 24)) >>> 0; p += 4; return v; };
      if (p + 4 <= e) {
        p += rd32();
        const count = p + 4 <= e ? rd32() : 0;
        const dec = new TextDecoder('utf-8');
        for (let i = 0; i < count && p + 4 <= e; i++) {
          const clen = rd32();
          const text = dec.decode(buf.slice(p, Math.min(e, p + clen)));
          p += clen;
          const eq = text.indexOf('=');
          if (eq > 0) {
            const key = text.slice(0, eq).toUpperCase(), val = text.slice(eq + 1).trim();
            if (key === 'TITLE') tags.title = val;
            else if (key === 'ARTIST') tags.artist = val;
            else if (key === 'ALBUM') tags.album = val;
          }
        }
      }
    } else if (type === 6) { // METADATA_BLOCK_PICTURE
      let p = s;
      const rd = () => { const v = _u32be(buf, p); p += 4; return v; };
      if (p + 4 <= e) {
        p += 4; // тип картинки
        const mimeLen = rd();
        const mime = new TextDecoder('iso-8859-1').decode(buf.slice(p, p + mimeLen)); p += mimeLen;
        const descLen = rd(); p += descLen + 16; // описание + width/height/depth/colors
        const dataLen = rd();
        if (dataLen > 0 && p + dataLen <= e) cover = new Blob([buf.slice(p, p + dataLen)], { type: mime || 'image/jpeg' });
      }
    }
    off = s + len;
    if (last) break;
  }
  return { tags, cover };
}
async function _parseMP4(file) {
  const scan = (buf) => {
    for (let i = 0; i + 24 <= buf.length; i++) {
      if (buf[i] === 0x63 && buf[i + 1] === 0x6f && buf[i + 2] === 0x76 && buf[i + 3] === 0x72) { // 'covr'
        const dataAt = i + 4;
        if (String.fromCharCode(buf[dataAt + 4], buf[dataAt + 5], buf[dataAt + 6], buf[dataAt + 7]) !== 'data') continue;
        const size = _u32be(buf, dataAt);
        const imgLen = size - 16;
        const kind = buf[dataAt + 11];
        const imgStart = dataAt + 16;
        if (imgLen > 0 && imgStart + imgLen <= buf.length) {
          return new Blob([buf.slice(imgStart, imgStart + imgLen)], { type: kind === 14 ? 'image/png' : 'image/jpeg' });
        }
      }
    }
    return null;
  };
  const headLen = Math.min(file.size, 4 * 1024 * 1024);
  let cover = scan(new Uint8Array(await file.slice(0, headLen).arrayBuffer()));
  if (!cover && file.size > headLen) {
    cover = scan(new Uint8Array(await file.slice(file.size - headLen).arrayBuffer()));
  }
  return cover ? { tags: {}, cover } : null;
}
async function extractAudioMeta(file) {
  const out = { tags: {}, cover: null };
  for (const parse of [_parseID3, _parseFLAC, _parseMP4]) {
    try {
      const r = await parse(file);
      if (r) {
        Object.assign(out.tags, Object.fromEntries(Object.entries(r.tags || {}).filter(([, v]) => v)));
        if (!out.cover && r.cover) out.cover = r.cover;
        if (out.cover && out.tags.title) break;
      }
    } catch (e) { /* формат не подошёл — пробуем следующий */ }
  }
  return out;
}
async function preloadCovers() {
  const ids = new Set();
  const collect = (t) => { if (t.coverFileId) ids.add(t.coverFileId); };
  state.liked.forEach(collect);
  state.playlists.forEach((p) => p.tracks.forEach(collect));
  let loaded = 0;
  for (const id of ids) {
    if (coverUrlCache.has(id)) continue;
    const blob = await idbGet(id);
    if (blob) { coverUrlCache.set(id, URL.createObjectURL(blob)); loaded++; }
  }
  if (loaded) {
    renderLibrary();
    if (currentView === 'playlist') renderPlaylistDetail(currentDetail);
    if (currentView === 'home' && chartsReady) renderHome();
    if (currentView === 'search') renderSearchHome();
    if (currentTrack) updatePlayerUI();
  }
}

/* ---------- обложки-заглушки для треков без картинки ---------- */
const coverCache = new Map();
function coverOf(t) {
  if (t.coverFileId && coverUrlCache.has(t.coverFileId)) return coverUrlCache.get(t.coverFileId);
  if (t.cover && !t.cover.startsWith('blob:')) return t.cover;
  if (coverCache.has(t.id)) return coverCache.get(t.id);
  let h = 0; for (const c of t.id + t.title) h = (h * 31 + c.charCodeAt(0)) % 360;
  const init = (t.title || '?').trim().slice(0, 2).toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="hsl(${h},55%,42%)"/><text x="50%" y="58%" font-family="sans-serif" font-size="110" font-weight="700" fill="rgba(255,255,255,.9)" text-anchor="middle">${esc(init)}</text></svg>`;
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  coverCache.set(t.id, url);
  return url;
}

/* ---------- каталог (iTunes Search/Lookup API, previews 30s) ---------- */
function normItunes(t) {
  return {
    id: 'it' + t.trackId,
    title: t.trackName || '',
    artist: t.artistName || 'Неизвестный артист',
    album: t.collectionName || '',
    cover: (t.artworkUrl100 || '').replace('100x100bb.jpg', '600x600bb.jpg'),
    preview: t.previewUrl,
    duration: t.trackTimeMillis ? Math.round(t.trackTimeMillis / 1000) : 0,
    q: 'AAC 256k',
  };
}
const isPlayableItunes = (t) => t.wrapperType === 'track' && t.kind === 'song' && t.previewUrl;
async function fetchJSON(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}
async function searchCatalog(q, limit = 40) {
  const j = await fetchJSON(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=music&entity=song&country=RU&limit=${limit}`);
  return (j.results || []).filter(isPlayableItunes).map(normItunes);
}
async function lookupTracks(ids) {
  const j = await fetchJSON(`https://itunes.apple.com/lookup?id=${ids.join(',')}&entity=song&country=RU`);
  return (j.results || []).filter(isPlayableItunes);
}
/* Топ-50 российского iTunes: порядок из RSS, превью — одним lookup-запросом. */
async function loadChart() {
  const j = await fetchJSON('https://itunes.apple.com/ru/rss/topsongs/limit=50/json');
  const entries = j.feed?.entry || [];
  const ids = entries.map((e) => e.id?.attributes?.['im:id']).filter(Boolean);
  if (!ids.length) throw new Error('empty chart');
  const res = await lookupTracks(ids);
  const byId = new Map(res.map((t) => [String(t.trackId), normItunes(t)]));
  const ordered = ids.map((id) => byId.get(String(id))).filter(Boolean);
  if (!ordered.length) throw new Error('no playable chart tracks');
  return ordered;
}
/* ---------- Audius: полные треки независимых артистов (стрим без обрезки) ---------- */
const AUDIUS_APP = 'muzzON';
function normAudius(t) {
  return {
    id: 'au' + t.id,
    title: t.title || 'Без названия',
    artist: t.user?.name || 'Audius',
    album: t.genre || 'Audius',
    cover: t.artwork?.['480x480'] || t.artwork?.['150x150'] || t.user?.profile_picture?.['480x480'] || '',
    preview: `https://api.audius.co/v1/tracks/${t.id}/stream?app_name=${AUDIUS_APP}`,
    duration: Math.round(t.duration || 0),
    full: true,
    q: 'MP3 320k',
  };
}
async function audiusTrending(limit = 24) {
  const j = await fetchJSON(`https://api.audius.co/v1/tracks/trending?app_name=${AUDIUS_APP}&limit=${limit}`);
  return (j.data || []).map(normAudius);
}
async function audiusSearch(q, limit = 20) {
  const j = await fetchJSON(`https://api.audius.co/v1/tracks/search?query=${encodeURIComponent(q)}&app_name=${AUDIUS_APP}&limit=${limit}`);
  return (j.data || []).map(normAudius);
}

/* ---------- Internet Archive: полные MP3 из CC/PD-коллекций, без ключа ---------- */
const iaText = (x) => Array.isArray(x) ? x.join(', ') : String(x || '');
async function iaSearch(q, limit = 8) {
  const query = encodeURIComponent(`mediatype:audio AND (${q})`);
  const j = await fetchJSON(`https://archive.org/advancedsearch.php?q=${query}&fl[]=identifier&fl[]=title&fl[]=creator&sort[]=downloads desc&rows=${limit}&output=json`);
  const docs = j.response?.docs || [];
  const settled = await Promise.allSettled(docs.map(async (d) => {
    const meta = await fetchJSON(`https://archive.org/metadata/${encodeURIComponent(d.identifier)}`);
    // выбираем лучшее качество: FLAC (lossless) > 320Kbps > VBR/прочий MP3 > OGG
    const rank = (f) => {
      const fmt = String(f.format || '');
      const name = (f.name || '').toLowerCase();
      if (/flac/i.test(fmt) || name.endsWith('.flac')) return 100;
      if (/320/.test(fmt)) return 90;
      if (/256/.test(fmt)) return 80;
      if (/vbr/i.test(fmt)) return 60;
      if (name.endsWith('.mp3')) return 50;
      if (name.endsWith('.ogg')) return 40;
      return 0;
    };
    const files = (meta.files || [])
      .filter((f) => /\.(mp3|flac|ogg)$/i.test(f.name || ''))
      .sort((a, b) => (rank(b) - rank(a)) || (parseInt(b.size || '0', 10) - parseInt(a.size || '0', 10)));
    const file = files[0];
    if (!file) throw new Error('no audio file in item');
    const path = file.name.split('/').map(encodeURIComponent).join('/');
    const fmt = String(file.format || '');
    const q = /flac/i.test(fmt) || /\.flac$/i.test(file.name) ? 'FLAC'
      : /320/.test(fmt) ? 'MP3 320k'
      : /256/.test(fmt) ? 'MP3 256k'
      : /vbr/i.test(fmt) ? 'MP3 VBR'
      : (file.name.match(/\.(\w+)$/)?.[1] || 'MP3').toUpperCase();
    return {
      id: 'ia' + d.identifier,
      title: iaText(d.title) || file.name.replace(/\.[^.]+$/, ''),
      artist: iaText(d.creator) || 'Internet Archive',
      album: 'Internet Archive · CC/PD',
      cover: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
      preview: `https://archive.org/download/${encodeURIComponent(d.identifier)}/${path}`,
      duration: 0,
      full: true,
      q,
    };
  }));
  return settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
}

function fallbackTracks() {
  return Array.from({ length: 12 }, (_, i) => ({
    id: 'demo' + (i + 1),
    title: `SoundHelix Song ${i + 1}`,
    artist: 'SoundHelix (демо)',
    album: 'Examples',
    cover: '',
    preview: `https://www.soundhelix.com/examplesmp3/SoundHelix-Song-${i + 1}.mp3`,
    duration: 0,
  }));
}

/* ---------- состояние плеера ---------- */
const audio = new Audio();
audio.preload = 'metadata';
let queueTracks = [], queueIndex = -1, queueName = 'Рекомендации';
let shuffle = false, repeatMode = 0; // 0 выкл, 1 все, 2 один
let currentTrack = null, chartsReady = false;
let chartTracks = [], recoTracks = [], allPool = [], audiusTracks = [];
let currentView = 'home', currentDetail = null; // 'liked' | playlistId

const queues = new Map();
function registerQueue(tracks) {
  const id = uid(); queues.set(id, tracks); return id;
}
const queueFrom = (el) => queues.get(el.dataset.queue) || [];

/* ---------- тост ---------- */
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

/* ---------- шаблоны треков ---------- */
function eqHtml() { return '<span class="eq"><i></i><i></i><i></i></span>'; }
function trackRow(t, qid, i, from = '') {
  const playing = currentTrack?.id === t.id;
  return `<div class="row ${playing ? 'playing' : ''}" role="button" tabindex="0" data-play data-queue="${qid}" data-index="${i}">
    <img src="${esc(coverOf(t))}" alt="" loading="lazy">
    <div class="meta"><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></div>
    ${playing && !audio.paused ? eqHtml() : ''}
    ${t.full ? '<span class="full-badge">FULL</span>' : ''}
    ${t.q ? `<span class="q-badge">${esc(t.q)}</span>` : ''}
    ${t.duration ? `<span class="dur">${fmt(t.duration)}</span>` : ''}
    <button class="more" data-options data-track='${esc(JSON.stringify(t))}' data-from="${esc(from)}" aria-label="Действия с треком">•••</button>
  </div>`;
}
function trackCard(t, qid, i) {
  return `<button class="card" data-play data-queue="${qid}" data-index="${i}">
    <img src="${esc(coverOf(t))}" alt="" loading="lazy">
    <strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small>
  </button>`;
}

/* ---------- рекомендации ---------- */
function topArtists(tracks, n = 3) {
  const counts = {};
  tracks.forEach((t) => { counts[t.artist] = (counts[t.artist] || 0) + 1; });
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n).map(([a]) => a);
}
function buildRecommendations() {
  const likedArtists = topArtists(state.liked, 5);
  const histArtists = topArtists(state.history, 5);
  const scored = allPool.map((t, idx) => {
    let score = Math.max(0, 60 - idx); // популярность чарта
    if (likedArtists.includes(t.artist)) score += 40 * (likedArtists.indexOf(t.artist) === 0 ? 2 : 1);
    if (histArtists.includes(t.artist)) score += 15;
    if (isLiked(t.id)) score -= 25; // уже в любимых — ниже в выдаче
    return { t, score };
  });
  recoTracks = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score).map((s) => s.t);
  if (!recoTracks.length) recoTracks = chartTracks.slice();
}

/* ---------- главная ---------- */
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Доброй ночи' : h < 12 ? 'Доброе утро' : h < 18 ? 'Добрый день' : 'Добрый вечер';
}
function renderHome() {
  const likedArtists = topArtists(state.liked, 3);
  const hero = recoTracks[0] || chartTracks[0];
  const gid = registerQueue(recoTracks.length ? recoTracks : chartTracks);
  const cid = registerQueue(chartTracks);
  const sub = likedArtists.length
    ? `Собрали по твоим лайкам: ${likedArtists.join(', ')} — и добавили популярное.`
    : 'Рекомендации по популярным трекам. Ставь лайки — подборка станет персональной.';

  let html = `<h2 class="greet">${greeting()}</h2><p class="sub">${esc(sub)}</p>
  <button class="stream-cta" id="btn-stream">
    <span class="stream-ico">▶</span>
    <span class="stream-txt"><strong>Мой стрим</strong><small>бесконечный поток по рекомендациям и твоим лайкам</small></span>
    <span class="stream-arrow">›</span>
  </button>`;
  if (hero) {
    html += `<div class="hero" data-play data-queue="${gid}" data-index="0" role="button" tabindex="0">
      <img src="${esc(coverOf(hero))}" alt="">
      <div><small>Подборка для тебя</small><h2>${esc(hero.title)}</h2><p>${esc(hero.artist)}${hero.album ? ' · ' + esc(hero.album) : ''}</p>
      <button class="play-chip" data-play data-queue="${gid}" data-index="0">▶ Слушать</button></div>
    </div>`;
  }
  if (recoTracks.length) {
    html += `<section class="section"><div class="section-head"><h2>Тебе понравится</h2><small>по лайкам и истории</small></div>
      <div class="hscroll">${recoTracks.slice(0, 14).map((t, i) => trackCard(t, gid, i)).join('')}</div></section>`;
  }
  if (state.history.length) {
    const hid = registerQueue(state.history);
    html += `<section class="section"><div class="section-head"><h2>Недавно слушали</h2></div>
      <div class="rows">${state.history.slice(0, 6).map((t, i) => trackRow(t, hid, i)).join('')}</div></section>`;
  }
  if (audiusTracks.length) {
    const aid = registerQueue(audiusTracks);
    html += `<section class="section"><div class="section-head"><h2>Полные треки</h2><small>Audius · целиком, без превью</small></div>
      <div class="hscroll">${audiusTracks.slice(0, 16).map((t, i) => trackCard(t, aid, i)).join('')}</div></section>`;
  }
  if (chartTracks.length) {
    html += `<section class="section"><div class="section-head"><h2>Популярное сейчас</h2><small>iTunes · топ-50 RU, превью 30 сек</small></div>
      <div class="hscroll">${chartTracks.slice(0, 16).map((t, i) => trackCard(t, cid, i)).join('')}</div></section>`;
  }
  $('#home-content').innerHTML = html;
  $('#home-status')?.remove();
  const streamBtn = $('#btn-stream');
  if (streamBtn) streamBtn.onclick = startStream;
}

async function loadCatalog() {
  const status = $('#home-status');
  try {
    const [chartRes, audiusRes] = await Promise.allSettled([loadChart(), audiusTrending(24)]);
    if (audiusRes.status === 'fulfilled') audiusTracks = audiusRes.value;
    if (chartRes.status === 'rejected') throw chartRes.reason;
    chartTracks = chartRes.value;
    allPool = chartTracks.slice();
    // персонализация: добираем треки любимых артистов
    const fav = topArtists(state.liked.length ? state.liked : state.history, 2);
    const extra = await Promise.allSettled(fav.map((a) => searchCatalog(a, 15)));
    const seen = new Set(allPool.map((t) => t.id));
    extra.forEach((r) => {
      if (r.status === 'fulfilled') r.value.forEach((t) => { if (!seen.has(t.id)) { seen.add(t.id); allPool.push(t); } });
    });
    buildRecommendations();
    chartsReady = true;
    renderHome();
  } catch (e) {
    chartTracks = fallbackTracks();
    allPool = chartTracks.slice();
    buildRecommendations();
    chartsReady = true;
    renderHome();
    if (status) status.textContent = '';
    toast('Каталог iTunes недоступен — включили демо-треки SoundHelix');
  }
}

/* ---------- поиск ---------- */
const GENRES = [
  ['Поп', 'популярная поп музыка', 'linear-gradient(135deg,#ff5a8c,#ff9e57)'],
  ['Рок', 'rock classics best', 'linear-gradient(135deg,#e33,#8b5cff)'],
  ['Хип-хоп', 'hip hop hits', 'linear-gradient(135deg,#f59e0b,#ef4444)'],
  ['Электроника', 'electronic dance music', 'linear-gradient(135deg,#38bdf8,#6366f1)'],
  ['Инди', 'indie music', 'linear-gradient(135deg,#34d399,#0ea5e9)'],
  ['Джаз', 'jazz music', 'linear-gradient(135deg,#a78bfa,#ec4899)'],
  ['Лоу-фай', 'lofi beats', 'linear-gradient(135deg,#fbbf24,#f472b6)'],
  ['Русский рэп', 'русский рэп', 'linear-gradient(135deg,#c8f169,#16a34a)'],
];
function renderSearchHome() {
  const chipOn = 'style="background:var(--accent);color:var(--accent-ink);font-weight:800;border-color:transparent"';
  let html = `<p style="color:var(--muted);font-size:13px;margin-bottom:12px;line-height:1.5">Полные треки — блоки <b style="color:var(--text)">Audius</b> и <b style="color:var(--text)">Internet Archive</b> (бейдж FULL). Блок iTunes ниже — превью по 30 сек.</p>
  <div class="chips">
    <button class="chip" data-full-toggle="all" ${!state.fullOnly ? chipOn : ''}>Все источники</button>
    <button class="chip" data-full-toggle="full" ${state.fullOnly ? chipOn : ''}>Только полные</button>
  </div>`;
  if (state.queries.length) {
    html += `<div class="section-head"><h2>Недавние запросы</h2></div><div class="chips">` +
      state.queries.map((q) => `<button class="chip" data-genre="${esc(q)}">${esc(q)}</button>`).join('') + `</div>`;
  }
  html += `<div class="section-head"><h2>Жанры</h2></div><div class="genre-grid">` +
    GENRES.map(([label, q, bg]) => `<button class="genre" style="background:${bg}" data-genre="${esc(q)}">${esc(label)}</button>`).join('') +
    `</div>`;
  if (state.liked.length) {
    const hid = registerQueue(state.liked);
    html += `<section class="section"><div class="section-head"><h2>Мне нравится</h2></div><div class="rows">` +
      state.liked.slice(0, 5).map((t, i) => trackRow(t, hid, i)).join('') + `</div></section>`;
  }
  $('#search-content').innerHTML = html;
}
let searchTimer = null;
async function runSearch(q) {
  const box = $('#search-content');
  q = q.trim();
  if (!q) { renderSearchHome(); return; }
  box.innerHTML = '<div class="spinner"></div>';
  try {
    const [auRes, iaRes, itRes] = await Promise.allSettled([audiusSearch(q, 20), iaSearch(q, 8), searchCatalog(q)]);
    if ($('#search-input').value.trim() !== q) return; // запрос устарел
    if (auRes.status === 'rejected' && iaRes.status === 'rejected' && itRes.status === 'rejected') throw new Error('all catalogs failed');
    const auTracks = auRes.status === 'fulfilled' ? auRes.value : [];
    const iaTracks = iaRes.status === 'fulfilled' ? iaRes.value : [];
    const tracks = (!state.fullOnly && itRes.status === 'fulfilled') ? itRes.value : [];
    if (!auTracks.length && !iaTracks.length && !tracks.length) {
      box.innerHTML = `<div class="empty"><span class="big">⌕</span>Ничего не нашлось по «${esc(q)}».<br>Попробуй другое название или артиста.</div>`;
      return;
    }
    state.queries = [q, ...state.queries.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
    save();
    let html = '';
    if (auTracks.length) {
      const aid = registerQueue(auTracks);
      html += `<div class="section-head"><h2>Полные треки</h2><small>Audius · целиком</small></div>
        <div class="rows">${auTracks.map((t, i) => trackRow(t, aid, i)).join('')}</div>`;
    }
    if (iaTracks.length) {
      const iid = registerQueue(iaTracks);
      html += `<section class="section"><div class="section-head"><h2>Internet Archive</h2><small>полные MP3 · CC/общественное достояние</small></div>
        <div class="rows">${iaTracks.map((t, i) => trackRow(t, iid, i)).join('')}</div></section>`;
    }
    if (tracks.length) {
      const id = registerQueue(tracks);
      html += `<section class="section"><div class="section-head"><h2>Каталог</h2><small>${tracks.length} · iTunes, превью 30 сек</small></div>
        <div class="rows">${tracks.map((t, i) => trackRow(t, id, i)).join('')}</div></section>`;
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = `<div class="empty"><span class="big">⚠︎</span>Не удалось выполнить поиск.<br>Проверь интернет и попробуй ещё раз.</div>`;
  }
}

/* ---------- библиотека и плейлисты ---------- */
const myMusic = () => state.playlists.find((p) => p.auto === 'mine');
function ensureMyMusic() {
  let p = myMusic();
  if (!p) { p = { id: uid(), name: 'Моя музыка', tracks: [], auto: 'mine' }; state.playlists.unshift(p); }
  return p;
}
function collageHtml(tracks) {
  const withCover = tracks.filter((t) => t.cover).slice(0, 4);
  if (!withCover.length) return `<div class="lib-cover">♪</div>`;
  const cells = Array.from({ length: 4 }, (_, i) => withCover[i % withCover.length]);
  return `<div class="collage">${cells.map((t) => `<img src="${esc(coverOf(t))}" alt="" loading="lazy">`).join('')}</div>`;
}
function renderLibrary() {
  const pl = state.playlists;
  let html = `
    <button class="lib-row" data-open-playlist="liked">
      <div class="lib-cover liked">♡</div>
      <div><strong>Мне нравится</strong><small>${state.liked.length ? state.liked.length + ' треков' : 'Пока пусто — ставь ♡ на треках'}</small></div>
      <span class="chev">›</span>
    </button>`;
  html += pl.map((p) => `
    <button class="lib-row" data-open-playlist="${p.id}">
      ${collageHtml(p.tracks)}
      <div><strong>${esc(p.name)}</strong><small>${p.tracks.length ? p.tracks.length + ' треков' : 'Пустой плейлист'}</small></div>
      <span class="chev">›</span>
    </button>`).join('');
  html += `<button class="ghost-btn" id="lib-add-track" style="width:100%;margin-top:18px">＋ Добавить трек: файл с телефона или ссылка</button>
    <button class="ghost-btn" id="lib-new-playlist" style="width:100%;margin-top:10px">＋ Новый плейлист</button>`;
  $('#library-content').innerHTML = html;
  $('#lib-add-track').onclick = openAddTrackSheet;
  $('#lib-new-playlist').onclick = () => openCreatePlaylistSheet();
}

function openPlaylist(id) {
  currentDetail = id;
  renderPlaylistDetail(id);
  switchView('playlist');
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === 'library'));
}
function detailData(id) {
  if (id === 'liked') return { name: 'Мне нравится', tracks: state.liked, auto: 'liked' };
  const p = state.playlists.find((x) => x.id === id);
  return p ? { name: p.name, tracks: p.tracks, auto: p.auto || '', id: p.id } : null;
}
function renderPlaylistDetail(id) {
  const d = detailData(id);
  if (!d) { switchTab('library'); return; }
  const qid = registerQueue(d.tracks);
  const cover = d.tracks[0] ? coverOf(d.tracks[0]) : coverOf({ id: 'p' + (id || ''), title: d.name });
  const isCustom = d.auto !== 'liked';
  $('#playlist-content').innerHTML = `
    <button class="icon-btn plain" data-back-library aria-label="Назад" style="font-size:26px">‹</button>
    <div class="detail-hero">
      <img class="big" src="${esc(cover)}" alt="">
      <div><h1>${esc(d.name)}</h1><p>${d.tracks.length ? d.tracks.length + ' треков' : 'Пока нет треков'}</p>
      <p style="margin-top:2px">${esc(d.name === 'Мне нравится' ? 'Твои любимые треки' : d.auto === 'mine' ? 'Треки, добавленные по ссылке' : 'Твой плейлист')}</p></div>
    </div>
    <div class="detail-actions">
      <button class="play-all" data-play-all="${qid}">▶ Слушать</button>
      <button class="ghost-btn" data-play-shuffle="${qid}">⇄ Перемешать</button>
      ${isCustom ? `<button class="ghost-btn danger" data-delete-playlist="${esc(id)}">Удалить</button>` : ''}
    </div>
    ${d.tracks.length
      ? `<div class="rows">${d.tracks.map((t, i) => trackRow(t, qid, i, id)).join('')}</div>`
      : `<div class="empty"><span class="big">♪</span>Здесь пока пусто.<br>Нажимай «•••» на треке и добавляй его сюда.</div>`}`;
}

/* ---------- шиты (модалки) ---------- */
function openSheet(html) {
  $('#sheet-content').innerHTML = html;
  $('#sheet').hidden = false; $('#sheet-backdrop').hidden = false;
}
function closeSheet() { $('#sheet').hidden = true; $('#sheet-backdrop').hidden = true; }
$('#sheet-backdrop').addEventListener('click', closeSheet);

function openCreatePlaylistSheet(afterCreateTrack = null) {
  openSheet(`<h2>Новый плейлист</h2><p class="hintline">Дай ему название — треки добавишь позже или прямо сейчас.</p>
    <input class="field" id="pl-name" placeholder="Например: Вечерняя прогулка" maxlength="60">
    <div class="sheet-actions"><button class="btn" data-close-sheet>Отмена</button><button class="btn primary" id="pl-create">Создать</button></div>`);
  const input = $('#pl-name'); input.focus();
  const create = () => {
    const name = input.value.trim() || 'Без названия';
    const p = { id: uid(), name, tracks: afterCreateTrack ? [afterCreateTrack] : [] };
    state.playlists.unshift(p); save(); renderLibrary();
    closeSheet();
    toast(afterCreateTrack ? `«${name}»: трек добавлен` : `Плейлист «${name}» создан`);
  };
  $('#pl-create').onclick = create;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
}

function openAddTrackSheet() {
  openSheet(`<h2>Добавить трек</h2><p class="hintline">Файл с телефона играет целиком и сохраняется в браузере. По ссылке — любой прямой MP3/AAC.</p>
    <button class="sheet-item" id="add-from-file"><span style="font-size:20px">📁</span><span>Файл с телефона<small>MP3, FLAC, M4A — можно несколько сразу</small></span></button>
    <button class="sheet-item" id="add-from-url"><span style="font-size:20px">🔗</span><span>Прямая ссылка<small>MP3/AAC по URL</small></span></button>
    <button class="sheet-item" data-close-sheet>Отмена</button>`);
  $('#add-from-file').onclick = () => { closeSheet(); $('#file-input').click(); };
  $('#add-from-url').onclick = openAddByUrlSheet;
}

function openAddByUrlSheet() {
  openSheet(`<h2>Свой трек по ссылке</h2><p class="hintline">Прямая ссылка на MP3/aac-файл. Трек попадёт в «Моя музыка» и будет доступен офлайн в этом браузере, пока не очистишь данные.</p>
    <input class="field" id="at-title" placeholder="Название трека" maxlength="80">
    <input class="field" id="at-artist" placeholder="Артист" maxlength="80">
    <input class="field" id="at-url" placeholder="https://…/track.mp3" inputmode="url">
    <div class="sheet-actions"><button class="btn" data-close-sheet>Отмена</button><button class="btn primary" id="at-add">Добавить и играть</button></div>`);
  $('#at-add').onclick = () => {
    const title = $('#at-title').value.trim();
    const artist = $('#at-artist').value.trim() || 'Мой трек';
    const url = $('#at-url').value.trim();
    let ok = false;
    try { const u = new URL(url); ok = u.protocol === 'http:' || u.protocol === 'https:'; } catch (e) { /* ignore */ }
    if (!title || !ok) { toast('Укажи название и прямую http(s)-ссылку на файл'); return; }
    const track = { id: 'u' + uid(), title, artist, album: '', cover: '', preview: url, duration: 0, full: true, q: 'FILE' };
    const p = ensureMyMusic();
    if (!p.tracks.some((t) => t.id === track.id)) p.tracks.unshift(track);
    save(); renderLibrary(); closeSheet();
    playTracks(p.tracks, 0, p.name);
    toast('Трек добавлен в «Моя музыка»');
  };
}

function openTrackSheet(track, from = '') {
  const detail = detailData(from);
  const inPlaylist = detail && !detail.auto?.includes('liked') && detail.tracks.some((t) => t.id === track.id);
  openSheet(`
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px">
      <img src="${esc(coverOf(track))}" style="width:54px;height:54px;border-radius:10px;object-fit:cover" alt="">
      <div style="min-width:0"><strong style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(track.title)}</strong>
      <small style="color:var(--muted)">${esc(track.artist)}${track.album ? ' · ' + esc(track.album) : ''}</small></div>
    </div>
    <button class="sheet-item" data-sheet-like>${isLiked(track.id) ? '♥ Убрать из любимых' : '♡ Мне нравится'}</button>
    <button class="sheet-item" data-sheet-add>＋ В плейлист…</button>
    <button class="sheet-item" data-sheet-next>▶ Играть следующим</button>
    ${inPlaylist ? `<button class="sheet-item danger" data-sheet-remove style="color:#ff7a7a">✕ Убрать из плейлиста</button>` : ''}
    <button class="sheet-item" data-close-sheet>Отмена</button>`);
  $('[data-sheet-like]').onclick = () => { toggleLike(track); openTrackSheet(track, from); };
  $('[data-sheet-next]').onclick = () => {
    if (!queueTracks.length) { playTracks([track], 0, 'Очередь'); }
    else {
      queueTracks = queueTracks.filter((t) => t.id !== track.id);
      queueTracks.splice(queueIndex + 1, 0, track);
      if (queueIndex >= queueTracks.length) queueIndex = queueTracks.length - 1;
      renderQueue();
    }
    closeSheet(); toast('Трек будет следующим');
  };
  $('[data-sheet-remove]').onclick = () => {
    const p = state.playlists.find((x) => x.id === from);
    if (p) { p.tracks = p.tracks.filter((t) => t.id !== track.id); save(); cleanupFile(track.fileId); }
    closeSheet(); renderLibrary(); renderPlaylistDetail(currentDetail); toast('Удалено из плейлиста');
  };
  $('[data-sheet-add]').onclick = () => openAddToPlaylistSheet(track);
}

function openAddToPlaylistSheet(track) {
  const items = state.playlists.map((p) => {
    const has = p.tracks.some((t) => t.id === track.id);
    return `<button class="sheet-item" data-add-to="${p.id}"><span style="font-size:20px">♪</span>
      <span>${esc(p.name)}<small>${p.tracks.length} треков</small></span>
      <span class="right">${has ? '✓' : '＋'}</span></button>`;
  }).join('');
  openSheet(`<h2>Добавить в плейлист</h2><p class="hintline">«${esc(track.title)}» — ${esc(track.artist)}</p>
    <button class="sheet-item" data-new-playlist-for-track><span style="font-size:20px">＋</span><span>Создать новый плейлист</span></button>
    ${items || '<p class="hintline">Плейлистов пока нет — создай первый.</p>'}
    <button class="sheet-item" data-close-sheet>Отмена</button>`);
  $('[data-new-playlist-for-track]').onclick = () => openCreatePlaylistSheet(track);
  document.querySelectorAll('[data-add-to]').forEach((b) => {
    b.onclick = () => {
      const p = state.playlists.find((x) => x.id === b.dataset.addTo);
      if (!p) return;
      const has = p.tracks.some((t) => t.id === track.id);
      p.tracks = has ? p.tracks.filter((t) => t.id !== track.id) : [track, ...p.tracks];
      save(); renderLibrary();
      if (has) cleanupFile(track.fileId);
      toast(has ? `Удалено из «${p.name}»` : `Добавлено в «${p.name}»`);
      openAddToPlaylistSheet(track);
    };
  });
}

function confirmDeletePlaylist(id) {
  const p = state.playlists.find((x) => x.id === id);
  if (!p) return;
  openSheet(`<h2>Удалить плейлист?</h2><p class="hintline">«${esc(p.name)}» будет удалён безвозвратно. Сами треки останутся в любимых и общей выдаче.</p>
    <div class="sheet-actions"><button class="btn" data-close-sheet>Отмена</button><button class="btn danger-ghost" id="del-pl">Удалить</button></div>`);
  $('#del-pl').onclick = () => {
    const orphanFiles = (p.tracks || []).map((t) => t.fileId).filter(Boolean);
    state.playlists = state.playlists.filter((x) => x.id !== id);
    orphanFiles.forEach((fid) => cleanupFile(fid));
    save(); closeSheet(); renderLibrary(); switchTab('library');
    toast('Плейлист удалён');
  };
}

/* ---------- плеер ---------- */
function playTracks(tracks, index, name = 'Очередь', stream = false) {
  if (!tracks.length) return;
  streamMode = stream;
  queueTracks = tracks.slice();
  queueName = name;
  playAt(Math.max(0, Math.min(index, tracks.length - 1)));
}

/* ---------- мой стрим: бесконечный поток рекомендаций + лайков ---------- */
let streamMode = false;
function shuffleArr(a) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [x[i], x[j]] = [x[j], x[i]]; }
  return x;
}
function buildStreamBatch(exclude = new Set()) {
  const liked = shuffleArr(state.liked.filter((t) => !exclude.has(t.id)));
  const audius = shuffleArr(audiusTracks.filter((t) => !exclude.has(t.id)));
  const seen = new Set();
  const recoSide = [...recoTracks, ...chartTracks]
    .filter((t) => !exclude.has(t.id))
    .filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  const out = [];
  let li = 0, ri = 0, ai = 0;
  while (ri < recoSide.length || li < liked.length || ai < audius.length) {
    if (ri < recoSide.length) out.push(recoSide[ri++]); // 1 превью-рекомендация…
    if (li < liked.length) out.push(liked[li++]);        // …1 лайк…
    for (let k = 0; k < 2 && ai < audius.length; k++) out.push(audius[ai++]); // …2 полных 320k
  }
  return out;
}
function startStream() {
  if (!chartsReady) { toast('Рекомендации ещё загружаются…'); return; }
  const batch = buildStreamBatch();
  if (!batch.length) { toast('Нечего запускать: послушай что-нибудь или поставь лайки ♡'); return; }
  playTracks(batch, 0, 'Мой стрим', true);
  openPlayer(true);
  toast(state.liked.length ? 'Мой стрим: рекомендации + твои лайки ♡' : 'Мой стрим: рекомендации. Ставь лайки — стрим станет персональнее');
}
function extendStream() {
  const recent = new Set(queueTracks.slice(-15).map((t) => t.id));
  let batch = buildStreamBatch(recent);
  if (!batch.length) batch = buildStreamBatch();
  if (!batch.length) return;
  queueTracks.push(...batch);
  if (queueIndex > 30) { const cut = queueIndex - 20; queueTracks.splice(0, cut); queueIndex -= cut; }
  renderQueue();
}
function playAt(index) {
  queueIndex = index;
  currentTrack = queueTracks[index];
  if (!currentTrack) return;
  const playingTrack = currentTrack;
  srcForTrack(playingTrack).then((src) => {
    if (currentTrack !== playingTrack) return; // за это время уже выбрали другой трек
    if (!src) { toast('Источник трека не найден в хранилище браузера'); nextTrack(false); return; }
    audio.src = src;
    audio.play().catch(() => toast('Не удалось запустить трек — проверь интернет'));
  });
  pushHistory(currentTrack);
  updatePlayerUI();
  openPlayer(false);
  renderQueue();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentTrack.title, artist: currentTrack.artist, album: currentTrack.album || 'muzzON',
      artwork: [{ src: coverOf(currentTrack), sizes: '300x300', type: 'image/svg+xml' }],
    });
  }
  document.title = `${currentTrack.title} · ${currentTrack.artist} — muzzON`;
}
async function refreshPreview(track) {
  if (!track.id.startsWith('it')) return false;
  try {
    const res = await lookupTracks([track.id.slice(2)]);
    if (res[0]?.previewUrl) { track.preview = res[0].previewUrl; track.duration = res[0].trackTimeMillis ? Math.round(res[0].trackTimeMillis / 1000) : track.duration; return true; }
  } catch (e) { /* ignore */ }
  return false;
}
let retried = false;
audio.addEventListener('play', () => { retried = false; updatePlayerUI(); refreshRowsPlaying(); });
audio.addEventListener('pause', () => { updatePlayerUI(); refreshRowsPlaying(); });
audio.addEventListener('loadedmetadata', updatePlayerUI);
audio.addEventListener('timeupdate', () => {
  const d = audio.duration;
  if (d && isFinite(d)) {
    const pct = Math.min(1000, Math.round((audio.currentTime / d) * 1000));
    if (document.activeElement !== $('#player-progress')) $('#player-progress').value = pct;
    $('#mini-progress-bar').style.width = (pct / 10) + '%';
    $('#player-current').textContent = fmt(audio.currentTime);
    $('#player-left').textContent = '-' + fmt(Math.max(0, d - audio.currentTime));
  }
});
audio.addEventListener('error', async () => {
  if (currentTrack && !retried && currentTrack.id.startsWith('it')) {
    retried = true;
    if (await refreshPreview(currentTrack)) { audio.src = currentTrack.preview; audio.play().catch(() => {}); return; }
  }
  toast('Трек недоступен, пропускаем');
  nextTrack(false);
});
audio.addEventListener('ended', () => {
  if (repeatMode === 2) { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  nextTrack(false);
});

function nextIndex() {
  if (!queueTracks.length) return -1;
  if (shuffle && queueTracks.length > 1) {
    let n; do { n = Math.floor(Math.random() * queueTracks.length); } while (n === queueIndex);
    return n;
  }
  return queueIndex + 1 < queueTracks.length ? queueIndex + 1 : -1;
}
function nextTrack(manual) {
  let n = nextIndex();
  if (n === -1) {
    if (streamMode) {
      extendStream();
      n = queueIndex + 1;
      if (n >= queueTracks.length) { audio.pause(); updatePlayerUI(); return; }
    }
    else if (manual || repeatMode === 1) n = 0;
    else { audio.pause(); updatePlayerUI(); return; }
  }
  playAt(n);
}
function prevTrack() {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  if (queueIndex > 0) playAt(queueIndex - 1);
  else audio.currentTime = 0;
}
function togglePlay() {
  if (!currentTrack) {
    const first = recoTracks[0] || chartTracks[0] || state.liked[0];
    if (first) playTracks([first], 0, 'Рекомендации');
    return;
  }
  if (audio.paused) audio.play().catch(() => toast('Не удалось запустить трек'));
  else audio.pause();
}

function updatePlayerUI() {
  const t = currentTrack;
  $('#miniplayer').hidden = !t;
  if (!t) return;
  $('#mini-cover').src = coverOf(t);
  $('#mini-title').textContent = t.title;
  $('#mini-artist').textContent = t.artist;
  $('#player-cover').src = coverOf(t);
  $('#player-bg').style.backgroundImage = `url(${coverOf(t)})`;
  $('#player-title').textContent = t.title;
  $('#player-artist').textContent = t.artist + (t.album ? ` · ${t.album}` : '') + (t.q ? ` · ${t.q}` : '');
  $('#player-from').textContent = queueName;
  const icon = audio.paused ? '▶' : '❚❚';
  $('#mini-toggle').textContent = icon;
  $('#btn-toggle').textContent = icon;
  $('#btn-shuffle').classList.toggle('on', shuffle);
  $('#btn-repeat').classList.toggle('on', repeatMode > 0);
  $('#btn-repeat').textContent = repeatMode === 2 ? '↻¹' : '↻';
  syncHearts();
}
function syncHearts() {
  const liked = currentTrack && isLiked(currentTrack.id);
  [['#mini-like'], ['#player-like']].forEach(([sel]) => {
    const b = $(sel); if (!b) return;
    b.textContent = liked ? '♥' : '♡';
    b.classList.toggle('liked', !!liked);
  });
  document.querySelectorAll('[data-sheet-like]').forEach(() => {});
}
function refreshRowsPlaying() {
  document.querySelectorAll('.row.playing .eq').forEach((e) => e.remove());
  document.querySelectorAll('.row.playing').forEach((r) => r.classList.remove('playing'));
  if (!currentTrack || audio.paused) return;
  document.querySelectorAll('[data-queue]').forEach((el) => {
    const q = queues.get(el.dataset.queue);
    if (q && q[+el.dataset.index]?.id === currentTrack.id) {
      el.classList.add('playing');
      const meta = el.querySelector('.meta');
      if (meta && !el.querySelector('.eq')) meta.insertAdjacentHTML('afterend', eqHtml());
    }
  });
}
function renderQueue() {
  const wrap = $('#player-queue');
  if (!queueTracks.length) { wrap.innerHTML = '<p class="hint" style="text-align:left;padding:8px 2px">Очередь пуста</p>'; return; }
  wrap.innerHTML = queueTracks.map((t, i) => `
    <button class="q-row ${i === queueIndex ? 'current' : ''}" data-queue-jump="${i}">
      <img src="${esc(coverOf(t))}" alt="" loading="lazy">
      <span><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></span>
    </button>`).join('');
  wrap.querySelectorAll('[data-queue-jump]').forEach((b) => {
    b.onclick = () => playAt(+b.dataset.queueJump);
  });
}
function openPlayer(open = true) {
  const p = $('#player');
  p.classList.toggle('open', open);
  p.setAttribute('aria-hidden', String(!open));
}

/* контролы плеера */
$('#btn-toggle').onclick = togglePlay;
$('#mini-toggle').onclick = (e) => { e.stopPropagation(); togglePlay(); };
$('#btn-next').onclick = () => nextTrack(true);
$('#btn-prev').onclick = prevTrack;
$('#btn-shuffle').onclick = () => { shuffle = !shuffle; updatePlayerUI(); toast(shuffle ? 'Перемешивание включено' : 'Перемешивание выключено'); };
$('#btn-repeat').onclick = () => {
  repeatMode = (repeatMode + 1) % 3;
  updatePlayerUI();
  toast(['Повтор выключен', 'Повтор всей очереди', 'Повтор одного трека'][repeatMode]);
};
$('#player-close').onclick = () => openPlayer(false);
$('#miniplayer').addEventListener('click', () => openPlayer(true));
$('#player-progress').addEventListener('input', (e) => {
  if (audio.duration && isFinite(audio.duration)) audio.currentTime = (e.target.value / 1000) * audio.duration;
});
const likeCurrent = () => { if (currentTrack) toggleLike(currentTrack); };
$('#mini-like').onclick = (e) => { e.stopPropagation(); likeCurrent(); };
$('#player-like').onclick = likeCurrent;
$('#player-to-playlist').onclick = () => { if (currentTrack) openAddToPlaylistSheet(currentTrack); };
$('#player-more').onclick = () => { if (currentTrack) openTrackSheet(currentTrack); };
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', togglePlay);
  navigator.mediaSession.setActionHandler('pause', togglePlay);
  navigator.mediaSession.setActionHandler('nexttrack', () => nextTrack(true));
  navigator.mediaSession.setActionHandler('previoustrack', prevTrack);
}

/* ---------- навигация ---------- */
function switchView(name) {
  currentView = name;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  $('#app').scrollTop = 0;
}
function switchTab(name) {
  switchView(name);
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  if (name === 'home' && chartsReady) renderHome();
  if (name === 'search') renderSearchHome();
  if (name === 'library') renderLibrary();
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

/* ---------- делегирование кликов по трекам ---------- */
document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close-sheet]');
  if (closeBtn) { closeSheet(); return; }

  const likeBtn = e.target.closest('[data-like-btn]');
  if (likeBtn) { try { toggleLike(JSON.parse(likeBtn.dataset.likeBtn)); } catch (err) { /* ignore */ } return; }

  const opt = e.target.closest('[data-options]');
  if (opt) { e.stopPropagation(); try { openTrackSheet(JSON.parse(opt.dataset.track), opt.dataset.from || ''); } catch (err) { /* ignore */ } return; }

  const back = e.target.closest('[data-back-library]');
  if (back) { switchTab('library'); return; }

  const del = e.target.closest('[data-delete-playlist]');
  if (del) { confirmDeletePlaylist(del.dataset.deletePlaylist); return; }

  const openPl = e.target.closest('[data-open-playlist]');
  if (openPl) { openPlaylist(openPl.dataset.openPlaylist); return; }

  const fullToggle = e.target.closest('[data-full-toggle]');
  if (fullToggle) {
    state.fullOnly = fullToggle.dataset.fullToggle === 'full';
    save();
    const q = $('#search-input').value.trim();
    if (q) runSearch(q); else renderSearchHome();
    return;
  }

  const genre = e.target.closest('[data-genre]');
  if (genre) {
    $('#search-input').value = genre.dataset.genre;
    runSearch(genre.dataset.genre);
    return;
  }

  const playAll = e.target.closest('[data-play-all]');
  if (playAll) { const q = queues.get(playAll.dataset.playAll); if (q?.length) playTracks(q, 0, detailData(currentDetail)?.name || 'Плейлист'); return; }

  const playShuffle = e.target.closest('[data-play-shuffle]');
  if (playShuffle) { const q = queues.get(playShuffle.dataset.playShuffle); if (q?.length) { shuffle = true; playTracks(q, Math.floor(Math.random() * q.length), detailData(currentDetail)?.name || 'Плейлист'); } return; }

  const playEl = e.target.closest('[data-play]');
  if (playEl) {
    const q = queueFrom(playEl);
    const idx = +playEl.dataset.index || 0;
    const name = currentView === 'playlist' ? (detailData(currentDetail)?.name || 'Плейлист')
      : currentView === 'search' ? 'Поиск'
      : idx === 0 && playEl.classList.contains('hero') ? 'Для тебя' : 'Рекомендации';
    if (q.length) playTracks(q, idx, name);
    return;
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeSheet(); openPlayer(false); }
  if (e.key === 'Enter' && e.target.matches?.('[data-play]')) e.target.click();
});

/* ---------- поиск: события ---------- */
$('#search-input').addEventListener('input', (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value;
  searchTimer = setTimeout(() => runSearch(q), 450);
});
$('#search-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(e.target.value); }
});
$('#search-clear').onclick = () => { $('#search-input').value = ''; renderSearchHome(); $('#search-input').focus(); };
$('#btn-new-playlist').onclick = () => openCreatePlaylistSheet();
$('#btn-add-track').onclick = openAddTrackSheet;

/* импорт файлов с телефона: сохраняем Blob в IndexedDB, метаданные — в localStorage */
$('#file-input').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const p = ensureMyMusic();
  const added = [];
  let unsaved = false;
  for (const f of files) {
    const id = 'lf' + uid();
    const track = {
      id, fileId: id,
      title: f.name.replace(/\.[^.]+$/, '') || 'Мой трек',
      artist: 'С телефона', album: '', cover: '', preview: '', duration: 0, full: true,
    };
    try { await idbPut(id, f); } catch (err) {
      // IndexedDB недоступен (приватный режим и т.п.) — играем только в этой сессии
      unsaved = true;
      track.preview = URL.createObjectURL(f);
      delete track.fileId;
    }
    try { track.duration = await probeDuration(f); } catch (err) { /* длительность необязательна */ }
    // обложка и теги — автоматически из метаданных самого файла
    const ext = (f.name.match(/\.(\w+)$/)?.[1] || '').toUpperCase();
    track.q = ext === 'FLAC' ? 'FLAC' : ext;
    try {
      const meta = await extractAudioMeta(f);
      if (meta.tags.title) track.title = meta.tags.title;
      if (meta.tags.artist) track.artist = meta.tags.artist;
      if (meta.tags.album) track.album = meta.tags.album;
      if (meta.cover) {
        try {
          await idbPut(id + ':cover', meta.cover);
          track.coverFileId = id + ':cover';
          coverUrlCache.set(id + ':cover', URL.createObjectURL(meta.cover));
        } catch (e) { /* обложка не сохранилась — останется заглушка */ }
      }
    } catch (e) { /* метаданные не прочитались — трек всё равно добавлен */ }
    p.tracks.unshift(track);
    added.push(track);
  }
  save(); renderLibrary();
  if (currentView === 'playlist') renderPlaylistDetail(currentDetail);
  toast(unsaved
    ? 'Файлы не удалось сохранить в браузере — они доступны только до перезагрузки страницы'
    : added.length === 1 ? `Добавлен трек «${added[0].title}»` : `Добавлено треков: ${added.length}`);
  playTracks(p.tracks, 0, p.name);
});

/* ---------- старт ---------- */
renderLibrary();
renderSearchHome();
loadCatalog();
preloadCovers();
applyStatusBar();
checkForRemoteUpdate();
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* ignore */ });
}
