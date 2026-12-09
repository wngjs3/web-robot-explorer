// WEB-Dataset explorer: LeRobot v3.0 tasks (parquet + AV1 mp4) read straight from Hugging Face.
import { parquetMetadataAsync, parquetSchema, parquetReadObjects } from 'https://cdn.jsdelivr.net/npm/hyparquet@1.33.2/+esm';
import { compressors } from 'https://cdn.jsdelivr.net/npm/hyparquet-compressors@1.1.3/+esm';

const REPO = 'WorldEngineAI/WEB-Dataset';
const HF = `https://huggingface.co/datasets/${REPO}`;
const API = `https://huggingface.co/api/datasets/${REPO}`;
const WEEK = 7 * 864e5;
const CAMERA_ORDER = ['observation.images.cam_high', 'observation.images.cam_left_wrist', 'observation.images.cam_right_wrist'];

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = p => p.split('/').map(encodeURIComponent).join('/');
const label = s => s.replace(/[-_]/g, ' ');
const fmt = n => n == null ? '–' : Math.round(n).toLocaleString('en-US');
const fmtTime = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const num = v => typeof v === 'bigint' ? Number(v) : v;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ls = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  del: k => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

// Same origin as the ABC explorer (wngjs3.github.io), so a token saved there works here too.
let token = ls.get('hf_token');
const auth = () => ({ Authorization: 'Bearer ' + token });

// ---------- HTTP: auth, rate limit, cache ----------
class AuthError extends Error { name = 'AuthError'; }
class GatedError extends Error { name = 'GatedError'; }

// HF answers 429 with a RateLimit header ("resolvers";r=0;t=<seconds to reset>). Every request waits for
// that reset instead of failing, and a banner shows the countdown.
let pauseUntil = 0, bannerTimer = null;
function rateLimited(r) {
  const t = +(/;t=(\d+)/.exec(r.headers.get('ratelimit') || '')?.[1] ?? 60);
  pauseUntil = Math.max(pauseUntil, Date.now() + (t + 1) * 1000);
  if (bannerTimer) return;
  const tick = () => {
    const left = Math.ceil((pauseUntil - Date.now()) / 1000);
    if (left <= 0) { $('ratelimit').classList.add('hidden'); clearInterval(bannerTimer); bannerTimer = null; return; }
    $('ratelimit').textContent = `Hugging Face rate limit reached — loading resumes in ${left}s`;
    $('ratelimit').classList.remove('hidden');
  };
  tick();
  bannerTimer = setInterval(tick, 1000);
}

async function hf(url, opts = {}) {
  let r;
  for (let attempt = 0; ; attempt++) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await sleep(wait);
    r = await fetch(url, { ...opts, headers: { ...auth(), ...(opts.headers || {}) } });
    if (r.status !== 429 || attempt === 6) break;
    rateLimited(r);
  }
  if (r.status === 401) throw new AuthError('401');
  if (r.status === 403) {
    const code = r.headers.get('x-error-code') || '';
    throw /gated/i.test(code) || /gated|access/i.test(r.headers.get('x-error-message') || '') ? new GatedError('403 gated') : new AuthError('403');
  }
  if (!r.ok) throw new Error(`${r.status} ${url.replace(HF, '').replace(API, '')}`);
  return r;
}

const CACHE = 'web-explorer-v1';
const ckey = k => new URL('__cache/' + encodeURIComponent(k), location.href).href;
async function cacheGet(key, maxAge) {
  try {
    const r = await (await caches.open(CACHE)).match(ckey(key));
    if (!r || (maxAge && Date.now() - +r.headers.get('x-time') > maxAge)) return null;
    return r;
  } catch { return null; }
}
async function cachePut(key, body, type) {
  try {
    await (await caches.open(CACHE)).put(ckey(key), new Response(body, { headers: { 'content-type': type, 'x-time': String(Date.now()) } }));
  } catch { /* cache unavailable */ }
}
async function cachedText(key, maxAge, load) {
  const hit = await cacheGet(key, maxAge);
  if (hit) return hit.text();
  const text = await load();
  await cachePut(key, text, 'text/plain');
  return text;
}

async function tree(path) {
  const text = await cachedText(`tree:${path}`, WEEK, async () => {
    const out = [];
    let url = `${API}/tree/main/${enc(path)}?recursive=true&limit=1000`;
    while (url) {
      const r = await hf(url);
      for (const it of await r.json()) out.push({ path: it.path, dir: it.type === 'directory', size: it.size });
      url = /<([^>]+)>;\s*rel="next"/.exec(r.headers.get('link') || '')?.[1];
    }
    return JSON.stringify(out);
  });
  return JSON.parse(text);
}

// Signed CDN URL for an LFS file (one "resolve" call); reused for 40 min.
const signed = new Map();
async function sign(path, force = false) {
  const c = signed.get(path);
  if (c && !force && Date.now() - c.t < 40 * 60e3) return c;
  const r = await hf(`${HF}/resolve/main/${enc(path)}`, { headers: { Range: 'bytes=0-0' } });
  const size = +(r.headers.get('content-range') || '').split('/')[1];
  await r.arrayBuffer();
  const v = { url: r.url, size, t: Date.now(), direct: r.url.startsWith('https://huggingface.co/') };
  signed.set(path, v);
  return v;
}
async function range(s, a, b) {
  const r = await fetch(s.url, { headers: { ...(s.direct ? auth() : {}), Range: `bytes=${a}-${b}` } });
  if (r.status !== 206 && r.status !== 200) throw new Error('range ' + r.status);
  const buf = await r.arrayBuffer();
  return r.status === 200 ? buf.slice(a, b + 1) : buf;
}
async function parquetFile(path) {
  const s = await sign(path);
  return { byteLength: s.size, slice: (a, b) => range(s, a, (b ?? s.size) - 1) };
}

// "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
const fill = (tpl, vars) => tpl.replace(/\{(\w+)(?::0?(\d+)d)?\}/g, (_, k, w) => w ? String(vars[k]).padStart(+w, '0') : vars[k]);

// ---------- dataset model ----------
const state = { tasks: null, info: new Map(), episodes: new Map(), view: ls.get('web-view') || 'table', sort: ls.get('web-sort') || 'hours', epSort: ls.get('web-ep-sort') || 'index' };

// Task names + prompts from the dataset card (public, one request).
async function loadTasks() {
  if (state.tasks) return state.tasks;
  const md = await cachedText('readme', WEEK, async () => (await fetch(`${HF}/resolve/main/README.md`)).text());
  const tasks = [];
  for (const line of md.split('\n')) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (m) tasks.push({ name: m[1], prompt: m[2] });
  }
  if (!tasks.length) {
    for (const d of await tree('').catch(() => [])) if (d.dir && !d.path.includes('/')) tasks.push({ name: d.path, prompt: '' });
  }
  return state.tasks = tasks;
}

async function loadInfo(task) {
  if (state.info.has(task)) return state.info.get(task);
  const p = (async () => JSON.parse(await cachedText(`info:${task}`, WEEK, async () => (await hf(`${HF}/resolve/main/${enc(task)}/meta/info.json`)).text())))();
  state.info.set(task, p);
  try { return await p; } catch (e) { state.info.delete(task); throw e; }
}
const cameras = info => Object.entries(info.features || {}).filter(([, f]) => f.dtype === 'video').map(([k]) => k)
  .sort((a, b) => (CAMERA_ORDER.indexOf(a) + 1 || 99) - (CAMERA_ORDER.indexOf(b) + 1 || 99));

// Per-episode index rows (length, data file, video files + time ranges), skipping the heavy stats columns.
async function loadEpisodes(task) {
  if (state.episodes.has(task)) return state.episodes.get(task);
  const p = (async () => {
    const hit = await cacheGet(`episodes:${task}`, WEEK);
    if (hit) return hit.json();
    const files = (await tree(`${task}/meta/episodes`)).filter(f => !f.dir && f.path.endsWith('.parquet')).map(f => f.path).sort();
    const rows = [];
    for (const path of files) {
      const file = await parquetFile(path);
      const metadata = await parquetMetadataAsync(file);
      const names = parquetSchema(metadata).children.map(c => c.element.name);
      const columns = names.filter(n => ['episode_index', 'length', 'dataset_from_index', 'dataset_to_index'].includes(n) || /^(data|videos)\//.test(n));
      for (const r of await parquetReadObjects({ file, metadata, columns, compressors })) {
        const o = {};
        for (const [k, v] of Object.entries(r)) o[k] = num(v);
        rows.push(o);
      }
    }
    rows.sort((a, b) => a.episode_index - b.episode_index);
    await cachePut(`episodes:${task}`, JSON.stringify(rows), 'application/json');
    return rows;
  })();
  state.episodes.set(task, p);
  try { return await p; } catch (e) { state.episodes.delete(task); throw e; }
}

// info.json paths are relative to the task folder.
const videoRef = (task, info, ep, cam) => ({
  path: task + '/' + fill(info.video_path, { video_key: cam, chunk_index: ep[`videos/${cam}/chunk_index`] ?? 0, file_index: ep[`videos/${cam}/file_index`] ?? 0 }),
  from: ep[`videos/${cam}/from_timestamp`] ?? 0,
  to: ep[`videos/${cam}/to_timestamp`] ?? (ep.length / info.fps),
});

// ---------- thumbnails: one frame grabbed from the episode's video, cached as JPEG ----------
const thumbs = new Map();
async function grabFrame(path, t) {
  const key = `thumb:${path}@${t.toFixed(2)}`;
  if (thumbs.has(key)) return thumbs.get(key);
  const hit = await cacheGet(key);
  if (hit) { const u = URL.createObjectURL(await hit.blob()); thumbs.set(key, u); return u; }
  const s = await sign(path);
  const v = document.createElement('video');
  v.crossOrigin = 'anonymous'; v.muted = true; v.preload = 'auto'; v.playsInline = true;
  v.src = s.url;
  try {
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('timeout')), 30e3);
      v.onerror = () => { clearTimeout(timer); rej(new Error(v.error?.code === 4 ? 'AV1 unsupported' : 'video error')); };
      v.onloadedmetadata = () => { v.currentTime = Math.min(t, Math.max(0, v.duration - 0.1)); };
      v.onseeked = () => { clearTimeout(timer); res(); };
    });
    const w = 480, h = Math.round(v.videoHeight * w / v.videoWidth) || 300;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(v, 0, 0, w, h);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
    await cachePut(key, blob, 'image/jpeg');
    const u = URL.createObjectURL(blob);
    thumbs.set(key, u);
    return u;
  } finally { v.removeAttribute('src'); v.load(); }
}

const PARALLEL = 4;
const pending = new Set();
let active = 0;
const observer = new IntersectionObserver(entries => {
  for (const e of entries) e.isIntersecting ? pending.add(e.target) : pending.delete(e.target);
  pump();
}, { rootMargin: '300px' });
function pump() {
  while (active < PARALLEL && pending.size) {
    const el = pending.values().next().value;
    pending.delete(el);
    observer.unobserve(el);
    if (!el.isConnected) continue;
    active++;
    (async () => {
      try {
        const { path, t } = await el._thumb();
        const url = await grabFrame(path, t);
        if (!el.isConnected) return;
        el.querySelector('img').src = url;
        el.classList.add('loaded');
      } catch (e) {
        if (e instanceof AuthError || e instanceof GatedError) return showGate(e);
        el.classList.add('failed');
        el.dataset.err = e.message.slice(0, 24);
      } finally { active--; pump(); }
    })();
  }
}
const lazyThumb = (el, fn) => { el._thumb = fn; observer.observe(el); };

// ---------- overview ----------

// List view: one row per task, same columns everywhere; rows are reused so thumbnails survive redraws.
const LIST_COLS = [['', null], ['task', 'name'], ['episodes', 'episodes'], ['hours', 'hours'], ['sec / ep', 'avg']];
function drawTable(box, rows, cells, cover, href) {
  let tbody = box.querySelector('tbody');
  if (!tbody) {
    box.innerHTML = `<table><thead><tr>${LIST_COLS.map(([l, k]) => `<th${k ? ` data-sort="${k}"` : ''}>${l}</th>`).join('')}</tr></thead><tbody></tbody></table>`;
    tbody = box.querySelector('tbody');
    box.querySelectorAll('th[data-sort]').forEach(h => h.onclick = () => { $('sort').value = h.dataset.sort; $('sort').onchange(); });
  }
  box.querySelectorAll('th[data-sort]').forEach(h => h.classList.toggle('on', h.dataset.sort === state.sort));
  const old = new Map([...tbody.children].map(tr => [tr.dataset.task, tr]));
  tbody.innerHTML = '';
  for (const t of rows) {
    let tr = old.get(t.name);
    if (!tr) {
      tr = document.createElement('tr');
      tr.dataset.task = t.name;
      tr.innerHTML = '<td class="thumb"><img alt=""></td><td></td><td></td><td></td><td></td>';
      tr.onclick = () => { location.hash = href(t); };
      lazyThumb(tr.querySelector('.thumb'), cover(t));
    }
    cells(t).forEach((v, i) => { tr.children[i + 1].innerHTML = v; });
    tbody.appendChild(tr);
  }
}
function setBoxMode(box) {
  const mode = state.view === 'table' ? 'table' : 'grid';
  if (box.className !== mode) { box.className = mode; box.innerHTML = ''; }
  return mode === 'table';
}
const msg = t => { $('message').textContent = t || ''; };
const hoursOf = info => info ? info.total_frames / info.fps / 3600 : null;
const SORTS = {
  hours: [t => hoursOf(t.info) ?? -1, -1], episodes: [t => t.info?.total_episodes ?? -1, -1],
  avg: [t => t.info ? t.info.total_frames / t.info.fps / t.info.total_episodes : -1, -1], name: [t => t.name, 1],
};
const SORT_LABELS = { hours: 'hours', episodes: 'episodes', avg: 'sec / ep', name: 'name' };
const EP_SORTS = { index: [e => e.episode_index, 1], 'len-desc': [e => e.length, -1], 'len-asc': [e => e.length, 1] };
const EP_SORT_LABELS = { index: 'episode #', 'len-desc': 'duration ↓', 'len-asc': 'duration ↑' };

function setSortOptions(map, labels, value) {
  $('sort').innerHTML = Object.keys(map).map(k => `<option value="${k}">${labels[k]}</option>`).join('');
  $('sort').value = value;
}

let infoLoading = false;
async function renderOverview() {
  const tasks = await loadTasks();
  setSortOptions(SORTS, SORT_LABELS, state.sort);
  drawOverview(tasks);
  if (infoLoading) return;
  infoLoading = true;
  const todo = tasks.filter(t => !t.info);
  let redraw = null;
  const worker = async () => {
    while (todo.length) {
      const t = todo.shift();
      try { t.info = await loadInfo(t.name); } catch (e) { if (e instanceof AuthError || e instanceof GatedError) { todo.length = 0; return showGate(e); } }
      if (!redraw) redraw = setTimeout(() => { redraw = null; if (route.current === 'overview') drawOverview(tasks); }, 300);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  infoLoading = false;
  if (route.current === 'overview') drawOverview(tasks);
}

function drawOverview(tasks) {
  const known = tasks.filter(t => t.info);
  const sum = f => known.reduce((a, t) => a + f(t.info), 0);
  const eps = sum(i => i.total_episodes), frames = sum(i => i.total_frames), hours = known.reduce((a, t) => a + hoursOf(t.info), 0);
  const partial = known.length < tasks.length ? '…' : '';
  $('stats').innerHTML = [
    ['tasks', fmt(tasks.length)], ['episodes', fmt(eps) + partial], ['hours', hours.toFixed(1) + partial],
    ['frames', frames >= 1e6 ? (frames / 1e6).toFixed(1) + 'M' + partial : fmt(frames)],
    ['sec / ep', eps ? (hours * 3600 / eps).toFixed(1) : '–'], ['fps', known[0]?.info.fps ?? '–'],
  ].map(([k, v]) => `<div><b>${v}</b><span>${k}</span></div>`).join('');
  const q = $('search').value.trim().toLowerCase();
  const [key, dir] = SORTS[state.sort] || SORTS.hours;
  const rows = tasks.filter(t => !q || t.name.includes(q) || t.prompt.toLowerCase().includes(q))
    .sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * dir; });
  const maxH = Math.max(1e-9, ...rows.map(t => hoursOf(t.info) || 0));
  const box = $('tasks');
  const cover = t => async () => {
    const inf = await loadInfo(t.name);
    return { path: t.name + '/' + fill(inf.video_path, { video_key: cameras(inf)[0], chunk_index: 0, file_index: 0 }), t: 1 };
  };
  if (setBoxMode(box)) {
    drawTable(box, rows, t => {
      const h = hoursOf(t.info);
      return [`${esc(label(t.name))}<small>${esc(t.prompt)}</small>`, t.info ? fmt(t.info.total_episodes) : '…', h == null ? '…' : h.toFixed(1), t.info ? (h * 3600 / t.info.total_episodes).toFixed(0) : '…'];
    }, cover, t => `#/${encodeURIComponent(t.name)}`);
    return msg(rows.length ? '' : '—');
  }
  const old = new Map([...box.children].map(el => [el.dataset.task, el]));
  box.innerHTML = '';
  rows.forEach((t, i) => {
    let el = old.get(t.name);
    const h = hoursOf(t.info);
    const info = t.info ? `<b>${fmt(t.info.total_episodes)}</b> ep · <b>${h.toFixed(1)}</b> h · ${(h * 3600 / t.info.total_episodes).toFixed(0)} s/ep` : '…';
    if (!el) {
      el = document.createElement('a');
      el.className = 'card';
      el.dataset.task = t.name;
      el.href = `#/${encodeURIComponent(t.name)}`;
      el.innerHTML = `<div class="cover"><img alt=""><span class="rank"></span><h3>${esc(label(t.name))}</h3></div><div class="info"><p class="prompt">${esc(t.prompt)}</p><p class="nums"></p><i class="bar"></i></div>`;
      lazyThumb(el.querySelector('.cover'), cover(t));
    }
    el.querySelector('.rank').textContent = i + 1;
    el.querySelector('.nums').innerHTML = info;
    el.querySelector('.bar').style.setProperty('--w', h ? (100 * h / maxH).toFixed(1) + '%' : '0');
    box.appendChild(el);
  });
  msg(rows.length ? '' : '—');
}

// ---------- task page ----------
let view = null;
async function renderTask(task) {
  const tasks = await loadTasks();
  const t = tasks.find(x => x.name === task) || { name: task, prompt: '' };
  setSortOptions(EP_SORTS, EP_SORT_LABELS, state.epSort);
  $('task-title').textContent = label(task);
  $('task-prompt').textContent = t.prompt ? `“${t.prompt}”` : '';
  $('task-hf').href = `${HF}/tree/main/${enc(task)}`;
  $('task-meta').textContent = '';
  $('episodes').innerHTML = '';
  $('len-hist').innerHTML = '';
  const v = view = { task, items: [], list: [], shown: 0, bin: null };
  msg('Loading episode index…');
  const [info, eps] = await Promise.all([loadInfo(task), loadEpisodes(task)]);
  if (view !== v) return;
  v.info = info;
  v.items = eps;
  const secs = eps.reduce((a, e) => a + e.length, 0) / info.fps;
  $('task-meta').textContent = `${fmt(eps.length)} ep · ${(secs / 3600).toFixed(1)} h · ${(secs / eps.length).toFixed(1)} s/ep · ${info.fps} fps · ${cameras(info).length} cameras`;
  msg('');
  drawLengths(v);
  resetGrid();
}

function drawLengths(v) {
  const fps = v.info.fps, lens = v.items.map(e => e.length / fps);
  if (!lens.length) return;
  const lo = Math.floor(Math.min(...lens)), hi = Math.ceil(Math.max(...lens));
  const width = Math.max(1, Math.ceil((hi - lo) / 40));
  const bins = [];
  for (let b = lo; b <= hi; b += width) bins.push({ a: b, z: b + width, n: 0 });
  for (const s of lens) bins[Math.min(bins.length - 1, Math.floor((s - lo) / width))].n++;
  const max = Math.max(...bins.map(b => b.n));
  $('len-hist').innerHTML = `<div class="ph"><b>Episode duration</b><span>${v.bin ? `${v.bin.a}–${v.bin.z} s · click again to clear` : 'click a bar to filter'}</span></div><div class="bars">${bins.map((b, i) =>
    `<button data-i="${i}" class="${v.bin && v.bin.a !== b.a ? 'dim' : ''}" title="${b.a}–${b.z} s · ${b.n} ep" style="--h:${(100 * b.n / max).toFixed(1)}%"></button>`).join('')}</div><div class="axis"><span>${lo}s</span><span>${hi}s</span></div>`;
  $('len-hist').querySelectorAll('.bars button').forEach(btn => btn.onclick = () => {
    const b = bins[+btn.dataset.i];
    v.bin = v.bin && v.bin.a === b.a ? null : b;
    drawLengths(v);
    resetGrid();
  });
}

function filtered() {
  const v = view, q = $('search').value.trim(), fps = v.info.fps;
  const [key, dir] = EP_SORTS[state.epSort] || EP_SORTS.index;
  return v.items.filter(e => (!q || String(e.episode_index).includes(q)) && (!v.bin || (e.length / fps >= v.bin.a && e.length / fps < v.bin.z)))
    .sort((a, b) => (key(a) - key(b)) * dir || a.episode_index - b.episode_index);
}

function resetGrid() {
  if (!view?.info) return;
  view.list = filtered();
  view.shown = 0;
  $('episodes').innerHTML = '';
  msg(view.list.length ? '' : '—');
  renderMore();
}

function renderMore() {
  const v = view;
  if (!v?.info) return;
  const next = v.list.slice(v.shown, v.shown + 60);
  const cam = cameras(v.info)[0];
  next.forEach((ep, k) => {
    const el = document.createElement('button');
    el.className = 'ep';
    el.innerHTML = `<div class="cover"><img alt=""><span class="dur">${(ep.length / v.info.fps).toFixed(0)}s</span></div><code>episode ${ep.episode_index}</code>`;
    const index = v.shown + k;
    el.onclick = () => openEpisode(v.list, index);
    $('episodes').appendChild(el);
    lazyThumb(el.querySelector('.cover'), async () => {
      const r = videoRef(v.task, v.info, ep, cam);
      return { path: r.path, t: r.from + Math.min(1, (r.to - r.from) / 2) };
    });
  });
  v.shown += next.length;
  if (v.shown < v.list.length) requestAnimationFrame(() => {
    if (view === v && $('sentinel').getBoundingClientRect().top < innerHeight + 800) renderMore();
  });
}
new IntersectionObserver(es => { if (es[0].isIntersecting && view) renderMore(); }, { rootMargin: '800px' }).observe($('sentinel'));

// ---------- player ----------
const JOINT_COLORS = ['#4e79a7', '#f28e2b', '#59a14f', '#e15759', '#b07aa1', '#76b7b2', '#9c755f'];
let session = null;

function closePlayer() {
  const s = session;
  session = null;
  if (!s) return;
  s.closed = true;
  cancelAnimationFrame(s.raf);
  for (const c of s.cams) { c.video.pause(); c.video.removeAttribute('src'); c.video.load(); }
}

async function openEpisode(list, i) {
  const v = view, ep = list[i];
  if (!v || !ep) return;
  closePlayer();
  const info = v.info;
  const s = session = { closed: false, cams: [], dur: ep.length / info.fps, t: 0, playing: false, subtasks: [], state: [] };
  $('pv-title').textContent = label(v.task);
  $('pv-id').textContent = `episode ${ep.episode_index} · ${i + 1} / ${list.length} · ${s.dur.toFixed(1)} s`;
  $('pv-subtask').textContent = '';
  $('pv-subtasks').innerHTML = '';
  $('pv-status').textContent = '…';
  $('pv-cams').innerHTML = '';
  $('pv-prev').disabled = i === 0; $('pv-prev').onclick = () => openEpisode(list, i - 1);
  $('pv-next').disabled = i === list.length - 1; $('pv-next').onclick = () => openEpisode(list, i + 1);
  if (!$('player').open) $('player').showModal();
  const cams = cameras(info);
  $('pv-cams').style.setProperty('--cols', Math.min(cams.length, 3));
  s.cams = cams.map(cam => {
    const fig = document.createElement('figure');
    fig.innerHTML = `<video muted playsinline preload="auto"></video><figcaption>${esc(cam.replace(/^observation\.images\./, '').replace(/_/g, ' '))}</figcaption>`;
    $('pv-cams').appendChild(fig);
    return { cam, fig, video: fig.querySelector('video'), ...videoRef(v.task, info, ep, cam) };
  });
  setupControls(s);
  loadData(s, v.task, info, ep);
  try {
    await Promise.all(s.cams.map(async c => {
      const sg = await sign(c.path);
      if (s.closed) return;
      c.video.src = sg.url;
      c.video.playbackRate = s.speed;
      await new Promise((res, rej) => {
        c.video.onloadedmetadata = () => { c.video.currentTime = c.from; res(); };
        c.video.onerror = () => rej(new Error(c.video.error?.code === 4 ? 'This browser cannot decode AV1 video' : 'video error'));
      });
      c.video.onerror = () => { c.fig.dataset.err = 'video error'; };
    }));
    if (s.closed) return;
    $('pv-status').textContent = '';
    play(s, true);
  } catch (e) {
    if (s.closed) return;
    if (e instanceof AuthError || e instanceof GatedError) { $('player').close(); return showGate(e); }
    $('pv-status').textContent = e.message;
  }
  s.raf = requestAnimationFrame(() => tick(s));
}

// Frames: state per arm + per-frame subtask labels, from the episode's data parquet.
async function loadData(s, task, info, ep) {
  try {
    const path = task + '/' + fill(info.data_path, { chunk_index: ep['data/chunk_index'] ?? 0, file_index: ep['data/file_index'] ?? 0 });
    const file = await parquetFile(path);
    const metadata = await parquetMetadataAsync(file);
    const names = parquetSchema(metadata).children.map(c => c.element.name);
    const columns = ['episode_index', 'timestamp', 'observation.state', 'subtask'].filter(n => names.includes(n));
    const rows = (await parquetReadObjects({ file, metadata, columns, compressors })).filter(r => num(r.episode_index) === ep.episode_index);
    if (s.closed || !rows.length) return;
    const t0 = rows[0].timestamp;
    s.state = rows.map(r => [r.timestamp - t0, Array.from(r['observation.state'] || [], Number)]);
    let cur = null;
    for (const r of rows) {
      const label = (r.subtask || '').trim(), t = r.timestamp - t0;
      if (cur && cur.label === label) { cur.end = t; continue; }
      cur = { label, start: t, end: t };
      s.subtasks.push(cur);
    }
    s.subtasks = s.subtasks.filter(x => x.label);
    drawSubtasks(s);
    s.dirty = true;
  } catch (e) {
    if (!s.closed) $('pv-subtask').textContent = 'frame data: ' + e.message;
  }
}

function drawSubtasks(s) {
  const box = $('pv-subtasks');
  box.innerHTML = '';
  s.subtasks.forEach((x, i) => {
    const el = document.createElement('button');
    el.className = 'seg' + (i % 2 ? ' alt' : '');
    const end = s.subtasks[i + 1]?.start ?? Math.max(x.end, x.start);
    el.style.left = (100 * x.start / s.dur) + '%';
    el.style.width = (100 * Math.max(0, end - x.start) / s.dur) + '%';
    el.title = `${i + 1}. ${x.label} (${fmtTime(x.start)}–${fmtTime(end)})`;
    el.innerHTML = `<span>${i + 1}. ${esc(x.label)}</span>`;
    el.onclick = () => seek(s, x.start);
    box.appendChild(el);
  });
  s.segEls = [...box.children];
  s.curSeg = undefined;
}

function setupControls(s) {
  s.speed = +$('pv-speed').value || 1;
  $('pv-play').onclick = () => play(s, !s.playing);
  const bar = $('pv-seek');
  bar.max = String(s.dur);
  bar.oninput = () => { s.scrubbing = true; seek(s, +bar.value); };
  bar.onchange = () => { s.scrubbing = false; };
  $('pv-speed').onchange = () => { s.speed = +$('pv-speed').value; s.cams.forEach(c => { c.video.playbackRate = s.speed; }); };
  $('pv-total').textContent = fmtTime(s.dur);
  for (const side of ['left', 'right']) {
    const c = $(`pv-chart-${side}`);
    c.onclick = e => { const r = c.getBoundingClientRect(); seek(s, (e.clientX - r.left) / r.width * s.dur); };
  }
}

function play(s, on) {
  if (on && s.t >= s.dur - 0.05) seek(s, 0);
  s.playing = on;
  for (const c of s.cams) on ? c.video.play().catch(() => {}) : c.video.pause();
}

function seek(s, t) {
  s.t = Math.max(0, Math.min(t, s.dur));
  for (const c of s.cams) if (c.video.readyState) c.video.currentTime = c.from + s.t;
  s.dirty = true;
}

function tick(s) {
  if (s.closed) return;
  const main = s.cams.find(c => c.video.readyState >= 1);
  if (main && !s.scrubbing) {
    s.t = Math.max(0, main.video.currentTime - main.from);
    if (s.t >= s.dur && s.playing) { play(s, false); s.t = s.dur; }
    for (const c of s.cams) {
      if (c === main || !c.video.readyState) continue;
      if (Math.abs(c.video.currentTime - (c.from + s.t)) > 0.15) c.video.currentTime = c.from + s.t;
    }
  }
  $('pv-play').textContent = s.playing ? '❚❚' : '▶';
  if (!s.scrubbing) $('pv-seek').value = String(s.t);
  $('pv-time').textContent = fmtTime(s.t);
  const waiting = s.playing && s.cams.some(c => c.video.readyState < 3);
  if (!$('pv-status').textContent.includes('AV1')) $('pv-status').textContent = waiting ? 'buffering…' : '';
  if (s.subtasks.length) {
    let cur = -1;
    s.subtasks.forEach((x, i) => { if (x.start <= s.t + 1e-3) cur = i; });
    if (cur !== s.curSeg) {
      s.curSeg = cur;
      s.segEls?.forEach((el, i) => el.classList.toggle('on', i === cur));
      $('pv-subtask').textContent = cur < 0 ? `${s.subtasks.length} subtasks` : `▸ ${cur + 1}/${s.subtasks.length} · ${s.subtasks[cur].label}`;
    }
  }
  const now = performance.now();
  if (s.dirty || now - (s.chartAt || 0) > 80) { drawCharts(s); s.chartAt = now; s.dirty = false; }
  s.raf = requestAnimationFrame(() => tick(s));
}

function drawCharts(s) {
  const dims = s.state[0]?.[1].length || 0, half = Math.floor(dims / 2);
  [['left', 0], ['right', half]].forEach(([side, off]) => {
    const c = $(`pv-chart-${side}`);
    const dpr = devicePixelRatio || 1, w = c.clientWidth * dpr, h = c.clientHeight * dpr;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const pad = 4 * dpr, n = half;
    if (n) {
      for (let j = 0; j < n; j++) {
        let lo = Infinity, hi = -Infinity;
        for (const [, v] of s.state) { lo = Math.min(lo, v[off + j]); hi = Math.max(hi, v[off + j]); }
        // floor the range (≈ 8.5° / 15% gripper) so a joint that barely moves stays flat instead of plotting noise
        const floor = j === n - 1 ? 0.15 * Math.max(1, Math.abs(hi)) : 0.15;
        if (hi - lo < floor) { const mid = (hi + lo) / 2; lo = mid - floor / 2; hi = mid + floor / 2; }
        ctx.strokeStyle = JOINT_COLORS[j % JOINT_COLORS.length];
        ctx.lineWidth = 1.4 * dpr;
        ctx.setLineDash(j === n - 1 ? [4 * dpr, 3 * dpr] : []); // last dim per arm = gripper
        ctx.beginPath();
        // each joint scaled to its own range so small motions stay visible
        s.state.forEach(([t, v], k) => {
          const x = t / s.dur * w, y = h - pad - (v[off + j] - lo) / (hi - lo) * (h - 2 * pad);
          k ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        });
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    ctx.strokeStyle = '#e15759';
    ctx.lineWidth = 1.5 * dpr;
    const x = s.t / s.dur * w;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
  });
}

document.addEventListener('keydown', e => {
  const s = session;
  if (!s || !$('player').open || e.target.tagName === 'SELECT') return;
  if (e.key === ' ') { e.preventDefault(); play(s, !s.playing); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); seek(s, s.t + (e.shiftKey ? 10 : 2)); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(s, s.t - (e.shiftKey ? 10 : 2)); }
  else if (e.key === 'ArrowDown' || e.key === ']') { e.preventDefault(); $('pv-next').click(); }
  else if (e.key === 'ArrowUp' || e.key === '[') { e.preventDefault(); $('pv-prev').click(); }
});
$('player').addEventListener('close', closePlayer);
$('pv-close').onclick = () => $('player').close();

// ---------- routing ----------
async function route() {
  if (!token) return showGate();
  const task = decodeURIComponent(location.hash.replace(/^#\/?/, ''));
  route.current = task ? 'task' : 'overview';
  $('view-toggle').classList.toggle('hidden', !!task);
  $('overview').classList.toggle('hidden', !!task);
  $('task').classList.toggle('hidden', !task);
  try {
    if (task) { await renderTask(task); scrollTo(0, 0); }
    else { view = null; await renderOverview(); }
  } catch (e) {
    if (e instanceof AuthError || e instanceof GatedError) showGate(e); else msg(e.message);
  }
}

function showGate(err) {
  $('gate').classList.remove('hidden');
  $('top').classList.add('hidden');
  $('main').classList.add('hidden');
  $('gate-error').innerHTML = !err ? ''
    : err instanceof GatedError || err.message === '403'
      ? `This token's account has no access to WEB-Dataset yet. <a href="${HF}" target="_blank" rel="noreferrer">Request access on Hugging Face ↗</a>, then reload.`
      : `HF ${esc(err.message)}`;
  $('gate-token').focus();
}

$('gate-form').onsubmit = async e => {
  e.preventDefault();
  const value = $('gate-token').value.trim();
  if (!value) return;
  token = value;
  $('gate-error').textContent = '…';
  try {
    const tasks = await loadTasks();
    await (await hf(`${HF}/resolve/main/${enc(tasks[0].name)}/meta/info.json`)).arrayBuffer();
  } catch (err) { return showGate(err); }
  ls.set('hf_token', token);
  $('gate-token').value = '';
  start();
};

$('logout').onclick = async () => {
  ls.del('hf_token');
  try { await caches.delete(CACHE); } catch { /* ignore */ }
  location.hash = '';
  location.reload();
};

$('view-toggle').onclick = () => {
  state.view = state.view === 'table' ? 'grid' : 'table';
  ls.set('web-view', state.view);
  if (state.tasks) drawOverview(state.tasks);
};
$('sort').onchange = () => {
  if (route.current === 'task') { state.epSort = $('sort').value; ls.set('web-ep-sort', state.epSort); resetGrid(); }
  else { state.sort = $('sort').value; ls.set('web-sort', state.sort); drawOverview(state.tasks); }
};
let searchTimer;
$('search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { route.current === 'task' ? resetGrid() : state.tasks && drawOverview(state.tasks); }, 200);
};

function start() {
  $('gate').classList.add('hidden');
  $('top').classList.remove('hidden');
  $('main').classList.remove('hidden');
  route();
}
addEventListener('hashchange', () => { $('search').value = ''; if ($('player').open) $('player').close(); route(); });
if (token) start(); else showGate();
