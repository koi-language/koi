/**
 * tweak_model3d — the FAST loop of the modeler (25/11/2026): change a few
 * parts and see ONLY them against the photo in seconds. It works on the scene
 * of the model's last build_model3d, kept open in Blender (a focus session):
 * the changed parts are rebuilt, their inventory items fitted to the photo
 * again, and the answer is one small image per item — [photo | model | both]
 * of that item's box through the photo camera — with its fit numbers. The
 * parts (and the tool's fits, folded in) are saved to the model, so the next
 * build_model3d starts from them; the model file and its card are NOT rebuilt
 * until then.
 */

import fs from 'fs';
import path from 'path';
import { readModel, modelDir, cleanModelId } from './_models.js';
import { patchParts, checkParts, compilePartsBody, foldFixes, enrichChecklist, withArchOpenings, withArchWalls } from './_parts-program.js';
import { focusSession, focusSend, focusSheet, focusDir, closeFocus } from './_model-focus.js';
import { fitWords, normChecklist, STRUCTURE_KINDS, LOOSE_SIZE_TOL, LOOSE_SHIFT_TOL } from './build-model3d.js';

const SIZE_TOL = 0.06;
const SHIFT_TOL = 0.025;

function _fitOk(f, strict = true) {
  if (!f || f.error || !Number.isFinite(f.sx)) return false;
  if (f.issues3d?.length) return false;
  const st = strict ? SIZE_TOL : LOOSE_SIZE_TOL;
  const sh = strict ? SHIFT_TOL : LOOSE_SHIFT_TOL;
  return (!f.hiddenBy || !strict) && (f.edgeOn || Math.abs(f.sx - 1) <= st) && Math.abs(f.sy - 1) <= st
    && Math.abs(f.dx) <= sh && Math.abs(f.dy) <= sh;
}

export default {
  type: 'tweak_model3d',
  intent: 'tweak_model3d',
  description:
    'FAST tweak of a model built with build_model3d: change a FEW parts (`edit` LINES, same as build_model3d) and see ONLY them '
    + 'against the photo in seconds — one image per inventory item: [photo | model | both blended] of that item\'s box '
    + 'through the photo camera, with its fit (`sx`, `sy`, `dx`, `dy` and a ready `fix`). The tool rebuilds only those '
    + 'parts in the model\'s open Blender scene and fits them to the photo again (the first tweak after a build opens '
    + 'that scene: ~20-40 s; then each tweak takes seconds). The parts are saved to the model (the next build_model3d '
    + 'starts from them). Use it for EVERY fixing round: all the parts still off in one call (one edit line each), look, adjust again. Then ONE '
    + 'build_model3d with no `edit` to see the whole model, update its card and finish. `items`: the inventory '
    + 'items to show (default: those whose parts or box changed).',
  thinkingHint: 'Tweaking the 3D model',
  permission: 'write',

  schema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The model (built with build_model3d).' },
      edit: { type: 'string', description: 'Lines: "<id> key=value…" (args; rot= at= kind=), "<id> [x0,y0,x1,y1]" (its box), "<id> id=<asset id>", "- <id>", "+ <inventory line>".' },
      items: { type: 'array', items: { type: 'string' }, description: 'Inventory items to fit and show (default: those whose parts or box changed).' },
    },
    required: ['id'],
  },

  async execute(params = {}) {
    const id = cleanModelId(params.id || '');
    const model = id ? readModel(id) : null;
    if (!model) return { success: false, error: `tweak_model3d: no model "${params.id}". Build it first with build_model3d.` };
    const dir = modelDir(id);
    let focus = null;
    try { focus = JSON.parse(fs.readFileSync(path.join(dir, 'focus.json'), 'utf8')); } catch { /* none */ }
    if (!focus || focus.rev !== model.rev) {
      return { success: false, error: 'tweak_model3d: build the model once more with build_model3d (its last build predates the fast loop), then tweak.' };
    }
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(path.join(dir, 'parts.json'), 'utf8')); } catch { /* script model */ }
    if (!Array.isArray(stored)) return { success: false, error: 'tweak_model3d: works on models built from `parts` only.' };

    if ((Array.isArray(params.partsPatch) && params.partsPatch.length) || params.boxes) {
      return { success: false, error: 'tweak_model3d: JSON patches are no longer taken: write the changes as `edit` lines ("barrel h=1.0", "stair [0.40,0.42,0.56,0.68]", "- lamp", "+ chair asset \\"rush chair\\" h=0.95 [0.15,0.72,0.35,1]").' };
    }
    const { parseEdit, applyEditToChecklist } = await import('./_inventory-lines.js');
    const ed = parseEdit(params.edit || '', stored, model.checklist || []);
    if (ed.errors.length) return { success: false, error: `tweak_model3d: edit: ${ed.errors.slice(0, 6).join('; ')}` };
    if (!ed.partsPatch.length && !Object.keys(ed.boxes).length && !Object.keys(ed.faces || {}).length && !(Array.isArray(params.items) && params.items.length)) {
      return { success: false, error: 'tweak_model3d: no change: give `edit` lines (or `items` to look at).' };
    }
    params = { ...params, boxes: Object.keys(ed.boxes).length ? ed.boxes : null };
    const patch = ed.partsPatch;
    const r = patchParts(stored, patch);
    if (r.errors.length) return { success: false, error: `tweak_model3d: ${r.errors.join('; ')}` };
    const errs = checkParts(r.parts);
    if (errs.length) return { success: false, error: `tweak_model3d: ${errs.slice(0, 6).join('; ')}` };
    if (r.parts.some((p) => p.kind === 'room') && patch.some((op) => {
      const pid = op?.id || op?.add?.id;
      return r.parts.find((p) => p.id === pid)?.kind === 'room' || stored.find((p) => p.id === pid)?.kind === 'room';
    })) {
      return { success: false, error: 'tweak_model3d: the room is fitted with the whole set: change it with build_model3d.' };
    }
    const program = r.parts;
    const touched = new Set(patch.map((op) => op?.id || op?.add?.id).filter(Boolean));

    // Library assets among the changed parts: only pinned ones are built.
    if (program.some((p) => touched.has(p.id) && p.kind === 'asset')) {
      const { resolveAssets } = await import('./_asset-library.js');
      const ai = await resolveAssets(program.filter((p) => touched.has(p.id) && p.kind === 'asset'));
      if (ai.errors.length) return { success: false, error: `tweak_model3d: ${ai.errors.join('; ')}` };
    }

    // The inventory, with corrected boxes.
    const checklist = normChecklist(applyEditToChecklist(model.checklist || [], ed));
    const checklistChanged = Object.keys(ed.boxes).length || ed.addItems.length || ed.removeIds.length || Object.keys(ed.faces || {}).length;
    const ownsPart = (c, pid) => (c.parts || []).some((x) => pid === x || pid.startsWith(String(x).toLowerCase()));
    const items = Array.isArray(params.items) && params.items.length
      ? params.items.map(String)
      : checklist.filter((c) => [...touched].some((pid) => ownsPart(c, pid)) || params.boxes?.[c.item] || ed.faces?.[c.item]).map((c) => c.item);
    if (!items.length) {
      return { success: false, error: 'tweak_model3d: nothing to show — the changed parts are in no inventory item. Give `items` (or add the parts to an item with build_model3d).' };
    }

    // An arch's wall is rebuilt with it (its opening follows the arch).
    for (const pid of withArchWalls([...touched], program, checklist)) touched.add(pid);
    const changed = withArchOpenings(program, checklist).filter((p) => touched.has(p.id) && (p.kind !== 'asset' || p.args?.file));
    let s;
    try {
      s = await focusSession(id, { args: focus.args, rev: model.rev, outDir: focusDir(dir) });
    } catch (e) {
      return { success: false, error: `tweak_model3d: the model's scene could not be opened (${e.message.slice(0, 600)}). Use build_model3d.` };
    }
    const t0 = Date.now();
    let ans;
    try {
      ans = await focusSend(id, s, {
        remove: [...touched],
        code: compilePartsBody(changed),
        items,
        checklist: enrichChecklist(program, checklist),
      });
    } catch (e) {
      closeFocus(id);
      return { success: false, error: `tweak_model3d: ${e.message.slice(0, 800)}` };
    }
    if (!ans.ok) {
      // The scene may be half-changed: start it again next time.
      closeFocus(id);
      return { success: false, error: `tweak_model3d: the tweak failed in Blender: ${String(ans.error || '').slice(-900)}` };
    }

    // The tool's fits folded INTO the parts, saved: the next build starts from them.
    const folded = foldFixes(program, ans.fixes || {});
    fs.writeFileSync(path.join(dir, 'parts.json'), JSON.stringify(folded.parts, null, 2), 'utf8');
    if (checklistChanged) {
      const { writeModel } = await import('./_models.js');
      writeModel({ ...readModel(id), checklist });
    }

    let photo = null;
    try {
      const ri = Number(checklist.find((c) => c.item === items[0])?.ref || 0);
      const ra = focus.args;
      const refsFile = ra[ra.indexOf('--refs') + 1];
      photo = JSON.parse(fs.readFileSync(refsFile, 'utf8'))[ri]?.image || null;
    } catch { /* no photo */ }

    const fits = items.map((item) => {
      const f = ans.fits?.[item];
      if (!f) return { item, error: 'not fitted (no box or no parts)' };
      const c_ = checklist.find((c) => c.item === item);
      const strict = !c_ || folded.parts.some((p) => (c_.parts || []).some((x) => p.id === x || p.id.startsWith(String(x).toLowerCase())) && STRUCTURE_KINDS.has(p.kind));
      const ok = _fitOk(f, strict);
      return { item, sx: f.sx, sy: f.sy, dx: f.dx, dy: f.dy, ...(f.hiddenBy ? { hiddenBy: f.hiddenBy } : {}), ...(f.issues3d?.length ? { issues3d: f.issues3d } : {}), ...(f.edgeOn ? { edgeOn: true } : {}), ok, ...(ok ? {} : { fix: fitWords(f) }) };
    });
    let sheet = null;
    if (photo) {
      const rows = items.filter((it) => ans.renders?.[it]).map((it) => {
        const f = fits.find((x) => x.item === it);
        return { title: `${it}: ${f?.ok ? 'fits' : (f?.fix || f?.error || '')}`, render: ans.renders[it].path, crop: ans.renders[it].crop };
      });
      try {
        sheet = await focusSheet(rows, photo, path.join(focusDir(dir), `sheet-${Date.now()}.png`));
      } catch { /* numbers only */ }
    }
    const changedParts = folded.parts.filter((p) => touched.has(p.id))
      .map((p) => ({ id: p.id, ...(p.at !== undefined ? { at: p.at } : {}), ...(p.scale ? { scale: p.scale } : {}), ...(p.rot !== undefined ? { rot: p.rot } : {}) }));
    const pending = program.filter((p) => touched.has(p.id) && p.kind === 'asset' && !p.args?.file).map((p) => p.id);
    return {
      success: true,
      secs: Math.round((Date.now() - t0) / 100) / 10,
      fits,
      partsNow: changedParts,
      ...(ans.sanity?.length ? { sanity: ans.sanity } : {}),
      ...(pending.length ? { assetsPending: pending, assetsPendingNote: 'Not built: pin an asset id ONLY if it is extremely like the photo, else kit pieces.' } : {}),
      note: 'Focus view: ONLY these items, through the photo camera — [photo | model | both]; '
        + 'the model must make sense in 3D with the photo\'s logic and structure, not copy an off perspective. Tweak again. The parts are saved; the model file '
        + 'and its card update on the next build_model3d (`partsPatch: []`), which also reviews the whole model and can finish it.',
      ...(sheet ? { _reviewImages: [sheet] } : {}),
    };
  },
};
