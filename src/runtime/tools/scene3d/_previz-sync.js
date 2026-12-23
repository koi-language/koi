/**
 * Storyboard ↔ 3D previz consistency.
 *
 * The previz is PART of the storyboard: every storyboard shot must have a
 * 3D shot built from its CURRENT content. Each scene3d shot stores the
 * `sourceSig` of the storyboard shot it was built from; when the storyboard
 * changes, shots whose signature moved are stale and must be re-blocked.
 *
 * Writers that change a storyboard (save_storyboard, update_storyboard, the
 * GUI's storyboardSaved notify) call `refreshPrevizFlags` so each linked
 * card carries `_preview3d.stale`, and tool results surface `previz3d`
 * so the agent keeps the previz in sync (enforced at the tool level, not
 * only in the skill).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { listScenes, readScene, storyboardPath, cleanId, storyScenesOf } from './_store.js';
import { locationViews, readLocation } from '../../state/location-registry.js';
import { readObject, objectImages } from '../../state/object-registry.js';

import { docDir } from '../../state/doc-root.js';
import { readDocJson, stringifyDocJson } from '../../state/project-paths.js';
/** Editorial inputs of a storyboard shot that change its 3D blocking. */
export function storyboardShotSig(sb, sc, sh) {
  const payload = [
    sb?.aspect || null,
    sc?.location || null,
    sc?.locationIds || sc?.locationId || null,
    sh?.duration ?? null,
    sh?.shot ?? null,
    sh?.camera ?? sh?.movement ?? null,
    sh?.composition ?? null,
    sh?.action ?? null,
    sh?.continuity ?? null,
    sh?.noCutBefore === true,
  ];
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

const _hasText = (v) => (Array.isArray(v) ? v.some(_hasText) : (v && typeof v === 'object' ? Object.values(v).some(_hasText) : String(v ?? '').trim() !== ''));

/** No script, action or dialogue: nothing the 3D could be derived from. */
export function _blankShot(sh) {
  return !_hasText(sh?.script) && !_hasText(sh?.action) && !_hasText(sh?.dialogue);
}

const _IMG = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|avif)$/i;

function _locationImages(locId) {
  if (typeof locId !== 'string' || !locId.trim()) return [];
  const fp = path.join(docDir('locations'), `${path.basename(locId)}.json`);
  try {
    const loc = readDocJson(fp);
    return [...locationViews(loc).map((v) => v?.path), ...(loc.photos || [])];
  } catch {
    return [];
  }
}

/**
 * Every image that tells us what a storyboard scene's PLACE looks like:
 * the scene's and its shots' `references`, and the plates / photos of the
 * saved location(s) it points at. The 3D set must be laid out from these —
 * when one appears after the set was built, the set is out of date.
 */
export function sceneSpatialRefs(sb, sc) {
  const out = [];
  const add = (p) => {
    if (typeof p === 'string' && path.isAbsolute(p) && _IMG.test(p) && fs.existsSync(p) && !out.includes(p)) out.push(p);
  };
  for (const r of sc?.references || []) add(r);
  for (const sh of sc?.shots || []) for (const r of sh?.references || []) add(r);
  for (const p of sceneLocationImages(sb, sc)) add(p);
  return out;
}

/**
 * The PLACE as it is in the film: only the views / photos of the saved
 * location card(s) the storyboard scene is set in. What a video take gets
 * for its set: never the scene's or other shots' `references` (pictures
 * used to recreate a photo or lay out the set, not part of the place).
 */
export function sceneLocationImages(sb, sc, only = null) {
  const out = [];
  const add = (p) => {
    if (typeof p === 'string' && path.isAbsolute(p) && _IMG.test(p) && fs.existsSync(p) && !out.includes(p)) out.push(p);
  };
  const locIds = [...(Array.isArray(sc?.locationIds) ? sc.locationIds : []), sc?.locationId];
  // A scene naming a roster set by name (no id) still gets its location card.
  for (const l of sb?.locations || []) {
    if (l?.locationId && typeof sc?.location === 'string' && l.name
        && sc.location.toLowerCase().includes(String(l.name).toLowerCase())) locIds.push(l.locationId);
  }
  // Only the places asked for (the one a take is filmed in), when known.
  const ids = only?.size && locIds.some((id) => only.has(id)) ? locIds.filter((id) => only.has(id)) : locIds;
  for (const id of ids) for (const p of _locationImages(id)) add(p);
  return out;
}

/**
 * The story objects a 3D scene shows: each prop linked to a roster object
 * (`prop.object`) whose saved card (`objectId`) has images. Its 3D model
 * must be built from them; `prop.modelFrom` records the ones it was built from.
 */
export function sceneObjectRefs(sb, scene) {
  const out = [];
  const roster = Array.isArray(sb?.objects) ? sb.objects : [];
  for (const p of scene?.props || []) {
    if (typeof p?.object !== 'string' || !p.object.trim()) continue;
    const entry = roster.find((o) => typeof o?.name === 'string' && o.name.toLowerCase() === p.object.toLowerCase());
    if (!entry?.objectId) continue;
    const card = readObject(entry.objectId);
    if (!card) continue;
    const images = objectImages(card).filter((x) => typeof x === 'string' && _IMG.test(x) && fs.existsSync(x));
    if (images.length) out.push({ propId: p.id, object: entry.name, objectId: entry.objectId, images, modelFrom: p.modelFrom });
  }
  return out;
}

function _readStoryboard(id) {
  const fp = storyboardPath(id);
  if (!fs.existsSync(fp)) return null;
  try { return readDocJson(fp); } catch { return null; }
}

function _sbShotIndex(sb) {
  const out = new Map();
  for (const sc of sb?.scenes || []) {
    for (const sh of sc?.shots || []) {
      if (sh && typeof sh.id === 'string') out.set(sh.id, { sc, sh });
    }
  }
  return out;
}

/** Stamp linked shots of `scene` with the signature of their storyboard
 *  shot as it is NOW — "this 3D shot was built from that version".
 *  `onlyShotIds` limits it to the shots an edit actually re-blocked, so
 *  fixing one stale shot never silently clears the others. */
export function stampSources(scene, onlyShotIds = null) {
  const sbId = scene?.storyboard?.id;
  if (!sbId) return;
  const sb = _readStoryboard(sbId);
  if (!sb) return;
  const idx = _sbShotIndex(sb);
  for (const sh of scene.shots || []) {
    if (onlyShotIds && !onlyShotIds.has(sh.id) && sh.sourceSig) continue;
    const hit = sh.storyboardShotId && idx.get(sh.storyboardShotId);
    if (hit) sh.sourceSig = storyboardShotSig(sb, hit.sc, hit.sh);
    else delete sh.sourceSig;
  }
}

/**
 * Where the previz of a storyboard stands.
 * @returns {{ storyboardId, totalShots, upToDate, missing: object[], stale: object[], orphans: object[], scenes: object[] }}
 */
export function previzStatus(storyboardId) {
  const id = cleanId(storyboardId);
  const sb = _readStoryboard(id);
  const status = { storyboardId: id, totalShots: 0, upToDate: 0, missing: [], stale: [], orphans: [], scenes: [], layout: [], objects: [], places: [] };
  if (!sb) return status;
  // The places the scenes play in whose card is not ready for the previz
  // yet: no views (nothing to model from) or no 3D set. They are built
  // BEFORE any scene is blocked in them (user rule: places first).
  // Each place also carries the story scenes that play in it: the set is
  // modelled faithfully where they play (what their cameras will see).
  const placeScenes = new Map();
  for (const sc of sb.scenes || []) {
    const ids = Array.isArray(sc?.locationIds) ? sc.locationIds : sc?.locationId ? [sc.locationId] : [];
    for (const lid of ids) {
      if (typeof lid !== 'string' || !lid) continue;
      if (!placeScenes.has(lid)) placeScenes.set(lid, []);
      placeScenes.get(lid).push(sc.id);
    }
  }
  for (const [lid, scenes] of placeScenes) {
    const loc = readLocation(lid);
    if (!loc) continue;
    const hasRefs = locationViews(loc).length > 0 || (Array.isArray(loc.photos) && loc.photos.length > 0);
    if (!hasRefs) status.places.push({ locationId: lid, needs: 'views', scenes });
    else if (!loc.model) status.places.push({ locationId: lid, needs: 'model', scenes });
  }
  const idx = _sbShotIndex(sb);
  status.totalShots = idx.size;
  const linked = new Map(); // storyboard shot id → { scene3d, shot }
  for (const meta of listScenes()) {
    if (meta.storyboard?.id !== id) continue;
    const s = readScene(meta.id);
    if (!s) continue;
    const covered = storyScenesOf(s, sb);
    status.scenes.push({ scene3dId: s.id, storyboardSceneId: s.storyboard?.sceneId || covered[0]?.id || null,
      storyboardSceneIds: covered.map((x) => x.id) });
    // New reference images of the places since the set was laid out → the
    // world must be rebuilt from them (every shot of it is stale).
    const sbScene = covered[0];
    if (sbScene) {
      const refs = [...new Set(covered.flatMap((x) => sceneSpatialRefs(sb, x)))];
      const used = new Set(Array.isArray(s.set?.layoutFrom) ? s.set.layoutFrom : []);
      const fresh = refs.filter((r) => !used.has(r));
      if (fresh.length) {
        status.layout.push({ scene3dId: s.id, storyboardSceneId: sbScene.id, newReferences: fresh, allReferences: refs });
        s._layoutStale = true;
      }
    }
    // A story object's card has views its 3D model was not built from.
    for (const o of sceneObjectRefs(sb, s)) {
      const used = new Set(Array.isArray(o.modelFrom) ? o.modelFrom : []);
      const fresh = o.images.filter((r) => !used.has(r));
      if (fresh.length) {
        status.objects.push({ scene3dId: s.id, propId: o.propId, object: o.object, objectId: o.objectId, newReferences: fresh, allReferences: o.images });
        s._layoutStale = true;
      }
    }
    for (const sh of s.shots || []) {
      if (!sh.storyboardShotId) continue;
      if (!idx.has(sh.storyboardShotId)) {
        status.orphans.push({ scene3dId: s.id, shotId: sh.id, storyboardShotId: sh.storyboardShotId });
        continue;
      }
      linked.set(sh.storyboardShotId, { scene: s, shot: sh });
    }
  }
  for (const [shotId, { sc, sh }] of idx) {
    // A blank shot (a fresh "Add a video", a new project's first shot) has
    // nothing to block yet: its predefined set is the 3D until it is written.
    if (_blankShot(sh)) {
      status.upToDate += 1;
      continue;
    }
    const l = linked.get(shotId);
    if (!l) {
      status.missing.push({ storyboardSceneId: sc.id, storyboardShotId: shotId });
      continue;
    }
    if (l.scene._layoutStale || l.shot.sourceSig !== storyboardShotSig(sb, sc, sh)) {
      status.stale.push({ storyboardSceneId: sc.id, storyboardShotId: shotId, scene3dId: l.scene.id, shotId: l.shot.id });
    } else {
      status.upToDate += 1;
    }
  }
  return status;
}

/** Write `_preview3d.stale` onto the storyboard's linked cards (diff-guarded,
 *  so a re-notify can't loop). With `markPending` (the caller is handing the
 *  agent a previz3d directive right now), shots with no 3D yet get
 *  `_preview3d: { pending, pendingAt }` so the visor shows them as building.
 *  Returns the status. */
export function refreshPrevizFlags(storyboardId, { markPending = false } = {}) {
  const status = previzStatus(storyboardId);
  const fp = storyboardPath(storyboardId);
  if (!fs.existsSync(fp)) return status;
  let sb;
  try { sb = readDocJson(fp); } catch { return status; }
  const stale = new Set(status.stale.map((x) => x.storyboardShotId));
  const missing = new Set(status.missing.map((x) => x.storyboardShotId));
  let changed = false;
  for (const sc of sb.scenes || []) {
    for (const sh of sc.shots || []) {
      if (markPending && missing.has(sh?.id) && !sh._preview3d?.video && !sh._preview3d?.poster) {
        sh._preview3d = { pending: true, pendingAt: new Date().toISOString() };
        changed = true;
        continue;
      }
      const pv = sh?._preview3d;
      if (!pv || typeof pv !== 'object') continue;
      const want = stale.has(sh.id);
      if (Boolean(pv.stale) !== want) {
        if (want) pv.stale = true; else { delete pv.stale; delete pv.pending; delete pv.pendingAt; }
        changed = true;
      }
      // The agent is being told to re-block it right now → "building".
      if (want && markPending && !pv.pending) {
        pv.pending = true;
        pv.pendingAt = new Date().toISOString();
        changed = true;
      }
    }
  }
  if (changed) {
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, stringifyDocJson(sb, fp) + '\n', 'utf8');
    fs.renameSync(tmp, fp);
  }
  return status;
}

/** The `previz3d` block tool results carry when the previz is behind. */
/** The strict build order: the places come before the scenes set in them. */
function _placesFirst(places) {
  if (!places?.length) return '';
  const views = places.filter((p) => p.needs === 'views').map((p) => p.locationId);
  const models = places.filter((p) => p.needs === 'model').map((p) => p.locationId);
  const where = places.map((p) => `${p.locationId} (story scenes ${(p.scenes || []).join(', ')})`).join('; ');
  return 'ORDER (strict): the PLACES come first, the scenes after. ' +
    (views.length ? `First give these location cards their views (generate_location_plate): ${views.join(', ')}. ` : '') +
    'PLAYING AREAS: read the story scenes set in each place and decide WHERE in the place each one plays. ' +
    'A big place (a street, a square, a city block, a station, any place larger than what one view shows up close) needs ' +
    'one view of EACH playing area the existing views do not show up close: generate_location_plate with the plate as ' +
    'reference and a label naming that area, so the area has a real picture to be modelled from. ' +
    `Then model the 3D set of every place without one (${where}): one model-builder per place, all in parallel, ` +
    'with ALL its views / photos as references, its locationId, AND its playing areas (which scene plays where and what ' +
    'their cameras will see): the set is faithful to the pictures above all in those areas, every facade, shop front, ' +
    'doorway, tree, kerb and piece of street furniture at its place, so the video model has the real place to follow; ' +
    'away from them it can stay simple. WAIT for all of them. ' +
    'Only when every place has its set, block the scenes in them (previz-creators), each one told its playing area: the ' +
    'action plays THERE, in the modelled area, never in a part of the set that no picture shows. ';
}

export function previzDirective(status) {
  if (!status || !status.totalShots) return null;
  const { missing, stale, orphans, layout = [], objects = [] } = status;
  if (!missing.length && !stale.length && !orphans.length && !layout.length && !objects.length) return null;
  const parts = [];
  for (const l of layout) {
    parts.push(`scene3d ${l.scene3dId} (storyboard scene ${l.storyboardSceneId}) has NEW reference images of the place it was not built from: ${l.newReferences.join(', ')} — READ every image and rebuild/adjust its set to match them spatially (room size and shape, walls/openings, every visible object with its real dimensions, position and orientation, recognizable silhouettes), then set set.layoutFrom to ALL of: ${l.allReferences.join(', ')}`);
  }
  for (const o of objects) {
    parts.push(`scene3d ${o.scene3dId} prop ${o.propId} is the story object ${o.object} (object card ${o.objectId}) and the card has views its 3D model was not built from: ${o.newReferences.join(', ')}. READ them, (re)build its model from ALL the card's views (model-builder / build_model3d), save the model id on the card (save_object, field model), set the prop's model to it and its modelFrom to ALL of: ${o.allReferences.join(', ')}`);
  }
  if (missing.length) parts.push(`${missing.length} shot(s) without 3D previz: ${missing.map((m) => m.storyboardShotId).join(', ')}`);
  if (stale.length) parts.push(`${stale.length} 3D shot(s) out of date with the storyboard: ${stale.map((m) => m.storyboardShotId).join(', ')}`);
  if (orphans.length) parts.push(`${orphans.length} 3D shot(s) linked to storyboard shots that no longer exist: ${orphans.map((o) => `${o.scene3dId}/${o.shotId}`).join(', ')}`);
  return {
    required: true,
    ...status,
    instruction:
      'The 3D previz is PART of the storyboard and must match it. ' + parts.join('; ') + '. ' +
      _placesFirst(status.places) +
      'Activate the scene-3d skill and, BEFORE telling the user the storyboard is done: ' +
      (status.scenes.length
        ? 'update the existing scene3d scene(s) (get_scene3d → update_scene3d: re-block only the listed shots, add missing ones, remove orphans), '
        : 'build it — one save_scene3d per storyboard scene, one 3D shot per storyboard shot with storyboardShotId, ') +
      'then check the posters. SPEED: delegate each storyboard scene that needs work to a `previz-creator` subagent, ' +
      'ALL IN PARALLEL in one message (one Agent call per scene), instead of doing them one after another.',
  };
}

/** A saved object card changed (new views / photos / model): re-check every
 *  storyboard whose roster links it and return the previz3d directives. */
export function previzForObject(objectId) {
  return previzForLocation(objectId);
}

/** A saved location changed (new plate / photos): re-check every storyboard
 *  that uses it and return the previz3d directives for the agent. */
export function previzForLocation(locationId) {
  if (typeof locationId !== 'string' || !locationId) return [];
  const dir = path.join(docDir('storyboards'));
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    if (!raw.includes(locationId)) continue;
    const d = previzDirective(refreshPrevizFlags(f.replace(/\.json$/, '')));
    if (d) out.push(d);
  }
  return out;
}
