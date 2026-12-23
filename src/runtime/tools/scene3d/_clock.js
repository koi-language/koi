/**
 * Action and cameras are two separate things and together they are the film:
 * the action (scene.actions) runs on the scene clock, each shot is a camera
 * over a stretch of it.
 * 🔴 EVERYTHING IS RELATIVE TO ITS CLIP (user, 22/12/2026: "quitar, poner,
 * alargar o reducir clips debe ser inmediato"): each clip owns the stretch
 * of action under it, lines and Blender layers included. Removing,
 * shortening, adding, lengthening or reordering clips moves those stretches
 * with them (layoutShots), so every clip plays exactly what it played
 * before, only earlier or later. Done here, at once, on every write: nobody
 * re-times actions by hand. The action itself changes only on purpose
 * (insertSceneTime / removeSceneTime).
 */

function _inOrder(scene, storyOrder) {
  const all = (scene.shots || []).filter((sh) => sh.inMontage !== false);
  if (!storyOrder.length) return all;
  const rank = new Map(storyOrder.map((id, i) => [id, i]));
  return all.filter((sh) => rank.has(sh.storyboardShotId))
    .sort((a, b) => rank.get(a.storyboardShotId) - rank.get(b.storyboardShotId));
}

/**
 * Put each shot right after the previous one, in place, and its own stretch
 * of the action WITH it (everything is relative to its clip). Each film shot
 * owns the stretch of the old clock under it, up to where the next one began
 * (a shot just added owns its own fresh stretch, made after the end); the new
 * montage lays those stretches in story order with the new durations:
 * - removed / shortened / head-trimmed: the stretch nobody owns now is gone
 *   (lines, gestures, looks there go; walks, puts, holds still happen, at
 *   once, at that cut, so the world after is the same);
 * - added / lengthened: fresh time where nothing new happens;
 * - reordered: the stretches move with their clips.
 * Blender layers tied to actions are re-tied piece by piece. A shot in
 * [frozenIds] (a locked clip) keeps its stretch where it is. Returns the ids
 * of the shots that moved.
 */
export function layoutShots(scene, storyOrder, frozenIds = new Set()) {
  const shots = _inOrder(scene, storyOrder);
  if (!shots.length) return [];
  const inFilm = new Set(shots.map((sh) => sh.id));
  // Old clock: who owns what.
  const old = [...shots].sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
  const own = new Map();
  old.forEach((sh, k) => {
    const s0 = sh.startMs || 0, nx = old[k + 1];
    own.set(sh.id, [s0, Math.max(s0, Math.min(s0 + (sh.durationMs || 0), nx ? nx.startMs || 0 : Infinity))]);
  });
  const base = old[0].startMs || 0;
  const oldEnd = Math.max(...old.map((sh) => own.get(sh.id)[1]));
  // New clock.
  const segs = []; // [oldFrom, oldTo, newFrom]
  const moved = [];
  let at = base;
  for (const sh of shots) {
    const [o0, o1] = own.get(sh.id);
    const n0 = frozenIds.has(sh.id) ? o0 : at;
    segs.push([o0, o1, n0]);
    if (n0 !== (sh.startMs || 0)) {
      if (Array.isArray(sh.camWindow) && sh.camWindow.length === 2) sh.camWindow = [sh.camWindow[0] + n0 - sh.startMs, sh.camWindow[1]];
      moved.push(sh.id);
    }
    at = n0 + (sh.durationMs || 0);
  }
  const tailShift = at - oldEnd;
  const same = segs.every(([o0, , n0]) => o0 === n0) && tailShift === 0
    && old.every((sh, k) => !old[k + 1] || own.get(sh.id)[1] === (old[k + 1].startMs || 0));
  // Where an old moment plays now (null: in a stretch taken out).
  const seg = (t) => segs.find(([o0, o1]) => t >= o0 && t < o1);
  const map = (t) => {
    if (t < base) return t;
    if (t >= oldEnd) return t + tailShift;
    const g = seg(t);
    return g ? g[2] + t - g[0] : null;
  };
  // A moment taken out: what still must happen happens where the next kept
  // stretch now begins.
  const after = (t) => {
    const nxt = segs.filter(([o0]) => o0 > t).sort((a, b) => a[0] - b[0])[0];
    return nxt ? nxt[2] : at;
  };
  const shotsMoved = () => {
    for (const sh of shots) sh.startMs = segs[shots.indexOf(sh)][2];
    for (const sh of scene.shots || []) {
      if (inFilm.has(sh.id) || sh.inMontage === false) continue;
      // Out of the film now: its stretch went with it.
      sh.inMontage = false;
    }
  };
  if (same) { shotsMoved(); return moved; }
  const ties = _layerTies(scene);
  let n = 0;
  scene.actions = (scene.actions || []).filter((a) => {
    if (typeof a.startMs !== 'number') return true;
    const s0 = a.startMs, e0 = a.endMs ?? a.startMs;
    let s1 = map(s0);
    if (s1 === null) {
      // Starts in a stretch taken out.
      const g = segs.find(([o0, o1]) => o0 > s0 && o0 < e0 && o1 > o0);
      if (_PASSING.has(a.type) && !g) return false;
      s1 = g ? g[2] : after(s0) + Math.min(n++, 30);
    }
    a.startMs = s1;
    if (typeof a.endMs === 'number') {
      let e1 = map(e0);
      if (e1 === null) {
        // Ends in a stretch taken out: it ends where the last stretch it
        // ran through (still after its start) now ends.
        const last = segs.filter(([o0, o1]) => o1 > o0 && o0 < e0 && o1 > s0).sort((x, y) => y[0] - x[0])[0];
        e1 = last ? last[2] + Math.min(last[1], e0) - last[0] : s1;
      }
      if (e1 < s1) {
        // Its stretch now plays before its start (reordered): it ends with
        // the stretch it started in.
        const g = seg(s0) || segs.find(([, , n0]) => n0 === s1);
        e1 = g ? Math.min(g[2] + (g[1] - g[0]), s1 + (e0 - s0)) : s1;
      }
      a.endMs = Math.max(s1, e1);
    }
    return true;
  });
  // Blender layers: each written span, piece by piece.
  const ref = scene.actions.find((a) => a?.id && typeof a.startMs === 'number');
  if (ref && ties.size) {
    const pts = [base, oldEnd, ...segs.flatMap(([o0, o1]) => [o0, o1])];
    scene.blender = (scene.blender || []).filter((ly) => {
      const tl = ties.get(ly.id);
      if (!tl) return true;
      const out = [];
      let live = false;
      for (const { sp: [w0, w1], d } of tl) {
        const c0 = w0 + d, c1 = w1 + d;
        const p = [...new Set([c0, ...pts.filter((x) => x > c0 && x < c1), c1])].sort((x, y) => x - y);
        const pieces = p.length === 1 ? [[c0, c0]] : p.slice(0, -1).map((x, k) => [x, k === p.length - 2 ? p[k + 1] : p[k + 1] - 0.5]);
        for (const [a0, a1] of pieces) {
          const m = map(a0);
          if (m !== null) live = true;
          out.push({ action: ref.id, at: ref.startMs - (d + (m === null ? DROP_MS : m - a0)), span: [a0 - d, a1 - d] });
        }
      }
      if (!live) return false;
      ly.anchor = out;
      return true;
    });
    if (!scene.blender.length) delete scene.blender;
  }
  shotsMoved();
  if (Array.isArray(scene.cameraCheck)) scene.cameraCheck = scene.cameraCheck.filter((id) => inFilm.has(id));
  return moved;
}

/** A hand-keyed camera moving at a displaced vehicle's speed travels with it. */
function _carryCamera(sh, moved, add, shift) {
  const keys = Array.isArray(sh.keyframes) && sh.keyframes.length ? sh.keyframes : sh.camera?.keyframes;
  if (!Array.isArray(keys) || keys.length < 2) return;
  const [a, b] = [keys[0], keys[keys.length - 1]];
  const secs = ((b.t || 0) - (a.t || 0)) / 1000;
  if (!(secs > 0) || !Array.isArray(a.position) || !Array.isArray(b.position)) return;
  for (const d of Object.values(moved)) {
    const speed = d.map((v) => v / (add / 1000));
    const size = Math.hypot(...speed);
    const off = Math.hypot(...speed.map((v, i) => (b.position[i] - a.position[i]) / secs - v));
    if (off > 0.15 * size) continue;
    for (const k of keys) {
      if (Array.isArray(k.position)) k.position = shift(k.position, d);
      if (Array.isArray(k.target)) k.target = shift(k.target, d);
    }
    return;
  }
}

/**
 * Add [ms] to the ACTION at [atMs], in place: a deliberate change of what
 * happens, never a side effect of editing clips. What runs across that moment
 * keeps going: a moving vehicle holds its speed, so it and everything later on
 * it end up further along, and so do hand-keyed cameras travelling with it.
 * Returns { propId: [dx, dy, dz] } for each vehicle displaced.
 */
export function insertSceneTime(scene, atMs, ms) {
  const at = Math.round(atMs), add = Math.round(ms);
  const moved = {};
  if (!(add > 0)) return moved;
  const ties = _layerTies(scene);
  const props = scene.set?.props || [];
  const actions = scene.actions || [];
  for (const pid of new Set(actions.filter((a) => a.type === 'drive').map((a) => a.prop))) {
    const legs = actions.filter((a) => a.type === 'drive' && a.prop === pid)
      .sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    const start = props.find((p) => p.id === pid)?.position;
    let from = Array.isArray(start) ? start : null;
    for (const leg of legs) {
      const end = leg.endMs ?? (leg.startMs || 0) + 1000;
      if ((leg.startMs || 0) <= at && at < end && from && end > (leg.startMs || 0)) {
        const k = add / (end - (leg.startMs || 0));
        const d = [0, 1, 2].map((i) => (leg.to.length > i && from.length > i ? (leg.to[i] - from[i]) * k : 0));
        if (d.some((v) => Math.abs(v) > 1e-3)) moved[pid] = d;
        break;
      }
      from = leg.to;
    }
  }
  const shift = (to, d) => to.map((v, i) => (i < 3 ? Math.round((v + d[i]) * 1000) / 1000 : v));
  for (const a of actions) {
    if (typeof a.startMs !== 'number') continue;
    const end = a.endMs ?? a.startMs;
    if (end <= at && !(a.startMs === at)) continue;
    const d = moved[a.type === 'drive' ? a.prop : a.aboard];
    if (d && Array.isArray(a.to)) a.to = shift(a.to, d);
    if (d && Array.isArray(a.from) && a.startMs >= at) a.from = shift(a.from, d);
    if (a.startMs >= at) a.startMs += add;
    if (typeof a.endMs === 'number') a.endMs += add;
  }
  for (const sh of scene.shots || []) {
    if ((sh.startMs || 0) < at) continue;
    _carryCamera(sh, moved, add, shift);
  }
  _retie(scene, ties, at, at, add);
  return moved;
}

/**
 * Take [ms] OUT of the action at [atMs], in place: the stretch
 * [atMs, atMs + ms] stops existing and everything after it happens that much
 * earlier (an action across it ends that much sooner). Refuses (throws) when
 * a line is said or a vehicle moves in that stretch: shortening it would rush
 * the words (the speaking-time rule) or speed the vehicle up.
 */
export function removeSceneTime(scene, atMs, ms) {
  const at = Math.round(atMs), cut = Math.round(ms), to = at + cut;
  if (!(cut > 0)) return;
  const actions = scene.actions || [];
  const hit = actions.filter((a) => typeof a.startMs === 'number'
    && ['speak', 'talk', 'drive'].includes(a.type)
    && a.startMs < to && (a.endMs ?? a.startMs) > at);
  if (hit.length) {
    const what = hit.map((a) => `${a.type} of ${a.character || a.prop} ${a.startMs}-${a.endMs ?? a.startMs} ms`).join('; ');
    throw new Error(`cannot take ${at}-${to} ms out of the action: ${what} runs there (a line would be rushed, a vehicle sped up). Take the time out where nothing is said or driven, or shorten the shot only (shots:[{ id, set:{ durationMs } }]: a shot is a camera over the action, the action does not change)`);
  }
  const pull = (t) => (t >= to ? t - cut : t > at ? at : t);
  for (const a of actions) {
    if (typeof a.startMs !== 'number') continue;
    a.startMs = pull(a.startMs);
    if (typeof a.endMs === 'number') a.endMs = Math.max(a.startMs, pull(a.endMs));
  }
}

const _PASSING = new Set(['speak', 'talk', 'gesture', 'look_at', 'expression']);
const DROP_MS = 1e10; // layer times of a stretch taken out: keyed far past the end, then purged

/** Each Blender layer's ties on today's clock: written span + how far it moves. */
function _layerTies(scene) {
  const startOf = new Map((scene.actions || []).filter((a) => a?.id).map((a) => [a.id, a.startMs || 0]));
  const ties = new Map();
  for (const ly of scene.blender || []) {
    if (!ly?.anchor) continue;
    ties.set(ly.id, (Array.isArray(ly.anchor) ? ly.anchor : [ly.anchor]).filter((t) => t?.action).map((t) => {
      const d = (startOf.get(t.action) ?? (t.at || 0)) - (t.at || 0);
      const sp = Array.isArray(t.span) && t.span.length === 2 ? t.span.map(Number) : [t.at || 0, t.at || 0];
      return { sp, d };
    }));
  }
  return ties;
}

/**
 * Re-tie the layers after the clock changed: what played before A plays as
 * it did, what played from B on moves by DELTA, what played in [A, B) (a
 * stretch taken out) is dropped; a layer left with nothing goes. Any
 * surviving action serves as the reference (`at` says how far times move).
 */
function _retie(scene, ties, A, B, delta) {
  const ref = (scene.actions || []).find((a) => a?.id && typeof a.startMs === 'number');
  if (!ref || !ties.size) return;
  const tie = (sp, shift) => ({ action: ref.id, at: ref.startMs - shift, span: sp });
  scene.blender = (scene.blender || []).filter((ly) => {
    const tl = ties.get(ly.id);
    if (!tl) return true;
    const out = [];
    let live = false;
    for (const { sp: [s0, s1], d } of tl) {
      const c0 = s0 + d, c1 = s1 + d;
      if (c0 < A) { out.push(tie([s0, Math.min(s1, A - d - 0.5)], d)); live = true; }
      if (c1 >= B) { out.push(tie([Math.max(s0, B - d), s1], d + delta)); live = true; }
      if (B > A && c1 >= A && c0 < B) out.push(tie([Math.max(s0, A - d), Math.min(s1, B - d - 0.5)], d + DROP_MS));
    }
    if (!live) return false;
    ly.anchor = out;
    return true;
  });
  if (!scene.blender.length) delete scene.blender;
}
