/**
 * scene3d_live — the REAL Blender viewport, live, for the GUI.
 *
 * Starts Blender with its UI (the viewport only exists in a UI session) but
 * with its window pushed off-screen, builds the scene, and streams what its
 * viewport draws (Workbench clay or EEVEE) as raw RGBA frames over a local
 * socket — no video files. The GUI drives it with JSON lines (shot / seek /
 * play / free camera / pick / engine). One session per scene; `stop` (or a
 * new `start`) ends it.
 */

import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { spawn } from 'child_process';
import crypto from 'crypto';
import { readScene, writeScene, normalizeScene, renderScene, renderDir, cleanId, syncLinks, storyboardPath, stripPlan, finishStrip, lookToPng } from './_store.js';
import { stampSources, refreshPrevizFlags } from './_previz-sync.js';
import { channel } from '../../io/channel.js';
import { ensureBlender, builderScriptPath, liveSurfaceLib } from './_blender.js';
import { takeSlot, LIVE_SLOTS } from './_blender-pool.js';
import { addonsEnv, addonsSignature } from './_blender-addons.js';
import { readDocJson, stringifyDocJson } from '../../state/project-paths.js';
import { withDialogueSpeech } from './_dialogue-speech.js';

const _sessions = new Map(); // "<sceneId>#<slot>" → { proc, port, ctl }

/**
 * The engine's own link to a live session (`ctl`: never a view, never the
 * stage). It asks for timeline filmstrips, which the session draws in its
 * idle moments — a few ms a frame, with the scene already loaded, instead
 * of a separate Blender per strip.
 */
function _ctlLink(s, sceneId) {
  if (s.ctl) return s.ctl;
  const sock = net.createConnection({ host: '127.0.0.1', port: s.port });
  const ctl = { sock, waiting: new Map(), pongAt: Date.now(), replies: new Map(), looks: new Map() }; // raw path → { shotId, plan }
  s.ctl = ctl;
  let buf = Buffer.alloc(0);
  sock.on('connect', () => sock.write(JSON.stringify({ cmd: 'ctl' }) + '\n'));
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 16) {
      const len = buf.readUInt32LE(12);
      if (buf.length < 16 + len) break;
      const magic = buf.toString('latin1', 0, 4);
      const body = buf.subarray(16, 16 + len);
      buf = buf.subarray(16 + len);
      if (magic !== 'BRXJ') continue;
      let m;
      try { m = JSON.parse(body.toString('utf8')); } catch { continue; }
      if (m.type === 'pong') ctl.pongAt = Date.now();
      if ((m.type === 'exec_result' || m.type === 'anim_done') && ctl.replies.has(m.rid)) {
        ctl.replies.get(m.rid)(m);
        ctl.replies.delete(m.rid);
        continue;
      }
      if (m.type === 'strip_done' && ctl.looks.has(m.out)) {
        ctl.looks.get(m.out)(m);
        ctl.looks.delete(m.out);
        continue;
      }
      if (m.type !== 'strip_done') continue;
      const w = ctl.waiting.get(m.out);
      if (!w) continue;
      ctl.waiting.delete(m.out);
      if (m.skipped) { fs.rmSync(m.out, { force: true }); continue; }
      finishStrip(sceneId, w.shotId, m.out, w.plan)
        .catch((e) => channel.log('scene3d', `strip ${sceneId}/${w.shotId}: ${e.message}`));
    }
  });
  const drop = () => {
    if (s.ctl === ctl) s.ctl = null;
    for (const raw of ctl.waiting.keys()) fs.rmSync(raw, { force: true });
    ctl.waiting.clear();
  };
  sock.on('error', drop);
  sock.on('close', drop);
  return ctl;
}

/**
 * Filmstrips for the shots of a scene that lack one (all of them by
 * default), drawn by its running live session. Each request carries the
 * shot's camera as saved: a session still showing an older version skips
 * it (it is about to restart, and its start asks again). No session: the
 * timeline shows the review sheet until one runs.
 */
export function requestStrips(sceneId, shotIds = null) {
  const id = cleanId(sceneId);
  const s = _sessions.get(`${id}#main`);
  const scene = s && readScene(id);
  if (!scene) return 0;
  const ctl = _ctlLink(s, id);
  const dir = renderDir(id);
  let n = 0;
  for (const sh of scene.shots || []) {
    if (shotIds && !shotIds.includes(sh.id)) continue;
    const plan = stripPlan(scene, sh);
    if (fs.existsSync(plan.strip)) continue;
    const raw = path.join(dir, `.strip-${sh.id}-${plan.hash}.rgba`);
    if (ctl.waiting.has(raw)) continue;
    ctl.waiting.set(raw, { shotId: sh.id, plan });
    ctl.sock.write(JSON.stringify({
      cmd: 'strip', shot: sh.id, out: raw, times: plan.times, w: plan.w, h: plan.h,
      expect: { keyframes: sh.keyframes ?? null, camera: sh.camera ?? null },
    }) + '\n');
    n++;
  }
  return n;
}

function _freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * Pool of Blenders. A stopped session's process is PARKED instead of killed,
 * and the next start of any scene takes it over (`load`: the builder runs
 * again in that process on the new scene — no launch, shaders already
 * compiled). Every one of them, live or parked, holds a slot of THE
 * Blender pool (_blender-pool.js) from its launch until it exits: at most
 * LIVE_SLOTS processes in all, live + parked, and never past the pool's
 * machine-wide cap.
 */
const MAX_BLENDERS = LIVE_SLOTS;
const _parked = []; // { proc, port, log }

const _gone = (proc) => proc.exitCode != null || proc.signalCode != null;

/** SIGTERM, then SIGKILL: a frozen Blender does not honour the polite one. */
function _kill(proc) {
  if (_gone(proc)) return;
  try { proc.kill('SIGTERM'); } catch { /* gone */ }
  setTimeout(() => {
    if (_gone(proc)) return;
    channel.log('scene3d', `Blender ${proc.pid} ignored SIGTERM: SIGKILL`);
    try { proc.kill('SIGKILL'); } catch { /* gone */ }
  }, 3000).unref();
}

/** Does this Blender's loop answer? Parked ones are checked before reuse. */
function _ping(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(JSON.stringify({ cmd: 'ping' }) + '\n');
    });
    const done = (ok) => {
      clearTimeout(t);
      sock.destroy();
      resolve(ok);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    sock.on('data', () => done(true));
    sock.on('error', () => done(false));
    sock.on('close', () => done(false));
  });
}

/**
 * A live session whose loop stops answering is frozen: no frames, no commands,
 * and its socket stays open, so nothing else notices. Killed here, the views
 * lose the socket, find nobody on the port and start a new Blender.
 */
const PING_EVERY_MS = 10000;
const FROZEN_AFTER_MS = 60000; // a long shader compile is not a freeze
let _watchdog = null;
function _watchSessions() {
  _watchdog ??= setInterval(() => {
    for (const [key, s] of _sessions) {
      if (!s.ready) continue;
      const ctl = _ctlLink(s, key.split('#')[0]);
      if (Date.now() - ctl.pongAt > FROZEN_AFTER_MS) {
        channel.log('scene3d', `live ${key}: frozen (no answer in ${FROZEN_AFTER_MS / 1000} s): killing Blender ${s.proc.pid}`);
        _stop(key, { park: false });
        continue;
      }
      try { ctl.sock.write(JSON.stringify({ cmd: 'ping' }) + '\n'); } catch { /* reconnects next round */ }
    }
  }, PING_EVERY_MS);
  _watchdog.unref();
}

function _stop(sceneId, { park = true } = {}) {
  const s = _sessions.get(sceneId);
  if (!s) return false;
  _sessions.delete(sceneId);
  try { s.ctl?.sock.destroy(); } catch { /* closed */ }
  if (park && s.proc.exitCode == null && !s.proc.killed) {
    _parked.push({ proc: s.proc, port: s.port, log: s.log, addons: s.addons, sig: s.sig });
    while (_parked.length && _sessions.size + _parked.length > MAX_BLENDERS) _kill(_parked.shift().proc);
  } else {
    _kill(s.proc);
  }
  return true;
}

/**
 * The pool is full: free a live slot. A parked Blender goes first, else the
 * live session started longest ago (killed, not parked: its views find nobody
 * on the port and reconnect when they show it again). Resolves once that
 * process has exited (its slot is back); false when there is nothing to stop.
 */
function _evictFor(key) {
  return () => {
    let proc = null;
    while (_parked.length && !proc) {
      const p = _parked.shift();
      if (!_gone(p.proc)) proc = p.proc;
    }
    if (proc) {
      channel.log('scene3d', `pool full: parked Blender ${proc.pid} stopped for ${key}`);
    } else {
      const oldest = [..._sessions.keys()].find((k) => k !== key);
      if (!oldest) return Promise.resolve(false);
      proc = _sessions.get(oldest).proc;
      channel.log('scene3d', `pool full: live ${oldest} stopped for ${key}`);
      _stop(oldest, { park: false });
    }
    return new Promise((resolve) => {
      if (_gone(proc)) return resolve(true);
      proc.once('exit', () => resolve(true));
      _kill(proc);
    });
  };
}

function _killNow(proc) {
  try { proc.kill('SIGKILL'); } catch { /* gone */ }
}

process.on('exit', () => {
  // No timers at exit: SIGKILL right away, or a frozen one outlives the app.
  for (const s of _sessions.values()) _killNow(s.proc);
  for (const p of _parked.splice(0)) _killNow(p.proc);
});

/** Wait for a (re)built live session: its "live on" line, or a failure. */
// A sequence is ONE world (every place, a minute of action): building it
// takes seconds, not milliseconds. Pool reload + fresh start stay inside the
// GUI's two-minute wait.
function _waitReady(proc, log, timeoutMs = 75000) {
  return new Promise((resolve) => {
    let buf = '';
    const done = (r) => {
      clearTimeout(t);
      proc.stdout.off('data', on);
      proc.stderr.off('data', on);
      proc.off('exit', onExit);
      resolve(r);
    };
    const t = setTimeout(() => done({ ok: false, log: buf }), timeoutMs);
    const on = (d) => {
      buf += d;
      if (buf.includes('[scene3d] live on')) done({ ok: true });
      else if (buf.includes('Traceback')) done({ ok: false, log: buf });
    };
    const onExit = () => done({ ok: false, log: buf });
    proc.stdout.on('data', on);
    proc.stderr.on('data', on);
    proc.on('exit', onExit);
  });
}

/** A parked Blender, rebuilt on [snap]; null when none could take it.
 *  One parked with this very scene ([sig]: same content, same builder)
 *  still holds it built: it is taken as it is, with no rebuild (a sequence's
 *  world takes seconds to build; reopening it is then instant). */
async function _fromPool(snap, sig) {
  for (let i = _parked.length - 1; sig && i >= 0; i--) {
    const p = _parked[i];
    if (p.sig !== sig) continue;
    _parked.splice(i, 1);
    if (!_gone(p.proc) && (p.addons || '') === addonsSignature() && await _ping(p.port)) {
      p.kept = true;
      return p;
    }
    _kill(p.proc);
  }
  while (_parked.length) {
    const p = _parked.pop(); // the most recent: its shaders are the freshest
    if (_gone(p.proc)) continue;
    // Started with another set of the user's Blender add-ons (Settings > 3D):
    // they load only at start, so it cannot take this scene.
    if ((p.addons || '') !== addonsSignature()) {
      _kill(p.proc);
      continue;
    }
    if (!await _ping(p.port)) {
      channel.log('scene3d', `pooled Blender ${p.proc.pid} on :${p.port} does not answer: replaced`);
      _kill(p.proc);
      continue;
    }
    // A reload takes well under a second: one that has not answered in 10 s
    // is not coming (a deaf process) — a fresh Blender beats a frozen stage.
    const ready = _waitReady(p.proc, p.log, 40000);
    // `ready` bounds the whole attempt: a process too frozen to take the
    // request must not leave this waiting forever (the GUI's start times out).
    const sock = net.createConnection({ host: '127.0.0.1', port: p.port }, () => {
      sock.end(JSON.stringify({ cmd: 'load', scene: snap, script: builderScriptPath() }) + '\n');
    });
    const refused = new Promise((resolve) => sock.on('error', () => resolve({ ok: false })));
    const r = await Promise.race([ready, refused]);
    sock.destroy();
    if (r.ok) return p;
    channel.log('scene3d', `pooled Blender could not load: ${String(r.log || '').slice(-400)} | before: ${String(p.log?.tail || '').slice(-1500)}`);
    _kill(p.proc);
  }
  return null;
}

/**
 * A new camera from the stage: the shot under the playhead is cut at
 * `atMs` (scene clock) and the rest of it becomes a NEW shot seen from
 * `camera` — the action keeps running once, only the point of view
 * changes. The new shot lasts at least NEW_CAM_MIN_MS: when the rest is
 * shorter, everything after the cut shot (later shots, actions) moves
 * forward by the difference. The storyboard gets the matching card right after the source
 * one, so script, previz and montage stay one thing.
 */
const NEW_CAM_MIN_MS = 2000;

async function _addCamera(params) {
  const id = cleanId(params?.id);
  const existing = id ? readScene(id) : null;
  if (!existing) return { success: false, error: `scene3d_live: no scene "${params?.id}".` };
  const next = JSON.parse(JSON.stringify(existing));
  const sh = (next.shots || []).find((x) => x.id === params.shot);
  if (!sh) return { success: false, error: `scene3d_live: no shot "${params.shot}".` };
  const at = Math.round(Number(params.atMs));
  const start = sh.startMs || 0;
  const end = start + (sh.durationMs || 3000);
  if (!(at >= start + 200 && at <= end)) {
    return { success: false, error: 'scene3d_live: the playhead must be inside the shot (at least 0.2 s after its start).' };
  }
  const cam = params.camera || {};
  const v3 = (p) => (Array.isArray(p) && p.length >= 3 ? p.slice(0, 3).map(Number) : null);
  const position = v3(cam.position), target = v3(cam.target);
  if (!position || !target) return { success: false, error: 'scene3d_live: camera needs position and target.' };
  const lens = Number(cam.lens) || 35;
  const newId = `sh${Date.now().toString(36)}`;
  // The new shot's minimum length: the shots after it watch later moments.
  const grow = Math.max(0, NEW_CAM_MIN_MS - (end - at));
  const resized = new Map(); // storyboard shot id → new durationMs
  sh.durationMs = at - start;
  const shot = {
    id: newId,
    startMs: at,
    durationMs: end - at + grow,
    camera: { lens },
    keyframes: [{ t: 0, position, target, lens }],
  };
  // The storyboard card, right after the source one.
  let sbId = null;
  if (sh.storyboardShotId && next.storyboard?.id) {
    const fp = storyboardPath(next.storyboard.id);
    try {
      const sb = readDocJson(fp);
      for (const sc of sb.scenes || []) {
        const i = (sc.shots || []).findIndex((x) => x.id === sh.storyboardShotId);
        if (i < 0) continue;
        const src = sc.shots[i];
        src.duration = Math.round(sh.durationMs / 100) / 10;
        sc.shots.splice(i + 1, 0, {
          id: newId,
          duration: Math.round(shot.durationMs / 100) / 10,
          shot: `${Math.round(lens)}mm`,
          camera: `${Math.round(lens)}mm`,
          action: src.action || '',
          ...(src.continuity ? { continuity: src.continuity } : {}),
        });
        shot.storyboardShotId = newId;
        sbId = sb.id || next.storyboard.id;
        break;
      }
      if (sbId) {
        for (const sc of sb.scenes || []) {
          for (const x of sc.shots || []) {
            if (resized.has(x.id)) x.duration = Math.round(resized.get(x.id) / 100) / 10;
          }
        }
        let n = 0;
        for (const sc of sb.scenes || []) for (const x of sc.shots || []) x.number = ++n;
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, stringifyDocJson(sb, fp) + '\n', 'utf8');
        fs.renameSync(tmp, fp);
      }
    } catch (e) {
      return { success: false, error: `scene3d_live: storyboard update failed: ${e.message}` };
    }
  }
  next.shots.push(shot);
  let scene;
  try {
    scene = normalizeScene(next, existing);
  } catch (e) {
    return { success: false, error: `scene3d_live: ${e.message}` };
  }
  stampSources(scene, grow ? null : new Set([sh.id, newId]));
  writeScene(scene);
  if (sbId) refreshPrevizFlags(sbId);
  // Posters + montage follow (renderScene re-syncs the story timeline).
  // Moved actions change what every shot sees.
  syncLinks(scene).catch(() => {});
  renderScene(scene, { shotIds: grow ? null : [sh.id, newId] })
    .catch((e) => channel.log('scene3d', `render after new camera ${id}: ${e.message}`));
  return { success: true, shotId: newId, pushedMs: grow };
}

const liveTool = {
  type: 'scene3d_live',
  intent: 'scene3d_live',
  description: 'Internal (GUI live 3D viewer): start / stop the live Blender viewport session of a scene. start → { port }.',
  thinkingHint: 'Opening live Blender viewport',
  permission: 'read',

  schema: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['start', 'stop', 'add_camera'] },
      shot: { type: 'string', description: 'add_camera: the shot to cut' },
      atMs: { type: 'number', description: 'add_camera: scene-clock time of the cut' },
      camera: { type: 'object', description: 'add_camera: { position, target, lens } of the new camera' },
      id: { type: 'string', description: 'Scene id' },
      slot: { type: 'string', description: 'Independent session of the same scene ("main" = timeline stage + preview, "viewer" = the popup viewer)' },
    },
    required: ['op', 'id'],
  },

  async execute(params) {
    const id = cleanId(params?.id);
    const key = `${id}#${String(params?.slot || 'main').replace(/[^\w-]/g, '')}`;
    if (params?.op === 'stop') return { success: true, stopped: _stop(key) };
    if (params?.op === 'add_camera') return _addCamera(params);
    const scene = readScene(id);
    if (!scene) return { success: false, error: `scene3d_live: no scene "${params?.id}".` };
    // A change that only adds / rewrites Blender layers (scene.blender) is
    // run in the open Blender as it is: no rebuild, on screen at once.
    const live = _sessions.get(key);
    if (live?.ready && live.scene && !_gone(live.proc)) {
      const hot = _hotDelta(live.scene, scene);
      if (hot) {
        const layers = hot.layers;
        const dir_ = renderDir(id);
        const snap_ = path.join(dir_, `.snapshot-live-${process.pid}-${key.split("#")[1]}.json`);
        const body_ = JSON.stringify(withDialogueSpeech(scene));
        fs.writeFileSync(snap_, body_, 'utf8');
        const ctl = _ctlLink(live, id);
        if (hot.anim) {
          // Actions / timing changed: THIS world is re-animated (no rebuild).
          const t0 = Date.now();
          const rid = `a${++_rid}`;
          const r = await new Promise((resolve) => {
            const t = setTimeout(() => { ctl.replies.delete(rid); resolve({ ok: false, error: 'timeout' }); }, 60000);
            ctl.replies.set(rid, (m) => { clearTimeout(t); resolve(m); });
            ctl.sock.write(JSON.stringify({ cmd: 'anim', rid, scene: snap_ }) + '\n');
          });
          if (r.ok) {
            live.sig = crypto.createHash('sha1').update(builderScriptPath()).update(body_).digest('hex');
            live.scene = scene;
            channel.log('scene3d', `live ${key}: re-animated in place, no rebuild (${Date.now() - t0} ms)`);
            return _started(key, id, scene, live.port, liveSurfaceLib());
          }
          channel.log('scene3d', `live ${key}: hot re-animation failed (${r.error}), rebuilding`);
        } else {
        if (hot.shots.length) ctl.sock.write(JSON.stringify({ cmd: 'hot_shots', shots: withDialogueSpeech(scene).shots.filter((x) => hot.shots.includes(x.id)) }) + '\n');
        if (layers.length) ctl.sock.write(JSON.stringify({ cmd: 'exec_layers', layers, errfile: path.join(dir_, 'blender-layers.json') }) + '\n');
        live.sig = crypto.createHash('sha1').update(builderScriptPath()).update(body_).digest('hex');
        live.scene = scene;
        channel.log('scene3d', `live ${key}: in place, no rebuild (${hot.shots.length} camera(s), ${layers.length} layer(s))`);
        return _started(key, id, scene, live.port, liveSurfaceLib());
        }
      }
    }
    _stop(key); // a fresh start always reflects the scene as saved now (its Blender is reused)
    // Timelines made before live 3D still point at pre-rendered proxies:
    // repoint them to the live shot (cheap, idempotent).
    syncLinks(scene).catch(() => {});
    const { bin } = await ensureBlender();
    const surfaceLib = liveSurfaceLib();
    const dir = renderDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const snap = path.join(dir, `.snapshot-live-${process.pid}-${key.split("#")[1]}.json`);
    const body = JSON.stringify(withDialogueSpeech(scene));
    fs.writeFileSync(snap, body, 'utf8');
    const sig = crypto.createHash('sha1').update(builderScriptPath()).update(body).digest('hex');
    const reused = await _fromPool(snap, sig);
    if (reused) {
      channel.log('scene3d', `live ${key}: reused a pooled Blender${reused.kept ? ' (scene already built)' : ''}`);
      _sessions.set(key, { proc: reused.proc, port: reused.port, log: reused.log, addons: reused.addons, sig, scene });
      return _started(key, id, scene, reused.port, surfaceLib);
    }
    // A slot of the Blender pool, held until this process exits.
    const release = await takeSlot('live', { evict: _evictFor(key) });
    let port;
    try {
      port = await _freePort();
    } catch (e) {
      release();
      throw e;
    }
    const proc = spawn(bin, [
      '--factory-startup', '--no-window-focus', '--window-geometry', '-4000', '-4000', '48', '48', '-noaudio',
      '-P', builderScriptPath(), '--', '--scene', snap, '--live', String(port),
      // Frames through shared memory (IOSurface) when the native lib exists.
      ...(surfaceLib ? ['--surface-lib', surfaceLib] : []),
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...addonsEnv() } });
    const log = { tail: '' };
    _sessions.set(key, { proc, port, log, addons: addonsSignature(), sig, scene });
    release.launched();
    proc.once('error', release);
    proc.on('exit', (code, signal) => {
      release();
      channel.log('scene3d', `live :${port}: Blender exited (code ${code}, signal ${signal}): ${log.tail.slice(-400)}`);
      for (const [k, s] of _sessions) if (s.proc === proc) _sessions.delete(k);
      const i = _parked.findIndex((p) => p.proc === proc);
      if (i >= 0) _parked.splice(i, 1);
    });
    // Keep the pipes drained for the whole life of the process (a pooled
    // Blender keeps printing; a full pipe would block it).
    // The last output stays on hand (a pooled reload that fails says why),
    // and an error inside the live loop goes to the log as it happens.
    const keep = (d) => {
      log.tail = (log.tail + d).slice(-4000);
      _liveLog(port, d);
      if (String(d).includes('[scene3d] tick error')) channel.log('scene3d', `live ${port}: ${String(d).slice(-1500)}`);
    };
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    const ready = await _waitReady(proc, log);
    if (!ready.ok) {
      _stop(key, { park: false });
      return { success: false, error: `scene3d_live: Blender did not start: ${String(ready.log || '').slice(-800)}` };
    }
    return _started(key, id, scene, port, surfaceLib);
  },
};
export default liveTool;

// What only a shot's camera is: changed in place by rebuilding that camera.
const _CAM_KEYS = ['camera', 'keyframes', 'move', 'camWindow', 'preview', 'sourceSig'];

/**
 * What changed from [prev] to [next] that the open Blender can take IN
 * PLACE: { shots: ids whose camera changed, layers: Blender layers added or
 * rewritten } (both empty = nothing to do). null = a rebuild is needed (the
 * action, the cast, the set, a layer removed…).
 */
function _hotDelta(prev, next) {
  const camless = (sh) => JSON.stringify(Object.fromEntries(Object.entries(sh).filter(([k]) => !_CAM_KEYS.includes(k))));
  // What the open world is MADE of (the set itself, its light, the style): a
  // change there rebuilds. Actions, timing, shots, the cast and the props are
  // done in the open Blender (`anim`: a changed prop / character is built
  // again alone, then what moves is re-animated).
  const rest = (sc) => JSON.stringify({
    ...sc, blender: undefined, updatedAt: undefined, shots: undefined, actions: undefined, durationMs: undefined,
    characters: undefined, props: undefined, set: sc.set ? { ...sc.set, props: undefined } : sc.set,
    aspect: undefined, resolution: undefined,
  });
  if (rest(prev) !== rest(next)) return null;
  const lsig = (l) => `${JSON.stringify(l.anchor || null)}|${l.code}`;
  const before = new Map((prev.blender || []).map((l) => [l.id, lsig(l)]));
  const after = new Map((next.blender || []).map((l) => [l.id, lsig(l)]));
  for (const id of before.keys()) if (!after.has(id)) return null;
  const layers = (next.blender || []).filter((l) => before.get(l.id) !== lsig(l)).map((l) => ({ id: l.id, code: l.code, ...(l.anchor ? { anchor: l.anchor } : {}) }));
  const ps = prev.shots || [], ns = next.shots || [];
  let anim = JSON.stringify(prev.actions || []) !== JSON.stringify(next.actions || [])
    || JSON.stringify(prev.characters || []) !== JSON.stringify(next.characters || [])
    || JSON.stringify(prev.set?.props || prev.props || []) !== JSON.stringify(next.set?.props || next.props || [])
    || (prev.durationMs || 0) !== (next.durationMs || 0) || ps.length !== ns.length
    // A new frame shape: every camera frames again (done with the animation pass).
    || JSON.stringify(prev.resolution || null) !== JSON.stringify(next.resolution || null);
  const shots = [];
  for (let i = 0; !anim && i < ns.length; i++) {
    if (ps[i].id !== ns[i].id || camless(ps[i]) !== camless(ns[i])) { anim = true; break; }
    const cam = (sh) => JSON.stringify([sh.camera, sh.keyframes, sh.move, sh.camWindow]);
    if (cam(ps[i]) !== cam(ns[i])) shots.push(ns[i].id);
  }
  return { shots, layers, anim };
}

let _rid = 0;

/** The open main session of a scene, started when there is none. */
async function _liveSession(sceneId, start) {
  const id = cleanId(sceneId);
  let s = _sessions.get(`${id}#main`);
  if (!(s?.ready && !_gone(s.proc))) {
    const r = await start({ op: 'start', id });
    if (!r?.success && r?.port == null) throw new Error(r?.error || 'could not open the scene in Blender');
    s = _sessions.get(`${id}#main`);
  }
  if (!s) throw new Error('no live Blender for this scene');
  return s;
}

/**
 * Run Python in the scene's OPEN Blender (opened if needed): the agent's
 * direct hand, like a Blender MCP. Returns { out, error }. Nothing rebuilds.
 */
export async function liveExec(sceneId, code, { timeoutMs = 60000 } = {}) {
  // Opening the session is bounded too: a start stuck behind the stage's own
  // restart once held an agent's call for many minutes (22/12/2026).
  let s;
  try {
    s = await Promise.race([
      _liveSession(sceneId, (p) => liveTool.execute(p)),
      new Promise((_, rej) => setTimeout(() => rej(new Error('the scene\'s Blender did not open in time')), timeoutMs)),
    ]);
  } catch (e) {
    return { out: '', error: e.message };
  }
  const ctl = _ctlLink(s, cleanId(sceneId));
  const rid = `x${++_rid}`;
  return new Promise((resolve) => {
    const t = setTimeout(() => { ctl.replies.delete(rid); resolve({ out: '', error: 'Blender did not answer in time' }); }, timeoutMs);
    ctl.replies.set(rid, (m) => { clearTimeout(t); resolve({ out: m.out || '', error: m.error || null }); });
    ctl.sock.write(JSON.stringify({ cmd: 'exec', rid, code }) + '\n');
  });
}

/**
 * Frames of a shot from the OPEN Blender, side by side in one PNG: what the
 * agent looks at after a change (no separate render, no rebuild).
 */
export async function liveLook(sceneId, shotId, times, { w, h, timeoutMs = 60000 } = {}) {
  const id = cleanId(sceneId);
  const s = await _liveSession(id, (p) => liveTool.execute(p));
  if (!w || !h) { // the scene's own frame shape (a 9:16 scene looks 9:16), long side 640
    const r = s.scene?.resolution || readScene(id)?.resolution || {};
    const a = (r.width || 16) / (r.height || 9);
    [w, h] = a >= 1 ? [640, Math.round(640 / a / 2) * 2] : [Math.round(640 * a / 2) * 2, 640];
  }
  const ctl = _ctlLink(s, id);
  const dir = renderDir(id);
  const raw = path.join(dir, `.look-${shotId}-${Date.now()}.rgba`);
  const done = await new Promise((resolve) => {
    const t = setTimeout(() => { ctl.looks.delete(raw); resolve(null); }, timeoutMs);
    ctl.looks.set(raw, (m) => { clearTimeout(t); resolve(m); });
    ctl.sock.write(JSON.stringify({ cmd: 'look', shot: shotId, out: raw, times, w, h }) + '\n');
  });
  if (!done || done.skipped || !fs.existsSync(raw)) {
    fs.rmSync(raw, { force: true });
    throw new Error(done?.skipped ? `no shot "${shotId}" in the open scene` : 'Blender did not draw the frames in time');
  }
  // A fresh name each time (nothing shows a cached older look); older ones go.
  for (const f of fs.readdirSync(dir)) if (f.startsWith(`look-${shotId}-`) && f.endsWith('.png')) fs.rmSync(path.join(dir, f), { force: true });
  const png = path.join(dir, `look-${shotId}-${Date.now()}.png`);
  try {
    await lookToPng(raw, png, w, h, times.length);
  } finally {
    fs.rmSync(raw, { force: true });
  }
  return png;
}

function _started(key, id, scene, port, surfaceLib) {
  const session = _sessions.get(key);
  if (session) session.ready = true;
  _watchSessions();
  // Shots without a filmstrip (new, edited, or from before it existed):
  // this session draws them when idle.
  if (key.endsWith('#main')) requestStrips(id);
  return {
    success: true,
    port,
    shots: scene.shots.map((s) => ({ id: s.id, name: s.name, storyboardShotId: s.storyboardShotId, durationMs: s.durationMs })),
    characters: (scene.characters || []).map((c) => ({ id: c.id, name: c.name, characterId: c.characterId })),
    aspect: (scene.resolution?.width || 16) / (scene.resolution?.height || 9),
    surface: !!surfaceLib,
    // How many scenes the GUI may hold live at once: past it, every start
    // evicts a scene some view still shows.
    liveSlots: MAX_BLENDERS,
  };
}


// Everything the stage's Blenders print (add-ons included: a phone camera
// add-on's errors only show here), in one file in the system temp folder,
// kept under ~4 MB.
const _LIVE_LOG = path.join(os.tmpdir(), 'braxil-scene3d-live.log');
function _liveLog(port, d) {
  try {
    try { if (fs.statSync(_LIVE_LOG).size > 4e6) fs.truncateSync(_LIVE_LOG, 0); } catch { /* none yet */ }
    const text = String(d).split('\n').filter((l) => l && l.trim() !== '[live-perf]').map((l) => `${port} ${l}`).join('\n');
    if (text) fs.appendFileSync(_LIVE_LOG, text + '\n');
  } catch { /* best-effort */ }
}

/** The open session already shows [scene] (its Blender did the change itself). */
export function markLiveScene(sceneId, scene) {
  const s = _sessions.get(`${cleanId(sceneId)}#main`);
  if (s) s.scene = JSON.parse(JSON.stringify(scene));
}

/** Is the scene open in a ready live Blender (the stage)? */
export function hasLiveSession(sceneId) {
  const s = _sessions.get(`${cleanId(sceneId)}#main`);
  return !!(s?.ready && !_gone(s.proc));
}
