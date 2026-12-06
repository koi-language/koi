/**
 * Ready-made 3D assets for the modeler (pilot, 25/11/2026): instead of
 * building a chair, a barrel or a lantern from kit pieces, a part of kind
 * `asset` names what it is ("rush seat chair") and the tool takes the
 * closest model of the libraries — Poly Haven (~500 CC0, real-scale,
 * textured) and a curated part of Objaverse (~6,400 Sketchfab models with a
 * commercial licence, CC0 / CC-BY / CC-BY-SA, the best liked of ~195
 * set-dressing categories; arbitrary scale, so the part gives its height) —
 * downloads it once to a local cache and places / fits it like any other part. The chosen asset id is written back into the part's args, so
 * later builds keep the same one.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { channel } from '../../io/channel.js';

const API = 'https://api.polyhaven.com';
const UA = 'Braxil-modeler';
const ROOT = path.join(os.homedir(), '.koi', 'assets', 'polyhaven');
const OV_ROOT = path.join(os.homedir(), '.koi', 'assets', 'objaverse');
const OV_HF = 'https://huggingface.co/datasets/allenai/objaverse/resolve/main/';
const CATALOG_TTL_MS = 7 * 24 * 3600 * 1000;

const STOP = new Set(['a', 'an', 'the', 'of', 'with', 'on', 'in', 'and', 'for', 'by', 'at', 'to', 'from', 'old', 'small', 'big', 'large']);

async function _json(url, timeoutMs = 30000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** Poly Haven's catalog { id: { name, tags, categories, dimensions (mm), polycount } }, cached a week. */
async function _polyhaven() {
  const file = path.join(ROOT, 'catalog.json');
  try {
    if (Date.now() - fs.statSync(file).mtimeMs < CATALOG_TTL_MS) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* not cached yet */ }
  try {
    const cat = await _json(`${API}/assets?t=models`);
    fs.mkdirSync(ROOT, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cat), 'utf8');
    return cat;
  } catch (e) {
    // Offline: an old catalog is better than none.
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    throw e;
  }
}

/** The curated Objaverse catalog (uid: { cat, name, tags, desc, thumb, faces, path, license, author, url }). */
function _objaverse() {
  try {
    return JSON.parse(fs.readFileSync(path.join(OV_ROOT, 'catalog.json'), 'utf8'));
  } catch {
    return {};
  }
}

let _CAT = null;
/** Both libraries as one catalog: Poly Haven ids as they are, Objaverse as "ov_<uid>". */
export async function assetCatalog() {
  if (_CAT) return _CAT;
  const out = {};
  let ph = {};
  try { ph = await _polyhaven(); } catch (e) { channel.log('model3d', `Poly Haven unavailable: ${e.message}`); }
  for (const [id, a] of Object.entries(ph)) out[id] = { ...a, source: 'polyhaven' };
  for (const [uid, a] of Object.entries(_objaverse())) {
    out[`ov_${uid}`] = {
      source: 'objaverse', name: a.name || a.cat, kind: String(a.cat || '').replace(/_\(.*?\)/g, '').replace(/_/g, ' '),
      tags: a.tags || [], description: a.desc || '', thumbnail_url: a.thumb, polycount: a.faces || 0,
      path: a.path, license: a.license, author: a.author, url: a.url, quality: a.score || 0,
    };
  }
  if (!Object.keys(out).length) throw new Error('no asset catalog');
  _CAT = out;
  return out;
}

function _words(s) {
  return String(s || '').toLowerCase().replace(/[_\-/]+/g, ' ').replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/).filter((w) => w && !STOP.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

/** The library's best matches for [query]: [{ id, name, score, dims: [w, d, h] m }]. */
export function searchAssets(catalog, query, n = 5) {
  const q = _words(query);
  if (!q.length) return [];
  const head = q[q.length - 1];
  const out = [];
  for (const [id, a] of Object.entries(catalog || {})) {
    // What it IS: Poly Haven's name, Objaverse's LVIS category (its Sketchfab name is often noise).
    const nameW = new Set((a.source === 'objaverse' ? _words(a.kind) : [..._words(a.name), ..._words(id)]).filter((w) => !/^\d+$/.test(w)));
    const tagW = new Set([...(a.tags || []), ...(a.categories || []), a.category || '', a.description || '',
      a.source === 'objaverse' ? a.name || '' : ''].flatMap(_words));
    let score = 0;
    for (const w of q) score += nameW.has(w) ? 2 : tagW.has(w) ? 1 : 0;
    // The head noun ("chair" of "rush seat chair") must be what it IS.
    if (!nameW.has(head) && !tagW.has(head)) continue;
    if (nameW.has(head)) score += 2;
    // One thing asked, a group in the name ("Wooden Barrels 01" for "wooden barrel"): last.
    const rawHead = String(query).toLowerCase().split(/[^a-z]+/).filter(Boolean).pop() || '';
    if (!rawHead.endsWith('s') && new RegExp(`\\b${head}(e?s)\\b`).test(String(a.name).toLowerCase().replace(/_/g, ' '))) score -= 3;
    if (score <= 0) continue;
    const dims = Array.isArray(a.dimensions) ? a.dimensions.map((v) => Math.round(v) / 1000) : null;
    // Poly Haven first on a tie: real scale, clean topology, PBR textures.
    if (a.source === 'polyhaven') score += 0.5;
    out.push({ id, name: a.name, score, quality: a.quality || 0, polycount: a.polycount || 0, dims, source: a.source,
      thumb: a.thumbnail_url || `https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=256&height=256` });
  }
  out.sort((x, y) => y.score - x.score || y.quality - x.quality || x.polycount - y.polycount);
  return out.slice(0, n);
}

/** The asset's glTF (1k textures) in the local cache, downloaded once. */
export async function fetchAsset(id, entry) {
  if (entry?.source === 'objaverse') {
    const dest = path.join(OV_ROOT, 'glbs', `${id.slice(3)}.glb`);
    if (fs.existsSync(dest)) return dest;
    const res = await fetch(OV_HF + entry.path, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw new Error(`asset ${id}: HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
    fs.renameSync(`${dest}.part`, dest);
    channel.log('model3d', `asset ${id} downloaded`);
    return dest;
  }
  const dir = path.join(ROOT, id);
  const done = path.join(dir, '.complete');
  if (fs.existsSync(done)) return fs.readFileSync(done, 'utf8');
  const files = await _json(`${API}/files/${encodeURIComponent(id)}`);
  const g = files?.gltf?.['1k']?.gltf || files?.gltf?.['2k']?.gltf;
  if (!g?.url) throw new Error(`asset ${id}: no glTF download`);
  fs.mkdirSync(dir, { recursive: true });
  const all = [[path.basename(new URL(g.url).pathname), g.url], ...Object.entries(g.include || {}).map(([rel, f]) => [rel, f.url])];
  await Promise.all(all.map(async ([rel, url]) => {
    const dest = path.join(dir, rel);
    if (!dest.startsWith(dir + path.sep)) throw new Error(`asset ${id}: bad path ${rel}`);
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`asset ${id}: HTTP ${res.status}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  }));
  const main = path.join(dir, all[0][0]);
  fs.writeFileSync(done, main, 'utf8');
  channel.log('model3d', `asset ${id} downloaded`);
  return main;
}

/**
 * Resolve every `asset` part: pick its library model (args.id, or the best
 * match for args.query), download it, and set args.file (the local glTF) and
 * args.id (kept for later builds). Returns { errors, picks: [{ part, id, name, dims, alternatives }] }.
 */
export async function resolveAssets(parts) {
  const todo = (parts || []).filter((p) => p?.kind === 'asset');
  if (!todo.length) return { errors: [], picks: [] };
  let catalog;
  try {
    catalog = await assetCatalog();
  } catch (e) {
    return { errors: [`the asset library is unavailable (${e.message}): build these parts from kit pieces instead`], picks: [] };
  }
  const errors = [];
  const picks = [];
  await Promise.all(todo.map(async (p) => {
    const a = p.args || (p.args = {});
    const query = a.query || a.id || p.id;
    if (!(Number(a.height) > 0) && !(Array.isArray(a.size) && a.size.length === 3)) {
      errors.push(`${p.id}: an asset needs its REAL size: args.height (metres, as you read it in the photo: a chair ~0.95, a table ~0.78, a barrel ~0.9) or args.size [w, d, h] — library models come at any scale`);
      return;
    }
    // The best of EACH library, interleaved (Poly Haven's +0.5 would otherwise fill the sheet).
    const all = searchAssets(catalog, query, 40);
    const ph = all.filter((h) => h.source === 'polyhaven');
    const ov = all.filter((h) => h.source !== 'polyhaven');
    const hits = [];
    for (let i = 0; hits.length < 8 && (i < ph.length || i < ov.length); i++) {
      if (i < 4 && ph[i]) hits.push(ph[i]);
      if (ov[i]) hits.push(ov[i]);
    }
    hits.splice(8);
    hits.sort((x, y) => y.score - x.score);
    // A pinned id, or the unique id it starts (the sheet shows Objaverse ids short).
    if (a.id && !catalog[a.id]) {
      const m = Object.keys(catalog).filter((k) => k.startsWith(String(a.id)));
      if (m.length === 1) a.id = m[0];
    }
    const pinned = !!(a.id && catalog[a.id]);
    const id = pinned ? a.id : hits[0]?.id;
    if (!id) {
      errors.push(`${p.id}: no library asset matches "${query}" — name what it is in plain English (its head noun last: "rush seat chair", "wooden barrel", "oil lantern"), or build it from kit pieces`);
      return;
    }
    if (!pinned) {
      // NEVER the search's own pick (user rule 25/11/2026: nothing from the
      // library that is not extremely like the photo): only an id the agent
      // pinned after LOOKING at the candidates. Until then the part is not built.
      delete a.file;
      picks.push({
        part: p.id, pending: true,
        candidates: hits.slice(0, 8).map((h) => ({ id: h.id, thumb: h.thumb })),
        alternatives: hits.slice(0, 8).map((h) => `${h.id} (${h.name})`),
      });
      return;
    }
    try {
      const c = catalog[id];
      a.file = await fetchAsset(id, c);
      a.id = id;
      picks.push({
        part: p.id, id, name: c?.name, source: c?.source,
        ...(c?.source === 'objaverse' ? { credit: `"${c.name}" by ${c.author} (${c.url}), ${c.license === 'cc0' ? 'CC0' : `CC-${c.license.toUpperCase()}`}` } : {}),
        dims: Array.isArray(c?.dimensions) ? c.dimensions.map((v) => Math.round(v) / 1000) : undefined,
        ...(a.query ? { alternatives: hits.filter((h) => h.id !== id).slice(0, 4).map((h) => `${h.id} (${h.name})`) } : {}),
      });
    } catch (e) {
      errors.push(`${p.id}: asset ${id} could not be downloaded (${e.message})`);
    }
  }));
  return { errors, picks };
}

/**
 * A contact sheet for the agent: per asset part, the photo's crop of its
 * item, then the library's candidates (thumbnail + id). The agent looks and
 * pins the closest with `args.id`. rows: [{ part, photo, box: [x0,y0,x1,y1] (0..1),
 * candidates: [{ id, thumb }] }]. Returns the PNG path or null.
 */
export async function assetSheet(rows, out) {
  if (!rows.length) return null;
  const sharp = (await import('sharp')).default;
  const C = 200;
  const LBL = 28;
  const ncol = 1 + Math.max(...rows.map((r) => r.candidates.length));
  const comps = [];
  const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const label = (t, w) => Buffer.from(`<svg width="${w}" height="${LBL}"><rect width="100%" height="100%" fill="#202020"/>`
    + `<text x="6" y="19" font-family="Helvetica,Arial" font-size="14" fill="#f0f0f0">${esc(t).slice(0, 30)}</text></svg>`);
  for (const [ri, r] of rows.entries()) {
    const y = ri * (C + LBL);
    try {
      const meta = await sharp(r.photo).metadata();
      const [x0, y0, x1, y1] = r.box;
      const left = Math.max(0, Math.floor(x0 * meta.width));
      const top = Math.max(0, Math.floor(y0 * meta.height));
      const width = Math.max(1, Math.min(meta.width - left, Math.ceil((x1 - x0) * meta.width)));
      const height = Math.max(1, Math.min(meta.height - top, Math.ceil((y1 - y0) * meta.height)));
      const crop = await sharp(r.photo).extract({ left, top, width, height })
        .resize(C, C, { fit: 'contain', background: '#000000' }).png().toBuffer();
      comps.push({ input: crop, left: 0, top: y }, { input: label(`PHOTO: ${r.part}`, C), left: 0, top: y + C });
    } catch { /* no crop: candidates only */ }
    await Promise.all(r.candidates.map(async (c, ci) => {
      try {
        const res = await fetch(c.thumb, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) return;
        const img = await sharp(Buffer.from(await res.arrayBuffer())).resize(C, C, { fit: 'contain', background: '#ffffff' }).png().toBuffer();
        comps.push({ input: img, left: (ci + 1) * C, top: y }, { input: label(c.id.startsWith('ov_') ? c.id.slice(0, 11) : c.id, C), left: (ci + 1) * C, top: y + C });
      } catch { /* skip that one */ }
    }));
  }
  await sharp({ create: { width: ncol * C, height: rows.length * (C + LBL), channels: 3, background: '#000000' } })
    .composite(comps).png().toFile(out);
  return out;
}
