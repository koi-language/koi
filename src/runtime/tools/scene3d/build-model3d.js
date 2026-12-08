/**
 * build_model3d — model one object or one set in Blender from a script the
 * agent writes, export it as .glb for the previz, and hand back the review
 * (turnaround + the model seen from each reference photo's camera next to
 * and over the photo) so the agent can correct it until it matches.
 */

import fs from 'fs';
import { solveCamera } from './_camera-solve.js';
import { imageSize, scenesInSet } from './_card-models.js';
import path from 'path';
import { runBuilder, modelerScriptPath } from './_blender.js';
import { readModel, writeModel, modelDir, modelsDir, newModelId, cleanModelId } from './_models.js';
import { channel } from '../../io/channel.js';
import { stringifyDocJson } from '../../state/project-paths.js';

/** Makes [model] THE model of its location / object card, then brings every
 *  previz scene up to date with the cards. */
async function attachToCards(model) {
  const out = [];
  try {
    if (model.kind === 'set' && model.locationId) {
      const { readLocation, saveLocation } = await import('../../state/location-registry.js');
      const loc = readLocation(model.locationId);
      if (loc) {
        if (loc.model !== model.id) saveLocation({ ...loc, model: model.id, updatedAt: new Date().toISOString() });
        out.push(`location ${loc.id}`);
      }
    }
    if (model.kind !== 'set' && model.objectId) {
      const { readObject, saveObject } = await import('../../state/object-registry.js');
      const obj = readObject(model.objectId);
      if (obj) {
        if (obj.model !== model.id) saveObject({ ...obj, model: model.id, updatedAt: new Date().toISOString() });
        out.push(`object ${obj.id}`);
      }
    }
    const { syncCardModels } = await import('./_card-models.js');
    syncCardModels();
  } catch { /* best effort: the model itself is saved */ }
  return out;
}

/** While the modeler iterates, its card says so (`modelBuilding`): the card's 3D view shows
 *  "building" (the model blurred) instead of a half-done model. The LAST build (`final: true`)
 *  clears it; a forgotten final call expires in the GUI after a few minutes without builds. */
async function markCardsBuilding({ kind, locationId, objectId, modelId, rev }, building) {
  try {
    const now = new Date().toISOString();
    const apply = (doc) => {
      const next = { ...doc };
      if (building) next.modelBuilding = { modelId: modelId || null, rev: rev || null, updatedAt: now };
      else delete next.modelBuilding;
      return next;
    };
    if (kind === 'set' && locationId) {
      const { readLocation, saveLocation } = await import('../../state/location-registry.js');
      const loc = readLocation(locationId);
      if (loc && (building || loc.modelBuilding)) saveLocation(apply(loc));
    }
    if (kind !== 'set' && objectId) {
      const { readObject, saveObject } = await import('../../state/object-registry.js');
      const obj = readObject(objectId);
      if (obj && (building || obj.modelBuilding)) saveObject(apply(obj));
    }
  } catch { /* best effort: only the card's "building" badge */ }
}

/** The set's inside views are one more checklist line, judged like the rest (no box). */
const INSIDE_ITEM = 'inside views';
/** So are the views turning round what each photo looks at. */
const ORBIT_ITEM = 'orbit views';

/** The checklist as stored: { item, ref, box, status, note }, items with a name and a box. */
export function normChecklist(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const c of list) {
    const item = typeof c?.item === 'string' ? c.item.trim() : '';
    const box = Array.isArray(c?.box) && c.box.length === 4 && c.box.every((v) => Number.isFinite(Number(v)))
      ? c.box.map(Number) : null;
    if (!item || (!box && item !== INSIDE_ITEM && item !== ORBIT_ITEM)) continue;
    out.push({
      item,
      ref: Number.isInteger(c.ref) ? c.ref : 0,
      ...(box ? { box } : {}),
      status: c.status === 'ok' ? 'ok' : c.status === 'fix' ? 'fix' : 'unchecked',
      ...(Array.isArray(c.parts) && c.parts.length ? { parts: c.parts.map(String).filter(Boolean) } : {}),
      ...(c.floor === false ? { floor: false } : {}),
      ...(c.inWall === true ? { inWall: true } : {}),
      ...(Number(c.height) > 0 ? { height: Number(c.height) } : {}),
      ...(['camera', 'away', 'left', 'right'].includes(c.faces) ? { faces: c.faces } : {}),
      ...(c.note ? { note: String(c.note) } : {}),
    });
  }
  return out;
}

/** PROPORTIONS FIRST, FAST (Antonio, 24/11/2026, after a 24-build hall whose arch still read wrong: "que se
 *  centre en hacer algo más proporcionado, y que tarde muuuucho menos"). A model with reference photos is final
 *  when:
 *   - its INVENTORY of BIG parts (the checklist, 6+ for a set, 4+ for an object: walls, arch, openings, stair,
 *     furniture… each with its box on the photo and the model parts it is made of, `parts`) is complete;
 *   - every part FITS the photo: projected through the photo camera, its rectangle is within PART_SIZE_TOL of the
 *     photo's in width and height and within PART_SHIFT_TOL in place — or the fits stopped improving over the
 *     last PLATEAU_BUILDS builds (then what is still off is reported);
 *   - a set has the photo's lights.
 *  Fine detail and exact colour are reported, never blocking: they are a second round, on request. */
const INVENTORY_MIN = { set: 6, object: 4 };
const PART_SIZE_TOL = 0.06;
const PART_SHIFT_TOL = 0.025;
const PLATEAU_BUILDS = 2;
/** A part's silhouette must cover its outline in the photo this much (intersection / union). */
const OUTLINE_MIN = 0.75;

/** STRUCTURE EXACT, THE REST ALIKE (user, 26/11/2026: "que la estructura,
 *  paredes etc. coincidan, solo eso, el resto que sea parecido y punto"):
 *  the items made of structural kit pieces fit tightly; furniture and props
 *  only roughly (still never wrong in 3D). */
const STRUCTURE_KINDS = new Set(['room', 'wall', 'arch_ring', 'door', 'window', 'stairs', 'beam']);
const LOOSE_SIZE_TOL = 0.2;
const LOOSE_SHIFT_TOL = 0.08;
function structuralItems(existing) {
  const out = new Set();
  try {
    const parts = JSON.parse(fs.readFileSync(path.join(modelDir(existing.id), 'parts.json'), 'utf8'));
    for (const c of existing.checklist || []) {
      const mine = parts.filter((p) => (c.parts || []).some((x) => p.id === x || p.id.startsWith(String(x).toLowerCase())));
      if (mine.some((p) => STRUCTURE_KINDS.has(p.kind))) out.add(c.item);
    }
  } catch { /* no parts: every item strict */ return null; }
  return out;
}

/** The parts whose fit is off: [{ item, sx, sy, dx, dy, err }] (err = the worst of the four, as a fraction). */
function partsOff(existing) {
  const fits = existing.reviewed?.itemFits || {};
  const structural = structuralItems(existing);
  const off = [];
  for (const [item, f] of Object.entries(fits)) {
    const strict = !structural || structural.has(item);
    const sizeTol = strict ? PART_SIZE_TOL : LOOSE_SIZE_TOL;
    const shiftTol = strict ? PART_SHIFT_TOL : LOOSE_SHIFT_TOL;
    if (!f || f.error || f.flat || !Number.isFinite(f.sx)) continue;
    // Wrong in 3D (floating, off its wall, turned, a door 3 m wide…) is wrong, whatever its rectangle says.
    if (f.issues3d?.length) { off.push({ item, ...f, err: 0.6 }); continue; }
    // Seen edge-on (a door on a side wall): its width cannot be judged from the photo.
    const sxErr = f.edgeOn ? -1 : Math.abs(f.sx - 1) - sizeTol;
    const err = f.hiddenBy ? (strict ? 0.5 : -1) : Math.max(sxErr, Math.abs(f.sy - 1) - sizeTol,
      Math.abs(f.dx) - shiftTol, Math.abs(f.dy) - shiftTol,
      // Its silhouette against its exact outline in the photo.
      Number.isFinite(f.outline) ? OUTLINE_MIN - f.outline : -1);
    if (err > 0) off.push({ item, ...f, err });
  }
  return off.sort((x, y) => y.err - x.err);
}

/** How a part's fit reads as a correction, in words the modeler applies directly. */
export { STRUCTURE_KINDS, LOOSE_SIZE_TOL, LOOSE_SHIFT_TOL };

export function fitWords(f) {
  const pct = (v) => `${Math.round(Math.abs(v) * 100)}%`;
  const w = [];
  if (f.hiddenBy) {
    return `HIDDEN behind "${f.hiddenBy}" from the photo camera (in the photo it is seen): move or resize "${f.hiddenBy}" `
      + '(a room too small, a wall in the way) so the part shows';
  }
  if (Number.isFinite(f.outline) && f.outline < OUTLINE_MIN) {
    w.push(`its SHAPE matches the photo's outline only ${Math.round(f.outline * 100)}% (wrong shape, orientation — a stair climbing `
      + 'the other way, a door seen from the wrong side — or a part missing)'
      + (f.shapeDiff ? `; ${f.shapeDiff}` : '')
      + '. Its SHAPE MAP (last panel of its crop: RED = the photo has it, the model not; BLUE = the model has it, the photo not) shows '
      + 'exactly where: reshape THERE (args, rot, another kind, or build it from lathe / sweep / extruded profiles) until the map is grey');
  }
  if (f.issues3d?.length) w.push(`WRONG IN 3D (look at it from the side, on the orbit views): ${f.issues3d.join('; ')}`);
  if (Math.abs(f.sx - 1) > PART_SIZE_TOL && !f.edgeOn) w.push(`${pct(f.sx - 1)} too ${f.sx > 1 ? 'WIDE' : 'NARROW'}`);
  if (Math.abs(f.sy - 1) > PART_SIZE_TOL) w.push(`${pct(f.sy - 1)} too ${f.sy > 1 ? 'TALL' : 'SHORT'}`);
  if (Math.abs(f.dx) > PART_SHIFT_TOL) w.push(`${pct(f.dx)} of the photo's width too far ${f.dx > 0 ? 'RIGHT' : 'LEFT'}`);
  if (Math.abs(f.dy) > PART_SHIFT_TOL) w.push(`${pct(f.dy)} of the photo's height too ${f.dy > 0 ? 'LOW' : 'HIGH'}`);
  return w.join(', ');
}

/** Why the model does not yet match the photo's proportions, or null. */
function fidelityProblem(existing, checklist, params) {
  const refs = existing.references || [];
  if (!refs.length) return null;
  const kind = existing.kind === 'set' ? 'set' : 'object';
  const min = INVENTORY_MIN[kind];
  const items = checklist.filter((c) => c.box);
  const how = 'The INVENTORY lines: one per BIG part of the photo (a set: the arch, each door and window, the stair, the beams, '
    + 'each big piece of furniture; an object: its main masses), each with its box on the photo [x0,y0,x1,y1] (tight round the part). '
    + 'Add the missing ones with edit lines "+ <id> <kind> \"what it is\" [x0,y0,x1,y1]".';
  if (items.length < min) return `the inventory lists only ${items.length} big part(s); a ${kind} needs ${min}+. ${how}`;
  const noParts = items.filter((c) => !c.parts?.length).map((c) => c.item);
  if (noParts.length) return `inventory items with no \`parts\` (the model objects they are made of): ${noParts.slice(0, 8).join(', ')}. ${how}`;
  const fits = existing.reviewed?.itemFits || {};
  const broken = items.filter((c) => fits[c.item]?.error).map((c) => `${c.item} (${fits[c.item].error})`);
  if (broken.length) return `these parts could not be measured: ${broken.slice(0, 6).join('; ')}. Fix their \`parts\` names (prefixes of your model objects' names), rebuild.`;
  const off = partsOff(existing);
  if (off.length && !onPlateau(existing.history)) {
    return 'the proportions do not match the photo yet. Seen through the photo camera, these parts are off: '
      + off.slice(0, 8).map((f) => `${f.item}: ${fitWords(f)}`).join('; ')
      + '. Apply those corrections to THOSE parts in the script (scale the size, move the place), rebuild, and read `partFits` again.';
  }
  const insane = existing.reviewed?.sanity || [];
  if (insane.length) {
    return 'the stage does not hold up in 3D (the photo camera forgives it, any other camera will not): '
      + insane.slice(0, 8).map((x) => `${x.item}: ${x.problem}`).join('; ')
      + '. Fix each in the parts (at / scale / args), rebuild, and check the orbit images from above and the sides.';
  }
  if (kind === 'set' && !existing.reviewed?.lights && params.photoHasNoLights !== true) {
    return 'the set has no lights: give it THE PHOTO\'S LIGHT (light() for a window\'s daylight, a lamp or a candle; lamp(..., light_power=) '
      + 'for a flame or bulb you model), where the photo has them, in the materials pass. Only when the photo truly shows no light '
      + 'source, call final with `photoHasNoLights: true`.';
  }
  return null;
}

/** The parts stopped getting closer: no build of the last PLATEAU_BUILDS lowered the worst part error. */
function onPlateau(history) {
  const h = (history || []).filter((x) => Number.isFinite(x?.partErr));
  if (h.length < PLATEAU_BUILDS + 1) return false;
  const best = Math.min(...h.slice(0, -PLATEAU_BUILDS).map((x) => x.partErr));
  return h.slice(-PLATEAU_BUILDS).every((x) => x.partErr > best - 0.005);
}

/** `final: true`: the build last reviewed is declared finished. Only real defects of the stage block it (faces
 *  that flicker, textures that smear). No rebuild: what is finished is what
 *  was reviewed. */
/** Parts that belong to NO inventory item: nothing the photo shows, so no
 *  check ever compares them with it — invented (25/11/2026: a 60 cm "return"
 *  wall the modeler added to close a gap stood as a dark column beside the
 *  arch). The room and pure lights are the tool's / the set's own. */
function unlistedParts(parts, checklist) {
  const pre = (checklist || []).flatMap((c) => (c.parts || []).map((x) => String(x).toLowerCase()));
  return (parts || []).filter((p) => p && p.id && !['room', 'light'].includes(p.kind)
    && !pre.some((x) => p.id.toLowerCase() === x || p.id.toLowerCase().startsWith(x))).map((p) => p.id);
}

/** Turn a camera { position, target } by [dz] metres up and [dpitch] degrees (up +). */
function adjustCamera(cam, dz, dpitch) {
  if (!cam || !Array.isArray(cam.position) || !Array.isArray(cam.target)) return cam;
  const P = cam.position.map(Number);
  const T = cam.target.map(Number);
  let f = [T[0] - P[0], T[1] - P[1], T[2] - P[2]];
  const dist = Math.hypot(...f) || 1;
  f = f.map((v) => v / dist);
  let r = [f[1], -f[0], 0];
  const rn = Math.hypot(...r) || 1;
  r = r.map((v) => v / rn);
  const up = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const a = (Number(dpitch) || 0) * Math.PI / 180;
  const f2 = f.map((v, i) => v * Math.cos(a) + up[i] * Math.sin(a));
  const P2 = [P[0], P[1], P[2] + (Number(dz) || 0)];
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return { ...cam, position: P2.map(r3), target: P2.map((v, i) => r3(v + f2[i] * dist)) };
}

/** What the agent reads about the library assets it got. */
const ASSETS_NOTE = 'Library assets (kind "asset"): each PINNED `asset` part is built with its model (`id`, real size `dims` w/d/h in m) '
  + 'and keeps it on later builds. It is fitted to the photo like any part (place, size, turn): never rebuild it from kit pieces '
  + 'unless no candidate looks like the photo. To change it: edit line "<part> id=<another asset id>".';
const ASSETS_PENDING_NOTE = 'NOT BUILT yet: these asset parts are never built from the search alone. Look at the candidates sheet (first image) '
  + 'and pin one ONLY if it is EXTREMELY like the photo — the same kind of thing, the same silhouette and proportions, the same style '
  + 'and period, the same material (a rush-seat ladder-back chair is NOT a painted modern chair; a glass oil lamp on an iron bracket is NOT '
  + 'an industrial sconce): edit line "<part> id=<asset id>". If none is that close, replace the part with kit pieces '
  + '(edit lines "- <part>" and "+ <id> <kit kind> ... [box]"). Nearly alike is NOT enough: when in doubt, kit pieces.';
const ASSETS_SHEET_NOTE = ' THE FIRST IMAGE is the candidates sheet: per asset part, the PHOTO crop (left) and the library candidates '
  + '(their ids under them). Pin one ONLY if it is EXTREMELY like the photo (same kind, silhouette, proportions, style, material); '
  + 'if none is, build that part from kit pieces instead.';
const UNLISTED_NOTE = 'in NO inventory item, so nothing the photo shows: invented. Every piece is something the photo shows — '
  + 'make it an indented line under the item it belongs to (start over) or REMOVE it (edit line "- <id>"). A gap between pieces is '
  + 'closed by resizing the pieces the photo shows, never by a filler.';

/** A rebuilt SET: the scenes that happen in it, to be blocked again. */
function reblockFor(existing) {
  if (existing.kind !== 'set') return {};
  let scenes = [];
  try { scenes = scenesInSet(existing.id, existing.locationId); } catch { /* no project */ }
  if (!scenes.length) return {};
  return {
    reblock: scenes,
    reblockNote: 'The set changed, so the blocking of every scene in `reblock` was written against the OLD set: '
      + 'character and prop positions, walks, sits, the set pieces they use (a chair they pull out, a bed they lie on) and '
      + 'the cameras no longer match it. Re-block EACH of them against the new set NOW: spawn one previz-creator per scene, '
      + 'all in parallel, each given its storyboardId, storyboardSceneId and scene3dId and the task "the set was rebuilt: '
      + 'work out the positions, movements, set-piece interactions and cameras again against the new set, keeping the '
      + 'script, the shots and their timing". If you are a model-builder, put this list in your reply so the caller does it.',
  };
}

async function finalize(existing, params) {
  const fail = (error) => ({ success: false, error: `build_model3d final: ${error}`, final: false });
  if (!existing) return fail('pass the `id` of the model you built and reviewed.');
  const dir = modelDir(existing.id);
  let src = typeof params.script === 'string' && params.script.trim() ? params.script : null;
  if (!src && params.scriptFile) { try { src = fs.readFileSync(params.scriptFile, 'utf8'); } catch { /* */ } }
  if (src) {
    let built = '';
    try { built = fs.readFileSync(path.join(dir, 'build.py'), 'utf8'); } catch { /* */ }
    if (src.trim() !== built.trim()) {
      return fail('a script different from the last build: build it first (without `final`), review its images, then call final with no script.');
    }
  }
  // The simple method (9/11/2026): the agent judged the review itself; finish.
  if (existing.mode === 'simple') {
    writeModel({ ...existing, final: existing.rev, pending: [], updatedAt: new Date().toISOString() });
    await markCardsBuilding({
      kind: existing.kind, locationId: existing.locationId, objectId: existing.objectId, modelId: existing.id, rev: existing.rev,
    }, false);
    return {
      success: true,
      final: true,
      model: { id: existing.id, name: existing.name, kind: existing.kind, rev: existing.rev, dims: existing.dims },
      ...reblockFor(existing),
      note: 'Finished: the card shows this build in 3D. NEVER show the user the review images nor their paths. Tell the user, in '
        + 'their language and in a few words, that it is done and what still differs from the photo, if anything.',
    };
  }
  // As close to the photo as it gets: the inventory, the scores, the light.
  const checklist = normChecklist(Array.isArray(params.checklist) ? params.checklist : existing.checklist);
  const open = checklist.filter((c) => c.status && c.status !== 'ok');
  // Faces of two objects on one plane flicker in stripes as the camera moves.
  const zf = existing.reviewed?.rev === existing.rev ? existing.reviewed.zFighting || [] : [];
  const st = existing.reviewed?.rev === existing.rev ? existing.reviewed.stretched || [] : [];
  if (['1', '2', '3', '4'].includes(String(existing.lastPass || ''))) {
    return fail('the last build is a SHAPES pass (plain clay, no materials). Once every shape is in place, do the MATERIALS '
      + 'pass: `pass: 5`, each material a pbr(color=photo_color(...) measured on ITS surface in the photo, texture= the kind '
      + 'of surface the photo shows), build, look at it, then call final.');
  }
  const prop = existing.kind === 'set' && existing.reviewed?.rev === existing.rev ? existing.reviewed.proportions : null;
  // The anchors only solve the photo camera. Once the parts are measured
  // against the photo (part fits), THOSE judge the proportions: the anchors'
  // points were written before the tool fitted the parts, so their error can
  // never close (a hall spent 4 builds chasing it).
  const measured = Object.values(existing.reviewed?.itemFits || {}).some((f) => f && !f.error && Number.isFinite(f.sx));
  if (existing.kind === 'set' && (existing.references || []).length && !measured) {
    const why = proportionsProblem(prop);
    if (why) return fail(why);
  }
  {
    let stored = [];
    try { stored = JSON.parse(fs.readFileSync(path.join(dir, 'parts.json'), 'utf8')); } catch { /* a script model */ }
    const inv = (existing.references || []).length ? unlistedParts(stored, checklist) : [];
    if (inv.length) return fail(`parts ${inv.join(', ')}: ${UNLISTED_NOTE}`);
  }
  {
    const why = fidelityProblem(existing, checklist, params);
    if (why) return fail(why);
  }
  if (st.length) {
    return fail(`stretched textures (streaks and blocks from any other point of view): ${st.join('; ')}. Give those `
      + 'surfaces a generated material instead (pbr(..., texture=...) in the colour photo_color measures), rebuild, look at the orbit views from above, then call final.');
  }
  {
    const lz = (existing.reviewed?.rev === existing.rev ? existing.reviewed.lightZones || [] : [])
      .filter((z) => z.brightness < 0.4 || z.brightness > 2.5);
    if (lz.length) {
      return fail(`the light does not match the photo: ${lz.map((z) => `${z.zone} ${z.reads}${z.things?.length ? ` (${z.things.join(', ')})` : ''}`).join('; ')}. `
        + 'Light it with the set\'s own lights (a lamp / light line near a dark zone — the source the photo shows there —, less power near a bright one), build again.');
    }
  }
  if (zf.length) {
    return fail(`faces on one plane (they flicker as the camera moves): ${zf.join('; ')}. Pull the front one out 5 mm `
      + 'or more, or trim one so they only meet at an edge, rebuild, then call final.');
  }
  const fid = existing.reviewed?.fidelity;
  const pending = [
    ...partsOff(existing).map((f) => ({ item: f.item, note: `still ${fitWords(f)} (no more progress)` })),
    ...open.map((c) => ({ item: c.item, note: c.note || '' })),
    ...zf.map((z) => ({ item: 'z-fighting', note: z })),
    ...st.map((t) => ({ item: 'stretched texture', note: t })),
  ];
  writeModel({ ...existing, checklist, final: existing.rev, pending, updatedAt: new Date().toISOString() });
  await markCardsBuilding({
    kind: existing.kind, locationId: existing.locationId, objectId: existing.objectId, modelId: existing.id, rev: existing.rev,
  }, false);
  return {
    success: true,
    final: true,
    model: { id: existing.id, name: existing.name, kind: existing.kind, rev: existing.rev, dims: existing.dims },
    ...(pending.length ? { pending } : {}),
    ...(fid ? { fidelity: { detail: fid.detail, match: fid.match } } : {}),
    ...reblockFor(existing),
    note: 'Finished: the card shows this build in 3D. NEVER show the user the review images (orbit, compare, turnaround) '
      + 'nor their paths: they look at the 3D on the card. Tell the user, in their language and in a few words, that it is done and how close it '
      + 'is to the photo; if `pending` lists something still different, name it plainly.',
  };
}

/** How well the set's proportions match its main photo, from the anchors
 *  of the first reference (the camera solved from them): the user's rule
 *  (19/11/2026) is that the agent proves it looks like the photo, at least
 *  in proportions, before asking them anything. */
function proportionsOf(refs, cameraFit, offModel) {
  const r0 = refs?.[0];
  const fit = (cameraFit || []).find((f) => f.ref === 0);
  const anchors = (r0?.anchors || []).filter((a) => Array.isArray(a?.px) && Array.isArray(a?.world));
  if (!anchors.length) return { anchors: 0 };
  const xs = anchors.map((a) => Number(a.px[0])), ys = anchors.map((a) => Number(a.px[1]));
  const spread = [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)].map((v) => Math.round(v * 100) / 100);
  // Which ninths of the photo hold an anchor: a part nobody anchored can be
  // anywhere (a table twice its size passed with all anchors elsewhere).
  const cells = [...new Set(anchors.map((a) => `${Math.min(2, Math.floor(Number(a.px[0]) * 3))},${Math.min(2, Math.floor(Number(a.px[1]) * 3))}`))];
  if (!fit || fit.error) return { anchors: anchors.length, spread, cells, error: fit?.error || 'not solved' };
  const h = fit.photoHeightPx || 1000;
  return {
    anchors: anchors.length, spread, cells,
    rms: Math.round((fit.rmsPx / h) * 1000) / 1000,
    worst: (fit.worst || []).map((w) => ({ label: w.label, err: Math.round((w.errPx / h) * 1000) / 1000, dx: w.dx, dy: w.dy })),
    offModel: (offModel || []).filter((a) => a.ref === 0).map((a) => a.label),
  };
}

// Structure faithful to the photo (user, 19/11/2026: a set at 1.8 % / 3.1 %
// still had the table twice too big and read as "nothing like it").
const PROP_MIN = 8;
const PROP_CELLS = 5;    // of the photo's 3 x 3 ninths
const PROP_RMS = 0.02;   // of the photo height (the part fits check the rest)
const PROP_WORST = 0.04;

function proportionsProblem(p) {
  const how = `Pass ${PROP_MIN}+ \`anchors\` on the main photo (references[0]), over the WHOLE photo (${PROP_CELLS} of its 9 ninths at least), near and far, `
    + 'AT LEAST TWO ON EVERY BIG PART (each wall\'s corners at floor and ceiling, door and window corners, the arch\'s key and both springs, '
    + 'the stair\'s first and top step, the table\'s corners and a leg foot, the chair, the barrel, beam ends); each `world` = that point ON your model. Build, read `cameraFit`, move the parts whose '
    + 'anchors are off, rebuild.';
  if (!p || !p.anchors) return `the proportions are not proven against the photo yet. ${how}`;
  if (p.anchors < PROP_MIN) return `only ${p.anchors} anchors: ${PROP_MIN} or more are needed to judge the structure. ${how}`;
  if (p.cells && p.cells.length < PROP_CELLS) return `the anchors cover only ${p.cells.length} of the photo's 9 ninths: a part nobody anchored can be anywhere. ${how}`;
  if (p.spread && (p.spread[0] < 0.6 || p.spread[1] < 0.45)) {
    return `the anchors are bunched (they span ${Math.round(p.spread[0] * 100)}% of the photo's width and ${Math.round(p.spread[1] * 100)}% of its height): spread them over the whole photo. ${how}`;
  }
  if (p.error) return `the camera could not be solved from the anchors (${p.error}). ${how}`;
  if (p.offModel?.length) return `anchors that are not on the model: ${p.offModel.join(', ')}. Each anchor's world point must be a point of the model.`;
  const bad = (p.worst || []).filter((w) => w.err > PROP_WORST);
  if (p.rms > PROP_RMS || bad.length) {
    return `the model does not match the photo's proportions yet (anchor error ${Math.round(p.rms * 1000) / 10}% of the photo height on `
      + `average, at most ${PROP_RMS * 100}% allowed; each under ${PROP_WORST * 100}%). Worst: `
      + (p.worst || []).slice(0, 4).map((w) => `${w.label} ${Math.round(w.err * 1000) / 10}% (dx ${w.dx}, dy ${w.dy} px)`).join('; ')
      + '. Move THOSE parts of the model (or fix a misread anchor), rebuild, then call final.';
  }
  return null;
}

export default {
  type: 'build_model3d',
  intent: 'build_model3d',
  description:
    'Model ONE object (a car, a machine, a piece of furniture…) or ONE set (a street, a room, a circuit) in Blender for ' +
    'the 3D previz, from a Blender Python script YOU write (activate the `3d-modeler` skill first: conventions, the KIT ' +
    'of pieces, the cameras and the review loop). THE METHOD (user, 08/12/2026: the 9 November one): measure the photos, ' +
    'write the script BUILT FROM THE KIT (room, wall openings, doors, windows, stairs, house, table, chair, lathe, extrude…) ' +
    'at the measured sizes, every surface one flat pbr colour from photo_color, estimate each photo camera; build, LOOK at ' +
    'the review, fix the camera (whole model off) or the part (one part off), rebuild with the same `id`, up to ~5 rounds, ' +
    'then `final: true`. Built exactly as written: no clay passes, no anchors, no automatic fitting or colouring. Pass the ' +
    'script as `scriptFile` (a .py you wrote; edit it and call again to iterate) or inline `script`. `references`: the photos ' +
    'the model must match, each with the camera you estimate it was taken from ({ image, camera:{ position:[x,y,z], ' +
    'target:[x,y,z], lens:mm } } in the model\'s frame) — the review renders the model from that camera next to the photo ' +
    'and blended over it. Returns { model:{ id, path, dims, triangles }, review } with the review images attached. Use it ' +
    'in a scene with prop `model: <id>` or set `model: <id>`.',
  thinkingHint: 'Modeling in 3D',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Model to rebuild, or the id to CREATE a new model under (a piece of a set: "<set>-<piece>", with `kind` and a script); omit to create with a fresh id.' },
      name: { type: 'string' },
      kind: { type: 'string', enum: ['object', 'set'] },
      description: { type: 'string', description: 'What it is (one line).' },
      inventory: {
        type: 'string',
        description: 'FIRST BUILD: THE MODEL AS LINES, one per thing the photo shows (no JSON): '
          + '"<id> <kind> \\"what it is\\" [x0,y0,x1,y1] key=value flags". <id> lower_snake_case; <kind> a kit piece (room, wall, door, window, '
          + 'arch_ring, stairs, table, chair, bench, barrel, box, cylinder, lathe (profile=[[r,z],…]), extrude, sweep, beam, lamp, light, tree…) '
          + 'or `asset` (a READY-MADE textured library model, the quoted words its search; h= its real height in m, required); the box its place '
          + 'on the photo (0..1, y down, tight) — it makes the line an INVENTORY item; key=value its args (h= w= d= r= for height width depth '
          + 'radius; materials #hex/texture: mat=#6b4a2e/wood, walls=#d9b88a/plaster); flags: wall (hung off the floor), inwall (set into a '
          + 'wall: its recess is cut), at=x,y,z (by hand instead of the photo), rot=deg. An INDENTED line is one more part of the item above '
          + '(a lamp\'s flame). Sizes left out take kit defaults: the tool places, sizes and fits every part to its box anyway. '
          + 'The room: "hall room w=5 d=7 h=3.2 walls=#…/plaster floor=#…/tiles ceiling=#…/planks" (no box).',
      },
      edit: {
        type: 'string',
        description: 'LATER BUILDS: changes as lines (no JSON): "<id> key=value…" (args merged; rot= at= kind=), "<id> [x0,y0,x1,y1]" (correct '
          + 'its box), "<id> id=<asset id>" (pin a library asset), "- <id>" (remove), "+ <inventory line>" (add). Small fixes (1-3 parts) go '
          + 'through tweak_model3d. No `edit` at all = rebuild as it is (to see the whole and finish).',
      },
      startOver: { type: 'boolean', description: 'Only to throw the model away and start over from a new `inventory`.' },
      scriptFile: { type: 'string', description: 'Absolute path of a Blender Python modeling script: the whole model (old way), or with `parts` the EXTRA for shapes no kit piece has (a car body, a hull).' },
      script: { type: 'string', description: 'The script inline (instead of scriptFile).' },
      references: {
        type: 'array',
        items: { type: 'object' },
        description: '[{ image: <abs path>, camera: { position, target, lens, roll? }, anchors?, inSet? }]. A PIECE of a set seen in the '
          + 'set\'s photo: give the camera in the SET frame and `inSet: { at: [x, y, z] (its block\'s bottom centre), rot (deg) }`; the tool '
          + 'turns it into the piece\'s own frame. `anchors` (6+, spread over '
          + 'the whole photo, near and far): [{ label, px: [x, y] (where it is in the photo, 0..1, y DOWN), world: [x, y, z] '
          + '(the same point in YOUR model) }]: sharp points both show (room corners at floor and ceiling, window and door '
          + 'corners, the arch apex, table corners, a beam end). The tool then SOLVES the photo camera from them (`camera` is '
          + 'only the start) and returns `cameraFit`: the solved camera and each anchor\'s error in photo pixels.',
      },
      locationId: { type: 'string', description: 'Saved location this set is (kind "set"): the model becomes THE 3D set of that location card, and every previz scene in that place uses it.' },
      objectId: { type: 'string', description: 'Saved object card this object is (kind "object"): the model becomes THE 3D model of that card, and every previz prop that is this object uses it.' },
      characterId: { type: 'string', description: 'Saved character this belongs to, if any.' },
      autoFit: { type: 'boolean', description: 'Default true: the tool fits every inventory part (with `parts`) to its box on the photo itself and keeps the correction between builds.' },
      resetFit: { type: 'array', items: { type: 'string' }, description: 'Inventory items whose kept auto-fit correction is dropped (["*"] = all): after you changed that part yourself or fixed its box.' },
      autoLook: { type: 'boolean', description: 'Default true: in the materials pass the tool colours every visible surface from the photo and lights the set like the photo.' },
      photoHasNoLights: { type: 'boolean', description: 'With `final` on a set: the photo shows no light source at all (no window, lamp, candle, sky), so the set has no lights of its own.' },
      pass: {
        type: 'number',
        description: 'The sculpting pass this build is: 1 blocks, 2 shapes, 3 detail, 4 assembly (a set built from pieces), '
          + '5 MATERIALS. Passes 1-4 build in plain CLAY (no colour, no texture: the review shows only the forms); go to 5 only '
          + 'when every shape is in place. Pass 5: each material pbr(name, photo_color(photo, points ON that surface), '
          + 'texture="wood" | "planks" | "brick" | "tiles" | "plaster" | "stone" | "cobble" | "metal" | "fabric" | "earth" | '
          + '"grass" | "leaves" | "roof_tiles", as the photo shows that surface): the texture is generated in that colour at '
          + 'its real size, plus THE PHOTO\'S LIGHTS (light(), lamp(..., light_power=)). `final` is refused on a clay build.',
      },
      final: {
        type: 'boolean',
        description: 'Declare the model finished: the card stops showing "building" and shows it. Call it WITHOUT a new '
          + 'script, on the build you last reviewed, once every big part FITS the photo (`partFits`) or the fits stopped improving, '
          + 'after ONE materials-and-lights pass. Refused otherwise, and for faces that flicker or smeared textures.',
      },
    },
  },

  async execute(params = {}) {
    const existing = params.id ? readModel(cleanModelId(params.id)) : null;
    // A new model may be created under the id it was ASKED for (a piece of a
    // set: "zaguan-escalera"), so the set can place it before it exists.
    if (params.id && !existing && (params.final === true || !params.kind)) {
      return { success: false, error: `build_model3d: no model "${params.id}" (to create one under this id, pass \`kind\` and a script).` };
    }
    if (params.final === true) return finalize(existing, params);
    // THE MODEL AS LINES (user, 25/11/2026: "quita el json"): `inventory`
    // (one line per thing of the photo) and `edit` (one line per change) are
    // turned here into the parts program and its inventory.
    const lines = await import('./_inventory-lines.js');
    const nonEmpty = (v) => Array.isArray(v) && v.length > 0;
    if (nonEmpty(params.parts) || nonEmpty(params.partsPatch) || nonEmpty(params.checklist)) {
      return { success: false, error: 'build_model3d: JSON `parts` / `partsPatch` / `checklist` are no longer taken. Write the model as '
        + '`inventory` LINES (first build) and fix it with `edit` LINES (see the 3d-modeler skill): e.g. inventory '
        + '"barrel asset \"wooden barrel\" h=0.9 [0.65,0.49,0.72,0.66]", edit "barrel h=1.0" / "- lamp" / "+ chair asset \"rush chair\" h=0.95 [0.15,0.72,0.35,1]".' };
    }
    let editSmall = false;
    if (typeof params.inventory === 'string' && params.inventory.trim()) {
      const inv = lines.parseInventory(params.inventory);
      if (inv.errors.length) return { success: false, error: `build_model3d: inventory: ${inv.errors.slice(0, 8).join('; ')}` };
      let hasParts = false;
      if (existing) { try { hasParts = fs.existsSync(path.join(modelDir(existing.id), 'parts.json')); } catch { /* none */ } }
      // Starting over throws away every fit the tool made; an agent restarted
      // on every round instead of fixing (25/11/2026: 4 full inventories,
      // ~90 s of writing each). Once a build came out, it is fixed, not redone.
      const recent = existing?.updatedAt && Date.now() - Date.parse(existing.updatedAt) < 30 * 60 * 1000 && (existing.history || []).length;
      if (hasParts && params.startOver === true && recent) {
        return { success: false, error: 'build_model3d: no starting over: this model was built minutes ago. FIX it: `tweak_model3d` with `edit` '
          + 'lines for one or two parts at a time ("stair2 w=1.0 rot=-90", "back_window [0.40,0.27,0.43,0.48]", "- chair", "+ <line>"), '
          + 'or ONE build_model3d `edit` with several lines. Each part off is one line, not a new inventory.' };
      }
      if (hasParts && params.startOver !== true) {
        return { success: false, error: 'build_model3d: this model already has its inventory: fix it with `edit` lines (or `tweak_model3d`). '
          + 'A new `inventory` only to start the model over from scratch, with `startOver: true`.' };
      }
      params = { ...params, parts: inv.parts, checklist: inv.checklist, ...(hasParts ? { replaceParts: true } : {}) };
    } else if (typeof params.edit === 'string') {
      let cur = null;
      try { cur = existing ? JSON.parse(fs.readFileSync(path.join(modelDir(existing.id), 'parts.json'), 'utf8')) : null; } catch { /* none */ }
      if (!cur) return { success: false, error: 'build_model3d: `edit` needs a model built from an `inventory` first.' };
      const ed = lines.parseEdit(params.edit, cur, existing.checklist || []);
      if (ed.errors.length) return { success: false, error: `build_model3d: edit: ${ed.errors.slice(0, 8).join('; ')}` };
      editSmall = ed.partsPatch.length >= 1 && ed.partsPatch.length <= 3 && !ed.addItems.length && !Object.keys(ed.boxes).length;
      params = { ...params, partsPatch: ed.partsPatch, checklist: lines.applyEditToChecklist(existing.checklist || [], ed) };
    }
    // A SET from a photo is built in pass 5 from its first build (the tool
    // places, fits, colours and lights it): the clay passes 1-4 are the old
    // flow (25/11/2026: an agent read an old "pass 1" section and built in
    // clay, three builds, nothing final). Only a piece of a set (inSet) keeps them.
    // THE SIMPLE METHOD (user, 08/12/2026: "the algorithm of 9 November,
    // faster and closer"): a model built from the agent's own Blender script,
    // with no inventory / parts program, is built exactly as written: its
    // camera, its flat colours, no clay passes, no auto-fit / auto-look /
    // photo AI, and `final` without the later gates. The kit pieces remain
    // available inside the script (that is the speed we keep).
    let hasStoredParts = false;
    if (existing) { try { hasStoredParts = fs.existsSync(path.join(modelDir(existing.id), 'parts.json')); } catch { /* none */ } }
    const simple = !Array.isArray(params.parts) && !Array.isArray(params.partsPatch) && !hasStoredParts
      && ((typeof params.script === 'string' && params.script.trim()) || params.scriptFile || existing?.mode === 'simple');
    const setLike = params.kind === 'set' || (!params.kind && existing?.kind === 'set');
    const hasRefs = (Array.isArray(params.references) ? params.references : existing?.references || []).length > 0;
    const pieceOfSet = (Array.isArray(params.references) ? params.references : []).some((r) => r?.inSet);
    // STRUCTURE FIRST, THEN MATERIALS (user, 26/11/2026: "antes de aplicar
    // colores y materiales, tener la estructura de la malla de todo"): a set
    // from a photo is built in plain CLAY until its structure matches the
    // photo (not 100 %, but not different); then the next build dresses it
    // (materials, lights) and can finish. The tool decides the pass.
    if (simple) params = { ...params, pass: undefined };
    else if (setLike && hasRefs && !pieceOfSet) params = { ...params, pass: existing?.structureOk ? 5 : 1 };
    // SMALL FIXES GO THROUGH tweak_model3d (seconds, not a build): a patch of
    // 1-3 parts on a model whose scene is ready for it is refused here.
    if (existing && editSmall && !params.references && !params.resetFit) {
      let fj = null;
      try { fj = JSON.parse(fs.readFileSync(path.join(modelDir(existing.id), 'focus.json'), 'utf8')); } catch { /* none */ }
      if (fj && fj.rev === existing.rev) {
        return {
          success: false,
          error: 'build_model3d: a fix of 1-3 parts goes through `tweak_model3d` (same `edit` lines): it answers in seconds with those '
            + 'parts against the photo. Call build_model3d again only to see the whole model and finish (no `edit`), '
            + 'or for a change of the inventory, the references or many parts at once.',
        };
      }
    }
    let src = typeof params.script === 'string' && params.script.trim() ? params.script : null;
    if (!src && params.scriptFile) {
      try { src = fs.readFileSync(params.scriptFile, 'utf8'); } catch (e) {
        return { success: false, error: `build_model3d: cannot read scriptFile: ${e.message}` };
      }
    }
    // THE PARTS PROGRAM (data, not code): `parts` replaces it, `partsPatch`
    // edits it by id; a script given with it is the EXTRA (custom shapes).
    const { checkParts, patchParts, compileParts, foldFixes } = await import('./_parts-program.js');
    const exDir = existing ? modelDir(existing.id) : null;
    let stored = null;
    let storedExtra = null;
    if (exDir) {
      try { stored = JSON.parse(fs.readFileSync(path.join(exDir, 'parts.json'), 'utf8')); } catch { /* none */ }
      try { storedExtra = fs.readFileSync(path.join(exDir, 'extra.py'), 'utf8'); } catch { /* none */ }
    }
    let program = null;
    // Once a model has its parts, every later build is a PATCH: re-sending
    // the whole list costs the agent minutes of writing and fills its
    // context (user rule, 24/11/2026). A full list only to start over.
    if (Array.isArray(params.parts) && stored && params.replaceParts !== true) {
      return {
        success: false,
        error: 'build_model3d: this model already has its parts. Send ONLY what changes, as `partsPatch`: '
          + '[{ id, set: { args: {...}, at, rot, scale } } | { id, remove: true } | { add: { id, kind, args, at, rot } }]. '
          + 'Never the whole `parts` list again (pass `replaceParts: true` only to start the model over from scratch).',
      };
    }
    if (Array.isArray(params.parts)) program = params.parts;
    else if (Array.isArray(params.partsPatch)) {
      if (!stored) return { success: false, error: 'build_model3d: `partsPatch` needs a model built from `parts` first.' };
      const r = patchParts(stored, params.partsPatch);
      if (r.errors.length) return { success: false, error: `build_model3d: ${r.errors.join('; ')}` };
      program = r.parts;
    } else if (stored && !src) program = stored;
    let extra = null;
    let assetInfo = null;
    let roomBack = {};
    let roomVp = {};
    if (program) {
      const errs = checkParts(program);
      if (errs.length) return { success: false, error: `build_model3d: ${errs.slice(0, 8).join('; ')}` };
      // A SET from a photo stands in ONE room the tool fits to the photo
      // (sized from its depth, walls on its real planes, every piece squared
      // to it and checked inside it). Loose walls placed by hand drift apart
      // from above (24/11/2026: a door walled in behind the stair, the arch
      // through a side wall).
      const isSet = params.kind === 'set' || (!params.kind && existing?.kind === 'set');
      const hasPhoto = (Array.isArray(params.references) ? params.references : existing?.references || []).length > 0;
      if (isSet && hasPhoto && !program.some((p) => p.kind === 'room' && (p.at === 'auto' || existing?.autoFits?.[`planes:${p.id}`]))) {
        return {
          success: false,
          error: 'build_model3d: a set from a photo needs its enclosure as ONE `room` part with `"at": "auto"` '
            + '({ id: "hall", kind: "room", args: { width, depth, height, thickness, beams, walls: {...}, floor: {...}, ceiling: {...} }, at: "auto" }): '
            + 'the tool sizes it from the photo, fits its walls to the photo\'s planes and keeps every piece inside it, squared to it. '
            + 'Do not build the enclosure from loose `wall` / `box` parts (remove them); a `wall` part is only for a partition inside the room '
            + '(the arch\'s wall), and the tool spans it wall to wall.',
        };
      }
      // Library assets (kind "asset"): picked, downloaded and pinned (args.id, args.file) before compiling.
      if (program.some((p) => p.kind === 'asset')) {
        const { resolveAssets } = await import('./_asset-library.js');
        assetInfo = await resolveAssets(program);
        if (assetInfo.errors.length) return { success: false, error: `build_model3d: ${assetInfo.errors.join('; ')}` };
      }
      extra = src ?? storedExtra;
      const { withArchOpenings } = await import('./_parts-program.js');
      src = compileParts(withArchOpenings(program, normChecklist(Array.isArray(params.checklist) ? params.checklist : existing?.checklist))
        .filter((p) => p.kind !== 'asset' || p.args?.file)
        .map((p) => (p.kind === 'room' && p.args && ('back' in p.args || 'vp' in p.args) ? { ...p, args: Object.fromEntries(Object.entries(p.args).filter(([k]) => k !== 'back' && k !== 'vp')) } : p))) + (extra ? `\n# ── extra (custom shapes) ──\n${extra}\n` : '');
    }
    if (!src && existing) {
      try { src = fs.readFileSync(path.join(modelDir(existing.id), 'build.py'), 'utf8'); } catch { /* none */ }
    }
    if (!src) return { success: false, error: 'build_model3d: pass `parts` (the model as named kit pieces) or a `scriptFile` / `script`.' };

    // THE MATERIALS PASS touches materials and lights only, twice at most (a
    // hall spent 9 builds there, re-patching shapes and undoing its fits).
    // Both limits only once the parts fit: a model built straight in pass 5
    // (the tool places, fits, colours and lights it in one build) may still
    // correct its shapes there until they fit.
    const fitsNow = !!(existing?.history || []).slice(-1)[0]?.fitsOk;
    if (Number(params.pass) === 5 && existing && fitsNow) {
      const n5 = existing.lastPass === '5' ? Number(existing.passBuilds?.['5'] || 0) : 0;
      if (n5 >= 3) {
        return {
          success: false,
          error: 'build_model3d: the materials pass has had its 3 builds. Call `build_model3d { id, final: true }` NOW; finer '
            + 'colours or detail are a second round, only if the user asks.',
        };
      }
      // The parts are the modeler's after their first placement (26/11/2026): no edit is refused here.
    }
    const refs = Array.isArray(params.references) ? params.references : existing?.references || [];
    const missing = refs.filter((r) => !r?.image || !fs.existsSync(r.image)).map((r) => r?.image);
    if (missing.length) return { success: false, error: `build_model3d: reference images not found: ${missing.join(', ')}` };
    // A photo was taken from ONE camera. The same image under a second
    // camera (e.g. the front elevation reused as a "top view") makes the
    // review fit the model to an outline that view never shows.
    const seen = new Set();
    const dup = [];
    for (const r of refs) {
      const k = path.resolve(r.image);
      if (seen.has(k)) dup.push(r.image);
      seen.add(k);
    }
    if (dup.length) {
      return { success: false, error: `build_model3d: the same reference image appears more than once (${[...new Set(dup)].join(', ')}). ` +
        'Each photo was taken from ONE camera: pass it once, with that camera. A view no image shows (e.g. the top) has no reference.' };
    }

    // Photos with anchors: their camera is solved, not guessed.
    const cameraFit = [];
    // A PIECE of a set seen in the set's photo: its camera given in the SET's
    // frame plus where the piece's block stands there (`inSet: { at, rot }`)
    // is turned into the piece's own frame (bottom centre at the origin,
    // its front +y), so the piece agent never does that maths.
    for (const r of refs) {
      const f = r?.inSet;
      if (!f || !Array.isArray(f.at) || !r.camera) continue;
      const a = (Number(f.rot) || 0) * Math.PI / 180;
      const to = (p) => {
        const dx = Number(p[0]) - Number(f.at[0]), dy = Number(p[1]) - Number(f.at[1]), dz = Number(p[2]) - (Number(f.at[2]) || 0);
        return [+(dx * Math.cos(-a) - dy * Math.sin(-a)).toFixed(4), +(dx * Math.sin(-a) + dy * Math.cos(-a)).toFixed(4), +dz.toFixed(4)];
      };
      if (Array.isArray(r.camera.position)) r.camera.position = to(r.camera.position);
      if (Array.isArray(r.camera.target)) r.camera.target = to(r.camera.target);
      r.placedFrom = f;
      delete r.inSet;
    }
    // No camera position given (anchors are optional now): a level camera at
    // eye height looking into the set — the tool measures its tilt from the
    // photo's verticals and its height from the objects (_camera_from_verticals,
    // _camera_refit); the room is fitted round it.
    for (const r of refs) {
      if (r && (!Array.isArray(r.camera?.position) || !Array.isArray(r.camera?.target))) {
        r.camera = { lens: Number(r.camera?.lens) || 24, ...(r.camera || {}), position: [0, 0, 1.5], target: [0, 10, 1.5] };
      }
    }
    for (const [i, r] of refs.entries()) {
      if (!Array.isArray(r?.anchors) || !r.anchors.length) continue;
      const size = imageSize(r.image) || [16, 9];
      const fit = solveCamera({ anchors: r.anchors, camera: r.camera, aspect: size[0] / size[1], heightPx: size[1] });
      if (fit.error) { cameraFit.push({ ref: i, error: fit.error }); continue; }
      r.camera = { ...(r.camera || {}), ...fit.camera };
      if (!fit.camera.roll) delete r.camera.roll;
      // The camera as the objects corrected it (their heights): kept across builds.
      const adj = r.cameraAdjust || existing?.references?.[i]?.cameraAdjust;
      if (adj) { r.camera = adjustCamera(r.camera, adj.dz, adj.dpitch); r.cameraAdjust = adj; }
      cameraFit.push({ ref: i, camera: r.camera, rmsPx: fit.rmsPx, worst: fit.residuals.slice(0, 6), photoHeightPx: size[1] });
    }

    const id = existing?.id || (params.id ? cleanModelId(params.id) : newModelId(params.name));
    const dir = modelDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const rev = (existing?.rev || 0) + 1;
    const stage = path.join(dir, `rev-${rev}`);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    const script = path.join(stage, 'build.py');
    fs.writeFileSync(script, src, 'utf8');
    const refsFile = path.join(stage, 'refs.json');
    fs.writeFileSync(refsFile, JSON.stringify(refs), 'utf8');
    const checklist = normChecklist(Array.isArray(params.checklist) ? params.checklist : existing?.checklist);
    const checkFile = path.join(stage, 'checklist.json');
    fs.writeFileSync(checkFile, JSON.stringify(checklist), 'utf8');
    // The tool's own part corrections (auto-fit), kept between builds; reset per item or all.
    let fixes = { ...(existing?.autoFits || {}) };
    if (Array.isArray(params.resetFit)) {
      if (params.resetFit.includes('*')) fixes = {};
      else for (const k of params.resetFit) delete fixes[k];
    }
    const fixesFile = path.join(stage, 'fixes.json');
    fs.writeFileSync(fixesFile, JSON.stringify(fixes), 'utf8');
    // Parts placed by the tool (`at: "auto"`) and what an AI reads off the
    // main photo (depth, the parts' exact outlines), cached per photo.
    const { enrichChecklist } = await import('./_parts-program.js');
    const checkAI = enrichChecklist(program, checklist);
    fs.writeFileSync(checkFile, JSON.stringify(checkAI), 'utf8');
    let aiFile = null;
    // The DEPTH map stays: it sizes the room, fits its walls to the photo and
    // places what hangs off the floor (without it a lamp / window / beam was
    // built at the camera, 25/11/2026). SAM 3 outlines are OFF (user: the
    // models got worse with them; its shape gate kept rejecting parts).
    if (refs[0]?.image && params.photoAI !== false && !simple) {
      try {
        const { photoDepth, inventoryMasks } = await import('./_photo-ai.js');
        const aiDir = path.join(modelsDir(), '.photo-ai');
        const [depth, masks] = await Promise.all([
          photoDepth(refs[0].image, aiDir),
          params.photoMasks === true ? inventoryMasks({ 0: refs[0].image }, checkAI.filter((c) => (c.ref || 0) === 0), aiDir) : {},
        ]);
        aiFile = path.join(stage, 'photo-ai.json');
        fs.writeFileSync(aiFile, JSON.stringify({ depth: depth ? { 0: depth } : {}, masks: params.photoMasks === true ? masks : {} }), 'utf8');
      } catch (e) { channel.log('model3d', `photo AI skipped: ${e.message}`); }
    }
    const autoFit = !simple && params.autoFit !== false;
    const autoLook = !simple && params.autoLook !== false;
    const kind = params.kind === 'set' || (!params.kind && existing?.kind === 'set') ? 'set' : 'object';

    const cardRef = {
      kind,
      locationId: params.locationId ?? existing?.locationId,
      objectId: params.objectId ?? existing?.objectId,
      modelId: id,
      rev,
    };
    let builderArgs = null;
    await markCardsBuilding(cardRef, true);
    try {
      // A focus session on this model holds the scene of the LAST build: gone stale now.
      try { (await import('./_model-focus.js')).closeFocus(id); } catch { /* none */ }
      builderArgs = ['--script', script, '--out', stage, '--kind', kind, '--refs', refsFile, '--checklist', checkFile, '--models-dir', modelsDir(),
        '--fixes', fixesFile, ...(autoFit ? ['--autofit'] : []), ...(autoLook ? ['--autolook'] : []),
        ...(aiFile ? ['--ai', aiFile] : []),
        // Rooms at "auto": the tool sizes them from the photo depth.
        ...(program && program.some((p) => p.kind === 'room' && p.at === 'auto')
          ? ['--autoroom', program.filter((p) => p.kind === 'room' && p.at === 'auto').map((p) => p.id).join(',')] : []),
        // Their walls on the photo's planes: fitted with the room, then kept (autoFits "planes:<id>").
        ...((() => {
          const ids = (program || []).filter((p) => p.kind === 'room'
            && (p.at === 'auto' || fixes[`planes:${p.id}`])).map((p) => p.id);
          return ids.length ? ['--roomplanes', ids.join(',')] : [];
        })()),
        // The walls the 3D sanity check holds every piece inside.
        ...((program || []).some((p) => p.kind === 'room') ? ['--rooms', program.filter((p) => p.kind === 'room').map((p) => p.id).join(',')] : []),
        ...((program || []).some((p) => p.kind === 'wall') ? ['--wallparts', program.filter((p) => p.kind === 'wall').map((p) => p.id).join(',')] : []),
        ...([1, 2, 3, 4].includes(Number(params.pass)) ? ['--clay'] : []),
        ...(simple ? ['--simple'] : [])];
      await runBuilder(builderArgs, {
        script: modelerScriptPath(),
        pool: 'model',
        timeoutMs: 10 * 60 * 1000,
        onProgress: (_p, label) => label && channel.log('model3d', label),
      });
    } catch (e) {
      // The previous good build stays the model; this rev is discarded.
      fs.rmSync(stage, { recursive: true, force: true });
      return { success: false, error: `build_model3d: ${e.message}`, hint: 'Fix the script (the traceback points at its lines) and call again.' };
    }

    let stats = {};
    try { stats = JSON.parse(fs.readFileSync(path.join(stage, 'stats.json'), 'utf8')); } catch { /* */ }
    // The camera the OBJECTS measured (their heights, foot and top in the photo):
    // the stored camera follows, and the next anchor solve starts from it.
    // The photo camera as the tool measured it (tilt from the photo's verticals, height from the objects).
    if (!simple && stats.photoCamera?.position && refs[0]) {
      refs[0].camera = { ...(refs[0].camera || {}), ...stats.photoCamera };
      if (!stats.photoCamera.roll) delete refs[0].camera.roll;
    }
    const cr = stats.cameraRefit;
    if (false && cr && (cr.dz || cr.dpitch) && refs[0]?.camera) {
      const prev = refs[0].cameraAdjust || existing?.references?.[0]?.cameraAdjust || { dz: 0, dpitch: 0 };
      refs[0].camera = adjustCamera(refs[0].camera, cr.dz, cr.dpitch);
      refs[0].cameraAdjust = { dz: Math.round(((prev.dz || 0) + (cr.dz || 0)) * 1000) / 1000, dpitch: (prev.dpitch || 0) + (cr.dpitch || 0) };
    } else if (!refs[0]?.cameraAdjust && existing?.references?.[0]?.cameraAdjust && refs[0]) {
      refs[0].cameraAdjust = existing.references[0].cameraAdjust;
    }
    const perspGridFile = null;   // the perspective grid is gone (user, 26/11/2026: modelled by eye)
    for (const f of ['model.glb', 'build.py', 'refs.json']) {
      // Blender read the stage's refs.json (absolute paths); the model's own
      // copy is a project document: paths stored project-relative.
      if (f === 'refs.json') fs.writeFileSync(path.join(dir, `${f}.tmp`), stringifyDocJson(refs, path.join(dir, f), 0), 'utf8');
      else fs.copyFileSync(path.join(stage, f), path.join(dir, `${f}.tmp`));
      fs.renameSync(path.join(dir, `${f}.tmp`), path.join(dir, f));
    }
    for (const d of fs.readdirSync(dir)) {
      const m = /^rev-(\d+)$/.exec(d);
      if (m && Number(m[1]) < rev - 1) fs.rmSync(path.join(dir, d), { recursive: true, force: true });
    }

    const now = new Date().toISOString();
    let programBeforeFold = null;
    const model = {
      ...(existing || {}),
      id,
      name: params.name || existing?.name || id,
      kind,
      description: params.description ?? existing?.description,
      locationId: params.locationId ?? existing?.locationId,
      objectId: params.objectId ?? existing?.objectId,
      characterId: params.characterId ?? existing?.characterId,
      dims: stats.dims,
      // Built with the simple method (the agent's own script; see `simple`).
      mode: simple ? 'simple' : undefined,
      // Under the open sky (it has the photo's sky): its card shows it in daylight.
      openAir: !!stats.openAir,
      triangles: stats.triangles,
      materials: stats.materials,
      references: refs,
      checklist,
      autoFits: (() => {
        if (!program) return stats.fixes || {};
        programBeforeFold = program;
        // Fold the tool's corrections INTO the parts: the program holds the real values.
        const f = foldFixes(program, stats.fixes || {});
        program = f.parts;
        fs.writeFileSync(path.join(dir, 'parts.json'), JSON.stringify(program, null, 2), 'utf8');
        if (extra) fs.writeFileSync(path.join(dir, 'extra.py'), extra, 'utf8');
        else fs.rmSync(path.join(dir, 'extra.py'), { force: true });
        return f.remaining;
      })(),
      passBuilds: (() => {
        const pb = { ...(existing?.passBuilds || {}) };
        const k = String(Number(params.pass) || 0);
        if (k !== '0') pb[k] = (existing?.lastPass === k ? (pb[k] || 0) : 0) + 1;
        return pb;
      })(),
      lastPass: String(Number(params.pass) || 0),
      // Detail + colour of every build: final needs them at target or no longer improving.
      history: (() => {
        const r0 = (stats.review?.references || []).find((r) => r.index === 0);
        const h = [...(existing?.history || [])];
        const fitsNow = (stats.review?.checklist || []).map((c) => c.fit).filter((f) => f && !f.flat && Number.isFinite(f.sx));
        const partErr = fitsNow.length ? Math.max(0, ...fitsNow.map((f) => (f.hiddenBy ? 0.5 : Math.max(
          Number.isFinite(f.outline) ? OUTLINE_MIN - f.outline : -1, Math.abs(f.sx - 1) - PART_SIZE_TOL,
          Math.abs(f.sy - 1) - PART_SIZE_TOL, Math.abs(f.dx) - PART_SHIFT_TOL, Math.abs(f.dy) - PART_SHIFT_TOL)))) : null;
        if (r0 && Number.isFinite(r0.detail)) {
          h.push({ rev, pass: Number(params.pass) || 0, detail: r0.detail, match: r0.match, structure: r0.structure,
            ...(partErr !== null ? { partErr: Math.round(partErr * 1000) / 1000, fitsOk: partErr <= 0 } : {}) });
        }
        return h.slice(-40);
      })(),
      // The review of this build, which a `final` call is judged against.
      reviewed: {
        rev,
        lightZones: stats.review?.references?.[0]?.lightZones || [],
        items: [
          ...(stats.review?.checklist || []).map((c) => c.item),
          ...(stats.review?.inside ? [INSIDE_ITEM] : []),
          ...(stats.review?.orbit?.length ? [ORBIT_ITEM] : []),
        ],
        match: (stats.review?.references || []).map((r) => r.match),
        // How close to the main photo: detail = its edges the model has, match = colour.
        fidelity: (() => {
          const r0 = (stats.review?.references || []).find((r) => r.index === 0);
          return r0 && Number.isFinite(r0.detail)
            ? { detail: r0.detail, match: r0.match, structure: r0.structure, missingDetail: r0.missingDetail || [] } : null;
        })(),
        itemMetrics: Object.fromEntries((stats.review?.checklist || []).map((c) => [c.item, { detail: c.detail, match: c.match }])),
        itemFits: Object.fromEntries((stats.review?.checklist || []).filter((c) => c.fit).map((c) => [c.item, c.fit])),
        // Does the stage make sense in 3D (floor, walls, ceiling, other pieces)?
        sanity: stats.sanity || [],
        lights: stats.lights || 0,
        proportions: proportionsOf(refs, cameraFit, stats.anchorsOffModel),
        zFighting: (stats.zFighting || []).map((z) => `${z.a} / ${z.b} at [${z.at.join(', ')}]`),
        stretched: (stats.stretchedTextures || []).map((t) => `${t.object} (${t.material}, ${t.areaM2} m², ${t.stretch}:1)`),
      },
      rev,
      // The 2×2 review views of this build: the cards' 3D preview.
      // A light (clay) review renders no turnaround: the card keeps the last one.
      turnaround: stats.review?.turnaround || existing?.turnaround || null,
      perspGrid: perspGridFile || existing?.perspGrid || null,
      // The exported set is this times the working one (real size for the previz): its photo cameras too.
      exportScale: Number(stats.exportScale) || 1,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    // Does the STRUCTURE match the photo (not 100 %, not different)? Every
    // structural item within 12 % in size and 4 % in place from the solved
    // camera, and no part wrong in 3D.
    let structureNow = null;
    if (kind === 'set' && refs.length) {
      const structural = structuralItems({ ...model, id }) || new Set();
      const fitsS = model.reviewed?.itemFits || {};
      const bad = [];
      for (const [item, f] of Object.entries(fitsS)) {
        if (!f || f.error || f.flat || !Number.isFinite(f.sx)) continue;
        if (f.issues3d?.length) { bad.push(`${item}: ${f.issues3d[0]}`); continue; }
        if (!structural.has(item)) continue;
        if (f.hiddenBy) { bad.push(`${item}: hidden behind ${f.hiddenBy}`); continue; }
        const e = Math.max(f.edgeOn ? 0 : Math.abs(f.sx - 1) - 0.12, Math.abs(f.sy - 1) - 0.12, Math.abs(f.dx) - 0.04, Math.abs(f.dy) - 0.04);
        if (e > 0) bad.push(`${item}: ${fitWords(f)}`);
      }
      structureNow = { ok: bad.length === 0, off: bad.slice(0, 8) };
      model.structureOk = !!(existing?.structureOk || structureNow.ok);
    }
    writeModel(model);
    // What a focus session (tweak_model3d) re-runs to hold THIS build's scene.
    if (builderArgs) {
      try { fs.writeFileSync(path.join(dir, 'focus.json'), JSON.stringify({ rev, kind, args: builderArgs }), 'utf8'); } catch { /* optional */ }
    }
    // THE model of its card(s), and every scene follows the card.
    const attached = await attachToCards(model);
    await markCardsBuilding(cardRef, true);


    const review = stats.review || {};
    // Every image and every character stays in the agent's context for the rest
    // of its run (a hall ended at 430k tokens, ~40 s of thinking per round):
    // the photo comparison and the orbit grid, plus the close-ups of the parts
    // still off only.
    const offItems = new Set(partsOff(model).map((f) => f.item));
    // ...and of those, the 3 WORST only (a build sent 12-13 images, each one
    // kept for the rest of the run: 360k tokens by the end, minutes per round).
    const worst = partsOff(model).slice(0, 3).map((f) => f.item);
    let assetSheetFile = null;
    const sheetRows = (assetInfo?.picks || []).filter((p) => p.candidates?.length).map((p) => {
      const c = checklist.find((c_) => (c_.parts || []).some((x) => p.part === x || p.part.startsWith(String(x).toLowerCase())));
      return c && Array.isArray(c.box) && refs[c.ref || 0]?.image
        ? { part: p.part, photo: refs[c.ref || 0].image, box: c.box, candidates: p.candidates }
        : { part: p.part, photo: null, box: [0, 0, 1, 1], candidates: p.candidates };
    });
    if (sheetRows.length) {
      try {
        const { assetSheet } = await import('./_asset-library.js');
        assetSheetFile = await assetSheet(sheetRows, path.join(stage, 'asset-candidates.png'));
      } catch (e) { channel.log('model3d', `asset sheet skipped: ${e.message}`); }
    }
    // The perspective grid once (first build that has it): later, photo_grid { model } on request.
    const showGrid = perspGridFile && !existing?.perspGrid;
    const images = [
      ...(showGrid ? [perspGridFile] : []),
      ...(review.references || []).map((r) => r.compare),
      ...(review.orbit || []).slice(0, 1),
      ...worst.map((it) => (review.checklist || []).find((c) => c.item === it && offItems.has(c.item))?.compare),
    ].filter(Boolean);
    const firstOfPass = Number(model.passBuilds?.[model.lastPass] || 0) <= 1;
    const changedParts = (() => {
      if (!program || !programBeforeFold) return [];
      const before = new Map(programBeforeFold.map((p) => [p.id, JSON.stringify([p.at, p.scale])]));
      return program.filter((p) => before.get(p.id) !== JSON.stringify([p.at, p.scale]))
        .map((p) => ({ id: p.id, at: p.at, ...(p.scale ? { scale: p.scale } : {}) }));
    })();
    const res = {
      success: true,
      model: { id, kind, rev, dims: stats.dims, triangles: stats.triangles },
      ...(attached.length ? { attachedTo: attached } : {}),
      ...(program ? {
        ...(changedParts.length ? { partsChanged: changedParts } : {}),
        ...(firstOfPass ? {
          partsFile: path.join(dir, 'parts.json'),
          partsNote: 'The tool folds its fits INTO the parts (`partsChanged`: their new at / scale). Fix with `edit` lines '
            + '(only what changes; small fixes with tweak_model3d); the whole list is in `partsFile` if you need it.',
        } : {}),
      } : {}),
      ...(stats.autoFit?.length || Object.keys(stats.fixes || {}).length ? {
        autoFit: { changedThisBuild: stats.autoFit || [], held: stats.fixes || {} },
        autoFitNote: 'The TOOL fitted these parts to their boxes on the photo itself (scale about the part\'s bottom centre, then move, in '
          + 'world units) and keeps those corrections, re-applying them after your script on every build: do NOT re-do them in the '
          + 'script. If you change one of those parts\' size or place yourself, or its box was wrong, pass `resetFit: ["<item>"]` '
          + '(or ["*"]) so the tool fits it afresh. Floors and ceilings are not auto-fitted.',
      } : {}),
      ...(stats.autoColours || stats.autoLights?.length || stats.lightScale ? {
        autoLook: { surfacesColoured: stats.autoColours || 0, lightsAdded: stats.autoLights || [], lightScale: stats.lightScale ?? null },
        autoLookNote: 'Materials pass: the TOOL gave every surface the photo camera sees the photo\'s own colour there (its texture kind '
          + 'kept, or guessed from the object name: name surfaces wall / floor / beam / door / arch…), added lights where the photo '
          + 'glows and scaled all lights to the photo\'s brightness. Your pbr() colours are the fallback for what the photo does not '
          + 'show. Pass `autoLook: false` only to keep your own colours.',
      } : {}),
      ...(stats.timings ? { timings: stats.timings, ...(stats.lightReview ? { lightReview: 'clay pass: photo views and part fits only (orbit, turnaround and close-ups come with the materials pass)' } : {}) } : {}),
      ...(cameraFit.length ? {
        cameraFit,
        cameraFitNote: 'The photo camera was SOLVED from your anchors (used for this review and saved). Read the errors '
          + '(photo pixels): all small (under ~1% of the photo height) = camera and model agree there; a few large = THOSE '
          + 'parts of the model are not where the photo has them (move them, by dx/dy: + = right / down in the photo) or the '
          + 'anchor was misread; large everywhere = anchors wrong or too few / bunched. Pass the anchors again on every build.',
      } : {}),
      ...(stats.stretchedTextures?.length ? {
        stretchedTextures: stats.stretchedTextures,
        stretchedTexturesNote: 'These faces carry an image STRETCHED on them (`stretch` = how many times more image pixels '
          + 'per metre one way than the other): a photo laid on a floor, road or roof the photo saw almost edge-on. From the '
          + 'photo\'s point it looks right; from anywhere else, above all from above, it is streaks and blocks. Never lay '
          + 'photo pixels on a 3D surface: give those surfaces a generated '
          + 'pbr(..., texture=...) material in the colour photo_color measures. Fix every one.',
      } : {}),
      ...(stats.pieces?.length ? {
        pieces: stats.pieces,
        piecesNote: 'ASSEMBLY, with care: each piece placed with place_model. `fitOff` = how far it still differs from its block per axis after the uniform fit (0.08 = 8 % bigger). '
          + 'Over ~5 % on any axis: the piece or the block is wrong; look at the photo and fix that one (never stretch the piece). Then check in the review, piece by piece: '
          + 'standing on the floor (not sunk, not floating), against its wall where it touches it, facing the right way, nothing passing through another piece or a wall, '
          + 'the same light and colour family as the set round it. Fix the placement here, in the set script.',
      } : {}),
      ...(stats.anchorsOffModel?.length ? {
        anchorsOffModel: stats.anchorsOffModel,
        anchorsOffModelNote: 'These anchors\' `world` points lie on NO surface of your model (`offModelM` = how far): an anchor is a '
          + 'point OF THE MODEL (a corner, the arch\'s key, a table corner) where the photo shows that same point. Give the real '
          + 'point of the model, or move the part so it is there.',
      } : {}),
      ...(stats.zFighting?.length ? {
        zFighting: stats.zFighting,
        zFightingNote: 'These pairs of objects have faces on the SAME plane, facing the same way, overlapping (`at` = '
          + 'where, `areaM2` = how much): the renderer cannot tell which is in front, so they flicker in stripes when the '
          + 'camera moves. Fix every one: pull the part that should be in front out by 5 mm or more, or trim one so they '
          + 'only meet at an edge. Never two faces on one plane.',
      } : {}),
      review: {
        references: (review.references || []).map((r) => ({
          index: r.index, match: r.match, structure: r.structure, detail: r.detail,
        })),
      },
      ...(review.orbit?.length ? { orbitNote: `The orbit images (a 3 x 3 grid: [photo | 35 left | 15 left / 15 right | 35 right | a little higher / from above | above left | above right], turning round what the photo looks at) show whether the stage holds up from other points: nothing floating, broken or smeared into streaks.` } : {}),
      _reviewImages: assetSheetFile ? [assetSheetFile, ...images] : images,
      ...(simple ? {
        method: 'simple',
        simpleNote: 'LOOK at every image. Turnaround (object: front / side / back / three-quarter; set: three corners + top): the '
          + 'proportions and that it reads at once as what it is. Per photo [photo | model from the photo camera | blend]: the model must '
          + 'sit ON the photo, outline over outline. The WHOLE model off the same way (shifted, bigger, smaller, tilted) = the camera '
          + 'estimate is wrong: fix the camera in `references`, not the model. ONE part off = fix that part\'s numbers in the script. '
          + 'Rebuild with the same id, up to ~5 rounds, then `final: true`.',
      } : {}),
      ...(structureNow && !simple ? (model.structureOk && !existing?.structureOk
        ? { structure: 'MATCHES', structureNote: 'The STRUCTURE matches the photo. The NEXT build_model3d (no edit) dresses it — materials and lights from the photo — and can finish it.' }
        : (!model.structureOk ? { structure: 'NOT YET', structureOff: structureNow.off, structureNote: 'Built in plain CLAY: materials and lights come only once the STRUCTURE matches the photo (not 100 %, but not different): fix these structural parts in 3D (tweak_model3d), then build again.' } : {})) : {}),
      ...((stats.review?.references?.[0]?.lightZones || []).length ? {
        lightZones: stats.review.references[0].lightZones,
        lightZonesNote: 'LIGHT, zone by zone of the photo view: these parts of the model are much darker / brighter than the photo there '
          + '(what you see in the review is what Braxil shows: the set carries its own lights). Fix it with the set\'s lights: a lamp / light '
          + 'line near a dark zone (the source the photo shows there: a window, a door ajar, a lamp), less power near a bright one.',
      } : {}),
      ...(stats.cameraVerticals ? { cameraVerticals: stats.cameraVerticals } : {}),
      ...(stats.cameraSolve ? { cameraSolve: stats.cameraSolve, cameraSolveNote: 'The tool NEVER moves or resizes your parts to copy the photo: it '
        + 'solved the ONE camera from which your set looks most like the photo (all parts at once). `partFits` are measured from THAT camera: '
        + 'what is still off there is the SET\'s error — fix that part in 3D (its size, place, turn), by eye.' } : {}),
      ...(stats.cameraRefit ? { cameraRefit: stats.cameraRefit, cameraRefitNote: 'The tool re-measured the photo camera from the objects whose height you gave (h=), standing on the floor with foot and top in the photo: they must all agree. Every part, the room and the grid were placed with it. A corrected h= is a new measure: the next build re-measures.' } : {}),
      ...(assetInfo?.picks?.length ? {
        assets: assetInfo.picks.filter((p) => !p.pending).map(({ candidates, ...p }) => p),
        ...(assetInfo.picks.some((p) => p.pending) ? {
          assetsPending: assetInfo.picks.filter((p) => p.pending).map((p) => ({ part: p.part, candidates: p.alternatives })),
          assetsPendingNote: ASSETS_PENDING_NOTE,
        } : {}),
        assetsNote: ASSETS_NOTE + (assetSheetFile ? ASSETS_SHEET_NOTE : ''),
      } : {}),
      ...(program && (model.references || []).length && unlistedParts(program, checklist).length ? {
        unlisted: unlistedParts(program, checklist), unlistedFix: UNLISTED_NOTE,
      } : {}),
      ...(stats.kitWarnings?.length ? { kitWarnings: stats.kitWarnings, kitWarningsNote: 'Built anyway WITHOUT these parameters: fix the call (use the parameters it takes) so the piece is what you meant.' } : {}),
      ...(model.reviewed.sanity?.length ? {
        sanity: model.reviewed.sanity,
        sanityNote: 'Checked in 3D, not through the photo camera: what is floating, sunk, outside the room, through a wall / the ceiling or inside another piece. '
          + 'The photo forgives it (a part slides along its own ray), every other camera of the previz will not. Fix each one.',
      } : {}),
      ...(model.reviewed.itemFits && Object.keys(model.reviewed.itemFits).length ? {
        partFits: Object.entries(model.reviewed.itemFits).map(([item, f]) => (f.error ? { item, error: f.error }
          : { item, sx: f.sx, sy: f.sy, dx: f.dx, dy: f.dy, ...(f.issues3d?.length ? { issues3d: f.issues3d } : {}), ...(f.edgeOn ? { edgeOn: true } : {}), ...(Number.isFinite(f.outline) ? { outline: f.outline } : {}), ...(f.shapeDiff ? { shapeDiff: f.shapeDiff } : {}), ...(f.flat ? { flat: 'floor / ceiling: seen too foreshortened to judge by its rectangle; check it on the review images' } : {}), ok: !partsOff({ id: model.id, checklist: model.checklist, reviewed: { itemFits: { [item]: f } } }).length,
            ...(partsOff({ reviewed: { itemFits: { [item]: f } } }).length ? { fix: fitWords(f) } : {}) })),
        partFitsNote: `Each big part seen through the photo camera vs the photo: sx / sy = model size / photo size, dx / dy = how far `
          + `its centre is off (fraction of the photo, + = right / down). Within ${PART_SIZE_TOL * 100}% in size and `
          + `${PART_SHIFT_TOL * 100}% in place it is ok. Apply each \`fix\` to THAT part directly (scale / move it by those amounts); `
          + 'never re-guess by eye. A part whose photoBox is wrong (it hugs the wrong thing): redraw its box.',
      } : {}),
      ...(model.reviewed.fidelity ? {
        photoMatch: {
          structure: model.reviewed.fidelity.structure, detail: model.reviewed.fidelity.detail, colour: model.reviewed.fidelity.match,
          lights: model.reviewed.lights,
        },
      } : {}),
      ...(() => {
        // Tell it plainly when to move on: every round costs ~30 s of thinking.
        const fitsOk = model.reviewed.itemFits && Object.keys(model.reviewed.itemFits).length
          && !partsOff(model).length;
        const clay = ['1', '2', '3', '4'].includes(model.lastPass);
        if (fitsOk && clay) {
          return { nextStep: 'EVERY PART FITS THE PHOTO. Do not polish the shapes further: go straight to pass 5 now (materials and '
            + 'lights, the tool colours and lights it from the photo), then `final`.' };
        }
        if (!clay && model.lastPass === '5' && (fitsOk || onPlateau(model.history))) {
          return { nextStep: 'Materials and lights are done and the proportions hold: call `build_model3d { id, final: true }` NOW. '
            + 'Finer detail or closer colours are a second round, only if the user asks.' };
        }
        return {};
      })(),
      reviewNote: 'Look at the review images (they are for YOU: never show them to the user, never put their paths in a reply).'
        + ' THE GOAL: the PROPORTIONS of the photo, FAST (a few builds, not dozens): every big part the right size and in the right place as '
        + 'the photo shows it. Read `partFits` and apply each part\'s `fix` directly (numbers, not guesses); a set\'s camera comes from 8+ '
        + 'anchors. Fine detail and exact colours are NOT the goal now (a second round, only if the user asks): add only the detail that '
        + 'reads at a glance, then ONE materials-and-lights pass, then final. `final` is refused while a part is off (unless the fits stopped '
        + 'improving) or a set has no lights.',
    };
    // The explanations once per pass: repeated on every build they only fill the context.
    if (!firstOfPass) {
      for (const k of Object.keys(res)) if (k.endsWith('Note')) delete res[k];
      delete res.lightReview;
    }
    if (Array.isArray(res.zFighting)) res.zFighting = res.zFighting.slice(0, 5);
    if (Array.isArray(res.cameraFit)) {
      res.cameraFit = res.cameraFit.map((f) => (f.error ? f : { ref: f.ref, rmsPx: f.rmsPx, worst: (f.worst || []).slice(0, 3) }));
    }
    // A build that passes every gate of `final` IS final, in the same call
    // (no round of the author just to ask for it); one that does not says
    // what still blocks it.
    if (Number(params.pass) === 5) {
      try {
        const fin = await finalize(model, { photoHasNoLights: params.photoHasNoLights });
        if (fin?.success) {
          delete res.nextStep;
          return { ...res, ...fin, final: true, finalNote: 'Every check passed: the tool made this build FINAL. The model is done: stop and report.' };
        }
        if (fin?.error) res.finalBlockedBy = String(fin.error).replace(/^build_model3d final:\s*/, '');
      } catch { /* final stays the author's call */ }
    }
    return res;
  },
};
