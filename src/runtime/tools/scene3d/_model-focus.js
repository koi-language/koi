/**
 * FOCUS SESSIONS (25/11/2026, user: "ver foto, enviar ajuste, ver foto,
 * enviar ajuste… centrado en partes de la foto"): one Blender per model kept
 * open with the scene of its LAST build_model3d. Each tweak_model3d rebuilds
 * only the parts that changed, fits only their inventory items, and renders
 * only those items' boxes through the photo camera — seconds, not a build.
 * The session dies with the next full build (its scene is stale then) and
 * after a few idle minutes (Blender holds ~0.5 GB).
 */

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { ensureBlender, modelerScriptPath } from './_blender.js';
import { channel } from '../../io/channel.js';

const IDLE_MS = 5 * 60 * 1000;
const START_TIMEOUT_MS = 4 * 60 * 1000;
const CMD_TIMEOUT_MS = 2 * 60 * 1000;
const SESS = new Map();

function _touch(id, s) {
  clearTimeout(s.idle);
  s.idle = setTimeout(() => closeFocus(id), IDLE_MS);
  s.idle.unref?.();
}

/** End the model's focus session (a full build makes it stale). */
export function closeFocus(id) {
  const s = SESS.get(id);
  if (!s) return;
  SESS.delete(id);
  clearTimeout(s.idle);
  try { s.proc.stdin.write('{"op":"quit"}\n'); } catch { /* gone */ }
  const k = setTimeout(() => { try { s.proc.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
  k.unref?.();
}

/** The open session of the model's build [rev], started (its scene rebuilt) when needed. */
export async function focusSession(id, { args, rev, outDir }) {
  let s = SESS.get(id);
  if (s && s.rev === rev && !s.dead) {
    _touch(id, s);
    await s.ready;
    return s;
  }
  if (s) closeFocus(id);
  const { bin } = await ensureBlender({});
  fs.mkdirSync(outDir, { recursive: true });
  // The build's own flags, its outputs into the focus folder (never the rev's).
  const a = [...args];
  const oi = a.indexOf('--out');
  if (oi >= 0) a[oi + 1] = outDir;
  const argv = ['-b', '--factory-startup', '-noaudio', '-P', modelerScriptPath(), '--', ...a, '--serve'];
  const proc = spawn(bin, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
  s = { proc, rev, pending: new Map(), buf: '', log: '', dead: false, n: 0 };
  s.ready = new Promise((res, rej) => { s.readyOk = res; s.readyFail = rej; });
  s.ready.catch(() => {});
  const onLine = (ln) => {
    if (!ln.startsWith('[focus] ')) return;
    let msg;
    try { msg = JSON.parse(ln.slice(8)); } catch { return; }
    if (msg.ready) { s.readyOk(); return; }
    const w = s.pending.get(msg.id);
    if (w) { s.pending.delete(msg.id); w.resolve(msg); }
  };
  proc.stdout.on('data', (d) => {
    s.log = (s.log + d).slice(-12000);
    s.buf += d;
    const lines = s.buf.split('\n');
    s.buf = lines.pop();
    for (const ln of lines) onLine(ln);
  });
  proc.stderr.on('data', (d) => { s.log = (s.log + d).slice(-12000); });
  proc.on('close', (code) => {
    s.dead = true;
    if (SESS.get(id) === s) SESS.delete(id);
    clearTimeout(s.idle);
    const tb = s.log.lastIndexOf('Traceback');
    const err = new Error(`focus session ended (exit ${code}): ${tb >= 0 ? s.log.slice(tb, tb + 1200) : s.log.slice(-800)}`);
    s.readyFail(err);
    for (const w of s.pending.values()) w.reject(err);
    s.pending.clear();
  });
  SESS.set(id, s);
  _touch(id, s);
  channel.log('model3d', `focus session for ${id}: rebuilding the scene of rev ${rev}`);
  const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, START_TIMEOUT_MS);
  try {
    await s.ready;
  } finally {
    clearTimeout(t);
  }
  return s;
}

/** Send one command to the session; resolves with its answer. */
export function focusSend(id, s, cmd) {
  s.n += 1;
  const cid = `t${s.n}`;
  _touch(id, s);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      s.pending.delete(cid);
      reject(new Error('focus command timed out'));
      closeFocus(id);
    }, CMD_TIMEOUT_MS);
    s.pending.set(cid, {
      resolve: (v) => { clearTimeout(t); resolve(v); },
      reject: (e) => { clearTimeout(t); reject(e); },
    });
    try {
      s.proc.stdin.write(`${JSON.stringify({ ...cmd, id: cid })}\n`);
    } catch (e) {
      clearTimeout(t);
      s.pending.delete(cid);
      reject(e);
    }
  });
}

/** [photo crop | model crop | both blended], one row per item: the focus image. */
export async function focusSheet(rows, photo, out, gridImg = null) {
  const sharp = (await import('sharp')).default;
  const H = 300;
  const meta = await sharp(photo).metadata();
  const comps = [];
  let y = 0;
  let width = 0;
  const label = (t, w) => Buffer.from(`<svg width="${w}" height="24"><rect width="100%" height="100%" fill="#202020"/>`
    + `<text x="6" y="17" font-family="Helvetica,Arial" font-size="13" fill="#f0f0f0">${String(t).replace(/[&<>]/g, '').slice(0, 70)}</text></svg>`);
  for (const r of rows) {
    if (!r.render || !fs.existsSync(r.render)) continue;
    const [x0, y0, x1, y1] = r.crop;
    const left = Math.max(0, Math.floor(x0 * meta.width));
    const top = Math.max(0, Math.floor(y0 * meta.height));
    const cw = Math.max(1, Math.min(meta.width - left, Math.round((x1 - x0) * meta.width)));
    const ch = Math.max(1, Math.min(meta.height - top, Math.round((y1 - y0) * meta.height)));
    const W = Math.max(40, Math.min(520, Math.round(H * cw / ch)));
    const ph = await sharp(photo).extract({ left, top, width: cw, height: ch }).resize(W, H, { fit: 'fill' }).png().toBuffer();
    const md = await sharp(r.render).resize(W, H, { fit: 'fill' }).flatten({ background: '#000000' }).png().toBuffer();
    const blend = await sharp(ph).composite([{ input: await sharp(md).ensureAlpha(0.5).png().toBuffer(), blend: 'over' }]).png().toBuffer();
    // 4th panel: the photo's perspective grid there, with this part's 3D box as it is NOW.
    let gp = null;
    if (gridImg && fs.existsSync(gridImg)) {
      try {
        const gm = await sharp(gridImg).metadata();
        const gl = Math.max(0, Math.floor(x0 * gm.width));
        const gt = Math.max(0, Math.floor(y0 * gm.height));
        const gw = Math.max(1, Math.min(gm.width - gl, Math.round((x1 - x0) * gm.width)));
        const gh = Math.max(1, Math.min(gm.height - gt, Math.round((y1 - y0) * gm.height)));
        gp = await sharp(gridImg).extract({ left: gl, top: gt, width: gw, height: gh }).resize(W, H, { fit: 'fill' }).png().toBuffer();
      } catch { gp = null; }
    }
    const n = gp ? 4 : 3;
    comps.push({ input: label(r.title, n * W + (n - 1) * 6), left: 0, top: y });
    comps.push({ input: ph, left: 0, top: y + 24 }, { input: md, left: W + 6, top: y + 24 }, { input: blend, left: 2 * W + 12, top: y + 24 });
    if (gp) comps.push({ input: gp, left: 3 * W + 18, top: y + 24 });
    y += H + 24 + 8;
    width = Math.max(width, n * W + (n - 1) * 6);
  }
  if (!comps.length) return null;
  await sharp({ create: { width, height: y, channels: 3, background: '#000000' } }).composite(comps).png().toFile(out);
  return out;
}

export function focusDir(modelDirPath) {
  return path.join(modelDirPath, 'focus');
}
