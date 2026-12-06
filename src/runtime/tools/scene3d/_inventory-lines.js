/**
 * THE MODEL AS LINES, not JSON (25/11/2026, user: "quita el json… hace que
 * tarde más en responder siempre"). The agent writes the photo's INVENTORY,
 * one line per thing; the tool makes the part of each line (kit defaults for
 * what the line does not say: it places and fits every part to the photo
 * anyway) and its inventory item. Edits are lines too.
 *
 * INVENTORY (build_model3d `inventory`):
 *   hall room w=5 d=7 h=3.2 walls=#d9b88a/plaster floor=#8a4a2e/tiles ceiling=#7a5532/planks
 *   arch arch_ring "brick arch" [0.35,0.09,0.80,0.76] ring=0.4 mat=#9a5a3a/brick
 *   street_door door "street door" [0.26,0.19,0.35,0.70]
 *   stair stairs "wooden staircase" [0.41,0.43,0.56,0.67] steps=7 railing=left
 *   barrel asset "wooden barrel" h=0.9 [0.65,0.49,0.72,0.66]
 *   lamp asset "oil lamp on iron bracket" h=0.5 [0.17,0.09,0.24,0.29] wall
 *     lamp_flame lamp color=#ffb060 light_power=30
 *   = <id> <kind> ["plain words of what it is" | for an asset: its library query]
 *     [x0,y0,x1,y1] (its box on the photo, 0..1, y down) key=value… flags.
 *   An indented line is one more part of the item above. Flags: `wall` (off
 *   the floor: hung on a wall / the ceiling), `inwall` (set into a wall: its
 *   recess is cut), `at=x,y,z` (placed by hand instead of by the photo),
 *   `rot=deg`. Values: numbers, `1,2,3` lists, `#hex/texture` materials,
 *   `[[...]]` profiles, words. h= height, w= width, d= depth, r= radius.
 *
 * EDIT (build_model3d / tweak_model3d `edit`):
 *   barrel h=1.0                 set args (merged) / rot= / at= / kind=
 *   stair [0.40,0.42,0.56,0.68]  correct its item's box on the photo
 *   barrel id=wine_barrel_01     pin a library asset
 *   - lamp                       remove the part (and its item if it was its only part)
 *   + chair asset "rush chair" h=0.95 [0.15,0.72,0.35,1]   add a part (inventory line)
 */

const KIND_DEFAULTS = {
  room: { width: 5, depth: 7, height: 3 },
  wall: { length: 4, height: 3 },
  door: { width: 0.9, height: 2.05 },
  window: { width: 0.9, height: 1.2 },
  arch_ring: { width: 2.4, height: 2.8 },
  stairs: { width: 1.0, height: 2.6, run: 3.0 },
  table: { width: 1.6, depth: 0.8, height: 0.76 },
  bench: { length: 1.5 },
  box: { size: [1, 1, 1] },
  cylinder: { radius: 0.3, height: 1 },
  sphere: { radius: 0.3 },
  ground: { width: 10, depth: 10 },
  disc: { rx: 1, ry: 1 },
  gable_roof: { width: 6, depth: 8 },
  hip_roof: { width: 6, depth: 8 },
  house: { width: 6, depth: 8, height: 6 },
};

const ALIAS = { w: 'width', d: 'depth', h: 'height', r: 'radius', l: 'length' };
const PART_KEYS = new Set(['rot', 'at', 'scale', 'item', 'kind']);

/** Split a line into tokens, keeping "quoted strings" and [bracket groups] whole. */
function _tokens(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) { i++; continue; }
    let j = i;
    let depth = 0;
    let inQ = false;
    while (j < line.length) {
      const ch = line[j];
      if (ch === '"') inQ = !inQ;
      else if (!inQ && ch === '[') depth++;
      else if (!inQ && ch === ']') depth--;
      else if (!inQ && depth === 0 && /\s/.test(ch)) break;
      j++;
    }
    out.push(line.slice(i, j));
    i = j;
  }
  return out;
}

function _value(v) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?)+$/.test(v)) return v.split(',').map(Number);
  if (/^#[0-9a-fA-F]{3,8}\/[a-z_]+$/.test(v)) {
    const [color, texture] = v.split('/');
    return { color, texture };
  }
  if (v.startsWith('[')) {
    try { return JSON.parse(v); } catch { /* as text */ }
  }
  if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
  return v;
}

function _isBox(t) {
  if (!/^\[[^[\]]+\]$/.test(t)) return null;
  const n = t.slice(1, -1).split(',').map((x) => Number(x.trim()));
  return n.length === 4 && n.every((x) => Number.isFinite(x) && x >= -0.05 && x <= 1.05) ? n.map((x) => Math.min(1, Math.max(0, x))) : null;
}

/** One inventory line → { part, item?, error? } (item only when it has a box). */
function _line(line, where) {
  const tk = _tokens(line.trim());
  if (tk.length < 2) return { error: `${where}: "<id> <kind> …" expected` };
  const [id, kind] = tk;
  if (!/^[a-z][a-z0-9_]*$/.test(id)) return { error: `${where}: id "${id}" must be lower_snake_case` };
  const part = { id, kind, args: {}, at: 'auto' };
  let words = null;
  let box = null;
  const flags = new Set();
  let itemName = null;
  let faces = null;
  for (const t of tk.slice(2)) {
    const b = _isBox(t);
    if (b) { box = b; continue; }
    if (t.startsWith('"') && t.endsWith('"') && words === null) { words = t.slice(1, -1); continue; }
    const eq = t.indexOf('=');
    if (eq > 0) {
      let k = t.slice(0, eq);
      const v = _value(t.slice(eq + 1));
      k = ALIAS[k] || k;
      if (k === 'item') itemName = String(v);
      else if (k === 'faces') faces = String(v).toLowerCase();
      else if (k === 'rot') part.rot = Number(v);
      else if (k === 'at') part.at = Array.isArray(v) && v.length === 3 ? v : 'auto';
      else if (k === 'scale') part.scale = Array.isArray(v) ? v : [Number(v), Number(v), Number(v)];
      else part.args[k] = v;
      continue;
    }
    flags.add(t.toLowerCase());
  }
  if (kind === 'asset') {
    if (words) part.args.query = words;
  }
  // Pieces placed by their own world points (beam a= b=, sweep path=) need
  // them; a beam line with only a box is a long piece placed by that box.
  if (kind === 'beam' && !(Array.isArray(part.args.a) && Array.isArray(part.args.b))) {
    part.kind = 'box';
    const r = Number(part.args.radius) || 0.1;
    part.args = { size: [2 * r, Number(part.args.length) || 4, 2 * r], ...(part.args.mat ? { mat: part.args.mat } : {}) };
  }
  if (kind === 'sweep' && !Array.isArray(part.args.path)) return { error: `${where}: a sweep needs path=[[x,y,z],…] (or use another kind)` };
  if (kind === 'extrude' && !(Array.isArray(part.args.profile) && Number(part.args.depth) > 0)) return { error: `${where}: an extrude needs profile=[[y,z],…] and depth=` };
  if (kind === 'lathe' && !Array.isArray(part.args.profile)) {
    const hh = Number(part.args.height) || 1;
    part.args.profile = [[0.1, 0], [0.1, hh], [0, hh]];
  }
  // A box sized with w= d= h= (as every other piece): its size triple.
  if (kind === 'box' && part.args.size === undefined && (part.args.width || part.args.depth || part.args.height)) {
    part.args.size = [Number(part.args.width) || 0.5, Number(part.args.depth) || 0.5, Number(part.args.height) || 0.5];
    delete part.args.width; delete part.args.depth; delete part.args.height;
  }
  // Its REAL height as the agent gave it (not a kit default): a measure of
  // the photo camera (where its foot and top fall in the photo).
  const givenH = Number(part.args.height) > 0 ? Number(part.args.height) : (Array.isArray(part.args.size) ? Number(part.args.size[2]) : null);
  for (const [k, v] of Object.entries(KIND_DEFAULTS[kind] || {})) if (part.args[k] === undefined) part.args[k] = v;
  // A lathe takes its height from its profile: h= is only the measure.
  if (part.kind === 'lathe') delete part.args.height;
  // Lights are placed with their item (or by hand), never alone by the photo.
  if ((kind === 'light' || kind === 'lamp') && part.at === 'auto' && !box) part.at = [0, 0, 0];
  const item = box ? {
    item: itemName || words || id.replace(/_/g, ' '),
    ref: 0, box, parts: [id], status: 'unchecked',
    ...(flags.has('wall') ? { floor: false } : {}),
    ...(flags.has('inwall') ? { inWall: true } : {}),
    ...(givenH ? { height: givenH } : {}),
    ...(['camera', 'away', 'left', 'right'].includes(faces) ? { faces } : {}),
  } : null;
  return { part, item };
}

/** The inventory text → { parts, checklist, errors }. */
export function parseInventory(text) {
  const parts = [];
  const checklist = [];
  const errors = [];
  let lastItem = null;
  for (const [n, raw] of String(text || '').split('\n').entries()) {
    const raw_ = raw;
    if (!raw.trim() || /^\s*(\/\/|#\s)/.test(raw)) continue;
    const indented = /^\s+/.test(raw);
    const r = _line(raw, `line ${n + 1}`);
    if (r.error) { errors.push(r.error); continue; }
    if (parts.some((p) => p.id === r.part.id)) { errors.push(`line ${n + 1}: duplicate id "${r.part.id}"`); continue; }
    parts.push(r.part);
    if (indented && lastItem && !r.item) {
      lastItem.parts.push(r.part.id);
      // An arch under its wall: by default as big as that wall allows (a
      // 2.8 m arch in a 2.7 m wall failed to build).
      const host = parts.find((p) => p.id === lastItem.parts[0]);
      if (r.part.kind === 'arch_ring' && host?.kind === 'wall') {
        const raw = String(raw_ || '');
        const hW = Number(host.args.height) || 3;
        const lW = Number(host.args.length) || 4;
        if (!/\b(h|height)=/.test(raw)) r.part.args.height = Math.round(Math.min(2.8, hW - 0.35) * 100) / 100;
        if (!/\b(w|width)=/.test(raw)) r.part.args.width = Math.round(Math.min(2.4, lW * 0.6) * 100) / 100;
      }
      if (r.part.at === 'auto' || (Array.isArray(r.part.at) && r.part.at.every((v) => v === 0))) r.part.at = 'auto';
      continue;
    }
    if (r.item) { checklist.push(r.item); lastItem = r.item; } else lastItem = null;
  }
  return { parts, checklist, errors };
}

/** Edit lines → { partsPatch, boxes: { item: box }, addItems: [item], removeIds: [id], errors }. */
export function parseEdit(text, parts, checklist) {
  const partsPatch = [];
  const boxes = {};
  const addItems = [];
  const removeIds = [];
  const heights = {};
  const faces = {};
  const errors = [];
  const itemOf = (pid) => (checklist || []).find((c) => (c.parts || []).some((x) => pid === x || pid.startsWith(String(x).toLowerCase())));
  for (const [n, raw] of String(text || '').split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    const where = `edit line ${n + 1}`;
    if (line.startsWith('- ')) {
      const id = line.slice(2).trim();
      partsPatch.push({ id, remove: true });
      removeIds.push(id);
      continue;
    }
    if (line.startsWith('+ ')) {
      const r = _line(line.slice(2), where);
      if (r.error) { errors.push(r.error); continue; }
      partsPatch.push({ add: r.part });
      if (r.item) addItems.push(r.item);
      continue;
    }
    const tk = _tokens(line);
    const id = tk[0];
    if (!(parts || []).some((p) => p.id === id)) { errors.push(`${where}: no part "${id}"`); continue; }
    const set = {};
    const args = {};
    for (const t of tk.slice(1)) {
      const b = _isBox(t);
      if (b) {
        const it = itemOf(id);
        if (it) {
          boxes[it.item] = b;
          // A redrawn box = place it again from it: its parts back to "auto".
          for (const pid of it.parts || []) if ((parts || []).some((p) => p.id === pid)) {
            const op = partsPatch.find((o) => o.id === pid && o.set);
            if (op) op.set.at = 'auto'; else partsPatch.push({ id: pid, set: { at: 'auto' } });
          }
        } else errors.push(`${where}: "${id}" is in no inventory item (no box to correct)`);
        continue;
      }
      const eq = t.indexOf('=');
      if (eq <= 0) { errors.push(`${where}: "${t}" is not key=value or [box]`); continue; }
      let k = t.slice(0, eq);
      const v = _value(t.slice(eq + 1));
      k = ALIAS[k] || k;
      if (k === 'faces') {
        const it = itemOf(id);
        const fv = String(v).toLowerCase();
        if (!it) errors.push(`${where}: "${id}" is in no inventory item`);
        else if (!['camera', 'away', 'left', 'right'].includes(fv)) errors.push(`${where}: faces= camera | away | left | right`);
        else faces[it.item] = fv;
        continue;
      }
      if (PART_KEYS.has(k)) {
        // A part with a box on the photo is PLACED by the tool from that box: moving
        // it by hand fought the fit (a door dragged 5 m deep, then stretched to
        // 3.6 m to cover its box again, 25/11/2026). Correct its box instead.
        if (k === 'at') set.at = Array.isArray(v) && v.length === 3 ? v : 'auto';
        else if (k === 'rot') set.rot = Number(v);
        else if (k === 'scale') set.scale = Array.isArray(v) ? v : [Number(v), Number(v), Number(v)];
        else if (k === 'kind') set.kind = String(v);
      } else {
        args[k] = v;
      }
    }
    // A door or a window keeps a door's / a window's size (a 2.4 m wide street
    // door was "too narrow" only because its wall is seen edge-on).
    const kindOf = (parts || []).find((p) => p.id === id)?.kind;
    const RANGE = { door: { width: [0.6, 2.4], height: [1.6, 3.0] }, window: { width: [0.3, 2.5], height: [0.3, 2.5] } };
    for (const [k, [lo, hi]] of Object.entries(RANGE[kindOf] || {})) {
      if (args[k] !== undefined && !(Number(args[k]) >= lo && Number(args[k]) <= hi)) {
        errors.push(`${where}: a ${kindOf} ${k} of ${args[k]} is not a ${kindOf} (${lo}-${hi}). If the photo shows it wider, its wall is seen at an angle, it stands too far or its box is wrong — not its size.`);
        delete args[k];
      }
    }
    if (Object.keys(args).length) set.args = args;
    // A corrected real height of an item's main part: a new measure of the camera.
    const it_ = itemOf(id);
    if (it_ && (it_.parts || [])[0] === id && Number(args.height) > 0) heights[it_.item] = Number(args.height);
    if (Object.keys(set).length) partsPatch.push({ id, set });
  }
  return { partsPatch, boxes, addItems, removeIds, heights, faces, errors };
}

/** The inventory after an edit: corrected boxes, added items, items left without parts dropped. */
export function applyEditToChecklist(checklist, edit) {
  let out = (checklist || []).map((c) => ({
    ...c,
    ...(edit.boxes[c.item] ? { box: edit.boxes[c.item] } : {}),
    ...(edit.heights?.[c.item] ? { height: edit.heights[c.item] } : {}),
    ...(edit.faces?.[c.item] ? { faces: edit.faces[c.item] } : {}),
  }));
  if (edit.removeIds.length) {
    out = out.map((c) => ({ ...c, parts: (c.parts || []).filter((x) => !edit.removeIds.includes(x)) }))
      .filter((c) => !c.box || (c.parts || []).length);
  }
  return [...out, ...edit.addItems];
}
