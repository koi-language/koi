/**
 * What an AI model can read off a reference photo for the modeler, once per
 * photo (cached in the model's folder):
 *   - DEPTH (Depth Anything v2): a relative depth map — where each pixel is,
 *     near or far — so the tool places parts that do not stand on the floor
 *     (a lamp on a wall, a beam, a shelf) at their real distance.
 *   - MASKS (SAM 3, text-prompted): the exact outline of each inventory part
 *     in the photo, so the part fits judge against the part itself, not a box
 *     drawn by eye.
 * Both go through the Koi gateway (`/fal/raw`, the user's session) and are
 * optional: any failure leaves the build to the drawn boxes and the floor.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { channel } from '../../io/channel.js';

const DEPTH_MODEL = 'fal-ai/image-preprocessors/depth-anything/v2';
const SAM3_MODEL = 'fal-ai/sam-3/image';

function _hash(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
}

function _dataUrl(file) {
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
}

async function _gateway(body, timeoutMs) {
  const { getGatewayBase, getAuthHeaders } = await import('../../llm/providers/gateway.js');
  const res = await fetch(`${getGatewayBase()}/fal/raw`, {
    method: 'POST',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function _download(url, dest) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

/** The photo's depth map (PNG, brighter = nearer), cached; null on failure. */
export async function photoDepth(photo, cacheDir) {
  try {
    const st = fs.statSync(photo);
    const out = path.join(cacheDir, `depth-${_hash(`${path.resolve(photo)}:${st.size}:${st.mtimeMs}`)}.png`);
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(cacheDir, { recursive: true });
    const r = await _gateway({ model: DEPTH_MODEL, image_url: _dataUrl(photo), sync_mode: true }, 120000);
    // Through its gateway adapter: { images: [{ url }] } (raw fal: { image: { url } }).
    const url = r?.images?.[0]?.url || r?.image?.url;
    if (!url) throw new Error('no depth image');
    await _download(url, out);
    channel.log('model3d', `depth map of ${path.basename(photo)} ready`);
    return out;
  } catch (e) {
    channel.log('model3d', `depth map unavailable (${e.message}): placing by the floor only`);
    return null;
  }
}

/** The masks (PNG paths) SAM 3 finds for [prompt] in the photo, cached; [] on failure. */
export async function photoMasks(photo, prompt, cacheDir) {
  try {
    const st = fs.statSync(photo);
    const key = _hash(`${path.resolve(photo)}:${st.size}:${st.mtimeMs}:${prompt}`);
    const listFile = path.join(cacheDir, `masks-${key}.json`);
    if (fs.existsSync(listFile)) return JSON.parse(fs.readFileSync(listFile, 'utf8')).filter((p) => fs.existsSync(p));
    fs.mkdirSync(cacheDir, { recursive: true });
    const r = await _gateway({ model: SAM3_MODEL, image_url: _dataUrl(photo), prompt, sync_mode: true, apply_mask: false }, 60000);
    // Through its gateway adapter: { images: [{ url }, ...] } = the masks
    // (raw fal: { masks: [{ url }], image }).
    const urls = [];
    for (const m of [...(r?.images || []), ...(r?.masks || [])]) if (m?.url && !urls.includes(m.url)) urls.push(m.url);
    if (!urls.length && r?.image?.url) urls.push(r.image.url);
    const out = [];
    for (const [i, u] of urls.slice(0, 6).entries()) out.push(await _download(u, path.join(cacheDir, `mask-${key}-${i}.png`)));
    fs.writeFileSync(listFile, JSON.stringify(out), 'utf8');
    return out;
  } catch (e) {
    channel.log('model3d', `masks for "${prompt}" unavailable (${e.message})`);
    return [];
  }
}

/** Does the mask lie (60 %+ of it) inside [box] (0..1, y down, +12 % margin)? */
async function _inBox(maskPath, box) {
  if (!Array.isArray(box) || box.length !== 4) return true;
  try {
    const sharp = (await import('sharp')).default;
    const { data, info } = await sharp(maskPath).resize(160, 90, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const mx = (box[2] - box[0]) * 0.12, my = (box[3] - box[1]) * 0.12;
    let all = 0, inside = 0;
    for (let i = 0; i < info.width * info.height; i++) {
      if (data[i] < 128) continue;
      all++;
      const u = (i % info.width + 0.5) / info.width, v = (Math.floor(i / info.width) + 0.5) / info.height;
      if (u >= box[0] - mx && u <= box[2] + mx && v >= box[1] - my && v <= box[3] + my) inside++;
    }
    return all > 0 && inside / all >= 0.6;
  } catch {
    return false;
  }
}

/** For every inventory item of a photo, its candidate masks (in parallel, 4 at a time). */
export async function inventoryMasks(photoByRef, checklist, cacheDir) {
  const out = {};
  const jobs = checklist.filter((c) => c?.item && Array.isArray(c.box) && photoByRef[c.ref || 0]);
  for (let i = 0; i < jobs.length; i += 4) {
    await Promise.all(jobs.slice(i, i + 4).map(async (c) => {
      // The prompt: the item's own words, without our qualifiers.
      // SAM 3 finds plain nouns, not descriptions ("lower stair flight with
      // balusters" finds nothing, "stair" does): the full words first, then
      // shorter — without the "with / on / by …" clause, then the last two
      // words, then the head noun.
      const full = String(c.item).replace(/[_-]+/g, ' ').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
      const core = full.replace(/\s+(with|on|in|by|of|at|under|near|above|behind|from|against)\s.*$/i, '').trim();
      const w = core.split(' ');
      // Last: the kit kind its parts are built with (stairs, door, table…).
      const kinds = (c.kinds || []).filter((k) => !['box', 'room', 'cylinder', 'sweep', 'lathe', 'repeat'].includes(k)).map((k) => String(k).replace(/_/g, ' '));
      const tries = [...new Set([full, core, w.slice(-2).join(' '), w.slice(-1)[0], ...kinds].filter((x) => x && x.length > 2))];
      // A prompt's masks count only INSIDE the item's box on the photo
      // ("door" found the salon's door, not the street door in the box):
      // otherwise the next, more general prompt is tried.
      let got = [];
      for (const prompt of tries) {
        const all = await photoMasks(photoByRef[c.ref || 0], prompt, cacheDir);
        got = [];
        for (const p of all) if (await _inBox(p, c.box)) got.push(p);
        if (got.length) break;
      }
      out[c.item] = got;
    }));
  }
  return out;
}
