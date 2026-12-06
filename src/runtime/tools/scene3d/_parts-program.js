/**
 * A model described as DATA, not code (Antonio, 24/11/2026, after
 * holokat/blender-fast's "shape programs"): `parts` = [{ id, kind, args, at,
 * rot, scale }], each a kit piece with a STABLE id. The agent writes and
 * patches small JSON instead of editing a Python script; the tool compiles it
 * to the Blender script, and its own corrections (auto-fit) are folded back
 * INTO the parts' values (`at`, `scale`), so the numbers the agent reads are
 * the real ones.
 *
 * A part: { id: "arch", kind: "wall", args: { length: 3.2, height: 3,
 * openings: [...], mat: { color: "#b0643c", texture: "brick" } },
 * at: [x, y, z] (bottom centre), rot: deg about Z, scale: [sx, sy, sz] (world
 * axes, about `at`; written by the tool when it fits the part), repeat:
 * { count, step: [dx, dy, dz], turn: deg } (count copies, ids <id>_0…) }.
 * A material anywhere in args: "#hex", or { color, texture, rough, metal }.
 */

/** Kit pieces a part can be, and whether they take `rot`. */
export const PART_KINDS = {
  box: true, cylinder: false, sphere: false, extrude: true, lamp: false, light: false,
  wall: true, door: true, window: true, room: true, house: true, gable_roof: true, hip_roof: true,
  stairs: true, table: true, chair: true, bench: true, barrel: false, ground: false, road: false,
  disc: true, stone_cross: true, tree: false, place_model: true,
  lathe: false, sweep: false, beam: false, arch_ring: true, asset: true,
};

/** Pieces placed by their own world points (no `at`): a road, a tube, a beam. */
const NO_AT = new Set(['road', 'sweep', 'beam']);

const ID_RE = /^[a-z][a-z0-9_]*$/;

function pyStr(s) {
  return JSON.stringify(String(s));
}

function isMaterial(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && (typeof v.color === 'string' || typeof v.texture === 'string');
}

/** A JSON value as a Python literal; material objects become pbr() calls. */
function pyLit(v, matName) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '0';
  if (typeof v === 'string') return pyStr(v);
  if (Array.isArray(v)) return `[${v.map((x, i) => pyLit(x, `${matName}_${i}`)).join(', ')}]`;
  if (isMaterial(v)) {
    const kw = [`${pyStr(matName)}`, pyStr(v.color || '#888888')];
    if (Number.isFinite(v.rough)) kw.push(`rough=${v.rough}`);
    if (Number.isFinite(v.metal)) kw.push(`metal=${v.metal}`);
    if (typeof v.texture === 'string' && v.texture) kw.push(`texture=${pyStr(v.texture)}`);
    return `pbr(${kw.join(', ')})`;
  }
  return `{${Object.entries(v).map(([k, x]) => `${pyStr(k)}: ${pyLit(x, `${matName}_${k}`)}`).join(', ')}}`;
}

/** Problems with a parts list (empty when it is fine). */
export function checkParts(parts) {
  const errs = [];
  if (!Array.isArray(parts)) return ['`parts` must be a list'];
  const seen = new Set();
  for (const [i, p] of parts.entries()) {
    const where = `parts[${i}]${p?.id ? ` (${p.id})` : ''}`;
    if (!p || typeof p !== 'object') { errs.push(`${where}: not an object`); continue; }
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) errs.push(`${where}: \`id\` must be lower_snake_case (a-z, 0-9, _), unique`);
    else if (seen.has(p.id)) errs.push(`${where}: duplicate id`);
    else seen.add(p.id);
    if (!(p.kind in PART_KINDS)) errs.push(`${where}: unknown kind "${p.kind}" (one of ${Object.keys(PART_KINDS).join(', ')})`);
    if (p.args !== undefined && (typeof p.args !== 'object' || Array.isArray(p.args))) errs.push(`${where}: \`args\` must be an object`);
    if (p.at !== undefined && p.at !== 'auto' && !(Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite))) errs.push(`${where}: \`at\` must be [x, y, z] or "auto"`);
    if (p.scale !== undefined && !(Array.isArray(p.scale) && p.scale.length === 3 && p.scale.every((v) => Number.isFinite(v) && v > 0))) errs.push(`${where}: \`scale\` must be [sx, sy, sz] > 0`);
    if (p.repeat !== undefined && !(p.repeat && Number.isInteger(p.repeat.count) && p.repeat.count > 0 && p.repeat.count <= 200)) errs.push(`${where}: \`repeat\` must be { count (1-200), step: [dx, dy, dz], turn: deg }`);
    if (p.repeat && NO_AT.has(p.kind)) errs.push(`${where}: a ${p.kind} cannot repeat (it is placed by its own points)`);
  }
  return errs;
}

/** Apply [{ id, set: {...} } | { id, remove: true } | { add: part }] to a parts list. */
export function patchParts(parts, patch) {
  const out = parts.map((p) => JSON.parse(JSON.stringify(p)));
  const errs = [];
  for (const [i, op] of (Array.isArray(patch) ? patch : []).entries()) {
    if (op?.add) { out.push(op.add); continue; }
    const k = out.findIndex((p) => p.id === op?.id);
    if (k < 0) { errs.push(`partsPatch[${i}]: no part "${op?.id}"`); continue; }
    if (op.remove) { out.splice(k, 1); continue; }
    if (op.set && typeof op.set === 'object') {
      for (const [key, val] of Object.entries(op.set)) {
        if (key === 'args' && val && typeof val === 'object' && !Array.isArray(val)) {
          out[k].args = { ...(out[k].args || {}), ...val };
        } else if (val === null) {
          delete out[k][key];
        } else {
          out[k][key] = val;
        }
      }
    }
  }
  return { parts: out, errors: errs };
}

/** The Blender script for [parts]: each piece built, its objects recorded,
 *  its kept `scale` applied about its `at`. */
export function compileParts(parts) {
  const lines = [
    '# ── generated from the model\'s parts (parts.json): edit the parts, not this ──',
    '_PART_OBJS = {}',
    '',
    'def _part_scale(pid, at, s):',
    '    objs = _PART_OBJS.get(pid) or []',
    '    sset = set(objs)',
    '    roots = [o for o in objs if not (o.parent and o.parent in sset)]',
    '    piv = Vector((float(at[0]), float(at[1]), float(at[2])))',
    '    M = Matrix.Translation(piv) @ Matrix.Diagonal((float(s[0]), float(s[1]), float(s[2]), 1.0)) @ Matrix.Translation(-piv)',
    '    for o in roots:',
    '        o.matrix_world = M @ o.matrix_world',
    '    bpy.context.view_layer.update()',
    '',
  ];
  lines.push(...partsBody(parts));
  return `${lines.join('\n')}\n`;
}

/** Only the parts' own lines (no header): what a focus session re-runs for the parts that changed. */
export function compilePartsBody(parts) {
  return `${partsBody(parts).join('\n')}\n`;
}

function partsBody(parts) {
  const lines = [];
  for (const p of parts) {
    const args = { ...(p.args || {}) };
    const kw = [];
    if (p.kind === 'place_model') {
      // place_model(model_id, ...): the model id travels in args.model.
      kw.push(pyLit(args.model ?? args.model_id ?? ''));
      delete args.model; delete args.model_id;
    }
    for (const [k, v] of Object.entries(args)) kw.push(`${k}=${pyLit(v, `${p.id}_${k}`)}`);
    // "auto": the tool places it from its box on the photo (built at the origin first).
    const at = Array.isArray(p.at) ? p.at : [0, 0, 0];
    lines.push(`_b = set(bpy.data.objects)`);
    if (p.repeat) {
      const r = p.repeat;
      const rk = [p.kind, String(r.count), `step=${pyLit(Array.isArray(r.step) ? r.step : [0, 0, 0])}`,
        `turn=${Number.isFinite(r.turn) ? r.turn : 0}`, `at=${pyLit(at)}`];
      if (Number.isFinite(p.rot)) rk.push(`rot=${p.rot}`);
      rk.push(`name=${pyStr(p.id)}`);
      lines.push(`repeat(${[...rk, ...kw].join(', ')})`);
    } else {
      if (p.kind === 'light' || p.kind === 'lamp') kw.unshift(pyLit(at));
      else if (!NO_AT.has(p.kind)) kw.push(`at=${pyLit(at)}`);
      if (PART_KINDS[p.kind] && Number.isFinite(p.rot)) kw.push(`rot=${p.rot}`);
      kw.push(`name=${pyStr(p.id)}`);
      lines.push(`${p.kind}(${kw.join(', ')})`);
    }
    lines.push(`_PART_OBJS[${pyStr(p.id)}] = [o for o in bpy.data.objects if o not in _b]`);
    if (Array.isArray(p.scale) && p.scale.some((v) => Math.abs(v - 1) > 1e-4)) {
      lines.push(`_part_scale(${pyStr(p.id)}, ${pyLit(at)}, ${pyLit(p.scale)})`);
    }
  }
  return lines;
}

/** Fold the tool's auto-fit corrections INTO the parts they moved: each fix
 *  (scale about the group's pivot, then move) becomes the parts' new `at`
 *  and `scale`. Returns { parts, remaining } (fixes on objects that are not
 *  parts — a custom script — stay as fixes). */
/** Inventory items whose parts are placed by the tool (`at: "auto"`). */
export function autoPlacedItems(parts, checklist) {
  const auto = parts.filter((p) => p.at === 'auto').map((p) => p.id);
  const out = new Set();
  for (const c of checklist || []) {
    const pre = (c.parts || []).map((x) => String(x).toLowerCase());
    if (auto.some((id) => pre.some((x) => id === x || id.startsWith(x)))) out.add(c.item);
  }
  return out;
}

export function foldFixes(parts, fixes) {
  const out = parts.map((p) => JSON.parse(JSON.stringify(p)));
  const remaining = {};
  for (const [item, f] of Object.entries(fixes || {})) {
    // Args the tool read off the photo for a part (an arch's traced curve).
    if (f?.partId && f.partArgs) {
      const p = out.find((q) => q.id === f.partId);
      // Only onto an arch_ring (a traced curve on a wall breaks its build).
      if (p && p.kind === 'arch_ring') p.args = { ...(p.args || {}), ...f.partArgs };
      continue;
    }
    const pre = (f?.parts || []).map((x) => String(x).toLowerCase());
    const hit = out.filter((p) => pre.some((x) => p.id === x || p.id.startsWith(x)));
    // A tube / beam / road is placed by its own points: its fix stays a fix.
    if (hit.some((p) => NO_AT.has(p.kind)) || !hit.length || !Array.isArray(f.pivot) || !Array.isArray(f.scale) || !Array.isArray(f.move)) {
      remaining[item] = f;
      continue;
    }
    const [S, M, P] = [f.scale, f.move, f.pivot];
    // A turn the tool made (squared to the room / to its wall): a one-part item turns in place.
    if (Number.isFinite(f.rot) && hit.length === 1) {
      hit[0].rot = Math.round(((Number(hit[0].rot) || 0) + f.rot) * 100) / 100;
    }
    for (const p of hit) {
      const at = Array.isArray(p.at) ? p.at : [0, 0, 0];
      p.at = at.map((v, k) => Math.round((P[k] + S[k] * (v - P[k]) + M[k]) * 1000) / 1000);
      const s0 = Array.isArray(p.scale) ? p.scale : [1, 1, 1];
      const s1 = s0.map((v, k) => Math.round(v * S[k] * 1000) / 1000);
      // A round piece stays round: as wide on both floor axes.
      if (['lathe', 'barrel', 'cylinder'].includes(p.kind) && s1[0] !== s1[1]) {
        s1[0] = s1[1] = Math.round(Math.sqrt(s1[0] * s1[1]) * 1000) / 1000;
      }
      // A library asset stays its own shape: one uniform scale.
      if (p.kind === 'asset' && !(s1[0] === s1[1] && s1[1] === s1[2])) {
        const u = Math.round(Math.cbrt(s1[0] * s1[1] * s1[2]) * 1000) / 1000;
        s1[0] = s1[1] = s1[2] = u;
      }
      if (s1.every((v) => Math.abs(v - 1) < 1e-3)) delete p.scale;
      else p.scale = s1;
    }
  }
  return { parts: out, remaining };
}

/** The inventory as the Blender side needs it: each item with its parts' kinds
 *  (doors / windows go ON a wall), { partId: kind }, whether the tool places it
 *  (`at: "auto"`) and the yaw it was built with (its first part's `rot`). */
export function enrichChecklist(program, checklist) {
  const prog = program || [];
  const autoItems = program ? autoPlacedItems(program, checklist) : new Set();
  const mine = (c) => prog.filter((p) => (c.parts || []).some((x) => p.id === x || p.id.startsWith(String(x).toLowerCase())));
  return (checklist || []).map((c) => {
    const ps = mine(c);
    return {
      ...c, ...(autoItems.has(c.item) ? { autoPlace: true } : {}),
      kinds: ps.map((p) => p.kind),
      partKinds: Object.fromEntries(ps.map((p) => [p.id, p.kind])),
      rot0: Number(ps[0]?.rot) || 0,
    };
  });
}

/** An arch_ring that is part of the same inventory item as a `wall` (the arch
 *  line indented under its wall) opens its arched hole in that wall by
 *  itself, unless the wall has its own `openings`: the agent writes no
 *  opening (as JSON it was the one thing lines could not say). A copy for
 *  compiling; the stored parts stay as written. */
export function withArchOpenings(program, checklist) {
  const out = (program || []).map((p) => ({ ...p, args: { ...(p.args || {}) } }));
  const byId = new Map(out.map((p) => [p.id, p]));
  for (const c of checklist || []) {
    const mine = (c.parts || []).map((x) => byId.get(x)).filter(Boolean);
    const wall = mine.find((p) => p.kind === 'wall');
    const rings = mine.filter((p) => p.kind === 'arch_ring');
    if (!wall || !rings.length || Array.isArray(wall.args.openings)) continue;
    const wr = (Number(wall.rot) || 0) * Math.PI / 180;
    const ws = Array.isArray(wall.scale) ? wall.scale : [1, 1, 1];
    wall.args.openings = rings.map((r) => {
      const rs = Array.isArray(r.scale) ? r.scale : [1, 1, 1];
      const wa = Array.isArray(wall.at) ? wall.at : [0, 0, 0];
      const ra = Array.isArray(r.at) ? r.at : wa;
      const x = ((ra[0] - wa[0]) * Math.cos(wr) + (ra[1] - wa[1]) * Math.sin(wr)) / (ws[0] || 1);
      return {
        x: Math.round(x * 1000) / 1000,
        w: Math.round(Number(r.args.width || 2.4) * (rs[0] / (ws[0] || 1)) * 1000) / 1000,
        // Never up to the wall's top (the kit needs 2 cm of wall above the crown).
        h: Math.round(Math.min(Number(r.args.height || 2.8) * (rs[2] / (ws[2] || 1)), Number(wall.args.height || 3) - 0.05) * 1000) / 1000,
        arch: true,
      };
    });
  }
  return out;
}

/** The parts that must be rebuilt with [ids]: a wall goes with its arch. */
export function withArchWalls(ids, program, checklist) {
  const set = new Set(ids);
  for (const c of checklist || []) {
    const mine = (c.parts || []).map((x) => (program || []).find((p) => p.id === x)).filter(Boolean);
    if (mine.some((p) => p.kind === 'arch_ring' && set.has(p.id))) {
      for (const p of mine) if (p.kind === 'wall') set.add(p.id);
    }
  }
  return set;
}
