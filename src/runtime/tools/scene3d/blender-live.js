/**
 * blender_live — the agent's direct hand in the scene's OPEN Blender, like a
 * Blender MCP (user, 21/12/2026: "todo en Blender en caliente, 0
 * reconstrucciones"). Python runs in the Blender the stage already shows: no
 * rebuild, the stage shows it at once. `layer` SAVES the code in the scene
 * (scene.blender), so every later build (renders, sheets, video reference)
 * does it too. `look` returns frames of a shot drawn by that same Blender.
 */

import { readScene, writeScene, cleanId } from './_store.js';
import { liveExec, liveLook, markLiveScene } from './scene3d-live.js';

// Inspection budget (user, 23/12/2026: a 5-shot ending took 30+ min, 53
// calls printing angles and positions). Code that only reads (no layer saved,
// no look) is counted per scene; a pause of IDLE_MS starts a new request.
// Past WARN the result says to stop; past MAX it is refused.
const PROBE_WARN = 6;
const PROBE_MAX = 12;
const PROBE_IDLE_MS = 5 * 60_000;
const _probes = new Map(); // scene id → { n, at }

function _countProbe(id) {
  const now = Date.now();
  const p = _probes.get(id);
  const n = p && now - p.at < PROBE_IDLE_MS ? p.n + 1 : 1;
  _probes.set(id, { n, at: now });
  return n;
}

export default {
  type: 'blender_live',
  intent: 'blender_live',
  description:
    'Work DIRECTLY in the scene\'s open Blender (opened if needed), instantly, with no rebuild. `code`: Blender Python, run now; ' +
    'its print() output comes back. With `layer: { id, label }` the code is also SAVED in the scene (re-run on every later build: renders, ' +
    'sheets, video), so it never gets lost; without it, the code only runs now (to inspect / try). `look: { shot, atMs?: [scene ms…] }` ' +
    'returns frames of that shot from the same Blender as one image (default: start, middle, end). In scope: bpy, scn, math, Vector, Euler, ' +
    'CHARS, CAMS, prop(id), char(id, part), cam(shotId), frame(ms), key_at(ob, path, ms, value), deg(x,y,z), clear_keys(ob, path, ms0, ms1).',
  thinkingHint: 'Working in Blender',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Scene3d id' },
      code: { type: 'string', description: 'Blender Python to run now in the open scene.' },
      layer: { type: 'object', description: '{ id, label?, anchor? }: SAVE this code in the scene as that layer (same id replaces it). `anchor`: the id of the action this layer goes with (get_scene3d gives every action an `id`), or a list when it animates several moments ([{ action, span: [fromMs, toMs] }], each span = the stretch of the code\'s times that moment covers). Write the times as they are now; the layer then moves with its action whenever time is added or taken out, and montage edits (clips removed, added, trimmed, lengthened, reordered) move it with its clip by themselves. Every layer with timed keys has one; only one that holds for the whole scene (a wall removed, a light) goes without.' },
      look: { type: 'object', description: '{ shot, atMs?: [scene ms] }: frames of that shot, after the code ran.' },
    },
    required: ['id'],
  },

  async execute(params) {
    const id = cleanId(params?.id);
    const scene = id && readScene(id);
    if (!scene) return { success: false, error: `blender_live: no scene "${params?.id}".` };
    const out = { success: true };
    const code = typeof params.code === 'string' && params.code.trim() ? params.code : null;
    const probeOnly = code && !(params.layer && params.layer.id) && !params.look;
    if (probeOnly) {
      const n = _countProbe(id);
      if (n > PROBE_MAX) {
        return {
          success: false,
          error: `blender_live: inspection budget spent (${n - 1} read-only runs on this scene in a row). ` +
            'Stop measuring numbers. Judge the shots by LOOKING (look: { shot }), fix what is plainly wrong with ONE ' +
            'update_scene3d, then report to the user what is done and what is still off.',
        };
      }
      if (n > PROBE_WARN) out.budget = `${n}/${PROBE_MAX} read-only runs used: stop probing numbers, look at the frames and finish.`;
    }
    if (code) {
      const r = await liveExec(id, code);
      out.output = r.out;
      if (r.error) {
        out.success = false;
        out.error = `blender_live: ${r.error}`;
        return out; // never saved when it fails
      }
      const ly = params.layer;
      if (ly && typeof ly.id === 'string' && ly.id.trim()) {
        const layers = Array.isArray(scene.blender) ? [...scene.blender] : [];
        const row = { id: ly.id.trim(), ...(ly.label ? { label: String(ly.label) } : {}), code };
        const ids = (Array.isArray(ly.anchor) ? ly.anchor : ly.anchor ? [ly.anchor] : [])
          .map((x) => (typeof x === 'string' ? x : x?.action)).filter(Boolean);
        const ties = [];
        for (const actionId of ids) {
          const a = (scene.actions || []).find((x) => x.id === actionId);
          if (!a) return { ...out, success: false, error: `blender_live: anchor "${actionId}" is not an action of this scene` };
          ties.push({ action: actionId, at: a.startMs || 0 });
        }
        if (ties.length) row.anchor = ties;
        const i = layers.findIndex((x) => x.id === row.id);
        if (i >= 0) layers[i] = row; else layers.push(row);
        scene.blender = layers;
        writeScene(scene);
        // The open Blender already did it: it must not run it again (marked
        // as soon as written, before the stage asks to refresh).
        markLiveScene(id, readScene(id));
        out.saved = row.id;
      }
    }
    if (params.look && typeof params.look.shot === 'string') {
      const sh = (scene.shots || []).find((x) => x.id === params.look.shot || x.storyboardShotId === params.look.shot);
      if (!sh) return { ...out, success: false, error: `blender_live: no shot "${params.look.shot}"` };
      const s0 = sh.startMs || 0, d = sh.durationMs || 3000;
      const times = Array.isArray(params.look.atMs) && params.look.atMs.length
        ? params.look.atMs.map(Number).filter(Number.isFinite).slice(0, 6)
        : [s0 + 100, s0 + d / 2, s0 + d - 100];
      out.look = await liveLook(id, sh.id, times);
      out.lookTimes = times;
      out.artifacts = [out.look];
      out._reviewImages = [out.look];
    }
    return out;
  },
};
