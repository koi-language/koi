/**
 * update_scene3d — patch a 3D previz scene and re-render only what changed.
 *
 * Shot hashes decide what re-renders: moving a prop or a character
 * re-renders every shot (they all see the set), re-framing one camera
 * re-renders that shot, trimming a static shot only re-cuts its card.
 */

import { lockedSceneViolation, lockedShotIds, mergeShots, syncStoryMontage } from './_story-timeline.js';
import { physicsReport } from './_physics.js';
import { resolveImpacts } from './_ragdoll.js';
import liveTool, { requestStrips, hasLiveSession, liveLook } from './scene3d-live.js';
import { normalizeScene, readScene, writeScene, renderScene, summarize, buildReview, cleanId, timingReport, blenderLayerErrors } from './_store.js';
import { withPhotoCheck } from './_photo-check.js';
import { applyCardModels, savePhotoCameras } from './_card-models.js';
import { insertSceneTime, removeSceneTime } from './_clock.js';
import { SCENE3D_SHAPE } from './_schema-doc.js';
import { stampSources, refreshPrevizFlags, previzDirective } from './_previz-sync.js';
import { channel } from '../../io/channel.js';

const _isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const ROOT = ['name', 'aspect', 'fps', 'style', 'characterStyle', 'storyboard', 'set', 'lighting', 'characters', 'actions', 'resolution'];

function _mergeById(list, patches, what) {
  const byId = new Map(list.map((x) => [x.id, x]));
  for (const p of patches) {
    if (!_isObj(p) || typeof p.id !== 'string') throw new Error(`each ${what} patch must be { id, set:{…} }`);
    const cur = byId.get(p.id);
    if (!cur) throw new Error(`no ${what} "${p.id}" (have: ${[...byId.keys()].join(', ')})`);
    const set = _isObj(p.set) ? p.set : Object.fromEntries(Object.entries(p).filter(([k]) => k !== 'id'));
    for (const [k, v] of Object.entries(set)) {
      if (v === null) delete cur[k];
      // camera is merged one level deep so "lens: 50" keeps the subject.
      else if (k === 'camera' && _isObj(v) && _isObj(cur.camera)) cur.camera = { ...cur.camera, ...v };
      else cur[k] = v;
    }
  }
}

// Fields of the scene's `set` (the place), per the scene3d schema.
const _SET_FIELDS = ['type', 'size', 'floorColor', 'wallColor', 'openWalls', 'ceiling', 'backdropImage', 'hdri', 'layoutFrom', 'photoCams', 'model', 'props'];

export default {
  type: 'update_scene3d',
  intent: 'update_scene3d',
  description:
    'Patch an existing 3D previz scene (from save_scene3d) and re-render only the affected shot previews. ' +
    'Finishing 3D work never leads to a video: show the 3D and stop, even when existing takes are now out of date (say so in one line). ' +
    '`set` replaces root fields (name, aspect, style, storyboard, set, lighting, characters, actions). ' +
    '`shots:[{ id, set:{…} }]` patches shots (camera is merged one level deep; null deletes a key), ' +
    '`characters:[{ id, set }]` / `props:[{ id, set }]` patch one character / prop, ' +
    '`addShots:[shot]`, `removeShots:["id"]`, `addActions:[action]`, `removeActions:[index]`, ' +
    '`confirmShots:["id"]` (storyboard change reviewed, blocking still right → mark up to date). ' +
    'Action and cameras are separate. The action (`actions`) is what happens, on the scene clock; a shot is only a camera, and the stretch it watches follows from story order and durations, one after the other: its startMs is set for you. ' +
    'So changing a shot\'s durationMs, order or removing it never changes what happens: the later shots just watch later moments. Weigh what that does to their framing and adapt cameras, listed in `cameraCheck`, never the action. ' +
    '`insertTime:[{ atMs, ms }]` adds time to the action itself (a negative ms takes that stretch OUT: what comes after happens earlier; refused where a line is said or a vehicle moves): use it only when what happens must really take longer; moving vehicles keep their speed, and `timeMoved` gives how far each moved: check anything that must meet it later. ' +
    '`mergeShots:["sh4","sh5"]` turns consecutive shots into ONE (the user: "fusiona estos planos"): the first keeps ' +
    'its camera over the whole window, the others disappear from the scene and the story, whose first shot absorbs ' +
    'their action / dialogue / sound (rewrite that merged wording with the cinematic skill afterwards). ' +
    'Use it for every "más cerrado", "cámara más baja", "que entre por la derecha"-style tweak. ' +
    'A change to the PLACE itself (something added to / removed from the room, its furniture, a wall) is NOT made here alone: it goes to the location card (description, its 3D set via build_model3d with locationId, and an edit of every view picture that shows that spot), so the card, its pictures and every scene in that place agree; this scene then takes the set from the card. Only an object of one story moment (brought in and taken away) is a prop of this scene. ' +
    SCENE3D_SHAPE,
  thinkingHint: 'Updating 3D scene',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Scene id (s3d-…)' },
      set: { type: 'object', description: 'Root fields to replace' },
      shots: { type: 'array', items: { type: 'object' }, description: '[{ id, set:{…} }]' },
      characters: { type: 'array', items: { type: 'object' }, description: '[{ id, set:{…} }]' },
      props: { type: 'array', items: { type: 'object' }, description: '[{ id, set:{…} }]' },
      addShots: { type: 'array', items: { type: 'object' } },
      removeShots: { type: 'array', items: { type: 'string' } },
      addActions: { type: 'array', items: { type: 'object' } },
      removeActions: { type: 'array', items: { type: 'number' } },
      confirmShots: { type: 'array', items: { type: 'string' }, description: 'Shot ids whose storyboard change does NOT affect the blocking (e.g. only dialogue wording) — marks them up to date without changes.' },
      mergeShots: { type: 'array', items: { type: 'string' }, description: 'Consecutive shot ids to merge into the first (keeps its camera); applied before the rest of the patch.' },
      insertTime: { type: 'array', items: { type: 'object' }, description: '[{ atMs, ms }]: add time to the action at a moment (ms < 0: take that stretch out); moving vehicles keep their speed. Blender layers tied to an action (`anchor`) move with it by themselves.' },
      renderShots: { type: 'array', items: { type: 'string' }, description: 'Render the review sheets of THESE shots only (default: every shot the change touched).' },
      blender: { type: 'array', items: { type: 'object' }, description: '[{ id, label?, code, anchor? }]: `anchor`: the id of the action this layer goes with (get_scene3d gives every action an `id`), or a list when it animates several moments ([{ action, span: [fromMs, toMs] }], each span = the stretch of the code\'s times that moment covers). Write the times as they are now; the layer then moves with its action whenever time is added or taken out, and montage edits (clips removed, added, trimmed, lengthened, reordered) move it with its clip by themselves. Every layer with timed keys has one; only one that holds for the whole scene (a wall removed, a light) goes without. Blender Python layers SAVED in the scene and run on every build, after everything else (code null removes one). Helpers: prop(id), char(id, part), cam(shotId), frame(ms), key_at(ob, path, ms, value), deg(x,y,z), scn, bpy, Vector, Euler, math.' },
      render: { type: 'boolean', description: 'Re-render now (default true)' },
    },
    required: ['id'],
  },

  async execute(params) {
    const id = cleanId(params?.id);
    if (Array.isArray(params?.mergeShots) && params.mergeShots.length > 1) {
      const locked = lockedShotIds(id);
      const hit = params.mergeShots.map(String).filter((s) => locked.has(s));
      if (hit.length) {
        return { success: false, error: `update_scene3d: mergeShots: shots ${hit.join(', ')} belong to clips the user locked on the timeline.` };
      }
      try {
        mergeShots(id, params.mergeShots.map(String));
      } catch (e) {
        return { success: false, error: `update_scene3d: mergeShots: ${e.message}` };
      }
    }
    const existing = id ? readScene(id) : null;
    if (!existing) return { success: false, error: `update_scene3d: no scene "${params?.id}". Use get_scene3d to list scenes.` };
    const next = JSON.parse(JSON.stringify(existing));
    const timeMoved = {};
    const addTime = (atMs, ms) => {
      for (const [pid, d] of Object.entries(insertSceneTime(next, atMs, ms))) {
        timeMoved[pid] = d.map((v, i) => Math.round(((timeMoved[pid]?.[i] || 0) + v) * 100) / 100);
      }
    };
    try {
      if (_isObj(params.set)) {
        for (const [k, v] of Object.entries(params.set)) {
          if (!ROOT.includes(k)) {
            // `set` here means "root fields to replace"; the scene's own `set`
            // (the place) is ONE of them. A field of the place sent at this
            // level is the usual mix-up: say exactly where it goes.
            // A field of the place (`set.set`) sent at root level: the usual
            // mix-up between the param `set` and the scene's `set`. It is
            // unambiguous, so it goes where it belongs instead of failing.
            if (_SET_FIELDS.includes(k) || (existing.set && k in existing.set)) {
              next.set = _isObj(next.set) ? next.set : {};
              if (v === null) delete next.set[k]; else next.set[k] = v;
              continue;
            }
            if (k === 'durationMs' || k === 'duration') {
              throw new Error(`a scene has no length of its own: it is its shots' durations added up. Shorten or lengthen a shot with shots:[{ id, set:{ durationMs } }]. To make the action itself happen earlier, change the startMs / endMs of the actions involved (set:{ actions:[…the whole list…] }); insertTime adds time (ms > 0) or takes it out (ms < 0)`);
            }
            throw new Error(`unknown root field "${k}" (allowed: ${ROOT.join(', ')})`);
          }
          if (v === null) delete next[k]; else next[k] = v;
        }
      }
      // Latest moment first, so each insert's atMs still means the current clock.
      const inserts = (Array.isArray(params.insertTime) ? params.insertTime : []).map((x) => [Number(x?.atMs), Number(x?.ms)]);
      if (inserts.some(([a, m]) => !(a >= 0) || !Number.isFinite(m) || m === 0)) throw new Error('each insertTime needs { atMs >= 0, ms } (ms > 0 adds time, ms < 0 takes it out)');
      for (const [a, m] of inserts.sort((x, y) => y[0] - x[0])) {
        if (m > 0) addTime(a, m); else removeSceneTime(next, a, -m);
      }
      if (Array.isArray(params.characters)) _mergeById(next.characters || [], params.characters, 'character');
      if (Array.isArray(params.props)) {
        next.set = next.set || {};
        next.set.props = next.set.props || [];
        _mergeById(next.set.props, params.props, 'prop');
      }
      if (Array.isArray(params.removeShots)) {
        next.shots = (next.shots || []).filter((s) => !params.removeShots.includes(s.id));
      }
      if (Array.isArray(params.shots)) {
        _mergeById(next.shots || [], params.shots, 'shot');
        // Re-staging a shot's camera or timing drops the window a montage
        // trim kept for it.
        for (const p of params.shots) {
          const set = _isObj(p?.set) ? p.set : (p || {});
          if (!('camWindow' in set) && ['startMs', 'durationMs', 'camera', 'move', 'keyframes'].some((k) => k in set)) {
            const sh = (next.shots || []).find((x) => x.id === p.id);
            if (sh) delete sh.camWindow;
          }
        }
      }
      if (Array.isArray(params.addShots)) next.shots = [...(next.shots || []), ...params.addShots];
      if (Array.isArray(params.removeActions)) {
        const drop = new Set(params.removeActions.map(Number));
        next.actions = (next.actions || []).filter((_, i) => !drop.has(i));
      }
      if (Array.isArray(params.addActions)) next.actions = [...(next.actions || []), ...params.addActions];
      // Blender layers: merged by id; code null / "" removes one.
      if (Array.isArray(params.blender)) {
        const layers = Array.isArray(next.blender) ? [...next.blender] : [];
        for (const ly of params.blender) {
          if (!_isObj(ly) || typeof ly.id !== 'string' || !ly.id.trim()) throw new Error('each blender layer is { id, label?, code }');
          const i = layers.findIndex((x) => x.id === ly.id);
          if (ly.code === null || ly.code === '') { if (i >= 0) layers.splice(i, 1); continue; }
          if (typeof ly.code !== 'string') throw new Error(`blender layer "${ly.id}": code must be Blender Python text`);
          const row = { id: ly.id, ...(ly.label ? { label: String(ly.label) } : {}), code: ly.code };
          if (i >= 0) layers[i] = row; else layers.push(row);
        }
        if (layers.length) next.blender = layers; else delete next.blender;
      }
      // A layer tied to an action (`anchor`) moves with it: its code's times
      // are the ones of when it was written, and when it runs they move by as
      // much as that action has moved since (`at` = its start then).
      const was = new Map((existing.blender || []).map((l) => [l.id, l]));
      const sent = new Map((Array.isArray(params.blender) ? params.blender : []).filter(_isObj).map((l) => [l.id, l]));
      // Each tie: { action, at, span? } (span = the stretch of the code's
      // times it moves, when the layer animates several moments).
      const tie = (row, ties) => ties.map(({ action: actionId, span }) => {
        const a = (next.actions || []).find((x) => x.id === actionId);
        if (!a) throw new Error(`blender layer "${row.id}": anchor "${actionId}" is not an action of this scene (get_scene3d gives each action its id)`);
        return { action: actionId, at: a.startMs || 0, ...(Array.isArray(span) && span.length === 2 ? { span: span.map(Number) } : {}) };
      });
      const idsOf = (v) => (Array.isArray(v) ? v : [v])
        .map((x) => (typeof x === 'string' ? { action: x } : x?.action ? { action: x.action, span: x.span } : null)).filter(Boolean);
      for (const row of next.blender || []) {
        const old = was.get(row.id);
        const asked = sent.get(row.id)?.anchor;
        delete row.anchor;
        if (asked === null) continue;
        if (asked !== undefined) { row.anchor = tie(row, idsOf(asked)); continue; }
        if (!old?.anchor) continue;
        // Unchanged: keeps its ties. Rewritten: its times are today's.
        if (old.code === row.code) { row.anchor = old.anchor; continue; }
        row.anchor = tie(row, (Array.isArray(old.anchor) ? old.anchor : [old.anchor]).map((t) => {
          const a = (next.actions || []).find((x) => x.id === t.action);
          const d = a ? (a.startMs || 0) - (t.at || 0) : 0; // its spans, on today's clock
          return { action: t.action, span: Array.isArray(t.span) ? t.span.map((v) => v + d) : undefined };
        }));
      }
    } catch (e) {
      return { success: false, error: `update_scene3d: ${e.message}` };
    }
    let scene;
    try {
      scene = normalizeScene(next, existing);
    } catch (e) {
      return { success: false, error: `update_scene3d: ${e.message}` };
    }
    const lockedBy = lockedSceneViolation(existing, scene);
    if (lockedBy) return { success: false, error: `update_scene3d: ${lockedBy}` };
    // Which shots this edit re-blocked: a world change (set, cast, blocking)
    // re-examines every shot; otherwise only the patched / added / confirmed ones.
    const world = _isObj(params.set) || Array.isArray(params.characters) || Array.isArray(params.props) || Array.isArray(params.blender)
      || Array.isArray(params.addActions) || Array.isArray(params.removeActions);
    const touched = world ? null : new Set([
      ...(params.shots || []).map((p) => p?.id),
      ...(params.addShots || []).map((p) => p?.id),
      ...(Array.isArray(params.confirmShots) ? params.confirmShots : []),
    ].filter(Boolean));
    // Looked at: a camera the agent re-framed or confirmed leaves the list.
    if (scene.cameraCheck?.length) {
      const seen = new Set([
        ...(params.confirmShots || []),
        ...(params.shots || []).filter((p) => { const x = _isObj(p?.set) ? p.set : (p || {}); return 'camera' in x || 'keyframes' in x || 'move' in x; }).map((p) => p.id),
      ]);
      scene.cameraCheck = scene.cameraCheck.filter((x) => !seen.has(x));
      if (!scene.cameraCheck.length) delete scene.cameraCheck;
    }
    await resolveImpacts(scene, existing);
    stampSources(scene, touched);
    // A card's photo cameras moved on the stage: they are the model's.
    if (scene.cardPreview) savePhotoCameras(scene, touched ? new Set(touched) : null);
    applyCardModels(scene); // the cards' models, always
    writeScene(scene);
    syncStoryMontage(scene);
    // Filmstrips of the changed shots from the live session, when it already
    // shows this version (a camera edit made on the stage).
    requestStrips(scene.id, touched ? [...touched] : null);
    let r = { rendered: [], reused: [], failed: [] };
    let looks = null;
    if (params.render !== false && hasLiveSession(scene.id)) {
      // The scene is open: the change goes into THAT Blender (in place when
      // it can, else rebuilt in the same process) and the agent looks at
      // its frames there. No second Blender building the whole world for
      // review sheets: those follow in the background for the cards.
      try {
        await liveTool.execute({ op: 'start', id: scene.id });
        const want = (Array.isArray(params.renderShots) && params.renderShots.length ? params.renderShots
          : touched ? [...touched] : []).slice(0, 4);
        looks = [];
        for (const sid of want) {
          const sh = (scene.shots || []).find((x) => x.id === sid);
          if (!sh) continue;
          const s0 = sh.startMs || 0, d = sh.durationMs || 3000;
          try { looks.push({ shot: sid, image: await liveLook(scene.id, sid, [s0 + 100, s0 + d / 2, s0 + d - 100]) }); } catch { /* the sheet follows */ }
        }
        renderScene(scene, { shotIds: want.length ? want : null }).catch(() => {});
      } catch {
        looks = null;
      }
    }
    if (params.render !== false && looks === null) {
      try {
        // renderShots: only the review sheets of those shots (a change seen
        // in one shot never waits for every sheet of the sequence).
        const only = Array.isArray(params.renderShots) && params.renderShots.length ? params.renderShots : null;
        r = await renderScene(scene, { shotIds: only, onProgress: (_p, label) => label && channel.log('scene3d', label) });
      } catch (e) {
        return { success: false, error: `update_scene3d: saved but render failed: ${e.message}`, scene: summarize(scene) };
      }
    }
    const pv = scene.storyboard?.id ? previzDirective(refreshPrevizFlags(scene.storyboard.id)) : null;
    // The photo check builds the set once per reference photo in its own
    // Blender (tens of seconds): only when the SET itself changed, never for
    // a camera, an action or a layer.
    const setChanged = JSON.stringify(existing.set || null) !== JSON.stringify(scene.set || null);
    return withPhotoCheck(params.render === false || !setChanged ? null : scene, {
      success: r.failed.length === 0,
      scene: summarize(scene),
      rendered: r.rendered,
      ...(Object.keys(timeMoved).length ? { timeMoved } : {}),
      ...(r.failed.length ? { failed: r.failed } : {}),
      ...(pv ? { previz3d: pv } : {}),
      ...(r.rendered.length ? buildReview(scene, r.rendered) : {}),
      ...(looks?.length ? { looks, artifacts: looks.map((l) => l.image), _reviewImages: looks.map((l) => l.image), lookNote: 'Frames of the changed shots from the open Blender (start, middle, end). Look at them.' } : {}),
      ...blenderLayerErrors(scene),
      ...timingReport(scene),
      ...physicsReport(scene),
    });
  },
};
