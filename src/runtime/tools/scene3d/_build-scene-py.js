/**
 * Blender-side previz builder, embedded as a string so the bundled engine
 * binary ships it without loose files. Written to ~/.koi/blender/scripts/
 * at run time (content-hashed) and executed with
 * `blender -b --factory-startup -P <file> -- …`.
 *
 * NOTE: plain Python inside String.raw — never use backticks or ${ in it.
 */
export const BUILD_SCENE_PY = String.raw`
"""
Braxil 3D previz — Blender side.

Builds a previz scene from a Braxil scene3d JSON and renders one camera
(shot) over the FULL scene duration to a video proxy, plus optional
structure passes (depth / mask) used later to drive video-to-video
generation.

Run (headless):
  blender -b --factory-startup -P build_scene.py -- \
      --scene /path/scene.json --shot <shotId> --out /path/out.mp4 \
      [--pass beauty|depth|mask] [--style clay|sketch|lit] \
      [--width 960 --height 540] [--still <ms> --out frame.png]

Coordinate system (metres): x → right, y → into the set (towards the back
wall), z → up. Floor at z = 0. Scene time is in milliseconds; a shot is a
camera + a window [startMs, startMs + durationMs] on the scene clock. The
proxy covers the whole scene so the timeline can trim / slip a shot without
re-rendering: outside its window the camera simply holds.
"""

import base64
import threading
import bpy
import bmesh
import json
import math
import random
import sys
import argparse
import struct
import zlib
from mathutils import Vector, Euler, Matrix, Quaternion

# ─────────────────────────────────────────────────────────────── args ──

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ap = argparse.ArgumentParser()
ap.add_argument("--scene", required=True)
ap.add_argument("--shot", default=None)
ap.add_argument("--out", default=None)
ap.add_argument("--jobs", default=None,
                help="JSON file: [{shot, out, fromMs?, toMs?}] — build the world ONCE, render every camera")
ap.add_argument("--pass", dest="render_pass", default="beauty")
ap.add_argument("--style", default=None)
ap.add_argument("--width", type=int, default=0)
ap.add_argument("--height", type=int, default=0)
ap.add_argument("--still", type=int, default=-1, help="render a single PNG at this scene ms")
ap.add_argument("--from-ms", type=int, default=-1, help="render only from this scene ms")
ap.add_argument("--to-ms", type=int, default=-1, help="render only up to this scene ms")
ap.add_argument("--samples", type=int, default=0, help="EEVEE render samples (lit style); 0 = default")
ap.add_argument("--max-quality", action="store_true", help="encode for a generation reference: visually lossless, slowest preset")
ap.add_argument("--flat-surfaces", action="store_true",
                help="a video-generation reference: every surface but the characters one matte grey (no textures, patches or markings to copy)")
ap.add_argument("--grade", default=None, help="tuning only: view_transform:look:exposure")
ap.add_argument("--live", type=int, default=0,
                help="LIVE viewport: keep Blender open and stream its real viewport (EEVEE/Workbench) to 127.0.0.1:<port>")
ap.add_argument("--surface-lib", default=None,
                help="LIVE: native library that puts frames into a shared IOSurface (macOS)")
ap.add_argument("--export-glb", default=None,
                help="export the animated world as .glb (+ <file>.json: cameras per shot, cast) for the live viewer")
args = ap.parse_args(argv)

with open(args.scene, "r", encoding="utf-8") as f:
    S = json.load(f)

FPS = int(S.get("fps") or 24)
STYLE = args.style or S.get("style") or "clay"
PASS = args.render_pass

shots = S.get("shots") or []
# One invocation renders N cameras over the SAME world: the set, the cast
# and their blocking are built once; only the camera changes per job.
if args.jobs:
    with open(args.jobs, "r", encoding="utf-8") as f:
        JOBS = json.load(f)
elif args.export_glb or args.live:
    JOBS = [{"shot": s.get("id")} for s in shots]
else:
    JOBS = [{"shot": args.shot, "out": args.out,
             "fromMs": args.from_ms if args.from_ms >= 0 else None,
             "toMs": args.to_ms if args.to_ms >= 0 else None}]
_by_id = {s.get("id"): s for s in shots}
for j in JOBS:
    if j.get("shot") not in _by_id:
        print(f"[scene3d] shot not found: {j.get('shot')}", file=sys.stderr)
        sys.exit(2)
# "facing: camera" resolves against the first job's camera.
SHOT = _by_id[JOBS[0]["shot"]]


def ms_to_frame(ms):
    return 1 + int(round((ms or 0) * FPS / 1000.0))


def scene_duration_ms():
    d = int(S.get("durationMs") or 0)
    for s in shots:
        d = max(d, int(s.get("startMs") or 0) + int(s.get("durationMs") or 0))
    for a in S.get("actions") or []:
        d = max(d, int(a.get("endMs") or a.get("startMs") or 0))
    return max(d, 1000)


DUR_MS = scene_duration_ms()

# ──────────────────────────────────────────────────────── reset scene ──

def hide_live_windows():
    """macOS clamps --window-geometry back on screen, so the live session's
    window would show up on the user's desktop. Keep it (the viewport draws
    through it) but fully transparent, shadowless and click-through."""
    if sys.platform != "darwin":
        return
    try:
        import ctypes
        import ctypes.util
        objc = ctypes.cdll.LoadLibrary(ctypes.util.find_library("objc"))
        objc.objc_getClass.restype = ctypes.c_void_p
        objc.objc_getClass.argtypes = [ctypes.c_char_p]
        objc.sel_registerName.restype = ctypes.c_void_p
        objc.sel_registerName.argtypes = [ctypes.c_char_p]

        def send(obj, sel, *a, res=ctypes.c_void_p, types=()):
            f = ctypes.CFUNCTYPE(res, ctypes.c_void_p, ctypes.c_void_p, *types)(
                ctypes.cast(objc.objc_msgSend, ctypes.c_void_p).value)
            return f(obj, objc.sel_registerName(sel.encode()), *a)

        app = send(objc.objc_getClass(b"NSApplication"), "sharedApplication")
        wins = send(app, "windows")
        for i in range(send(wins, "count", res=ctypes.c_ulong)):
            w = send(wins, "objectAtIndex:", i, types=(ctypes.c_ulong,))
            send(w, "setAlphaValue:", 0.0, res=None, types=(ctypes.c_double,))
            send(w, "setHasShadow:", False, res=None, types=(ctypes.c_bool,))
            send(w, "setIgnoresMouseEvents:", True, res=None, types=(ctypes.c_bool,))
    except Exception as e:
        print(f"[scene3d] hide window failed: {e}", flush=True)


if args.live:
    hide_live_windows()
    # UI session (the viewport needs a window): clear the startup scene by
    # data API — reloading factory settings mid-startup would tear the UI down.
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
else:
    bpy.ops.wm.read_factory_settings(use_empty=True)
scn = bpy.context.scene
scn.render.fps = FPS
scn.frame_start = 1
scn.frame_end = ms_to_frame(DUR_MS)

# ─────────────────────────────────────────────────────────── helpers ──


def v3(p, default_z=0.0):
    p = list(p or [0, 0])
    if len(p) == 2:
        p.append(default_z)
    return Vector((float(p[0]), float(p[1]), float(p[2])))


def hex_rgba(h, alpha=1.0):
    if isinstance(h, (list, tuple)):
        c = list(h) + [alpha] * (4 - len(h))
        return tuple(float(x) for x in c[:4])
    h = (h or "#b8b8b8").lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    r, g, b = (int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    # sRGB → linear so the colour the author wrote is what they see.
    lin = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (lin(r), lin(g), lin(b), alpha)


_mat_cache = {}


def material(name, color="#b8b8b8", rough=0.65, emission=None, cull=False, image=None):
    key = (name, str(color), rough, str(emission), cull, image)
    if key in _mat_cache:
        return _mat_cache[key]
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes.get("Principled BSDF")
    if STYLE == "sketch" and image is None and emission is None:
        color = "#f4f1ea"
    bsdf.inputs["Base Color"].default_value = hex_rgba(color)
    # Matte, always: a highlight slides over the surface as the camera moves.
    bsdf.inputs["Roughness"].default_value = 1.0
    bsdf.inputs["Specular IOR Level"].default_value = 0.0
    if image:
        try:
            img = bpy.data.images.load(image, check_existing=True)
            tex = nt.nodes.new("ShaderNodeTexImage")
            tex.image = img
            nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
            nt.links.new(tex.outputs["Color"], bsdf.inputs["Emission Color"])
            bsdf.inputs["Emission Strength"].default_value = 0.6
        except Exception as e:  # missing plate → keep flat colour
            print(f"[scene3d] backdrop load failed: {e}", file=sys.stderr)
    if emission is not None:
        bsdf.inputs["Emission Color"].default_value = hex_rgba(emission)
        bsdf.inputs["Emission Strength"].default_value = 4.0
    m.use_backface_culling = cull
    m.diffuse_color = hex_rgba(color)
    _mat_cache[key] = m
    return m


def link(obj, coll=None):
    (coll or scn.collection).objects.link(obj)
    return obj


def mesh_obj(name, verts, faces, mat=None, parent=None):
    me = bpy.data.meshes.new(name)
    me.from_pydata([tuple(v) for v in verts], [], faces)
    me.update()
    ob = bpy.data.objects.new(name, me)
    link(ob)
    if mat:
        ob.data.materials.append(mat)
    if parent:
        ob.parent = parent
    return ob


# Shared unit meshes. Every primitive in a scene is an OBJECT instancing one
# of these (scale = its size, material linked per object): no bpy.ops, no
# per-object geometry — building a 10-character set takes well under a
# second instead of ~10 s of operator calls.
_unit_meshes = {}


def _unit_mesh(kind, taper=None):
    key = (kind, None if taper is None else round(float(taper), 3))
    me = _unit_meshes.get(key)
    if me is not None:
        return me
    bm = bmesh.new()
    smooth = True
    if kind in ("box", "wedge"):
        bmesh.ops.create_cube(bm, size=1.0)
        smooth = False
        if kind == "wedge":  # full height at -y sloping to nothing at +y
            for v in bm.verts:
                if v.co.z > 0 and v.co.y > 0:
                    v.co.z = -0.5
    elif kind in ("toyhead", "toyblock"):
        # toyhead: a toy figure's head, a cylinder with rounded rims (unit
        # size). toyblock: a block a touch wider at the top than at the
        # bottom with rounded edges (a toy figure's trunk / legs).
        if kind == "toyhead":
            bmesh.ops.create_cone(bm, cap_ends=True, segments=24, radius1=0.5, radius2=0.5, depth=1.0)
            rims = [e for e in bm.edges if abs(e.verts[0].co.z - e.verts[1].co.z) < 1e-6
                    and abs(abs(e.verts[0].co.z) - 0.5) < 1e-6 and e.verts[0].co.length > 0.3]
            off = 0.14
        else:
            bmesh.ops.create_cube(bm, size=1.0)
            for v in bm.verts:
                if v.co.z > 0:
                    v.co.x *= 1.14
            rims = list(bm.edges)
            off = 0.09
        try:
            bmesh.ops.bevel(bm, geom=rims, offset=off, segments=3, affect="EDGES", profile=0.5)
        except Exception:
            pass
        smooth = True
    elif kind == "toyfoot":  # unit size: square heel at -y, round toe at +y,
        # flat underneath, a touch narrower on top (a toy figure's foot)
        ring = [(-0.5, -0.5), (0.5, -0.5)]
        for i in range(13):  # the toe: a half ellipse over the front half
            a_ = math.pi * i / 12
            ring.append((0.5 * math.cos(a_), 0.5 * math.sin(a_)))
        low = [bm.verts.new((x, y, -0.5)) for x, y in ring]
        high = [bm.verts.new((x * 0.9, y * 0.92 - 0.02, 0.5)) for x, y in ring]
        bm.faces.new(low[::-1])
        bm.faces.new(high)
        n = len(ring)
        for i in range(n):
            j = (i + 1) % n
            bm.faces.new((low[i], low[j], high[j], high[i]))
        smooth = False
    elif kind == "facet":  # low-poly faceted ball (block-figure head), radius 1
        bmesh.ops.create_uvsphere(bm, u_segments=10, v_segments=7, radius=1.0)
        smooth = False
    elif kind in ("sphere", "dome", "ball", "egg"):
        r = 1.0 if kind in ("ball", "egg") else 0.5
        bmesh.ops.create_uvsphere(bm, u_segments=20, v_segments=12, radius=r)
        if kind == "dome":
            for v in bm.verts:
                v.co.z = max(0.0, v.co.z) * 2 - 0.5
        elif kind == "egg":  # narrower, slightly forward chin (unit size)
            for v in bm.verts:
                x, y, z = v.co
                t = max(0.0, -z)
                tp = 1.0 - 0.28 * t
                v.co = Vector((x * tp, y * tp + 0.22 * t, z))
    elif kind == "capsule":  # pill, unit size; taper = length / diameter
        aspect = max(1.0, float(taper) if taper is not None else 2.0)
        bmesh.ops.create_uvsphere(bm, u_segments=20, v_segments=12, radius=0.5)
        half = (aspect - 1.0) / 2.0
        for v in bm.verts:  # pull the hemispheres apart, then back to unit height
            z = v.co.z + (half if v.co.z > 1e-6 else -half if v.co.z < -1e-6 else 0.0)
            v.co.z = z / aspect
    elif kind == "toyarm":  # a toy figure's arm, unit size: a rounded tube,
        # full at the shoulder, slimmer towards the wrist (taper = length / width)
        aspect = max(1.0, float(taper) if taper is not None else 6.0)
        bmesh.ops.create_uvsphere(bm, u_segments=20, v_segments=16, radius=0.5)
        half = (aspect - 1.0) / 2.0
        for v in bm.verts:
            z = (v.co.z + (half if v.co.z > 1e-6 else -half if v.co.z < -1e-6 else 0.0)) / aspect
            f = 0.74 + 0.26 * (z + 0.5)
            v.co = Vector((v.co.x * f, v.co.y * f, z))
    elif kind == "cone":
        bmesh.ops.create_cone(bm, cap_ends=True, segments=16, radius1=0.5, radius2=0.0, depth=1.0)
    else:  # cylinder (optionally tapered)
        r2 = 0.5 * (float(taper) if taper is not None else 1.0)
        bmesh.ops.create_cone(bm, cap_ends=True, segments=20, radius1=0.5, radius2=r2, depth=1.0)
    for f in bm.faces:
        f.smooth = smooth
    me = bpy.data.meshes.new(f"unit_{kind}_{key[1]}")
    bm.to_mesh(me)
    bm.free()
    me.materials.append(None)
    _unit_meshes[key] = me
    return me


def instance(kind, name, loc, scale, mat=None, parent=None, rot=(0, 0, 0), taper=None):
    ob = bpy.data.objects.new(name, _unit_mesh(kind, taper))
    link(ob)
    ob.scale = scale
    ob.rotation_euler = rot
    if mat:
        ob.material_slots[0].link = "OBJECT"
        ob.material_slots[0].material = mat
    if parent:
        ob.parent = parent
        ob.location = Vector(loc) - _origin.get(parent.name, Vector((0, 0, 0)))
    else:
        ob.location = loc
    return ob


def prim(kind, name, loc, size, mat=None, parent=None, rot=(0, 0, 0), taper=None):
    """box / cylinder / sphere / cone / wedge / dome primitive; "size" = full
    extents. wedge: full height at -y sloping to nothing at +y (windscreens,
    ramps, roofs). dome: upper half-sphere. taper: cylinder whose top radius
    is taper × the bottom one."""
    if kind not in ("box", "wedge", "sphere", "dome", "cone", "cylinder"):
        kind = "box"
    return instance(kind, name, loc, tuple(size), mat, parent, rot, taper if kind == "cylinder" else None)


# Root-space origin of every pivot empty. Rigs are authored in "root
# space" (the root at 0,0,0, no rotation), so a child's local offset is
# simply its root-space point minus its parent pivot's root-space point.
_origin = {}


def empty(name, loc=(0, 0, 0), parent=None):
    e = bpy.data.objects.new(name, None)
    link(e)
    if parent:
        e.parent = parent
        base = _origin.get(parent.name, Vector((0, 0, 0)))
        _origin[name] = Vector(loc)
        e.location = Vector(loc) - base
    else:
        _origin[name] = Vector((0, 0, 0))
        e.location = loc
    return e


def fcurves_of(obj):
    """The F-curves animating obj: Action.fcurves on 4.x, the action slot's
    channel bag on Blender 5 (layered actions, where an action can hold the
    curves of several IDs, one slot each)."""
    ad = getattr(obj, "animation_data", None)
    if not ad or not ad.action:
        return []
    act = ad.action
    layers = getattr(act, "layers", None)
    if not layers:
        return list(getattr(act, "fcurves", []) or [])
    slot = getattr(ad, "action_slot", None)
    out = []
    for layer in layers:
        for strip in layer.strips:
            if slot is not None:
                try:
                    bag = strip.channelbag(slot)
                except Exception:
                    bag = None
                if bag is not None:
                    out.extend(bag.fcurves)
            else:
                for bag in strip.channelbags:
                    out.extend(bag.fcurves)
    return out


def set_key_interp(obj, interp="BEZIER"):
    for fc in fcurves_of(obj):
        for kp in fc.keyframe_points:
            kp.interpolation = interp


# ──────────────────────────────────────────────────── modeled assets ──
# Objects and sets modeled with build_model3d (<project>/models3d/<id>/model.glb):
# authored in metres, front at +y, objects centred and standing on z = 0.

import os

def _models_dir():
    """The project's models3d/: a sibling of the scenes3d/ folder the scene
    (or its snapshot) was loaded from. Models belong to the project."""
    p = os.path.dirname(os.path.abspath(args.scene))
    while p and os.path.basename(p) != "scenes3d" and os.path.dirname(p) != p:
        p = os.path.dirname(p)
    if os.path.basename(p) == "scenes3d":
        return os.path.join(os.path.dirname(p), "models3d")
    return os.environ.get("KOI_MODELS_DIR") or os.path.join(os.path.expanduser("~"), ".koi", "models3d")


MODELS_DIR = _models_dir()


def model_glb(ref):
    ref = str(ref or "")
    if not ref:
        return None
    if os.path.isabs(ref):
        return ref if os.path.exists(ref) else None
    p = os.path.join(MODELS_DIR, ref, "model.glb")
    return p if os.path.exists(p) else None


def _model_template(objs):
    """What an imported model is made of, kept in this Blender for the next
    world it builds (a live reload): the meshes stay (fake user, "koi_cache")
    and the objects are recorded. None when it cannot be remade that way."""
    for o in objs:
        if o.type not in ("MESH", "EMPTY", "LIGHT") or o.constraints or len(getattr(o, "modifiers", [])) \
                or (o.animation_data is not None and o.animation_data.action is not None) \
                or (o.type == "MESH" and o.data.shape_keys is not None):
            return None
    idx = {o.name: i for i, o in enumerate(objs)}
    recs = []
    for o in objs:
        d = None
        if o.type == "MESH":
            o.data.use_fake_user = True
            o.data["koi_cache"] = 1
            d = o.data.name
        elif o.type == "LIGHT":
            # Its own copy: the world's lights get retuned (energy) after.
            t_ = o.data.copy()
            t_.use_fake_user = True
            t_["koi_cache"] = 1
            d = t_.name
        recs.append({
            "name": o.name, "type": o.type, "data": d,
            "parent": idx.get(o.parent.name) if o.parent is not None else None,
            "mb": [list(r_) for r_ in o.matrix_basis], "mpi": [list(r_) for r_ in o.matrix_parent_inverse],
            "rm": o.rotation_mode,
            "ed": (o.empty_display_type, o.empty_display_size) if o.type == "EMPTY" else None,
            "props": {k_: o[k_] for k_ in o.keys() if isinstance(o[k_], (int, float, str))},
        })
    return recs


def _from_model_cache(recs):
    """The model again from its template: new objects on the SAME meshes
    (no glTF import, a fraction of the time). None when its data is gone."""
    if not recs:
        return None
    datas = []
    for r_ in recs:
        d = None
        if r_["type"] == "MESH":
            d = bpy.data.meshes.get(r_["data"])
            if d is None or not d.get("koi_cache"):
                return None
        elif r_["type"] == "LIGHT":
            t_ = bpy.data.lights.get(r_["data"])
            if t_ is None or not t_.get("koi_cache"):
                return None
            d = t_.copy()
            d.use_fake_user = False
            del d["koi_cache"]
        datas.append(d)
    objs = []
    for r_, d in zip(recs, datas):
        o = bpy.data.objects.new(r_["name"], d)
        bpy.context.collection.objects.link(o)
        if r_["ed"]:
            o.empty_display_type, o.empty_display_size = r_["ed"]
        for k_, v_ in r_["props"].items():
            o[k_] = v_
        objs.append(o)
    for r_, o in zip(recs, objs):
        if r_["parent"] is not None:
            o.parent = objs[r_["parent"]]
            o.matrix_parent_inverse = Matrix(r_["mpi"])
        o.rotation_mode = r_["rm"]
        o.matrix_basis = Matrix(r_["mb"])
    return objs


def import_model(ref, name, parent=None, cull=False):
    """Import a model under a holder empty; returns (holder, min, max) in
    the holder's frame, or None (the caller falls back to its own shape)."""
    path = model_glb(ref)
    if not path:
        print(f"[scene3d] model not found: {ref}", file=sys.stderr)
        return None
    # A live Blender keeps every model it imported: the next world it builds
    # (a reload after an edit) takes it from there, unless the file changed.
    try:
        st_ = os.stat(path)
        ckey = f"{path}|{st_.st_mtime_ns}|{st_.st_size}|{int(bool(cull))}"
    except OSError:
        ckey = None
    mcache = bpy.app.driver_namespace.setdefault("koi_model_cache", {}) if args.live else {}
    new = _from_model_cache(mcache.get(ckey)) if ckey else None
    if new is None:
        before = set(bpy.data.objects)
        try:
            bpy.ops.import_scene.gltf(filepath=path)
        except Exception as e:
            print(f"[scene3d] model import failed ({ref}): {e}", file=sys.stderr)
            return None
        # A model's own LIGHTS stay: they are the photo's light (its candles,
        # its lamps, its window daylight), modeled with it so the previz is
        # lit like the photo. Cameras never come in.
        for o in [o for o in bpy.data.objects if o not in before]:
            if o.type == "CAMERA":
                bpy.data.objects.remove(o, do_unlink=True)
        new = [o for o in bpy.data.objects if o not in before]
        if ckey and args.live:
            mcache[ckey] = _model_template(new)
    holder = empty(name, (0, 0, 0), parent)
    for o in new:
        if o.parent is None or o.parent not in new:
            o.parent = holder
        for sl in getattr(o, "material_slots", []):
            m_ = sl.material
            if m_ is not None:
                m_["model_mat"] = True  # a modeled material keeps its own shine
                if cull:
                    # A set seen from inside one of its buildings (the free
                    # stage camera orbiting over the rooftops) sees through
                    # the walls around it instead of their grey insides.
                    m_.use_backface_culling = True
            if m_ and m_.node_tree:  # Workbench shows diffuse_color
                b_ = m_.node_tree.nodes.get("Principled BSDF")
                if b_:
                    m_.diffuse_color = tuple(b_.inputs["Base Color"].default_value)
                    # A photo crop (poster, picture): its average colour.
                    for l_ in b_.inputs["Base Color"].links:
                        im_ = getattr(l_.from_node, "image", None)
                        if im_ is not None and im_.size[0] > 0:
                            try:
                                import numpy as np
                                a_ = np.array(im_.pixels[:], dtype=np.float32).reshape(-1, 4)[::97, :3].mean(axis=0)
                                m_.diffuse_color = (float(a_[0]), float(a_[1]), float(a_[2]), 1.0)
                            except Exception:
                                pass
    bpy.context.view_layer.update()
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    inv = holder.matrix_world.inverted()
    for o in new:
        if o.type != "MESH":
            continue
        # A model's sky dome (photo_sky) is background: no shadow, no clicks,
        # never part of the model's size.
        if o.name.startswith("sky_dome"):
            try:
                o.visible_shadow = False
                o.hide_select = True
            except Exception:
                pass
            continue
        for c in o.bound_box:
            w = inv @ (o.matrix_world @ Vector(c))
            mn = Vector((min(mn.x, w.x), min(mn.y, w.y), min(mn.z, w.z)))
            mx = Vector((max(mx.x, w.x), max(mx.y, w.y), max(mx.z, w.z)))
    if mx.x < mn.x:
        mn, mx = Vector((0, 0, 0)), Vector((0, 0, 0))
    return holder, mn, mx


# ─────────────────────────────────────────────────────────────── set ──

SETD = S.get("set") or {}
# An object card's own 3D view: the object alone in a photo studio (soft
# key / fill / rim lights, an even grey surround), with NO floor, so it can
# be turned and seen from any side, underneath included.
CARD_OBJ = (S.get("cardPreview") or {}).get("kind") == "object"
set_kind = SETD.get("type") or "room"
W, D, H = (list(SETD.get("size") or [8, 8, 3]) + [3])[:3]
floor_col = SETD.get("floorColor") or ("#8a8884" if set_kind != "exterior" else "#7d8a6a")
wall_col = SETD.get("wallColor") or "#d9cdb8"

# A modeled set replaces the procedural shell (floor, walls, ceiling).
SET_MODEL = import_model(SETD.get("model"), "set_model", cull=True) if SETD.get("model") else None

# Floor (large for exteriors so the horizon never shows an edge).
fw, fd = (W, D) if set_kind == "room" else (max(W, 80), max(D, 80))
if not SET_MODEL and not CARD_OBJ:
    mesh_obj("floor", [(-fw / 2, -fd / 2, 0), (fw / 2, -fd / 2, 0), (fw / 2, fd / 2, 0), (-fw / 2, fd / 2, 0)],
             [(0, 1, 2, 3)], material("floor", floor_col, 0.9))

if set_kind == "room" and not SET_MODEL:
    wm = material("wall", wall_col, 0.85, cull=True)
    hw, hd = W / 2, D / 2
    # Normals point INTO the room; back-face culling makes a wall vanish
    # when the camera sits behind it, so reverse angles always work.
    walls = {
        "back":  [(-hw, hd, 0), (-hw, hd, H), (hw, hd, H), (hw, hd, 0)],
        "front": [(hw, -hd, 0), (hw, -hd, H), (-hw, -hd, H), (-hw, -hd, 0)],
        "left":  [(-hw, -hd, 0), (-hw, -hd, H), (-hw, hd, H), (-hw, hd, 0)],
        "right": [(hw, hd, 0), (hw, hd, H), (hw, -hd, H), (hw, -hd, 0)],
    }
    omit = set(SETD.get("openWalls") or [])
    for wname, vs in walls.items():
        if wname in omit:
            continue
        mesh_obj(f"wall_{wname}", vs, [(3, 2, 1, 0)], wm)
    if SETD.get("ceiling", True):  # culled from above, so overhead shots still see in
        mesh_obj("ceiling", [(-hw, -hd, H), (-hw, hd, H), (hw, hd, H), (hw, -hd, H)], [(0, 1, 2, 3)],
                 material("ceiling", "#d8d4cc", 0.9, cull=True))

backdrop = SETD.get("backdropImage")
if backdrop:
    bw, bh = (W, H) if set_kind == "room" else (max(W, 30), max(H, 12))
    by = D / 2 - 0.02
    mesh_obj("backdrop", [(-bw / 2, by, 0), (-bw / 2, by, bh), (bw / 2, by, bh), (bw / 2, by, 0)],
             [(0, 1, 2, 3)], material("backdrop", "#ffffff", 1.0, image=backdrop))
    me = bpy.data.objects["backdrop"].data
    uv = me.uv_layers.new()
    for i, c in enumerate([(0, 0), (0, 1), (1, 1), (1, 0)]):
        uv.data[i].uv = c

# ───────────────────────────────────────────────────────────── props ──


# Real-world default sizes [width x, depth y, height z] in metres. Vehicles
# point their nose at +y. A prop's "size" scales its whole silhouette.
PROP_SIZES = {
    "car": [1.8, 4.5, 1.45], "racecar": [2.0, 5.6, 1.0], "van": [2.0, 5.0, 2.2], "truck": [2.5, 7.5, 3.3], "bus": [2.55, 12.0, 3.1],
    "motorbike": [0.8, 2.1, 1.15], "bicycle": [0.6, 1.75, 1.05], "bench": [1.8, 0.6, 0.85],
    "stool": [0.4, 0.4, 0.75], "wardrobe": [1.2, 0.6, 2.0], "fridge": [0.7, 0.7, 1.85],
    "tv": [1.25, 0.25, 1.2], "monitor": [0.55, 0.2, 0.45], "laptop": [0.34, 0.24, 0.24],
    "bookshelf": [1.0, 0.32, 1.9], "stairs": [1.1, 3.0, 2.7], "streetlight": [0.4, 1.4, 4.8],
    "stall": [2.4, 1.6, 2.4], "umbrella": [2.4, 2.4, 2.3], "fence": [3.0, 0.08, 1.1],
    "wall": [3.0, 0.15, 2.6], "column": [0.4, 0.4, 3.0], "crate": [0.6, 0.6, 0.6],
    "barrel": [0.6, 0.6, 0.9], "bathtub": [1.7, 0.75, 0.6], "toilet": [0.4, 0.7, 0.8],
    "sink": [0.6, 0.5, 0.9], "counter": [2.0, 0.6, 0.92], "desk": [1.4, 0.7, 0.75],
    "shelf": [1.0, 0.35, 1.9], "cabinet": [0.8, 0.45, 0.9], "table": [1.6, 0.9, 0.75],
    "chair": [0.45, 0.45, 0.9], "sofa": [2.0, 0.9, 0.85], "bed": [1.6, 2.0, 0.55],
    "door": [0.9, 0.08, 2.05], "window": [1.4, 0.05, 1.2], "building": [8, 8, 12], "tree": [2.5, 2.5, 5],
}
PRIMS = ("box", "cylinder", "sphere", "cone", "wedge", "dome")


def _rot3(r):
    if isinstance(r, (list, tuple)):
        r = (list(r) + [0, 0, 0])[:3]
        return tuple(math.radians(float(x)) for x in r)
    return (0, 0, math.radians(float(r or 0)))


def _mix_hex(a, b, t):
    ca, cb = a.lstrip("#"), b.lstrip("#")
    va = [int(ca[i:i + 2], 16) for i in (0, 2, 4)]
    vb = [int(cb[i:i + 2], 16) for i in (0, 2, 4)]
    return "#" + "".join(f"{round(x + (y - x) * t):02x}" for x, y in zip(va, vb))


def _lane_fit(keys, vk, dur):
    """A zoom / focus lane inside its shot: keys left past the end (the shot
    was shortened after they were set) fold into one key at the end, holding
    the value the lane had there, so every key sits on the shot and can be
    picked."""
    ks = sorted((dict(x) for x in keys or [] if isinstance(x, dict) and isinstance(x.get(vk), (int, float))),
                key=lambda x: int(x.get("t") or 0))
    inside = [x for x in ks if 0 <= int(x.get("t") or 0) <= dur]
    past = [x for x in ks if int(x.get("t") or 0) > dur]
    for x in ks:
        if int(x.get("t") or 0) < 0:
            x["t"] = 0
            inside.insert(0, x)
    if not past:
        return inside
    after = past[0]
    v = float(after[vk])
    if inside:
        before = inside[-1]
        t0, t1 = int(before.get("t") or 0), int(after.get("t") or 0)
        v = float(before[vk]) + (v - float(before[vk])) * (dur - t0) / max(1, t1 - t0)
    inside = [x for x in inside if int(x.get("t") or 0) != dur]
    return inside + [{**after, "t": dur, vk: round(v, 3)}]


# Props the scene gives no colour: muted mid tones (wood, stone, canvas,
# slate), one per prop and always the same for it. One light default (it was
# #c9c1b4) turned a whole set near-white in full sun — no contrast at all.
PROP_PALETTE = ["#8a6a45", "#9a8f7e", "#a58f74", "#6f7a8a", "#7d7468", "#8a9a7a", "#b39a78", "#6b5a4a"]


def build_prop(p, parent=None):
    kind = (p.get("shape") or p.get("kind") or "box").lower()
    pid = p.get("id") or kind
    col = p.get("color") or PROP_PALETTE[zlib.crc32(str(pid).encode()) % len(PROP_PALETTE)]
    m = material(f"prop_{pid}", col, 0.7)
    root = empty(f"prop_{pid}", (0, 0, 0))
    sz = p.get("size")
    dflt = PROP_SIZES.get(kind, [1, 1, 1])
    sx, sy, sz_ = (list(sz or dflt) + dflt[len(sz or []):])[:3]
    fx, fy, fz = sx / dflt[0], sy / dflt[1], sz_ / dflt[2]
    got = import_model(p.get("model"), f"{pid}_model", root) if p.get("model") else None
    if got:
        # Modeled at its real size; an explicit size scales it uniformly
        # (never distorts it) by its longest given axis.
        holder, mn_, mx_ = got
        ext = mx_ - mn_
        k_ = 1.0
        if sz:
            axes = [(float(v), e) for v, e in zip(list(sz)[:3], (ext.x, ext.y, ext.z)) if e > 1e-6]
            if axes:
                v_, e_ = max(axes, key=lambda a: a[0])
                k_ = v_ / e_
        holder.scale = (k_, k_, k_)
        root.location = v3(p.get("position"))
        root.rotation_euler = _rot3(p.get("rotation"))
        root["h"] = float(ext.z * k_)
        root["kind"] = kind
        return root
    glass = material("glass", "#2b3238", 0.1)
    tyre = material("tyre", "#1d1d1d", 0.9)
    dark = material("darkmetal", "#3a3d42", 0.4)
    light = material("lightglow", "#fff2cc", 0.3, emission="#fff2cc")

    def Lamp(x, y, z, energy, typ="POINT"):
        """A REAL light in the fixture (a glowing surface lights nothing):
        a place's streetlight or lamp is what lights it. "lit": false = off."""
        if p.get("lit") is False:
            return
        ld = bpy.data.lights.new(f"{pid}_bulb", typ)
        ld.energy = energy * float(p.get("intensity") or 1.0)
        ld.color = hex_rgba(p.get("lightColor") or "#ffc98a")[:3]
        ld.shadow_soft_size = 0.15
        if typ == "SPOT":
            ld.spot_size = math.radians(120)
            ld.spot_blend = 0.5
        lo = bpy.data.objects.new(f"{pid}_bulb", ld)
        link(lo)
        lo.parent = root
        lo.location = (x * fx, y * fy, z * fz)  # a spot points down (-Z)

    def P(kind_, name, x, y, z, w, d, h, mat=m, rot=(0, 0, 0), taper=None):
        """Part with its BOTTOM at z, in the prop's unscaled default frame."""
        prim(kind_, f"{pid}_{name}", (x * fx, y * fy, (z + h / 2) * fz), (w * fx, d * fy, h * fz), mat, root, rot, taper)

    def Hcyl(name, x, y, zc, length, r, mat, axis="x"):
        """Horizontal cylinder centred at (x, y, zc): wheels, bars."""
        rot = (0, math.pi / 2, 0) if axis == "x" else (math.pi / 2, 0, 0)
        prim("cylinder", f"{pid}_{name}", (x * fx, y * fy, zc * fz), (r * 2 * fz, r * 2 * fz, length * (fx if axis == "x" else fy)),
             mat, root, rot)

    def wheels(xs, ys, r, wdt):
        for x in xs:
            for y in ys:
                Hcyl("wheel", x, y, r, wdt, r, tyre)

    def tyres(xs, ys, r, wdt, rim_r=None):
        """Tyre + rim (a lighter disc just proud of the tyre's outer face)."""
        rim = material("rim", "#a9adb3", 0.35)
        for x in xs:
            for y in ys:
                Hcyl("tyre", x, y, r, wdt, r, tyre)
                Hcyl("rim", x, y, r, wdt + 0.02, rim_r or r * 0.62, rim)  # proud of both faces

    def Profile(name, pts, width, top=1.0, mat=m, x=0.0, bevel=0.035):
        """Bodywork from a SIDE PROFILE: the closed outline pts [(y, z)] in
        the prop's default frame, extruded across x to [width], narrowing to
        [top] x the width at its highest point (tumblehome), edges bevelled.
        Reads as a real car body where stacked boxes read as toys."""
        zs = [z for _, z in pts]
        z0, z1 = min(zs), max(zs)
        verts = []
        for side in (-1, 1):
            for (y, z) in pts:
                k = 1.0 + (top - 1.0) * ((z - z0) / max(1e-6, z1 - z0))
                verts.append(((x + side * width * k / 2) * fx, y * fy, z * fz))
        n = len(pts)
        faces = [list(range(n))[::-1], list(range(n, 2 * n))]
        for i in range(n):
            j = (i + 1) % n
            faces.append([i, j, n + j, n + i])
        ob = mesh_obj(f"{pid}_{name}", verts, faces, mat, root)
        try:
            me = ob.data
            import bmesh as _bm
            bm = _bm.new()
            bm.from_mesh(me)
            _bm.ops.recalc_face_normals(bm, faces=bm.faces)
            bm.to_mesh(me)
            bm.free()
            mod = ob.modifiers.new("bevel", "BEVEL")
            mod.width = bevel
            mod.segments = 2
            mod.limit_method = "ANGLE"
            mod.angle_limit = math.radians(40)
            for poly in me.polygons:
                poly.use_smooth = True
            ob.modifiers.new("normals", "WEIGHTED_NORMAL").keep_sharp = True
        except Exception as e_:
            print(f"[scene3d] profile {name}: {e_}", file=sys.stderr)
        return ob

    if kind in PRIMS:
        prim(kind, pid, (0, 0, sz_ / 2), (sx, sy, sz_), m, root, taper=p.get("taper"))
    elif kind == "group":
        # Anything the library lacks: composed from parts in the prop's own
        # frame (metres, z = bottom of the part), so its real dimensions and
        # rough silhouette read right.
        for i, part in enumerate(p.get("parts") or []):
            q = dict(part)
            q.setdefault("id", f"{pid}_p{i}")
            q.setdefault("color", col)
            pk = (q.get("shape") or "box").lower()
            pos = v3(q.get("position"))
            if pk in PRIMS:
                psz = (list(q.get("size") or [0.5, 0.5, 0.5]) + [0.5, 0.5, 0.5])[:3]
                prim(pk, q["id"], (pos.x, pos.y, pos.z + psz[2] / 2), psz,
                     material(f"prop_{q['id']}", q["color"], 0.7), root, _rot3(q.get("rotation")), q.get("taper"))
            else:
                sub = build_prop({**q, "position": [0, 0]})
                sub.parent = root
                sub.location = pos
                sub.rotation_euler = _rot3(q.get("rotation"))
    elif kind == "plane":
        prim("box", pid, (0, 0, 0.005), (sx, sy, 0.01), m, root)
    elif kind == "table":
        P("box", "top", 0, 0, 0.70, 1.6, 0.9, 0.05)
        for ix in (-1, 1):
            for iy in (-1, 1):
                P("box", "leg", ix * 0.74, iy * 0.39, 0, 0.05, 0.05, 0.70)
    elif kind == "chair":
        P("box", "seat", 0, 0, 0.43, 0.45, 0.45, 0.05)
        P("box", "back", 0, 0.2, 0.48, 0.45, 0.05, 0.42)
        for ix in (-1, 1):
            for iy in (-1, 1):
                P("box", "leg", ix * 0.2, iy * 0.2, 0, 0.04, 0.04, 0.43)
    elif kind == "sofa":
        P("box", "base", 0, 0, 0.1, 2.0, 0.9, 0.34)
        P("box", "back", 0, 0.35, 0.1, 2.0, 0.2, 0.75)
        for ix in (-1, 1):
            P("box", "arm", ix * 0.9, 0, 0.1, 0.2, 0.9, 0.55)
    elif kind == "bed":
        P("box", "base", 0, 0, 0, 1.6, 2.0, 0.5)
        P("box", "head", 0, 0.96, 0, 1.6, 0.08, 1.05)
        P("box", "pillow", 0, 0.7, 0.5, 1.3, 0.4, 0.12, material("pillow", "#e8e4dc"))
        P("box", "duvet", 0, -0.25, 0.5, 1.62, 1.4, 0.06, material("duvet", "#cfc6b8"))
    elif kind in ("counter", "cabinet"):
        P("box", "body", 0, 0, 0, dflt[0], dflt[1], dflt[2] - 0.04)
        # The top a shade lighter than the body: a fixed pale worktop on a
        # 28 m market counter in full sun read as one white band.
        P("box", "top", 0, 0, dflt[2] - 0.04, dflt[0] + 0.02, dflt[1] + 0.02, 0.04,
          material(f"worktop_{pid}", p.get("topColor") or _mix_hex(col, "#ffffff", 0.3)))
    elif kind == "desk":
        P("box", "top", 0, 0, 0.71, 1.4, 0.7, 0.04)
        for ix in (-1, 1):
            P("box", "side", ix * 0.68, 0, 0, 0.04, 0.68, 0.71)
    elif kind in ("shelf", "bookshelf"):
        w, d, h = dflt
        for ix in (-1, 1):
            P("box", "side", ix * (w / 2 - 0.01), 0, 0, 0.02, d, h)
        P("box", "back", 0, d / 2 - 0.01, 0, w, 0.02, h)
        for i in range(6):
            P("box", "board", 0, 0, i * (h - 0.02) / 5, w, d, 0.02)
        if kind == "bookshelf":
            book_cols = ["#7a3b2e", "#2e4a7a", "#4a6b3a", "#b08a3c", "#5a4a6b"]
            for i in range(5):
                x = -w / 2 + 0.06
                j = 0
                while x < w / 2 - 0.1:
                    bw = 0.03 + 0.015 * ((i + j) % 3)
                    bh = 0.22 + 0.04 * ((i * 3 + j) % 3)
                    P("box", "book", x + bw / 2, 0, i * (h - 0.02) / 5 + 0.02, bw, d * 0.8, bh,
                      material(f"book{(i + j) % 5}", book_cols[(i + j) % 5]))
                    x += bw + 0.004
                    j += 1
    elif kind == "door":
        P("box", "frame", 0, 0, 0, 1.0, 0.1, 2.12, material("doorframe", "#d8d2c6"))
        P("box", "leaf", 0, -0.02, 0, 0.9, 0.06, 2.05, material(f"door_{pid}", p.get("color") or "#6b5340"))
        P("sphere", "knob", 0.36, -0.07, 1.0, 0.06, 0.06, 0.06, dark)
    elif kind == "window":
        sill = float(p.get("sill") or 0.9)
        P("box", "glass", 0, 0, sill, 1.4, 0.04, 1.2, material(f"win_{pid}", "#dfe8f0", 0.2, emission=p.get("glow") or "#cfdcea"))
        frame = material("winframe", "#e8e4dc")
        for z in (sill - 0.03, sill + 1.2 - 0.03):
            P("box", "rail", 0, 0, z, 1.46, 0.08, 0.06, frame)
        for x in (-0.7, 0, 0.7):
            P("box", "stile", x, 0, sill, 0.06, 0.08, 1.2, frame)
    elif kind == "lamp":
        P("cylinder", "base", 0, 0, 0, 0.3, 0.3, 0.03, dark)
        P("cylinder", "pole", 0, 0, 0, 0.04, 0.04, 1.5, dark)
        P("cylinder", "shade", 0, 0, 1.4, 0.42, 0.42, 0.3, material("shade", "#efe6d0", emission="#ffd9a0"), taper=0.6)
        Lamp(0, 0, 1.5, 80)
    elif kind == "plant":
        P("cylinder", "pot", 0, 0, 0, 0.35, 0.35, 0.4, material("pot", "#8a5a3c"), taper=1.2)
        P("sphere", "leaves", 0, 0, 0.35, 0.7, 0.7, 0.9, material("leaves", "#4f6b3a"))
    elif kind == "tree":
        P("cylinder", "trunk", 0, 0, 0, 0.3, 0.3, 3.0, material("trunk", "#5a4636"), taper=0.7)
        P("sphere", "crown", 0, 0, 2.0, 2.5, 2.5, 3.0, material("crown", "#4a6338"))
    elif kind == "car":
        # Sedan built from its side profile: bonnet, raked windscreen, roof,
        # rear window and boot; glass house narrowing over the body; tyres
        # with rims, lights and mirrors. Nose at +y.
        Profile("body", [(-2.3, 0.32), (2.3, 0.32), (2.34, 0.5), (2.28, 0.72), (2.05, 0.85), (0.98, 0.99),
                         (-1.75, 1.01), (-2.2, 0.97), (-2.31, 0.76), (-2.34, 0.5)], 1.8, top=0.96)
        Profile("glasshouse", [(0.99, 0.97), (0.2, 1.39), (-0.98, 1.41), (-1.8, 0.99)], 1.62, top=0.8, mat=glass, bevel=0.03)
        Profile("roof", [(0.25, 1.36), (0.2, 1.42), (-0.98, 1.44), (-1.05, 1.38)], 1.32, top=0.98, bevel=0.02)
        for ix in (-1, 1):
            P("box", "pillar_b", ix * 0.72, -0.38, 1.0, 0.05, 0.12, 0.38)
            P("box", "headlight", ix * 0.6, 2.26, 0.62, 0.42, 0.06, 0.12, light)
            P("box", "taillight", ix * 0.62, -2.3, 0.76, 0.38, 0.05, 0.11, material("taillight", "#b0201a", 0.3, emission="#7a1410"))
            P("box", "mirror", ix * 0.97, 0.82, 0.92, 0.16, 0.1, 0.09)
        P("box", "grille", 0, 2.32, 0.48, 0.7, 0.04, 0.14, dark)
        tyres((-0.79, 0.79), (-1.42, 1.4), 0.34, 0.24)
    elif kind == "racecar":
        # Open-wheel single-seater (Formula 1) from its side profiles: the
        # needle nose rising to the cockpit, the airbox above the driver, the
        # engine cover falling to the rear; sidepods; wings with endplates;
        # halo; exposed wheels on their suspension arms. Nose at +y.
        carbon = material("carbon", "#1e2125", 0.35)
        Profile("chassis", [(2.78, 0.12), (2.7, 0.22), (1.6, 0.33), (0.75, 0.5), (0.45, 0.63), (0.05, 0.6),
                            (-0.28, 0.99), (-0.8, 0.99), (-1.45, 0.72), (-2.1, 0.5), (-2.32, 0.32), (-2.32, 0.1)],
                0.62, top=0.5, bevel=0.03)
        Profile("sidepods", [(0.62, 0.12), (0.56, 0.5), (0.2, 0.57), (-1.2, 0.46), (-1.75, 0.22), (-1.82, 0.1)],
                1.42, top=0.72, bevel=0.04)
        P("box", "cockpit", 0, 0.22, 0.6, 0.36, 0.52, 0.03, carbon)
        P("box", "intake", 0, -0.3, 0.86, 0.2, 0.04, 0.12, carbon)
        P("box", "floor", 0, -0.4, 0.04, 1.5, 3.8, 0.04, carbon)
        P("box", "front_wing", 0, 2.56, 0.06, 1.95, 0.5, 0.035, carbon)
        P("box", "front_flap", 0, 2.44, 0.1, 1.9, 0.24, 0.035)
        P("box", "rear_wing", 0, -2.55, 0.86, 1.0, 0.36, 0.045)
        P("box", "rear_flap", 0, -2.47, 0.94, 0.98, 0.18, 0.035, carbon)
        P("box", "beam_wing", 0, -2.45, 0.38, 0.9, 0.2, 0.03, carbon)
        P("box", "rw_pylon", 0, -2.38, 0.36, 0.05, 0.16, 0.52, carbon)
        P("wedge", "diffuser", 0, -2.1, 0.04, 1.1, 0.5, 0.2, carbon, rot=(0, 0, math.pi))
        P("box", "halo_front", 0, 0.46, 0.6, 0.05, 0.05, 0.24, carbon)
        P("box", "halo_top", 0, 0.16, 0.82, 0.46, 0.08, 0.045, carbon)
        for ix in (-1, 1):
            P("box", "fw_endplate", ix * 0.97, 2.52, 0.03, 0.03, 0.58, 0.26, carbon)
            P("box", "rw_endplate", ix * 0.5, -2.52, 0.4, 0.03, 0.52, 0.56, carbon)
            P("box", "halo_side", ix * 0.22, 0.14, 0.8, 0.05, 0.6, 0.045, carbon)
            P("box", "mirror", ix * 0.5, 0.6, 0.66, 0.15, 0.07, 0.07, carbon)
            for y_, x_ in ((1.7, 0.82), (-1.78, 0.84)):
                P("box", "arm_hi", ix * (0.2 + x_) / 2, y_, 0.38, x_ - 0.2, 0.05, 0.03, carbon)
                P("box", "arm_lo", ix * (0.2 + x_) / 2, y_, 0.2, x_ - 0.2, 0.05, 0.03, carbon)
        tyres((-0.82, 0.82), (1.7,), 0.33, 0.32, rim_r=0.19)
        tyres((-0.84, 0.84), (-1.78,), 0.36, 0.42, rim_r=0.2)
    elif kind == "van":
        P("box", "body", 0, -0.35, 0.2, 2.0, 4.3, 1.95)
        P("box", "hood", 0, 2.1, 0.2, 2.0, 0.8, 0.85)
        P("wedge", "screen", 0, 1.95, 1.05, 1.9, 0.5, 1.0, glass)
        for ix in (-1, 1):
            P("box", "sidewin", ix * 1.0, 1.45, 1.15, 0.03, 0.6, 0.6, glass)
        wheels((-0.9, 0.9), (-1.7, 1.75), 0.35, 0.24)
    elif kind == "truck":
        P("box", "cab", 0, 2.85, 0.35, 2.4, 1.8, 2.5)
        P("box", "screen", 0, 3.73, 1.6, 2.2, 0.04, 0.9, glass)
        P("box", "cargo", 0, -0.9, 0.9, 2.5, 5.6, 2.4, material(f"cargo_{pid}", "#c9c5bc"))
        P("box", "chassis", 0, 0, 0.35, 2.2, 7.4, 0.55, dark)
        wheels((-1.05, 1.05), (-2.6, -1.5, 2.7), 0.5, 0.35)
    elif kind == "bus":
        P("box", "body", 0, 0, 0.3, 2.55, 12.0, 2.8)
        P("box", "windows", 0, 0.3, 1.35, 2.57, 10.8, 1.05, glass)
        P("box", "screen", 0, 5.99, 1.0, 2.3, 0.04, 1.6, glass)
        wheels((-1.15, 1.15), (-3.8, 4.1), 0.5, 0.3)
    elif kind == "motorbike":
        for y in (-0.72, 0.72):
            Hcyl("wheel", 0, y, 0.31, 0.12, 0.31, tyre)
        P("box", "engine", 0, 0, 0.3, 0.32, 0.6, 0.35, dark)
        P("box", "tank", 0, 0.2, 0.62, 0.3, 0.5, 0.22)
        P("box", "seat", 0, -0.3, 0.72, 0.28, 0.6, 0.1, material("seat", "#222222"))
        P("box", "fork", 0, 0.72, 0.3, 0.06, 0.06, 0.7, dark, rot=(math.radians(-20), 0, 0))
        Hcyl("bar", 0, 0.62, 1.02, 0.72, 0.016, dark)
        P("sphere", "headlight", 0, 0.82, 0.85, 0.16, 0.1, 0.16, light)
    elif kind == "bicycle":
        for y in (-0.53, 0.53):
            Hcyl("wheel", 0, y, 0.34, 0.04, 0.34, tyre)
        P("box", "frame", 0, 0, 0.34, 0.04, 0.95, 0.04, dark, rot=(math.radians(-25), 0, 0))
        P("box", "seatpost", 0, -0.2, 0.34, 0.03, 0.03, 0.55, dark)
        P("box", "saddle", 0, -0.2, 0.88, 0.14, 0.26, 0.05, material("seat", "#222222"))
        P("box", "stem", 0, 0.45, 0.34, 0.03, 0.03, 0.66, dark)
        Hcyl("bar", 0, 0.45, 1.0, 0.56, 0.013, dark)
    elif kind == "bench":
        P("box", "seat", 0, 0, 0.42, 1.8, 0.45, 0.05)
        P("box", "back", 0, 0.24, 0.5, 1.8, 0.05, 0.35, rot=(math.radians(-10), 0, 0))
        for ix in (-0.8, 0.8):
            P("box", "leg", ix, 0, 0, 0.06, 0.5, 0.42, dark)
    elif kind == "stool":
        P("cylinder", "seat", 0, 0, 0.7, 0.38, 0.38, 0.05)
        P("cylinder", "pole", 0, 0, 0.05, 0.05, 0.05, 0.65, dark)
        P("cylinder", "foot", 0, 0, 0, 0.36, 0.36, 0.05, dark)
    elif kind == "wardrobe":
        P("box", "body", 0, 0, 0, 1.2, 0.6, 2.0)
        P("box", "seam", 0, -0.301, 0.05, 0.01, 0.01, 1.9, dark)
        for ix in (-0.04, 0.04):
            P("box", "handle", ix, -0.31, 1.0, 0.02, 0.02, 0.2, dark)
    elif kind == "fridge":
        P("box", "body", 0, 0, 0, 0.7, 0.7, 1.85, material(f"fridge_{pid}", p.get("color") or "#e9e9e6"))
        P("box", "gap", 0, -0.351, 1.18, 0.7, 0.01, 0.015, dark)
        P("box", "handle", 0.28, -0.37, 1.3, 0.03, 0.03, 0.35, dark)
    elif kind == "tv":
        P("box", "screen", 0, 0, 0.72, 1.25, 0.05, 0.72, material("screen", "#15171a", 0.15))
        P("box", "stand", 0, 0, 0, 0.9, 0.4, 0.5, m)
    elif kind == "monitor":
        P("box", "screen", 0, 0, 0.12, 0.55, 0.03, 0.33, material("screen", "#15171a", 0.15))
        P("box", "neck", 0, 0.03, 0, 0.05, 0.04, 0.14, dark)
        P("box", "foot", 0, 0.02, 0, 0.22, 0.18, 0.015, dark)
    elif kind == "laptop":
        P("box", "base", 0, 0, 0, 0.34, 0.24, 0.018, dark)
        P("box", "lid", 0, 0.11, 0.018, 0.34, 0.012, 0.22, material("screen", "#15171a", 0.15),
          rot=(math.radians(-12), 0, 0))
    elif kind == "stairs":
        w, run, h = sx, sy, sz_
        n = max(2, round(h / 0.18))
        for i in range(n):
            prim("box", f"{pid}_step", (0, -run / 2 + run * (i + 0.5) / n, h * (i + 1) / n / 2),
                 (w, run / n, h * (i + 1) / n), m, root)
    elif kind == "streetlight":
        P("cylinder", "pole", 0, 0, 0, 0.14, 0.14, 4.6, dark, taper=0.6)
        P("box", "arm", 0, 0.5, 4.5, 0.06, 1.1, 0.06, dark)
        P("box", "head", 0, 1.0, 4.4, 0.25, 0.4, 0.12, light)
        Lamp(0, 1.0, 4.35, 2500, "SPOT")
    elif kind == "stall":
        P("box", "counter", 0, -0.3, 0, 2.4, 0.9, 0.9)
        for ix in (-1.15, 1.15):
            for iy in (-0.75, 0.75):
                P("cylinder", "pole", ix, iy, 0, 0.05, 0.05, 2.2, dark)
        P("wedge", "awning", 0, 0, 2.2, 2.5, 1.7, 0.25, material(f"awning_{pid}", p.get("awningColor") or "#b5543c"),
          rot=(0, 0, math.pi))
    elif kind == "umbrella":
        P("cylinder", "pole", 0, 0, 0, 0.05, 0.05, 2.2, dark)
        P("cone", "canopy", 0, 0, 1.9, 2.4, 2.4, 0.4, material(f"canopy_{pid}", p.get("color") or "#c8b28a"))
    elif kind == "fence":
        n = max(2, round(sx / 1.0) + 1)
        for i in range(n):
            prim("box", f"{pid}_post", (-sx / 2 + sx * i / (n - 1), 0, sz_ / 2), (0.08, 0.08, sz_), m, root)
        for z in (0.35, 0.85):
            prim("box", f"{pid}_rail", (0, 0, z * sz_ / 1.1), (sx, 0.04, 0.06), m, root)
    elif kind in ("wall", "column", "crate", "building"):
        prim("box" if kind != "column" else "cylinder", pid, (0, 0, sz_ / 2), (sx, sy, sz_), m, root)
    elif kind == "barrel":
        P("cylinder", "body", 0, 0, 0, 0.6, 0.6, 0.9, material(f"barrel_{pid}", p.get("color") or "#6b4a30"))
        for z in (0.12, 0.76):
            P("cylinder", "hoop", 0, 0, z, 0.62, 0.62, 0.03, dark)
    elif kind == "bathtub":
        P("box", "tub", 0, 0, 0, 1.7, 0.75, 0.6, material(f"tub_{pid}", "#eeeeea"))
        P("box", "inside", 0, 0, 0.5, 1.5, 0.58, 0.11, material("tubshade", "#bfc3c6"))
    elif kind == "toilet":
        P("cylinder", "bowl", 0, -0.08, 0, 0.36, 0.5, 0.42, material("porcelain", "#f0f0ec"), taper=1.15)
        P("box", "tank", 0, 0.27, 0.35, 0.4, 0.16, 0.42, material("porcelain", "#f0f0ec"))
    elif kind == "sink":
        P("box", "cabinet", 0, 0, 0, 0.6, 0.5, 0.82)
        P("box", "basin", 0, 0, 0.82, 0.62, 0.52, 0.08, material("porcelain", "#f0f0ec"))
        P("cylinder", "tap", 0, 0.18, 0.9, 0.03, 0.03, 0.18, dark)
    else:
        prim("box", pid, (0, 0, sz_ / 2), (sx, sy, sz_), m, root)

    root.location = v3(p.get("position"))
    root.rotation_euler = _rot3(p.get("rotation"))
    root["h"] = float(sz_)
    root["kind"] = kind
    return root


for p in SETD.get("props") or S.get("props") or []:
    build_prop(p)

# ─────────────────────────────────────────────────────── characters ──
#
# An artist's WOODEN MANNEQUIN: egg head (chin forward so gaze reads with
# no face), carved chest / pelvis blocks, a ball at every joint, tapered
# limbs, mitten hands. Pivots are empties so poses are plain rotations:
#   root (position + yaw) → hips → neck, shoulder → elbow, hip → knee.
# Rotation conventions (character faces local +y):
#   hip.x  > 0 → leg forward      knee.x  < 0 → shin bends back
#   shoulder.x > 0 → arm forward  elbow.x > 0 → forearm bends forward

CHAR_PALETTE = ["#c0694a", "#4a7cc0", "#6aa05a", "#b58a3c", "#8a5ab0", "#4aa6a0"]
MASK_PALETTE = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff"]
WOOD = "#d9bf96"
CHARS = {}


def yaw_to(src, dst):
    d = Vector((dst[0] - src[0], dst[1] - src[1]))
    if d.length < 1e-4:
        return None
    # yaw 0 = facing +y; positive = counter-clockwise.
    return math.atan2(-d.x, d.y)


def wood_material(name, tint):
    """Light birch, faintly tinted per character so the cast stays
    distinguishable. Workbench shows the flat colour; EEVEE ("lit") gets a
    procedural grain."""
    col = _mix_hex(WOOD, tint, 0.22) if tint else WOOD
    m = material(name, col, 0.55)
    if STYLE == "lit":
        nt = m.node_tree
        bsdf = nt.nodes.get("Principled BSDF")
        tc = nt.nodes.new("ShaderNodeTexCoord")
        wave = nt.nodes.new("ShaderNodeTexWave")
        wave.wave_type = "BANDS"
        wave.inputs["Scale"].default_value = 3.0
        wave.inputs["Distortion"].default_value = 6.0
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].color = hex_rgba(_mix_hex(col, "#8a6a3e", 0.45))
        ramp.color_ramp.elements[1].color = hex_rgba(col)
        nt.links.new(tc.outputs["Object"], wave.inputs["Vector"])
        nt.links.new(wave.outputs["Fac"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])
    return m


def ball(name, loc, r, mat, parent):
    """Joint ball of radius r (shared unit sphere, radius 1)."""
    return instance("ball", name, loc, (r, r, r), mat, parent)


def limb(name, x, y, z_top, z_bot, r_top, r_bot, mat, parent):
    """Tapered round segment between two heights (upper arm, shin…)."""
    return instance("cylinder", name, (x, y, (z_top + z_bot) / 2),
                    (r_bot * 2, r_bot * 2, z_top - z_bot), mat, parent, taper=round(r_top / r_bot, 2))


def block(name, z_bot, z_top, w_bot, d_bot, w_top, d_top, mat, parent, bevel=0.012):
    """Carved frustum (chest wider on top, pelvis wider below), bevelled."""
    vs = [(-w_bot / 2, -d_bot / 2, z_bot), (w_bot / 2, -d_bot / 2, z_bot),
          (w_bot / 2, d_bot / 2, z_bot), (-w_bot / 2, d_bot / 2, z_bot),
          (-w_top / 2, -d_top / 2, z_top), (w_top / 2, -d_top / 2, z_top),
          (w_top / 2, d_top / 2, z_top), (-w_top / 2, d_top / 2, z_top)]
    faces = [(3, 2, 1, 0), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
    me = bpy.data.meshes.new(name)
    me.from_pydata(vs, [], faces)
    me.update()
    ob = bpy.data.objects.new(name, me)
    link(ob)
    ob.data.materials.append(mat)
    mod = ob.modifiers.new("bevel", "BEVEL")
    mod.width = bevel
    mod.segments = 3
    for poly in me.polygons:
        poly.use_smooth = True
    if parent:
        ob.parent = parent
        ob.location = -_origin.get(parent.name, Vector((0, 0, 0)))
    return ob


def egg_head(name, center, k, mat, parent):
    """Egg: narrower, slightly forward chin — the facing reads at a glance."""
    return instance("egg", name, center, (0.095 * k, 0.11 * k, 0.135 * k), mat, parent)


def build_character(c, idx):
    cid = c.get("id") or f"char{idx}"
    h = float(c.get("height") or 1.75)
    k = h / 1.75
    tint = c.get("color") or CHAR_PALETTE[idx % len(CHAR_PALETTE)]
    wood = wood_material(f"wood_{cid}", tint)
    joint = wood_material(f"joint_{cid}", _mix_hex(tint, "#000000", 0.25))
    K = lambda *v: tuple(x * k for x in v)

    root = empty(f"char_{cid}", v3(c.get("position")))
    hips = empty(f"{cid}_hips", K(0, 0, 0.95), root)
    # Torso
    block(f"{cid}_pelvis", 0.84 * k, 1.03 * k, 0.33 * k, 0.19 * k, 0.26 * k, 0.16 * k, wood, hips)
    ball(f"{cid}_waist", K(0, 0, 1.075), 0.085 * k, joint, hips).scale = K(0.106, 0.081, 0.064)
    block(f"{cid}_chest", 1.11 * k, 1.42 * k, 0.25 * k, 0.16 * k, 0.37 * k, 0.21 * k, wood, hips)
    neck = empty(f"{cid}_neck", K(0, 0, 1.45), hips)
    ball(f"{cid}_neckball", K(0, 0, 1.475), 0.048 * k, joint, neck)
    egg_head(f"{cid}_head", K(0, 0.005, 1.635), k, wood, neck)
    parts = {"root": root, "hips": hips, "neck": neck}
    for side, sx in (("L", -1), ("R", 1)):
        x = sx * 0.225 * k
        sh = empty(f"{cid}_shoulder{side}", (x, 0, 1.39 * k), hips)
        ball(f"{cid}_shoulderball{side}", (x, 0, 1.39 * k), 0.062 * k, joint, sh)
        limb(f"{cid}_upperarm{side}", x, 0, 1.35 * k, 1.09 * k, 0.046 * k, 0.038 * k, wood, sh)
        el = empty(f"{cid}_elbow{side}", (x, 0, 1.065 * k), sh)
        ball(f"{cid}_elbowball{side}", (x, 0, 1.065 * k), 0.036 * k, joint, el)
        limb(f"{cid}_forearm{side}", x, 0, 1.04 * k, 0.81 * k, 0.036 * k, 0.028 * k, wood, el)
        ball(f"{cid}_wrist{side}", (x, 0, 0.795 * k), 0.025 * k, joint, el)
        hand = ball(f"{cid}_hand{side}", (x, 0.008 * k, 0.715 * k), 1.0, wood, el)
        hand.scale = K(0.032, 0.05, 0.075)
        hp = empty(f"{cid}_hip{side}", (sx * 0.085 * k, 0, 0.875 * k), hips)
        ball(f"{cid}_hipball{side}", (sx * 0.085 * k, 0, 0.875 * k), 0.06 * k, joint, hp)
        limb(f"{cid}_thigh{side}", sx * 0.085 * k, 0, 0.84 * k, 0.5 * k, 0.066 * k, 0.05 * k, wood, hp)
        kn = empty(f"{cid}_knee{side}", (sx * 0.085 * k, 0, 0.475 * k), hp)
        ball(f"{cid}_kneeball{side}", (sx * 0.085 * k, 0, 0.475 * k), 0.046 * k, joint, kn)
        limb(f"{cid}_shin{side}", sx * 0.085 * k, 0, 0.45 * k, 0.1 * k, 0.047 * k, 0.034 * k, wood, kn)
        ball(f"{cid}_ankle{side}", (sx * 0.085 * k, 0, 0.083 * k), 0.03 * k, joint, kn)
        foot = ball(f"{cid}_foot{side}", (sx * 0.085 * k, 0.045 * k, 0.036 * k), 1.0, wood, kn)
        foot.scale = K(0.045, 0.11, 0.036)
        parts.update({f"shoulder{side}": sh, f"elbow{side}": el, f"hip{side}": hp, f"knee{side}": kn})
        # Relaxed stance: a touch of bend, never ramrod straight.
        el.rotation_euler.x = math.radians(8)
    parts.update(height=h, k=k, idx=idx, id=cid, mask=MASK_PALETTE[idx % len(MASK_PALETTE)])
    CHARS[cid] = parts
    return parts


LEG_X = 0.075  # each leg's centre off the body's midline (m, for 1.75 m)


# A character's toy-figure LOOK (scene character "look", usually copied from
# its character card): who it really is, built from toy pieces. Every field is
# optional; see _schema-doc.js for the list. Defaults: a man in a long-sleeved
# top in the character's colour, darker trousers and boots.
LOOK_BUILDS = {  # default height, head scale, trunk width, arm offset
    "man": (1.75, 1.2, 0.34, 0.225), "woman": (1.66, 1.2, 0.31, 0.21),
    "boy": (1.3, 1.4, 0.34, 0.225), "girl": (1.28, 1.4, 0.32, 0.215),
    "child": (1.3, 1.4, 0.34, 0.225), "baby": (0.8, 1.6, 0.36, 0.23),
}
SLEEVES = {"tshirt": "short", "dress": "short", "tank": "none", "vest": "long"}
# A toy figure's arm (user rule, 19/12/2026): ONE rigid piece bent at the
# elbow, hand in front of the hips, that swings only forwards / backwards at
# the shoulder (never out to the sides). Lengths for a 1.75 m figure.
ARM_BEND = 40.0  # degrees the forearm points forward of the upper arm
TOY_UPPER = 0.31  # shoulder to elbow
TOY_FORE = 0.275  # elbow to wrist


def _look_part(v):
    """A look entry: a dict, or a bare kind string."""
    if isinstance(v, dict):
        return v
    if isinstance(v, str) and v:
        return {"kind": v}
    return {}


def _toy_arm_mesh(name, pts, radii, side_v, weights, segs=16):
    """ONE piece of a toy figure's arm: a round tube along PTS (its own
    points, shoulder first) with RADII, the bend in its own plane (SIDE_V =
    the direction across that plane), domed at the shoulder and closed at
    the wrist. Each vertex carries cloth_u (round the arm) and cloth_v
    (along it, metres from the shoulder, negative downwards) for what is
    printed on it. WEIGHTS (one per point) say how much each ring follows
    the elbow: returned per vertex, for the hook that bends it."""
    bm = bmesh.new()
    vw = []
    lu = bm.verts.layers.float.new("cloth_u")
    lv = bm.verts.layers.float.new("cloth_v")
    rings, s_acc = [], 0.0
    for i, (p_, r_) in enumerate(zip(pts, radii)):
        if i:
            s_acc += (p_ - pts[i - 1]).length
        t_ = (pts[min(i + 1, len(pts) - 1)] - pts[max(i - 1, 0)]).normalized()
        n2 = t_.cross(side_v).normalized()
        ring = []
        for j in range(segs):
            a_ = 2 * math.pi * j / segs
            v_ = bm.verts.new(p_ + (side_v * math.cos(a_) + n2 * math.sin(a_)) * r_)
            v_[lu] = a_ * r_
            v_[lv] = -s_acc
            ring.append(v_)
            vw.append(weights[i])
        rings.append(ring)
    for a_, b_ in zip(rings, rings[1:]):
        for j in range(segs):
            bm.faces.new((a_[j], a_[(j + 1) % segs], b_[(j + 1) % segs], b_[j]))
    # The shoulder: a dome over the top ring; the wrist: closed flat.
    top_t = (pts[0] - pts[1]).normalized()
    prev = rings[0]
    for q in (0.45, 0.8):
        n2 = (-top_t).cross(side_v).normalized()
        r_ = radii[0] * math.cos(q * math.pi / 2)
        c_ = pts[0] + top_t * radii[0] * 0.5 * math.sin(q * math.pi / 2)  # a low dome
        ring = []
        for j in range(segs):
            a_ = 2 * math.pi * j / segs
            v_ = bm.verts.new(c_ + (side_v * math.cos(a_) + n2 * math.sin(a_)) * r_)
            v_[lu] = a_ * r_
            v_[lv] = radii[0] * q
            ring.append(v_)
            vw.append(0.0)
        for j in range(segs):
            bm.faces.new((ring[j], ring[(j + 1) % segs], prev[(j + 1) % segs], prev[j]))
        prev = ring
    bm.faces.new(prev[::-1])
    bm.faces.new(rings[-1])
    bm.normal_update()
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    for f_ in me.polygons:
        f_.use_smooth = True
    return me, vw


def _toy_hand_mesh(name, center, down_v, side_v, Ro, Ri, thick, wrist, rp, segs=28, gap=62.0):
    """A toy figure's hand, the flat C of a construction-toy figure: a thick
    flat ring round CENTER, open at its far end (along DOWN_V), lying in the
    plane of DOWN_V and SIDE_V (its hole runs across the forearm, so what it
    holds passes through it), on a round peg (radius RP) from WRIST."""
    bm = bmesh.new()
    axis = down_v.cross(side_v).normalized()
    g = math.radians(gap) / 2
    cols = []
    for i in range(segs + 1):
        ph = g + (2 * math.pi - 2 * g) * i / segs  # 0 = the open end
        dir_ = down_v * math.cos(ph) + side_v * math.sin(ph)
        cols.append([bm.verts.new(center + dir_ * r_ + axis * z_)
                     for r_, z_ in ((Ri, -thick / 2), (Ro, -thick / 2), (Ro, thick / 2), (Ri, thick / 2))])
    for a_, b_ in zip(cols, cols[1:]):
        for j in range(4):
            f_ = bm.faces.new((a_[j], a_[(j + 1) % 4], b_[(j + 1) % 4], b_[j]))
            f_.smooth = j in (1, 3)  # the round outer and inner walls
    bm.faces.new(cols[0][::-1])
    bm.faces.new(cols[-1])
    # The peg: wrist to the back of the C.
    base = center - down_v * (Ro - 0.2 * (Ro - Ri))
    n2 = down_v.cross(side_v).normalized()
    peg = []
    for c_ in (wrist, base):
        peg.append([bm.verts.new(c_ + (side_v * math.cos(2 * math.pi * j / 12) + n2 * math.sin(2 * math.pi * j / 12)) * rp)
                    for j in range(12)])
    for j in range(12):
        f_ = bm.faces.new((peg[0][j], peg[0][(j + 1) % 12], peg[1][(j + 1) % 12], peg[1][j]))
        f_.smooth = True
    bm.faces.new(peg[0][::-1])
    bm.faces.new(peg[1])
    bm.normal_update()
    me = bpy.data.meshes.new(name)
    bm.to_mesh(me)
    bm.free()
    return me


def _hex_srgb(h):
    """A hex colour as written (sRGB 0..1): what a picture stores."""
    h = str(h or "#b8b8b8").lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    try:
        return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    except ValueError:
        return (0.72, 0.72, 0.72)


class _ClothPrint:
    """The details of a figure's clothes PRINTED on its trunk, never modelled
    (user rule, 22/12/2026: "si hay botones, o una chaqueta, o una camisa a
    cuadros... que sean dibujos, nunca en 3D"): lapels, buttons, collar,
    pockets, a belt, a tie are shapes drawn, in the figure's units (x across,
    z up; the trunk spans x ±0.6·torso_w, z 0.8..1.46), into two pictures
    laid on the trunk: FRONT (only on its front face) and AROUND (bands right
    round it: a belt, a waistband)."""

    def __init__(self, torso_w, W=512, H=768, ss=2):
        import numpy as np
        self.np, self.W, self.H, self.ss = np, W, H, ss
        self.x0, self.x1, self.z0, self.z1 = -0.6 * torso_w, 0.6 * torso_w, 0.8, 1.46
        xs = (np.arange(W * ss) + 0.5) / (W * ss) * (self.x1 - self.x0) + self.x0
        zs = (np.arange(H * ss) + 0.5) / (H * ss) * (self.z1 - self.z0) + self.z0
        self.X, self.Z = np.meshgrid(xs, zs)  # row 0 = the bottom (a picture's first row)
        self.pics = {"front": np.zeros((H * ss, W * ss, 4), np.float32),
                     "around": np.zeros((H * ss, W * ss, 4), np.float32)}
        self.used = set()
        self.ops = []  # (depth, order, which, shape): the outermost painted last

    def _paint(self, which, mask, col):
        c_ = _hex_srgb(col)
        pic = self.pics[which]
        pic[mask] = (c_[0], c_[1], c_[2], 1.0)
        self.used.add(which)

    def _rect_mask(self, x, z, w, h, tilt):
        np = self.np
        dx, dz = self.X - x, self.Z - z
        if tilt:
            c_, s_ = math.cos(tilt), math.sin(tilt)
            dx, dz = dx * c_ - dz * s_, dx * s_ + dz * c_
        return (np.abs(dx) <= w / 2) & (np.abs(dz) <= h / 2)

    def rect(self, x, z, w, h, col, tilt=0.0, which="front", depth=0.0):
        """A box w × h centred at (x, z), turned by TILT (as rot y). DEPTH:
        how far out it lies (what lies further out covers the rest)."""
        self.ops.append((depth, len(self.ops), which, ("rect", x, z, w, h, tilt), col))

    def circle(self, x, z, r, col, depth=0.0):
        self.ops.append((depth, len(self.ops), "front", ("circle", x, z, r), col))

    def band(self, z, h, col, depth=0.0):
        self.rect(0.0, z, 100.0, h, col, which="around", depth=depth)

    def images(self, name):
        """{front, around}: the pictures drawn (none when nothing was)."""
        for _d, _i, which, sh, col in sorted(self.ops, key=lambda o_: (o_[0], o_[1])):
            if sh[0] == "rect":
                self._paint(which, self._rect_mask(*sh[1:]), col)
            else:
                self._paint(which, (self.X - sh[1]) ** 2 + (self.Z - sh[2]) ** 2 <= sh[3] * sh[3], col)
        np, ss, out = self.np, self.ss, {}
        for which in sorted(self.used):
            a = self.pics[which].reshape(self.H, ss, self.W, ss, 4)
            al = a[..., 3].mean(axis=(1, 3))
            rgb = (a[..., :3] * a[..., 3:4]).sum(axis=(1, 3)) / np.maximum(a[..., 3].sum(axis=(1, 3)), 1e-6)[..., None]
            px = np.concatenate([rgb, al[..., None]], axis=2).astype(np.float32)
            nm = f"cloth_{name}_{which}"
            old = bpy.data.images.get(nm)
            if old is not None:
                bpy.data.images.remove(old)
            img = bpy.data.images.new(nm, self.W, self.H, alpha=True)
            img.pixels.foreach_set(px.ravel())
            img.pack()
            out[which] = img
        return out


def _cloth_pattern(part, trim_hex):
    """The printed pattern of a garment (its "pattern"): None, or {kind,
    color, color2, spacing, width, direction} in metres. A bare "stripes"
    (older looks) = the trim's horizontal stripes."""
    p_ = part.get("pattern") if isinstance(part, dict) else None
    if not p_:
        return None
    if isinstance(p_, str):
        p_ = {"kind": p_}
    if not isinstance(p_, dict):
        return None
    kind = str(p_.get("kind") or "").lower()
    kind = {"striped": "stripes", "stripe": "stripes", "pinstriped": "pinstripe", "check": "checks",
            "checked": "checks", "gingham": "checks", "tartan": "plaid", "polka": "dots", "dotted": "dots"}.get(kind, kind)
    defs = {"pinstripe": (0.03, 0.004, "vertical"), "stripes": (0.12, 0.03, "horizontal"),
            "checks": (0.04, 0.02, None), "plaid": (0.09, 0.03, None), "dots": (0.05, 0.008, None)}
    if kind not in defs:
        return None
    sp_, wd_, dr_ = defs[kind]
    try:
        sp_ = float(p_.get("spacing") or sp_)
        wd_ = float(p_.get("width") or wd_)
    except (TypeError, ValueError):
        pass
    return {"kind": kind, "color": p_.get("color") or trim_hex, "color2": p_.get("color2"),
            "spacing": max(0.004, sp_), "width": max(0.0005, min(wd_, sp_)),
            "direction": str(p_.get("direction") or dr_ or "vertical").lower()}


def cloth_material(name, base_hex, pattern=None, prints=None, below=None, band=None, rough=0.55):
    """A garment's material with what is PRINTED on it: its pattern (stripes,
    checks, dots: in metres on the piece, see cloth_scale), the trunk's
    pictures (_ClothPrint), skin below a short sleeve (BELOW = (local z,
    hex)), a cuff (BAND = (local z0, z1, hex))."""
    m = material(name, base_hex, rough)
    if m.get("cloth") or STYLE == "sketch" or not (pattern or prints or below or band):
        return m
    m["cloth"] = True
    nt = m.node_tree
    N = nt.nodes.new
    L = nt.links.new
    bsdf = nt.nodes.get("Principled BSDF")
    tc = N("ShaderNodeTexCoord")
    loc = N("ShaderNodeSeparateXYZ")  # the piece's own unit coordinates
    L(tc.outputs["Object"], loc.inputs[0])
    # A one-piece arm carries its own coordinates (cloth_u round it, cloth_v
    # along it in metres): cloth_uv 1 on it.
    uvf_ = N("ShaderNodeAttribute")
    uvf_.attribute_type = "OBJECT"
    uvf_.attribute_name = "cloth_uv"
    au_ = N("ShaderNodeAttribute")
    au_.attribute_name = "cloth_u"
    av_ = N("ShaderNodeAttribute")
    av_.attribute_name = "cloth_v"

    def mixc(fac, a, b):
        mx = N("ShaderNodeMix")
        mx.data_type = "RGBA"
        L(fac, mx.inputs[0]) if not isinstance(fac, (int, float)) else None
        if isinstance(fac, (int, float)):
            mx.inputs[0].default_value = fac
        for sock, v in ((mx.inputs[6], a), (mx.inputs[7], b)):
            if isinstance(v, str):
                sock.default_value = hex_rgba(v)
            else:
                L(v, sock)
        return mx.outputs[2]

    def math_(op, a, b=None):
        n_ = N("ShaderNodeMath")
        n_.operation = op
        for i_, v in enumerate((a, b)):
            if v is None:
                continue
            if isinstance(v, (int, float)):
                n_.inputs[i_].default_value = float(v)
            else:
                L(v, n_.inputs[i_])
        return n_.outputs[0]

    col = None
    if pattern:
        at = N("ShaderNodeAttribute")
        at.attribute_type = "OBJECT"
        at.attribute_name = "cloth_scale"
        vm = N("ShaderNodeVectorMath")
        vm.operation = "MULTIPLY"
        L(tc.outputs["Object"], vm.inputs[0])
        L(at.outputs["Vector"], vm.inputs[1])
        met = N("ShaderNodeSeparateXYZ")  # metres on the piece
        L(vm.outputs[0], met.inputs[0])
        # Across the piece: a block's front runs along x and its sides along y;
        # round round a cylinder (cloth_round 1) it is the arc's length.
        flat_ = math_("ADD", met.outputs[0], met.outputs[1])
        arc_ = math_("MULTIPLY", math_("ARCTAN2", met.outputs[0], met.outputs[1]),
                     math_("SQRT", math_("ADD", math_("MULTIPLY", met.outputs[0], met.outputs[0]),
                                         math_("MULTIPLY", met.outputs[1], met.outputs[1]))))
        rnd_ = N("ShaderNodeAttribute")
        rnd_.attribute_type = "OBJECT"
        rnd_.attribute_name = "cloth_round"
        across = math_("ADD", math_("MULTIPLY", flat_, math_("SUBTRACT", 1.0, rnd_.outputs["Fac"])),
                       math_("MULTIPLY", arc_, rnd_.outputs["Fac"]))
        up = met.outputs[2]
        across = math_("ADD", math_("MULTIPLY", across, math_("SUBTRACT", 1.0, uvf_.outputs["Fac"])),
                       math_("MULTIPLY", au_.outputs["Fac"], uvf_.outputs["Fac"]))
        up = math_("ADD", math_("MULTIPLY", up, math_("SUBTRACT", 1.0, uvf_.outputs["Fac"])),
                   math_("MULTIPLY", av_.outputs["Fac"], uvf_.outputs["Fac"]))
        sp_, wd_ = pattern["spacing"], pattern["width"]

        def lines(coord, width):  # 1 on a stripe WIDTH wide every SPACING
            return math_("LESS_THAN", math_("FRACT", math_("DIVIDE", coord, sp_)), width / sp_)
        kind = pattern["kind"]
        if kind in ("pinstripe", "stripes"):
            fac = lines(up if pattern["direction"].startswith("h") else across, wd_)
        elif kind in ("checks", "plaid"):
            fac = math_("MULTIPLY", math_("ADD", lines(across, sp_ / 2 if kind == "checks" else wd_),
                                          lines(up, sp_ / 2 if kind == "checks" else wd_)), 0.5)
        else:  # dots: a round dot on every cell
            du = math_("SUBTRACT", math_("FRACT", math_("DIVIDE", across, sp_)), 0.5)
            dv = math_("SUBTRACT", math_("FRACT", math_("DIVIDE", up, sp_)), 0.5)
            dist = math_("SQRT", math_("ADD", math_("MULTIPLY", du, du), math_("MULTIPLY", dv, dv)))
            fac = math_("LESS_THAN", dist, wd_ / sp_)
        col = mixc(fac, base_hex, pattern["color"])
        if kind == "plaid" and pattern.get("color2"):  # its thin crossing lines
            thin = math_("MAXIMUM", lines(math_("ADD", across, sp_ / 2), wd_ / 4), lines(math_("ADD", up, sp_ / 2), wd_ / 4))
            col = mixc(thin, col, pattern["color2"])
    if col is None:
        col = mixc(0.0, base_hex, base_hex)
    if prints:
        uv = N("ShaderNodeCombineXYZ")
        L(math_("ADD", math_("DIVIDE", loc.outputs[0], 1.2), 0.5), uv.inputs[0])
        L(math_("ADD", loc.outputs[2], 0.5), uv.inputs[1])
        for which in ("around", "front"):
            img = prints.get(which)
            if img is None:
                continue
            tx = N("ShaderNodeTexImage")
            tx.image = img
            tx.extension = "EXTEND"
            L(uv.outputs[0], tx.inputs[0])
            a_ = tx.outputs["Alpha"]
            if which == "front":  # only on the trunk's front face (+y)
                mr = N("ShaderNodeMapRange")
                mr.inputs["From Min"].default_value = 0.3
                mr.inputs["From Max"].default_value = 0.45
                L(loc.outputs[1], mr.inputs["Value"])
                a_ = math_("MULTIPLY", a_, mr.outputs["Result"])
            col = mixc(a_, col, tx.outputs["Color"])
    # Where along the piece: its own z, or on a one-piece arm cloth_v.
    pos_ = math_("ADD", math_("MULTIPLY", loc.outputs[2], math_("SUBTRACT", 1.0, uvf_.outputs["Fac"])),
                 math_("MULTIPLY", av_.outputs["Fac"], uvf_.outputs["Fac"]))
    if below:
        col = mixc(math_("LESS_THAN", pos_, below[0]), col, below[1])
    if band:
        inb = math_("MULTIPLY", math_("GREATER_THAN", pos_, band[0]), math_("LESS_THAN", pos_, band[1]))
        col = mixc(inb, col, band[2])
    L(col, bsdf.inputs["Base Color"])
    return m


def build_block_figure(c, idx):
    """The TOY FIGURE (user rule): each character is built as who it really is
    from toy pieces, like a film shot with toy figures: its build (man,
    woman, child...), skin, hairstyle, facial hair, headwear, clothes, shoes
    and accessories, all from its "look". A big round head with a face
    (eyes, brows, mouth printed flush on it: the emotion), a rigid block
    trunk dressed with its clothes' details (lapels, collar, buttons, belt,
    pockets), arms bent at the elbow that swing only forwards and backwards
    at the shoulder (to hold, take, give, gesture) and two legs in shoes
    planted on the floor."""
    cid = c.get("id") or f"char{idx}"
    L = c.get("look") if isinstance(c.get("look"), dict) else {}
    build = str(L.get("build") or "man").lower()
    if build not in LOOK_BUILDS:
        build = "man"
    h_def, HS, torso_w, arm_x = LOOK_BUILDS[build]
    female = build in ("woman", "girl")
    h = float(c.get("height") or h_def)
    k = h / 1.75
    tint = c.get("color") or CHAR_PALETTE[idx % len(CHAR_PALETTE)]
    M = lambda name, col, r=0.6: material(f"{name}_{cid}", col, r)
    skin_c = L.get("skin") or c.get("skinColor") or "#f6b88c"
    hairL = _look_part(L.get("hair"))
    hair_c = hairL.get("color") or c.get("hairColor") or "#4a3a2e"
    top = _look_part(L.get("top"))
    top_kind = str(top.get("kind") or "shirt").lower()
    top_c = top.get("color") or _mix_hex("#d2d0cc", tint, 0.8)
    inner_c = top.get("inner")
    bottom = _look_part(L.get("bottom"))
    bot_kind = str(bottom.get("kind") or "trousers").lower()
    bot_c = bottom.get("color") or _mix_hex("#3c3c44", tint, 0.25)
    shoes = _look_part(L.get("shoes"))
    shoe_kind = str(shoes.get("kind") or "boots").lower()
    shoe_c = shoes.get("color") or {"sneakers": "#f1f1ee", "bare": skin_c, "sandals": "#8a6a4a"}.get(shoe_kind, "#17171a")
    skin, hair = M("skin", skin_c, 0.55), M("hair", hair_c)
    topm, botm = M("top", top_c, 0.55), M("bottom", bot_c)
    dark = material("figure_dark", "#17171a", 0.7)
    K = lambda *v: tuple(x * k for x in v)
    root = empty(f"char_{cid}", v3(c.get("position")))
    hips = empty(f"{cid}_hips", K(0, 0, 0.95), root)
    P = lambda kind, name, loc, size, mat, **kw: instance(kind, f"{cid}_{name}", K(*loc), K(*size), mat, hips, **kw)
    # The trunk: a block from just above the crotch (0.8 m) to the shoulders
    # (1.46 m), wider at the shoulders, rounded edges; a short neck above it.
    torso_ob = P("toyblock", "torso", (0, 0, 1.13), (torso_w, 0.2, 0.66), topm)
    P("cylinder", "neckm", (0, 0, 1.49), (0.09, 0.09, 0.07), skin)
    # The clothes' details (user rules: never one flat colour, 19/12/2026;
    # PRINTED, never modelled, 22/12/2026): lapels, the shirt in the V,
    # buttons, collar, pockets, a belt are drawn on the trunk (_ClothPrint).
    # trim: the colour of those details.
    trim = top.get("trim") or _mix_hex(top_c, "#141418", 0.55)
    btn_m = top.get("buttons") or _mix_hex(top_c, "#101014", 0.72)
    shade = _mix_hex(top_c, "#000000", 0.18)
    shirt_m = inner_c or "#e8e6e0"
    # Open when it says so; unsaid, a jacket / coat / vest with a top under it.
    opened = bool(top.get("open")) if "open" in top else bool(inner_c and top_kind in ("jacket", "coat", "vest"))
    double = str(top.get("cut") or "").lower() in ("double_breasted", "double")
    prn = _ClothPrint(torso_w)

    def front(name, x, z, w, hgt, mat, d=0.008, tilt=0.0, kind="box"):
        """A detail printed on the trunk's front (D: how thick it was
        moulded: the thicker lies on top)."""
        prn.rect(x, z, w, hgt, mat, tilt, depth=d)

    def button(name, x, z, mat=btn_m, r=0.022):
        prn.circle(x, z, r / 2, mat, depth=0.011)

    def ring(name, z, hgt, mat):
        """A band printed right round the trunk at height z."""
        prn.band(z, hgt, mat)

    if top_kind in ("jacket", "coat", "uniform", "vest"):
        if not opened:
            if top_kind != "uniform":
                front("vneck", 0, 1.39, 0.075, 0.13, shirt_m, d=0.006)
            if not double:
                front("placket", 0, 1.08, 0.006, 0.44, trim, d=0.009)
            rows_ = (1.22, 1.1, 0.98) if top_kind == "coat" else (1.2, 1.06)
            if top_kind == "vest":  # a waistcoat: a row of small buttons down its front
                rows_ = (1.3, 1.2, 1.1, 1.0, 0.9)
            for i, z in enumerate(rows_):
                for bx_ in ((-0.05, 0.05) if double else (0.022,)):
                    button(f"button{i}", bx_, z, r=0.018 if top_kind == "vest" else 0.022)
        for sx in (-1, 1):
            front(f"lapel{sx}", sx * 0.047, 1.37, 0.034, 0.2, trim, d=0.01, tilt=sx * 0.35)
        if top_kind == "uniform":
            for sx in (-1, 1):
                front(f"pocket{sx}", sx * 0.085, 1.27, 0.075, 0.075, shade, d=0.007)
                front(f"flap{sx}", sx * 0.085, 1.31, 0.08, 0.02, trim, d=0.01)
                button(f"pocketbtn{sx}", sx * 0.085, 1.3, r=0.014)
        if top_kind == "coat":
            for sx in (-1, 1):
                front(f"slit{sx}", sx * 0.09, 0.95, 0.07, 0.012, trim, d=0.009)
    elif top_kind == "shirt":
        front("placket", 0, 1.12, 0.03, 0.62, shade, d=0.007)
        for i, z in enumerate((1.36, 1.22, 1.08, 0.94)):
            button(f"button{i}", 0, z, r=0.016)
        for sx in (-1, 1):
            front(f"collar{sx}", sx * 0.04, 1.435, 0.055, 0.04, trim if top.get("trim") else shade, d=0.012, tilt=-sx * 0.5)
    elif top_kind in ("tshirt", "tank"):
        P("cylinder", "neckband", (0, 0, 1.463), (0.12, 0.12, 0.02), trim)
    elif top_kind == "hoodie":
        front("pouch", 0, 0.95, torso_w * 0.62, 0.13, shade, d=0.01)
        for sx in (-1, 1):
            front(f"string{sx}", sx * 0.025, 1.36, 0.008, 0.11, shirt_m, d=0.01)
    top_pat = _cloth_pattern(top, trim)
    bot_pat = _cloth_pattern(bottom, _mix_hex(bot_c, "#141418", 0.55))
    acc_kinds = [str(_look_part(a).get("kind") or "").lower() for a in (L.get("accessories") or [])]
    if top_kind == "dress":
        ring("waistband", 0.87, 0.03, trim)
    elif bot_kind in ("trousers", "shorts", "jeans") and top_kind != "coat" and "belt" not in acc_kinds:
        ring("belt", 0.83, 0.03, "#1d1a17")
        front("buckle", 0, 0.83, 0.04, 0.03, "#c8c6c0", d=0.012)
    if opened and top_kind in ("jacket", "coat", "vest"):
        # An open jacket / coat / vest: the top worn under it shows down the front.
        prn.rect(0, 1.15, 0.11, 0.6, inner_c or "#e8e6e0", depth=0.004)
    topm = cloth_material(f"top_{cid}", top_c, top_pat)
    botm = cloth_material(f"bottom_{cid}", bot_c, bot_pat)
    if top_kind == "coat":
        P("toyblock", "coattail", (0, 0, 0.7), (torso_w + 0.03, 0.22, 0.28), topm)
    if top_kind == "hoodie":
        P("sphere", "hood", (0, -0.1, 1.47), (0.24, 0.12, 0.1), topm)
    if top_kind == "dress" or bot_kind in ("skirt", "dress"):
        P("cylinder", "skirt", (0, 0, 0.66), (0.44, 0.3, 0.36), topm if top_kind == "dress" else botm, taper=0.72)
    if bot_kind == "shorts":
        P("toyblock", "shorts", (0, 0, 0.73), (torso_w - 0.03, 0.18, 0.18), botm)
    leg_m = skin if (bot_kind in ("shorts", "skirt") or top_kind == "dress") else botm
    foot = empty(f"{cid}_foot", K(0, 0, 0), hips)
    # The head: a round-rimmed cylinder (centre 1.62, radius 0.1, top 1.73,
    # face at y 0.1, before the head scale below) with its hair, headwear and
    # face; built in these head units and scaled together.
    headset = [P("toyhead", "head", (0, 0, 1.62), (0.2, 0.2, 0.22), skin)]

    def FD(kind, name, x, z, w, d, hgt, mat, tilt=0.0, out=0.0015, into=None):
        """A mark printed on the round head (radius 0.1): its centre just
        under the surface, turned to follow the curve, so it lies flush."""
        th = math.asin(max(-0.9, min(0.9, x / 0.1)))
        rr = 0.1 - d / 2 + out
        ob = P(kind, name, (rr * math.sin(th), rr * math.cos(th), z), (w, d, hgt), mat, rot=(0, tilt, -th))
        if into is not None:
            into.append(ob)
        return ob
    H = lambda *a, **kw: headset.append(P(*a, **kw))
    hw = _look_part(L.get("headwear"))
    hw_kind = str(hw.get("kind") or "none").lower()
    hw_m = M("headwear", hw.get("color") or "#2f3d6e")
    style = str(hairL.get("style") or ("bob" if female else "short")).lower()
    covered = hw_kind not in ("none", "")
    if style != "bald":
        if style == "buzz":
            if not covered:
                H("dome", "hairtop", (0, -0.005, 1.735), (0.206, 0.206, 0.07), hair)
        else:
            if not covered:
                H("dome", "hairtop", (0, -0.005, 1.75), (0.218, 0.218, 0.1), hair)
            H("sphere", "hairback", (0, -0.045, 1.665), (0.218, 0.13, 0.2), hair)
        if style in ("bob", "long", "pigtails"):
            H("sphere", "hairsides", (0, -0.035, 1.63), (0.26, 0.2, 0.28), hair)
        if style == "long":
            H("toyblock", "hairlong", (0, -0.075, 1.47), (0.22, 0.08, 0.3), hair)
        if style == "ponytail":
            H("capsule", "ponytail", (0, -0.125, 1.56), (0.07, 0.07, 0.22), hair, taper=3.1)
        if style == "pigtails":
            for sx in (-1, 1):
                H("capsule", f"pigtail{sx}", (sx * 0.125, -0.02, 1.53), (0.06, 0.06, 0.17), hair, taper=2.8)
        if style == "bun" and not covered:
            H("sphere", "bun", (0, -0.07, 1.765), (0.09, 0.09, 0.09), hair)
        if style in ("curly", "afro") and not covered:
            big = 1.35 if style == "afro" else 1.0
            for i in range(7):
                a_ = 2 * math.pi * i / 7
                H("sphere", f"curl{i}", (0.075 * big * math.cos(a_), -0.02 + 0.06 * big * math.sin(a_), 1.74 + 0.02 * big),
                  (0.09 * big, 0.09 * big, 0.08 * big), hair)
    if hw_kind in ("cap", "baseball_cap"):
        H("dome", "capdome", (0, 0, 1.745), (0.226, 0.226, 0.11), hw_m)
        H("box", "capvisor", (0, 0.12, 1.705), (0.16, 0.1, 0.012), hw_m)
    elif hw_kind in ("peaked_cap", "police_cap", "officer_cap"):
        H("cylinder", "capband", (0, 0, 1.75), (0.23, 0.23, 0.06), hw_m)
        H("cylinder", "captop", (0, 0, 1.79), (0.27, 0.27, 0.03), M("capcrown", hw.get("top") or hw.get("color") or "#2f3d6e"))
        H("box", "capvisor", (0, 0.12, 1.72), (0.15, 0.08, 0.012), dark)
    elif hw_kind in ("hard_hat", "helmet"):
        H("dome", "helmet", (0, 0, 1.76), (0.24, 0.24, 0.14 if hw_kind == "helmet" else 0.13), hw_m)
        if hw_kind == "hard_hat":
            H("cylinder", "brim", (0, 0.01, 1.7), (0.28, 0.28, 0.012), hw_m)
    elif hw_kind in ("hat", "sun_hat", "fedora"):
        H("cylinder", "hatcrown", (0, 0, 1.78), (0.2, 0.2, 0.1), hw_m)
        H("cylinder", "hatbrim", (0, 0, 1.735), (0.34, 0.34, 0.012), hw_m)
    elif hw_kind in ("beanie", "wool_hat", "beret"):
        H("dome", "beanie", (0, -0.005, 1.745), (0.226, 0.226, 0.13), hw_m)
        H("cylinder", "beanieband", (0, -0.005, 1.7), (0.226, 0.226, 0.03), hw_m)
    # The face shows ONLY its two eyes and two brows (user, 21/12/2026: "solo
    # los ojos y las cejas en las caras, el resto de cosas no"): no
    # moustache, beard, stubble, lashes or blush; the video model reads any
    # other mark on the head as a mouth or a feature to copy. facialHair stays
    # in the look for the video prompt; the figure does not draw it.
    acc = [_look_part(a) for a in (L.get("accessories") or []) if _look_part(a)]
    gloves_c = None
    for a in acc:
        kind = str(a.get("kind") or "").lower()
        acol = a.get("color") or "#2a2a2e"
        am = M(f"acc_{kind}", acol)
        if kind == "scarf":
            P("cylinder", "scarf", (0, 0, 1.5), (0.16, 0.16, 0.05), am)
            prn.rect(0.04, 1.36, 0.05, 0.24, acol, depth=0.03)
        elif kind == "tie":
            prn.rect(0, 1.3, 0.035, 0.25, acol, depth=0.014)
        elif kind in ("glasses", "sunglasses"):
            gm = am if kind == "glasses" else M("acc_sunglasses", a.get("color") or "#111114")
            for sx in (-1, 1):
                if kind == "sunglasses":
                    H("box", f"lens{sx}", (sx * 0.04, 0.112, 1.645), (0.048, 0.008, 0.036), gm)
                else:
                    H("box", f"rimtop{sx}", (sx * 0.04, 0.112, 1.667), (0.05, 0.006, 0.006), gm)
                    H("box", f"rimlow{sx}", (sx * 0.04, 0.112, 1.623), (0.05, 0.006, 0.006), gm)
                    H("box", f"rimout{sx}", (sx * 0.066, 0.109, 1.645), (0.006, 0.006, 0.05), gm)
            H("box", "bridge", (0, 0.113, 1.655), (0.03, 0.006, 0.006), gm)
        elif kind in ("earmuffs", "ear_protectors", "headphones"):
            for sx in (-1, 1):
                H("cylinder", f"muff{sx}", (sx * 0.112, 0, 1.62), (0.08, 0.08, 0.045), am, rot=(0, math.pi / 2, 0))
        elif kind == "belt":
            prn.band(0.83, 0.03, acol)
        elif kind == "backpack":
            P("toyblock", "backpack", (0, -0.16, 1.15), (0.26, 0.12, 0.32), am)
        elif kind == "apron":
            prn.rect(0, 1.13, torso_w - 0.06, 0.66, acol, depth=0.02)
        elif kind == "bag":
            P("toyblock", "bag", (torso_w / 2 + 0.06, 0, 0.86), (0.07, 0.2, 0.16), am)
        elif kind in ("hi_vis", "vest_stripes", "reflective"):
            prn.band(0.98, 0.03, acol)
        elif kind == "sash":  # across the chest, right shoulder to left hip
            prn.rect(0.0, 1.13, 0.065, 0.72, acol, tilt=0.5, depth=0.03)
            prn.rect(-0.17, 0.86, 0.07, 0.04, a.get("color2") or "#d4af37", tilt=0.5, depth=0.031)
        elif kind == "pocket_square":  # on the left breast pocket
            prn.rect(-0.085, 1.34, 0.05, 0.022, acol, depth=0.026)
        elif kind == "chain":  # a fine chain round the neck, in the open collar
            for sx_ in (-1, 1):
                prn.rect(sx_ * 0.018, 1.405, 0.005, 0.07, acol, tilt=-sx_ * 0.5, depth=0.026)
        elif kind == "gloves":
            gloves_c = a.get("color") or "#2a2a2e"
        elif kind == "badge":
            prn.circle(-0.08, 1.3, 0.022, a.get("color") or "#d4b04a", depth=0.025)
    # Everything printed on the trunk, on its material.
    torso_ob.material_slots[0].material = cloth_material(f"torso_{cid}", top_c, top_pat, prints=prn.images(cid))
    neck = empty(f"{cid}_neck", K(0, 0, 1.49), hips)
    # Two legs (trousers, or bare under shorts / a skirt / a dress), each in
    # its shoe planted on the floor (see _ground_feet).
    shoe_h = {"boots": 0.11, "shoes": 0.07, "sneakers": 0.075, "sandals": 0.04, "bare": 0.045}.get(shoe_kind, 0.11)
    shoe_m = M("shoes", shoe_c, 0.5)
    feet, legs, shins = [], [], []
    for side, sx in (("L", -1), ("R", 1)):
        fob = empty(f"{cid}_boot{side}", K(sx * LEG_X, 0, 0), hips)
        instance("toyfoot", f"{cid}_bootm{side}", K(sx * LEG_X, 0.03, shoe_h / 2), K(0.14, 0.25, shoe_h), shoe_m, fob)
        feet.append((fob, sx * LEG_X * k))
        legs.append(instance("toyblock", f"{cid}_leg{side}", K(sx * LEG_X, 0, 0.45), K(0.14, 0.14, 0.6), leg_m, hips))
        # The lower leg, shown only while seated (the knee bends then).
        shins.append(instance("toyblock", f"{cid}_shin{side}", K(sx * LEG_X, 0, 0.2), K(0.001, 0.001, 0.001), leg_m, hips))
    parts = {"root": root, "hips": hips, "neck": neck, "foot": foot, "feet": feet, "legs": legs, "shins": shins,
             "shoe_top": shoe_h}
    # The face: round eyes (which way it looks) and brows: what the figure
    # feels (see FACES / _set_face). Printed ON the head like a toy figure's
    # (user rule, 19/12/2026): flush with it, never sticking out. NO mouth:
    # the figures neither show one nor talk (user rule, 20/12/2026).
    face = {}
    for side, sx in (("L", -1), ("R", 1)):
        face[f"eye{side}"] = FD("sphere", f"eye{side}", sx * 0.038, 1.645, 0.03, 0.006, 0.034, dark)
        face[f"brow{side}"] = FD("box", f"brow{side}", sx * 0.038, 1.684, 0.04, 0.004, 0.009, dark)
    # A toy figure's head is big: the head and all that sits on it grow
    # together round its centre, lifted so it still sits on the neck.
    hc = Vector((0, 0, (1.62 - 0.95) * k))
    lift = Vector((0, 0, (0.11 * (HS - 1) + 0.005) * k))
    for o in headset + list(face.values()):
        o.location = hc + lift + (o.location - hc) * HS
        o.scale = o.scale * HS
    face["_rest"] = {n: (o.location.copy(), o.scale.copy()) for n, o in face.items()}
    parts["face"] = face
    sleeves = str(top.get("sleeves") or SLEEVES.get(top_kind, "long")).lower()
    arm_hex, arm_pat = (inner_c, None) if (top_kind == "vest" and inner_c) else (top_c, top_pat)
    arm_top = cloth_material(f"sleeve_{cid}", arm_hex, arm_pat)
    base_m = arm_top if sleeves == "long" else skin
    # A short sleeve is printed on the upper arm (skin below it); a jacket's
    # shirt cuff on the forearm's wrist end: never pieces of their own.
    hand_m = M("gloves", gloves_c) if gloves_c else skin
    bend = math.radians(ARM_BEND)
    down = Vector((0, math.sin(bend), -math.cos(bend)))  # the forearm, elbow to wrist
    # ONE piece from the shoulder to the wrist, bent at the elbow, no joint
    # showing (user, 22/12/2026: "los brazos de una pieza, sin la bola en el
    # codo"). Its path, from the shoulder pivot (0, 0, 0): straight down,
    # round the bend, straight to the wrist; metres.
    rb_ = 0.07 * k
    up_len = TOY_UPPER * k
    off_ = rb_ * math.tan(bend / 2)
    top_ = Vector((0, 0, -0.02 * k))  # its dome level with the trunk's top, never above it
    elb0 = Vector((0, 0, -up_len))
    wrist0 = elb0 + down * (TOY_FORE * k)
    path_, rad_, wt_ = [], [], []
    r_up, r_el, r_wr = 0.062 * k, 0.056 * k, 0.047 * k
    a0_, a1_ = elb0 + Vector((0, 0, off_)), elb0 + down * off_
    for i in range(6):
        u_ = i / 6
        path_.append(top_.lerp(a0_, u_))
        rad_.append(r_up + (r_el - r_up) * u_)
        wt_.append(0.0)
    cc_ = a0_ + Vector((0, 1, 0)) * rb_  # the bend's centre (forwards of the arm)
    for i in range(7):
        th = bend * i / 6
        path_.append(cc_ + Vector((0, -math.cos(th), -math.sin(th))) * rb_)
        rad_.append(r_el)
        wt_.append(i / 6)
    for i in range(1, 7):
        u_ = i / 6
        path_.append(a1_.lerp(wrist0, u_))
        rad_.append(r_el + (r_wr - r_el) * u_)
        wt_.append(1.0)
    s_wr = sum((path_[i] - path_[i - 1]).length for i in range(1, len(path_)))
    # A short sleeve printed on the arm's top (skin below it); a jacket's
    # shirt cuff printed at the wrist: never pieces of their own.
    if sleeves == "long":
        arm_m = arm_top
        if top_kind in ("jacket", "coat"):
            arm_m = cloth_material(f"armcuff_{cid}", arm_hex, arm_pat, band=(-s_wr + 0.012 * k, -s_wr + 0.045 * k, shirt_m))
    elif sleeves == "short":
        arm_m = cloth_material(f"shortsleeve_{cid}", arm_hex, arm_pat, below=(-0.2 * k, skin_c))
    else:
        arm_m = skin
    # The hand: a C clamp just past the wrist; what it holds sits in its hole.
    GRIP = TOY_FORE + 0.07
    for side, sx in (("L", -1), ("R", 1)):
        x = sx * arm_x * k
        sh = empty(f"{cid}_shoulder{side}", (x, 0, 1.45 * k), hips)
        el = empty(f"{cid}_elbow{side}", (x, 0, (1.45 - TOY_UPPER) * k), sh)
        # A toy figure's arm (user rule, 19/12/2026): one rigid piece bent at
        # the elbow, hung on the shoulder, that swings only forwards and
        # backwards there (x), never out to the sides. The elbow empty never
        # turns: the bend is moulded in.
        elb = Vector((x, 0, (1.45 - TOY_UPPER) * k))
        for nm_ in (f"{cid}_arm{side}", f"{cid}_hand{side}"):
            old_ = bpy.data.meshes.get(nm_)
            if old_ is not None and old_.users == 0:
                bpy.data.meshes.remove(old_)
        arm_me, arm_w = _toy_arm_mesh(f"{cid}_arm{side}", path_, rad_, Vector((1, 0, 0)), wt_)
        arm_ob = bpy.data.objects.new(f"{cid}_arm{side}", arm_me)
        link(arm_ob)
        arm_ob.parent = sh
        arm_ob.location = (0, 0, 0)
        # Still one piece when something bends the elbow (a Blender layer
        # stirring a pot): the forearm's rings follow the elbow by a hook,
        # the bend's rings part way, so the arm bends and never breaks.
        vg_ = arm_ob.vertex_groups.new(name="elbow")
        for vi_, w_ in enumerate(arm_w):
            if w_ > 0:
                vg_.add([vi_], w_, "REPLACE")
        hk_ = arm_ob.modifiers.new("elbow", "HOOK")
        hk_.object = el
        hk_.vertex_group = "elbow"
        hk_.falloff_type = "NONE"
        hk_.matrix_inverse = Matrix.Translation(Vector((0, 0, up_len)))
        arm_ob.data.materials.append(None)
        arm_ob.material_slots[0].link = "OBJECT"
        arm_ob.material_slots[0].material = arm_m
        arm_ob["cloth_uv"] = 1.0
        # Where the hand holds (the hold's grip point, read as the "forearm"'s
        # far end by _hand_world / _hand_at): the centre of the C.
        fa_ = empty(f"{cid}_forearm{side}", tuple(elb), el)
        fa_.rotation_euler = (bend, 0, 0)
        fa_.scale = (1, 1, 2 * (GRIP - 0.0) * k)
        # Where a held thing sits: the hole's centre, its local -y the way the
        # hole runs (what is held passes through it that way).
        gp_ = empty(f"{cid}_grip{side}", tuple(elb + down * (GRIP * k)), el)
        gp_.rotation_euler = (bend, 0, 0)
        hand_ob = bpy.data.objects.new(f"{cid}_hand{side}", _toy_hand_mesh(
            f"{cid}_hand{side}", down * (GRIP * k), down, Vector((1, 0, 0)), 0.06 * k, 0.034 * k, 0.088 * k,  # as thick as the wrist, like the toy's
            wrist0 - elb0 - down * (0.01 * k), 0.034 * k))
        bv_ = hand_ob.modifiers.new("round", "BEVEL")
        bv_.width = 0.007 * k
        bv_.segments = 3
        bv_.limit_method = "ANGLE"
        link(hand_ob)
        # On the grip, so the hand turns at the wrist like a construction-toy
        # hand (the grip's local z is the forearm: a layer rolls it there).
        hand_ob.parent = gp_
        hand_ob.matrix_parent_inverse = (Matrix.Translation(down * (GRIP * k)) @ Euler((bend, 0, 0)).to_matrix().to_4x4()).inverted()
        hand_ob.location = (0, 0, 0)
        hand_ob.data.materials.append(None)
        hand_ob.material_slots[0].link = "OBJECT"
        hand_ob.material_slots[0].material = hand_m
        hp = empty(f"{cid}_hip{side}", (sx * 0.09 * k, 0, 0.95 * k), hips)
        kn = empty(f"{cid}_knee{side}", (sx * 0.09 * k, 0, 0.5 * k), hp)
        parts.update({f"shoulder{side}": sh, f"elbow{side}": el, f"hip{side}": hp, f"knee{side}": kn, f"grip{side}": gp_})
    parts.update(height=h, k=k, idx=idx, id=cid, mask=MASK_PALETTE[idx % len(MASK_PALETTE)], rigid=True,
                 meshes=[o for o in bpy.data.objects if o.type == "MESH" and o.name.startswith(f"{cid}_")])
    for o in parts["meshes"]:  # a printed pattern is in metres on each piece
        o["cloth_scale"] = tuple(o.scale)
        o["cloth_round"] = 1.0 if o.data.name.startswith(("unit_cylinder", "unit_sphere", "unit_dome", "unit_cone")) else 0.0
    CHARS[cid] = parts
    return parts


CHARACTER_STYLE = (S.get("characterStyle") or "block").lower()
for i, c in enumerate(S.get("characters") or []):
    # Always the rigid figure (user rule): head + one rigid column, no limbs;
    # any limb on screen gets copied by the video model. The articulated
    # mannequin stays only for reference.
    build_block_figure(c, i)


def body_point(ch, frac):
    """The point at "frac" of the height along the body AS IT IS POSED (the
    hips carry trunk and head): a seated or lying figure is framed where its
    head really is, not where it would be standing."""
    if ch.get("rigid"):
        local = Vector((0, 0, (frac * 1.75 - 0.95) * ch["k"]))
        return ch["hips"].matrix_world @ local
    return ch["root"].matrix_world.translation + Vector((0, 0, frac * ch["height"]))


def char_head(cid):
    ch = CHARS.get(cid)
    if not ch:
        return None
    return body_point(ch, 1.65 / 1.75)


# ─────────────────────────────────────────────────────────── actions ──

# HOT RE-ANIMATION (live; user, 21/12/2026: "todo en blender en caliente, 0
# reconstrucciones"). Here the world is built and nothing is animated yet:
# what it is right now is kept (every object's keys, transform and parent,
# and the script's own state), so an edit of the actions / timing restores
# it and runs only the animation again in THIS Blender (_hot_anim), instead
# of building the whole world anew.


def _snap_copy(v, depth=5):
    # mathutils values change in place (v += w): a kept one must be its own.
    if isinstance(v, (Vector, Euler, Matrix, Quaternion)):
        return v.copy()
    if depth <= 0:
        return v
    if isinstance(v, tuple):
        return tuple(_snap_copy(x_, depth - 1) for x_ in v)
    if isinstance(v, dict):
        return {k_: _snap_copy(x_, depth - 1) for k_, x_ in v.items()}
    if isinstance(v, list):
        return [_snap_copy(x_, depth - 1) for x_ in v]
    if isinstance(v, set):
        return set(v)
    return v


def _act_copy(id_):
    ad_ = getattr(id_, "animation_data", None)
    if ad_ is None or ad_.action is None:
        return None
    a_ = ad_.action.copy()
    a_.use_fake_user = True
    a_["koi_snap"] = 1
    return a_


def _anim_snapshot():
    # loc / rot / scale as they are (a matrix would fold a turn past 180°
    # back into ±180°, and the turns keyed after it would come out another way).
    objs = [(ob, _act_copy(ob), (ob.location.copy(), ob.rotation_euler.copy(), ob.rotation_quaternion.copy(),
                                 ob.rotation_axis_angle[:], ob.scale.copy()), ob.parent, ob.parent_type, ob.parent_bone,
             ob.matrix_parent_inverse.copy(), ob.rotation_mode, ob.hide_viewport, ob.hide_render)
            for ob in bpy.data.objects]
    others = [(id_, _act_copy(id_)) for coll_ in (bpy.data.shape_keys, bpy.data.materials, bpy.data.lights,
                                                  bpy.data.cameras, bpy.data.worlds) for id_ in coll_]
    py = {k_: _snap_copy(v_) for k_, v_ in globals().items()
          if not k_.startswith("__") and k_ not in ("S", "args") and isinstance(v_, (dict, list, set))}
    return {"objs": objs, "others": others, "py": py, "names": {o_.name for o_ in bpy.data.objects},
            "frame": scn.frame_current}


def _put_action(id_, snap_act):
    ad_ = id_.animation_data
    cur = ad_.action if ad_ is not None else None
    if snap_act is None:
        if ad_ is not None:
            id_.animation_data_clear()
    else:
        new_ = snap_act.copy()
        new_.use_fake_user = False
        if "koi_snap" in new_:
            del new_["koi_snap"]
        if ad_ is None:
            ad_ = id_.animation_data_create()
        ad_.action = new_
        try:
            if getattr(ad_, "action_slot", 1) is None and len(new_.slots):
                ad_.action_slot = new_.slots[0]
        except Exception:
            pass
    if cur is not None and cur.users == 0:
        bpy.data.actions.remove(cur)


def _anim_restore(snap, only=None, chars=None):
    """Back to the world before anything moved: every object, or ONLY those
    (with the data and materials they use); the script's state too, with
    CHARS entries only for CHARS (the others keep what they have)."""
    # The clock where it was (moving it here would evaluate the old keys).
    scn.frame_current = snap["frame"]
    ids_ = None
    if only is not None:
        ids_ = set()
        for o_ in only:
            if getattr(o_, "data", None) is not None:
                ids_.add(o_.data)
                if getattr(o_.data, "shape_keys", None) is not None:
                    ids_.add(o_.data.shape_keys)
            for sl_ in getattr(o_, "material_slots", []):
                if sl_.material is not None:
                    ids_.add(sl_.material)
    for (ob, act, mb, par, ptype, pbone, mpi, rm, hv, hr) in snap["objs"]:
        try:
            ob.name
        except ReferenceError:
            continue
        if only is not None and ob not in only:
            continue
        _put_action(ob, act)
        if ob.parent != par:
            ob.parent = par
        if ob.parent_type != ptype:
            ob.parent_type = ptype
        if ob.parent_bone != pbone:
            ob.parent_bone = pbone
        ob.matrix_parent_inverse = mpi
        ob.rotation_mode = rm
        ob.location, ob.rotation_euler, ob.rotation_quaternion, ob.rotation_axis_angle, ob.scale = mb
        ob.hide_viewport = hv
        ob.hide_render = hr
    for (id_, act) in snap["others"]:
        try:
            id_.name
        except ReferenceError:
            continue
        if ids_ is not None and id_ not in ids_:
            continue
        _put_action(id_, act)
    for k_, v_ in snap["py"].items():
        if k_ == "CHARS" and chars is not None:
            for cid_ in chars:
                if cid_ in v_:
                    CHARS[cid_] = _snap_copy(v_[cid_])
            continue
        globals()[k_] = _snap_copy(v_)


if args.live and not globals().get("_HOT_ANIM"):
    _ANIM_SNAP = _anim_snapshot()
# A hot re-animation of SOME characters: the per-character passes skip the
# others (their keys stand as they are). None = everyone (a build).
if "_HOT_ONLY" not in globals():
    _HOT_ONLY = None


def resolve_point(t, default=None):
    """"[x,y]", "[x,y,z]", a character id, "camera" or a prop id."""
    if t is None:
        return default
    if isinstance(t, (list, tuple)):
        return v3(t)
    if isinstance(t, str):
        if t in CHARS:
            return CHARS[t]["root"].matrix_world.translation.copy()
        if t.startswith("char:") and t[5:] in CHARS:
            return CHARS[t[5:]]["root"].matrix_world.translation.copy()
        ob = bpy.data.objects.get(f"prop_{t}")
        if ob:
            return ob.location.copy()
    return default


def key(obj, path, frame):
    obj.keyframe_insert(data_path=path, frame=frame)


def initial_facing(c):
    f = c.get("facing")
    pos = v3(c.get("position"))
    if isinstance(f, (int, float)):
        return math.radians(float(f))
    tgt = resolve_point(f) if f not in (None, "camera") else None
    if f == "camera":
        cam0 = (SHOT.get("camera") or {}).get("position")
        tgt = v3(cam0) if cam0 else Vector((0, -D / 2, 0))
    if tgt is not None:
        y = yaw_to(pos, tgt)
        if y is not None:
            return y
    return math.pi  # default: face the front of the set (towards -y)


JOINTS = ("hipL", "hipR", "kneeL", "kneeR", "shoulderL", "shoulderR", "elbowL", "elbowR", "neck")


# Held body shapes. hips: trunk rotation in degrees (x > 0 leans back,
# 90 = flat on the back; y rolls onto a side). seat: hips height when the
# body rests on a seat (else it is lowered until it touches the ground).
# Joints in degrees, "L"/"R" or both: hip.x > 0 leg forward, knee.x < 0 shin
# back, shoulder.x > 0 arm forward, shoulder.y > 0 arm out to the side
# (mirrored per side), elbow.x > 0 forearm forward.
POSES = {
    "standing": {"hips": (0, 0, 0), "seat": 0.95, "elbow": (6, 0, 0)},
    "sitting": {"hips": (0, 0, 0), "seat": 0.54, "hip": (90, 0, 0), "knee": (-90, 0, 0),
                "shoulder": (20, 0, 0), "elbow": (60, 0, 0)},
    "riding": {"hips": (-18, 0, 0), "seat": 0.54, "hip": (80, 6, 0), "knee": (-100, 0, 0),
               "shoulder": (62, 0, 0), "elbow": (18, 0, 0)},
    "driving": {"hips": (8, 0, 0), "seat": 0.54, "hip": (85, 0, 0), "knee": (-70, 0, 0),
                "shoulder": (55, 0, 0), "elbow": (35, 0, 0)},
    "lying": {"hips": (90, 0, 0), "elbow": (4, 0, 0)},
    "lying_front": {"hips": (-90, 0, 0), "elbow": (4, 0, 0)},
    "lying_side": {"hips": (90, 90, 0), "hip": (30, 0, 0), "knee": (-45, 0, 0),
                   "shoulder": (40, 0, 0), "elbow": (40, 0, 0)},
    "on_elbow": {"hips": (60, 0, 0), "hip": (30, 0, 0),
                 "L": {"shoulder": (-60, 8, 0), "elbow": (90, 0, 0)},
                 "R": {"shoulder": (0, 0, 0), "elbow": (10, 0, 0)}},
    "sitting_ground": {"hips": (10, 0, 0), "hip": (80, 4, 0), "knee": (-20, 0, 0),
                       "shoulder": (-30, 10, 0), "elbow": (0, 0, 0)},
    "kneeling": {"hips": (0, 0, 0), "elbow": (10, 0, 0),
                 "L": {"hip": (90, 0, 0), "knee": (-90, 0, 0)},
                 "R": {"hip": (0, 0, 0), "knee": (-90, 0, 0)}},
    "kneeling_both": {"hips": (0, 0, 0), "knee": (-90, 0, 0), "elbow": (10, 0, 0)},
    "crouching": {"hips": (-30, 0, 0), "hip": (120, 8, 0), "knee": (-140, 0, 0),
                  "shoulder": (45, 0, 0), "elbow": (40, 0, 0)},
    "all_fours": {"hips": (-90, 0, 0), "hip": (90, 0, 0), "knee": (-90, 0, 0), "shoulder": (90, 0, 0)},
}
POSE_ALIASES = {
    "stand": "standing", "sit": "sitting", "seated": "sitting", "ride": "riding",
    "drive": "driving", "lie": "lying", "lying_back": "lying", "supine": "lying",
    "prone": "lying_front", "lying_face_down": "lying_front", "on_side": "lying_side",
    "propped": "on_elbow", "propped_on_elbow": "on_elbow", "kneel": "kneeling",
    "crouch": "crouching", "squat": "crouching", "squatting": "crouching",
    "sit_ground": "sitting_ground", "sitting_on_ground": "sitting_ground",
}


# A rigid figure has no legs to fold: on the ground poses the whole column
# sinks (hips height, metres for 1.75 m) so the head sits where it really is.
RIGID_SINK = {"kneeling": 0.58, "kneeling_both": 0.53, "crouching": 0.4, "sitting_ground": 0.25}


def _pose_name(p):
    p = str(p or "standing").lower().strip().replace(" ", "_").replace("-", "_")
    p = POSE_ALIASES.get(p, p)
    return p if p in POSES else "standing"


def _local_chain(ob, root):
    m = Matrix.Identity(4)
    while ob is not None and ob != root:
        m = ob.matrix_basis @ m
        ob = ob.parent
    return m


def _lowest_z(ch):
    """Lowest point of the figure in its root frame, from the property values
    (no depsgraph: a pose set mid-bake is not evaluated yet)."""
    root, low = ch["root"], None
    for ob in ch["meshes"]:
        m = _local_chain(ob, root)
        for corner in ob.bound_box:
            z = (m @ Vector(corner)).z
            low = z if low is None or z < low else low
    foot = ch.get("foot")
    if foot is not None:  # a floating body: the feet it doesn't draw touch down
        z = (_local_chain(foot, root) @ Vector((0, 0, 0))).z
        low = z if low is None or z < low else low
    return low or 0.0


# The block figure's face per emotion (the closed list the scene's
# "expression" of a character / an "expression" action take):
#   eye: eye height (and width) scale; brow: (lift m, tilt rad: + = inner ends
#   down, angry; - = inner ends up, sad); mouth: corner lift m (+ smile,
#   - frown); open: mouth open (0..1).
FACES = {
    "neutral":    {"eye": 1.0,  "eyeW": 1.0,  "brow": (0.0, 0.0),     "mouth": 0.0,    "open": 0.0},
    "happy":      {"eye": 0.55, "eyeW": 1.1,  "brow": (0.005, -0.1),  "mouth": 0.009,  "open": 0.0},
    "laughing":   {"eye": 0.4,  "eyeW": 1.1,  "brow": (0.006, -0.1),  "mouth": 0.009,  "open": 0.8},
    "sad":        {"eye": 0.8,  "eyeW": 0.95, "brow": (0.002, -0.4),  "mouth": -0.008, "open": 0.0},
    "crying":     {"eye": 0.45, "eyeW": 1.0,  "brow": (0.004, -0.45), "mouth": -0.009, "open": 0.5},
    "angry":      {"eye": 0.65, "eyeW": 1.0,  "brow": (-0.008, 0.4),  "mouth": -0.005, "open": 0.0},
    "furious":    {"eye": 0.6,  "eyeW": 1.0,  "brow": (-0.01, 0.5),   "mouth": -0.006, "open": 0.7},
    "surprised":  {"eye": 1.35, "eyeW": 1.2,  "brow": (0.016, 0.0),   "mouth": 0.0,    "open": 1.0},
    "scared":     {"eye": 1.3,  "eyeW": 1.15, "brow": (0.012, -0.35), "mouth": -0.004, "open": 0.6},
    "worried":    {"eye": 1.0,  "eyeW": 1.0,  "brow": (0.006, -0.35), "mouth": -0.004, "open": 0.0},
    "determined": {"eye": 0.75, "eyeW": 1.0,  "brow": (-0.005, 0.25), "mouth": 0.0,    "open": 0.0},
    "disgusted":  {"eye": 0.6,  "eyeW": 1.0,  "brow": (-0.006, 0.2),  "mouth": -0.007, "open": 0.2},
    "tired":      {"eye": 0.35, "eyeW": 1.0,  "brow": (-0.003, -0.15), "mouth": -0.002, "open": 0.0},
    "pain":       {"eye": 0.25, "eyeW": 1.1,  "brow": (-0.004, -0.4), "mouth": -0.007, "open": 0.5},
    "shouting":   {"eye": 1.0,  "eyeW": 1.0,  "brow": (-0.006, 0.35), "mouth": 0.0,    "open": 1.0},
}


def _set_face(ch, emotion, talk=None):
    """The face of an emotion. talk (0..1): how far the mouth is open on this
    syllable of a line being said (see "speak")."""
    face = ch.get("face")
    if not face:
        return
    F = FACES.get(str(emotion or "neutral").lower(), FACES["neutral"])
    k = ch["k"]
    rest = face["_rest"]
    for side, sx in (("L", -1), ("R", 1)):
        loc, sc = rest[f"eye{side}"]
        face[f"eye{side}"].scale = (sc.x * F["eyeW"], sc.y, sc.z * F["eye"])
        loc, sc = rest[f"brow{side}"]
        lift, tilt = F["brow"]
        b = face[f"brow{side}"]
        b.location = loc + Vector((0, 0, lift * k))
        b.rotation_euler.y = -sx * tilt  # inner end (towards the nose) down when tilt > 0
        if f"corner{side}" not in face:
            continue  # no mouth (user rule, 20/12/2026)
        loc, sc = rest[f"corner{side}"]
        cnr = face[f"corner{side}"]
        cnr.location = loc + Vector((0, 0, F["mouth"] * 0.6 * k))
        cnr.rotation_euler.y = -sx * math.atan2(F["mouth"], 0.02) * 1.2  # outer end up when smiling
    if "open" not in face:
        return
    op = F["open"]
    if talk is not None:  # a mouth already open (shouting) keeps working round its width
        op = talk if op < 0.3 else op * (0.55 + 0.45 * talk)
    # Closed lips OR an open mouth, never both: the closed line stayed
    # printed across the open mouth (user, 19/12/2026). Shut (or barely
    # parted) shows the lips; open shows only the open mouth.
    shut = op < 0.18
    for n in ("mouth", "cornerL", "cornerR"):
        loc, sc = rest[n]
        face[n].scale = (sc.x, sc.y, sc.z) if shut else (1e-4, 1e-4, 1e-4)
    loc, sc = rest["open"]
    face["open"].scale = (1e-4, 1e-4, 1e-4) if shut else (sc.x * (0.7 + 0.3 * op), sc.y, sc.z * op + 1e-4)


def _key_face(ch, frame):
    for n, o in (ch.get("face") or {}).items():
        if n.startswith("_"):
            continue
        for path in ("location", "rotation_euler", "scale"):
            o.keyframe_insert(path, frame=frame)
        # The mouth switches between closed lips and an open mouth: a cut,
        # never a blend (a blend showed bits of both for a frame or two).
        if n in ("mouth", "cornerL", "cornerR", "open"):
            for fc in fcurves_of(o):
                if fc.data_path == "scale":
                    for kp in fc.keyframe_points:
                        if abs(kp.co[0] - frame) < 0.5:
                            kp.interpolation = "CONSTANT"


def _set_pose(ch, pose, side=None):
    """One held body shape, never a motion (see POSES). side: which arm
    props an "on_elbow" body (default left)."""
    k, hips = ch["k"], ch["hips"]
    name = _pose_name(pose)
    P = POSES[name]
    R = math.radians
    hips.rotation_euler = tuple(R(v) for v in P.get("hips", (0, 0, 0)))
    hips.location.z = P.get("seat", 0.95) * k
    for s in ("L", "R"):
        own = s
        if name == "on_elbow" and str(side or "left").lower().startswith("r"):
            own = "R" if s == "L" else "L"
        per = P.get(own, {})
        mirror = -1 if s == "R" else 1
        for joint, rest in (("hip", (0, 0, 0)), ("knee", (0, 0, 0)), ("shoulder", (0, 0, 0)), ("elbow", (6, 0, 0))):
            v = per.get(joint, P.get(joint, rest))
            if ch.get("rigid") and joint in ("shoulder", "elbow"):
                # A toy figure's arm only swings forwards / backwards at the
                # shoulder; its elbow bend is moulded in.
                v = (v[0], 0, 0) if joint == "shoulder" else (0, 0, 0)
            ch[f"{joint}{s}"].rotation_euler = (R(v[0]), R(v[1]) * mirror, R(v[2]) * mirror)
    if ch.get("rigid"):
        # Rigid legs: no knee, and the two always together (see TOY_LEG).
        both = sum(ch[f"hip{s}"].rotation_euler.x for s in ("L", "R")) / 2
        for s in ("L", "R"):
            ch[f"hip{s}"].rotation_euler = (both, 0, 0)
            ch[f"knee{s}"].rotation_euler = (0, 0, 0)
        ch["legmode"] = "seat" if name in RIGID_SEATED else "floor"
        if name in RIGID_LEG_DIR:  # rising keeps the side they fold to
            ch["legdir"] = RIGID_LEG_DIR[name]
    if ch.get("rigid") and name in RIGID_SINK:
        hips.location.z = RIGID_SINK[name] * k
    if ch.get("rigid") and name in RIGID_SINK:
        pass
    elif "seat" not in P:
        hips.location.z += -_lowest_z(ch)
    ch["pose"] = name


# A toy figure's leg is ONE rigid piece with its shoe (no knee, no ankle,
# never stretched), hinged only at the hip, and BOTH legs always share one
# angle (user rule, 23/12/2026): standing, walking or running they hang
# straight; sitting, crouching or kneeling they fold together.
TOY_LEG = 0.82  # hip pivot (trunk's lower end) to the sole, m for 1.75 m
TOY_THIGH = 0.42  # hip pivot to knee, only used seated (the one bend allowed)
# Which way the legs swing to reach the floor in a low pose: +1 fwd, -1 back.
RIGID_LEG_DIR = {"kneeling": -1, "kneeling_both": -1, "crouching": 1, "sitting_ground": 1}
RIGID_SEATED = ("sitting", "riding", "driving")


def _ground_feet(ch):
    """Place the rigid legs (leg + shoe as one piece) from the hip pivot.
    Upright and not on a seat: one angle for both legs, as small as lets the
    soles reach the floor (straight down when standing). On a seat or with
    the body tipped over: the pose's hip angle, the same on both sides."""
    feet = ch.get("feet")
    if not feet:
        return
    hips, k = ch["hips"], ch["k"]
    rot = hips.rotation_euler.to_quaternion()
    up = (rot @ Vector((0, 0, 1))).z
    L = TOY_LEG * k
    hip_a = (ch["hipL"].rotation_euler.x + ch["hipR"].rotation_euler.x) / 2 if "hipL" in ch else 0.0
    if up > 0.7 and ch.get("legmode") != "seat":
        pz = (hips.location + rot @ Vector((0.0, 0.0, -0.13 * k))).z
        world = math.acos(max(-1.0, min(1.0, pz / L))) * ch.get("legdir", 1)
        a = world - hips.rotation_euler.x
    else:
        a = hip_a
    R = Matrix.Rotation(a, 3, "X")
    d = R @ Vector((0.0, 0.0, -1.0))
    eul = R.to_euler("XYZ")
    sole = (ch.get("shoe_top", 0.11) - 0.02) * k  # the shoe's part of the leg
    ll = L - sole  # the leg down into its shoe
    # A layer may have deleted a piece (a dead reference would make every
    # hot re-animation fail and rebuild the whole scene): those are skipped.
    def _alive(ob):
        try:
            ob.name
            return True
        except ReferenceError:
            return False
    legs = ch.get("legs") or []
    shins = ch.get("shins") or []
    if not all(_alive(x) for x in legs):
        legs = []
    if not all(_alive(x) for x in shins):
        ch["shins"] = shins = []
    seated = ch.get("legmode") == "seat" and up > 0.7 and len(shins) == len(feet) == len(legs)
    if seated:
        # Seated (user rule, 23/12/2026): the ONE case a knee bends, both
        # legs alike. The thigh follows the hip; the lower leg hangs
        # straight down from the knee to the floor (or as far as it goes).
        TH = TOY_THIGH * k
        kz = (hips.location + rot @ (Vector((0.0, 0.0, -0.13 * k)) + d * TH)).z
        L2 = max(sole + 0.05 * k, min(L - TH + 0.1 * k, kz))
        Rs = Matrix.Rotation(-hips.rotation_euler.x, 3, "X")  # straight down in the world
        ds = Rs @ Vector((0.0, 0.0, -1.0))
        es = Rs.to_euler("XYZ")
    for i, (fob, xoff) in enumerate(feet):
        top = Vector((xoff, 0.0, -0.13 * k))  # just inside the trunk's lower end (-0.15)
        if seated:
            knee = top + d * TH
            fob.location = knee + ds * L2
            fob.rotation_euler = es
            legs[i].scale = (0.14 * k, 0.14 * k, TH + 0.035 * k)
            legs[i].location = top + d * (TH / 2)
            legs[i].rotation_euler = eul
            shins[i].scale = (0.14 * k, 0.14 * k, L2 - sole + 0.035 * k)
            shins[i].location = knee + ds * ((L2 - sole) / 2)
            shins[i].rotation_euler = es
            continue
        fob.location = top + d * L
        fob.rotation_euler = eul
        if i < len(legs):
            legs[i].scale = (0.14 * k, 0.14 * k, ll)
            legs[i].location = top + d * (ll / 2)
            legs[i].rotation_euler = eul
        if i < len(shins):
            shins[i].scale = (0.001, 0.001, 0.001)
            shins[i].location = top


def _key_pose(ch, frame):
    key(ch["hips"], "location", frame)
    key(ch["hips"], "rotation_euler", frame)
    _ground_feet(ch)
    for fob, _base in ch.get("feet") or ():
        key(fob, "location", frame)
        key(fob, "rotation_euler", frame)
    for leg in (ch.get("legs") or []) + (ch.get("shins") or []):
        try:
            leg.name
        except ReferenceError:
            continue  # deleted by a layer
        key(leg, "location", frame)
        key(leg, "scale", frame)
        key(leg, "rotation_euler", frame)
    for part in JOINTS:
        key(ch[part], "rotation_euler", frame)


# How long a real body takes to go from one held shape to another (seconds):
# by how far the hips travel. Getting down is quicker than getting up, and
# rising from the floor is the slowest (hands, a knee, then up).
_POSE_LEVEL = {"standing": 0, "riding": 1, "driving": 1, "sitting": 1, "crouching": 1, "kneeling": 1,
               "kneeling_both": 1, "all_fours": 2, "sitting_ground": 2, "on_elbow": 3, "lying": 3,
               "lying_front": 3, "lying_side": 3}


def _pose_seconds(a, b):
    la, lb = _POSE_LEVEL.get(a, 0), _POSE_LEVEL.get(b, 0)
    if a == b:
        return 0.4
    if lb > la:  # going down
        return {1: 0.7, 2: 1.1, 3: 1.5}.get(lb - la, 1.5)
    if lb < la:  # getting up
        return {1: 0.9, 2: 1.4, 3: 1.8}.get(la - lb, 1.8)
    return 0.8  # same height, another shape (sitting -> kneeling...)


def _switch_pose(ch, f0, f1, pose, side=None, instant=False):
    """From the held shape to [pose], as a real body moves: it starts in time
    to be in the new shape AT f1, over as long as that change really takes
    (never one frame: a body does not snap from standing to crouched), eased
    in and out, the feet kept on the floor all the way. A window the action
    gives (f0..f1) is used when it is a believable length. [instant]: only
    where the motion before already brought the body there (a tumble's end)."""
    name = _pose_name(pose)
    if instant:
        _key_pose(ch, max(1, f1 - 1))
        _set_pose(ch, name, side)
        _key_pose(ch, f1)
        return
    hips = ch["hips"]
    natural = _pose_seconds(ch.get("pose") or "standing", name) * FPS
    span = f1 - f0
    span = natural if span < natural * 0.6 else min(span, natural * 2.2)
    span = max(2, int(round(span)))
    fs = max(1, f1 - span)
    # The shape held up to the start, and the one to reach.
    q0 = {j: ch[j].rotation_euler.to_quaternion() for j in JOINTS}
    h0 = hips.rotation_euler.to_quaternion()
    z0 = hips.location.z
    _key_pose(ch, fs)
    _set_pose(ch, name, side)
    q1 = {j: ch[j].rotation_euler.to_quaternion() for j in JOINTS}
    h1 = hips.rotation_euler.to_quaternion()
    z1 = hips.location.z
    seat = "seat" in POSES[name] or ch.get("rigid")
    for fr in range(fs + 1, f1 + 1):
        u = (fr - fs) / (f1 - fs)
        w = u * u * (3 - 2 * u)  # ease in and out
        for j in JOINTS:
            ch[j].rotation_euler = q0[j].slerp(q1[j], w).to_euler("XYZ", ch[j].rotation_euler)
        hips.rotation_euler = h0.slerp(h1, w).to_euler("XYZ", hips.rotation_euler)
        hips.location.z = z0 + (z1 - z0) * w
        if not seat and not ch.get("rigid"):
            # Between the two shapes the body stays on the floor: never sunk
            # into it, never floating above it.
            hips.location.z -= _lowest_z(ch)
        _key_pose(ch, fr)
    ch["pose"] = name


def _prop_track(pid):
    """Where a driven prop is at a frame, before its "drive" legs are baked
    (the same legs, waits and steady speed); zero when nobody is aboard."""
    ob = bpy.data.objects.get(f"prop_{pid}") if pid else None
    legs = sorted([d for d in (S.get("actions") or []) if (d.get("type") or "").lower() == "drive"
                   and d.get("prop") == pid and isinstance(d.get("to"), (list, tuple)) and len(d["to"]) >= 2],
                  key=lambda d: int(d.get("startMs") or 0))
    if ob is None or not legs:
        here = ob.location.copy() if ob is not None else Vector((0, 0, 0))
        return lambda fr: here.copy()
    pts = [(ms_to_frame(legs[0].get("startMs") or 0), ob.location.copy())]
    for d in legs:
        f0 = ms_to_frame(d.get("startMs") or 0)
        f1 = max(f0 + 1, ms_to_frame(d.get("endMs") or (int(d.get("startMs") or 0) + 1000)))
        if f0 > pts[-1][0]:
            pts.append((f0, pts[-1][1].copy()))
        to = d["to"]
        pts.append((f1, Vector((float(to[0]), float(to[1]), float(to[2]) if len(to) > 2 else ob.location.z))))

    def at(fr):
        if fr <= pts[0][0]:
            return pts[0][1].copy()
        for (t0, p0), (t1, p1) in zip(pts, pts[1:]):
            if fr <= t1:
                return p0.lerp(p1, (fr - t0) / max(1, t1 - t0))
        return pts[-1][1].copy()
    return at


# Per-character state machine baked as keyframes, sorted by start time.
for i, c in enumerate(S.get("characters") or []):
    cid = c.get("id") or f"char{i}"
    if _HOT_ONLY is not None and cid not in _HOT_ONLY:
        continue
    ch = CHARS[cid]
    root, hips = ch["root"], ch["hips"]
    root.rotation_euler = (0, 0, initial_facing(c))
    key(root, "location", 1)
    key(root, "rotation_euler", 1)
    _set_pose(ch, c.get("pose"), c.get("poseSide"))
    _key_pose(ch, 1)
    _set_face(ch, c.get("expression"))
    _key_face(ch, 1)

_HELD_SHAPE = ("turn", "face", "pose", "lie", "lie_down", "sit", "sit_down", "stand", "stand_up", "get_up")
acts = sorted(S.get("actions") or [], key=lambda a: int(a.get("startMs") or 0))
for a in acts:
    cid = a.get("character")
    ch = CHARS.get(cid)
    if not ch:
        continue
    root, hips, k = ch["root"], ch["hips"], ch["k"]
    typ = (a.get("type") or "").lower()
    f0 = ms_to_frame(a.get("startMs"))
    f1 = max(f0 + 1, ms_to_frame(a.get("endMs") or (int(a.get("startMs") or 0) + 1500)))
    scn.frame_set(f0)

    # A falling body answers to its fall alone: _physics.js warns about these.
    if typ in _HELD_SHAPE and any((b.get("type") or "").lower() in ("tumble", "impact") and b.get("character") == cid
                                  and ms_to_frame(b.get("startMs")) <= f0
                                  and f1 <= max(ms_to_frame(b.get("startMs")) + 1, ms_to_frame(b.get("endMs") or 0)) for b in acts):
        print(f"[scene3d] ignored {typ} of {cid} at {a.get('startMs')} ms: inside its fall", flush=True)
        continue

    if typ in ("walk", "run", "move"):
        src = root.location.copy()
        dst = resolve_point(a.get("to"), src)
        to = a.get("to")
        dst = Vector((dst.x, dst.y, dst.z if isinstance(to, (list, tuple)) and len(to) > 2 else src.z))
        yaw = yaw_to(src, dst)
        key(root, "location", f0)
        if yaw is not None:
            # Turn in place over the first ~0.3 s, then walk.
            turn_f = min(f1, f0 + max(1, int(0.3 * FPS)))
            key(root, "rotation_euler", f0)
            cur = root.rotation_euler.z
            dz = (yaw - cur + math.pi) % (2 * math.pi) - math.pi
            root.rotation_euler.z = cur + dz
            key(root, "rotation_euler", turn_f)
        root.location = dst
        key(root, "location", f1)
        # Characters are POSITION MARKERS, not actors: they glide — the
        # video model performs the walk. No leg / arm cycle on purpose.
        if a.get("face") is not None:
            tgt = resolve_point(a.get("face"))
            y2 = yaw_to(dst, tgt) if tgt is not None else None
            if y2 is not None:
                key(root, "rotation_euler", f1)
                cur = root.rotation_euler.z
                root.rotation_euler.z = cur + (y2 - cur + math.pi) % (2 * math.pi) - math.pi
                key(root, "rotation_euler", f1 + max(1, int(0.3 * FPS)))

    elif typ == "jump":
        # One rigid body on a true ballistic arc from the duration (gravity
        # sets the height); the video model performs take-off and landing.
        src = root.location.copy()
        dst = resolve_point(a.get("to"), src)
        to = a.get("to")
        dst = Vector((dst.x, dst.y, dst.z if isinstance(to, (list, tuple)) and len(to) > 2 else src.z))
        span = f1 - f0
        fa = f0 + max(1, min(int(0.3 * FPS), span // 5))
        fl = f1 - max(1, min(int(0.4 * FPS), span // 4))
        fl = max(fa + 2, fl)
        f1 = max(fl + 1, f1)
        air = (fl - fa) / FPS
        key(root, "location", f0)
        key(root, "location", fa)
        yaw = yaw_to(src, dst)
        if yaw is not None:
            key(root, "rotation_euler", f0)
            cur = root.rotation_euler.z
            root.rotation_euler.z = cur + (yaw - cur + math.pi) % (2 * math.pi) - math.pi
            key(root, "rotation_euler", fa)
        for fr in range(fa + 1, fl + 1):
            u = (fr - fa) / (fl - fa)
            p = src.lerp(dst, u)
            p.z += 0.5 * 9.81 * air * air * u * (1 - u)
            root.location = p
            key(root, "location", fr)

    elif typ == "tumble":
        # A body thrown along a surface: a constant-friction stop (speed dies
        # linearly, none left at f1), turning head over heels (or log-rolling,
        # roll:"side") in step with the distance, the lowest point on the
        # surface. Aboard a vehicle the stop is relative to it.
        src = root.location.copy()
        dst = resolve_point(a.get("to"), src)
        to = a.get("to")
        dst = Vector((dst.x, dst.y, dst.z if isinstance(to, (list, tuple)) and len(to) > 2 else src.z))
        span = f1 - f0
        track = _prop_track(a.get("aboard"))
        at_f0, at_f1 = track(f0), track(f1)
        rel0, rel1 = src - at_f0, dst - at_f1
        path = rel1 - rel0
        yaw = yaw_to((0, 0), path) if path.to_2d().length > 1e-3 else root.rotation_euler.z
        side = str(a.get("roll") or "forward").lower() == "side"
        back = str(a.get("roll") or "forward").lower() == "backward"
        if back:
            yaw += math.pi
        elif side:
            yaw += math.pi / 2
        end = _pose_name(a.get("pose") or "lying_front")
        turns = a.get("turns")
        turns = max(0.5, float(turns)) if isinstance(turns, (int, float)) else max(1, round(path.to_2d().length / (1.4 if side else 2.8)))
        _key_pose(ch, max(1, f0 - 1))
        key(root, "location", max(1, f0 - 1))
        key(root, "rotation_euler", max(1, f0 - 1))
        # A tumble right after another is the same fall going on: the body keeps
        # its shape. Only a leg that really rolls lines the body up across its
        # path; one that does not roll (still in the air, sliding) keeps its
        # heading, since nothing pushes it round, and leans over its whole length.
        chained = abs((ch.get("tumble_end") or -99) - f0) <= 1
        rolls = round(turns) >= 1
        yaw0 = root.rotation_euler.z
        yaw1 = yaw0 + (yaw - yaw0 + math.pi) % (2 * math.pi) - math.pi if rolls else yaw0
        was = {j: ch[j].rotation_euler.to_quaternion() for j in JOINTS}
        was_hips = hips.rotation_euler.to_quaternion()
        if not chained:
            _set_pose(ch, "lying" if side else "crouching")
        limbs = {j: ch[j].rotation_euler.to_quaternion() for j in JOINTS}
        start = hips.rotation_euler.copy()
        goal = POSES[end].get("hips", (0, 0, 0))
        spin0 = start.y if side else start.x
        if side:
            # A log roll keeps the head where it is: face down is half a turn
            # about the long axis, not the head-swapped trunk of the end pose.
            target = math.pi if goal[0] < 0 else math.radians(goal[1])
            spin1 = spin0 + (target - spin0 + math.pi) % (2 * math.pi) - math.pi + 2 * math.pi * round(turns)
        else:
            # Lands on the end pose's own trunk angle, so the last switch barely shows.
            spin1 = (math.radians(goal[1]) + 2 * math.pi * round(turns)) if back else (math.radians(goal[0]) - 2 * math.pi * round(turns))
            if back:
                spin1 += math.radians(goal[0] - goal[1])
        settle = 0 if chained else (float(span) if not rolls else max(1.0, 0.2 * FPS))
        for fr in range(f0, f1):
            u = (fr - f0) / span
            s = 1 - (1 - u) ** 2
            root.location = track(fr) + rel0.lerp(rel1, s)
            key(root, "location", fr)
            w = min(1.0, (fr - f0) / settle) if settle else 1.0
            root.rotation_euler.z = yaw0 + (yaw1 - yaw0) * (u if chained or side else w)
            key(root, "rotation_euler", fr)
            ang = spin0 + (spin1 - spin0) * s
            trunk = (start.x, ang, start.z) if side else (ang, start.y, start.z)
            if w < 1:
                hips.rotation_euler = was_hips.slerp(Euler(trunk, "XYZ").to_quaternion(), w).to_euler("XYZ", hips.rotation_euler)
                for j in JOINTS:
                    ch[j].rotation_euler = was[j].slerp(limbs[j], w).to_euler("XYZ", ch[j].rotation_euler)
            else:
                hips.rotation_euler = trunk
                for j in JOINTS:
                    ch[j].rotation_euler = limbs[j].to_euler("XYZ", ch[j].rotation_euler)
            hips.location.z = 0
            hips.location.z = -_lowest_z(ch)
            _key_pose(ch, fr)
        root.location = dst
        key(root, "location", f1)
        root.rotation_euler.z = yaw1
        key(root, "rotation_euler", f1)
        if side:
            hips.rotation_euler = (start.x, spin1, start.z)
            _set_trunk = hips.rotation_euler.copy()
            _set_pose(ch, end, a.get("side"))
            hips.rotation_euler = _set_trunk
            hips.location.z = 0
            hips.location.z = -_lowest_z(ch)
            _key_pose(ch, f1)
        else:
            # The roll already brought the body there: the last shape lands as is.
            _switch_pose(ch, f1, f1, end, a.get("side"), instant=True)
        ch["tumble_end"] = f1

    elif typ == "impact":
        # A simulated body (_ragdoll-py.js): plays the stored run on the figure.
        # Slow motion only spreads the same run over more frames.
        sim = a.get("sim") or {}
        raw = base64.b64decode(sim.get("data") or "")
        if not raw:
            continue
        vals = struct.unpack("<%df" % (len(raw) // 4), raw)
        width, count, rate = int(sim["width"]), int(sim["n"]), float(sim["fps"])
        slow = max(1.0, float(a.get("slowMotion") or 1))
        order = sim["parts"]
        links = {"upperarmL": ("trunk", "shoulderL"), "forearmL": ("upperarmL", "elbowL"),
                 "upperarmR": ("trunk", "shoulderR"), "forearmR": ("upperarmR", "elbowR"),
                 "thighL": ("trunk", "hipL"), "shinL": ("thighL", "kneeL"),
                 "thighR": ("trunk", "hipR"), "shinR": ("thighR", "kneeR")}

        def _sim_row(i):
            row = vals[i * width:(i + 1) * width]
            return Vector(row[:3]), {n: Quaternion(row[3 + 4 * j:7 + 4 * j]) for j, n in enumerate(order)}

        track = _prop_track(a.get("aboard"))
        src = root.location.copy()
        rel0 = src - track(f0)
        floor_z = a.get("surfaceZ")
        drop = float(floor_z) - src.z if floor_z is not None else 0.0
        f_end = f0 + max(1, int(math.ceil((count - 1) / rate * slow * FPS)))
        yaw_q = Euler((0, 0, root.rotation_euler.z), "XYZ").to_quaternion()
        was = {j: ch[j].rotation_euler.to_quaternion() for _, j in links.values()}
        was["hips"] = hips.rotation_euler.to_quaternion()
        was_z = hips.location.z
        blend = 0.12 * slow * FPS
        _key_pose(ch, max(1, f0 - 1))
        key(root, "location", max(1, f0 - 1))
        for fr in range(f0, f_end + 1):
            pos = min(count - 1.0, (fr - f0) / FPS / slow * rate)
            i = min(count - 2, int(pos)) if count > 1 else 0
            u = pos - i
            p0, q0 = _sim_row(i)
            p1, q1 = _sim_row(min(count - 1, i + 1))
            p = p0.lerp(p1, u)
            q = {n: q0[n].slerp(q1[n], u) for n in order}
            w = min(1.0, (fr - f0) / blend) if blend > 0 else 1.0
            w = w * w * (3 - 2 * w)
            root.location = track(fr) + rel0 + Vector((p.x, p.y, drop * w))
            key(root, "location", fr)
            hq = was["hips"].slerp(yaw_q.inverted() @ q["trunk"], w)
            hips.rotation_euler = hq.to_euler("XYZ", hips.rotation_euler)
            hips.location = (0, 0, was_z + (p.z - was_z) * w)
            for part, (parent, joint) in links.items():
                jq = was[joint].slerp(q[parent].inverted() @ q[part], w)
                ch[joint].rotation_euler = jq.to_euler("XYZ", ch[joint].rotation_euler)
            _key_pose(ch, fr)
        ch["pose"] = _pose_name((a.get("simReport") or {}).get("rest") or "lying")

    elif typ in ("turn", "face", "look_at", "look"):
        tgt = a.get("target") if a.get("target") is not None else a.get("facing")
        if isinstance(tgt, (int, float)):
            yaw = math.radians(float(tgt))
        else:
            if tgt == "camera":
                cp = (SHOT.get("camera") or {}).get("position")
                tp = v3(cp) if cp else Vector((0, -D / 2, 0))
            else:
                tp = resolve_point(tgt)
            yaw = yaw_to(root.location, tp) if tp is not None else None
        if yaw is None:
            continue
        if typ in ("look_at", "look"):
            # Head only (clamped), body keeps its yaw.
            neck = ch["neck"]
            key(neck, "rotation_euler", f0)
            rel = (yaw - root.rotation_euler.z + math.pi) % (2 * math.pi) - math.pi
            neck.rotation_euler.z = max(-1.2, min(1.2, rel))
            key(neck, "rotation_euler", f1)
        else:
            key(root, "rotation_euler", f0)
            cur = root.rotation_euler.z
            root.rotation_euler.z = cur + (yaw - cur + math.pi) % (2 * math.pi) - math.pi
            key(root, "rotation_euler", f1)

    elif typ in ("sit", "sit_down"):
        _switch_pose(ch, f0, f1, "sitting")

    elif typ in ("stand", "stand_up", "get_up"):
        _switch_pose(ch, f0, f1, "standing")

    elif typ in ("lie", "lie_down"):
        _switch_pose(ch, f0, f1, a.get("pose") or "lying", a.get("side"))

    elif typ == "pose":
        _switch_pose(ch, f0, f1, a.get("pose"), a.get("side"))

    elif typ in ("expression", "emotion"):
        # The face changes as a face does: over a quarter second from startMs
        # (or over the action's own window when it is longer, a slow dawning).
        _key_face(ch, max(1, f0))
        _set_face(ch, a.get("emotion") or a.get("expression"))
        _key_face(ch, max(f0 + int(round(0.25 * FPS)), f1 if a.get("endMs") is not None else 0))

    elif typ in ("gesture", "wave", "point", "raise_arm", "speak", "talk", "nod", "shake_head"):
        continue  # arms and mouth: below, once the body's moves are keyed

# ── gestures and speech (user rule, 19/12/2026) ──
#
# A toy figure acts with its arms and its mouth: an arm swings forwards /
# backwards at the shoulder (never out to the sides) as the script says, and
# the mouth moves while the character says its line.
GESTURE_RAISE = {"rest": 0, "down": 0, "back": -35, "chest": 35, "beat": 30, "forward": 60, "open": 60,
                 "reach": 90, "point": 90, "raise": 150, "raise_arm": 150, "wave": 150, "up": 175}


def _clear_keys(ob, path, fa, fb):
    """Drop ob's keys on path inside [fa, fb]: what a gesture replaces."""
    for fr in range(max(1, int(fa)), int(fb) + 1):
        try:
            ob.keyframe_delete(path, frame=fr)
        except Exception:
            pass


for a in acts:
    typ = (a.get("type") or "").lower()
    ch = CHARS.get(a.get("character"))
    if typ not in ("gesture", "wave", "point", "raise_arm") or not ch or not ch.get("rigid"):
        continue
    move = str(a.get("move") or ("wave" if typ == "wave" else "hold")).lower()
    r = a.get("raise")
    if isinstance(r, (int, float)):
        deg = float(r)
    else:
        deg = float(GESTURE_RAISE.get(str(r or a.get("gesture") or (move if typ == "gesture" else typ)).lower(), 60))
    deg = max(-60.0, min(180.0, deg))
    arm = str(a.get("arm") or a.get("hand") or a.get("hands") or "right").lower()
    sides = ["L", "R"] if arm.startswith("both") else (["L"] if arm.startswith("l") else ["R"])
    f0 = ms_to_frame(a.get("startMs"))
    f1 = max(f0 + 2, ms_to_frame(a.get("endMs") or (int(a.get("startMs") or 0) + 1500)))
    ramp = max(2, int(0.3 * FPS))
    up = f0 + min(ramp, max(1, (f1 - f0) // 2))
    down_at = max(up, f1 - ramp)
    for sd in sides:
        sh = ch[f"shoulder{sd}"]
        scn.frame_set(f0)
        was = sh.rotation_euler.x
        scn.frame_set(f1)
        after = sh.rotation_euler.x  # where the arm would be then without it
        _clear_keys(sh, "rotation_euler", f0, f1)

        def at(fr, rad):
            sh.rotation_euler = (rad, 0, 0)
            key(sh, "rotation_euler", fr)
        at(f0, was)
        at(up, math.radians(deg))
        if move in ("wave", "beat"):
            amp, step = (15, max(2, int(0.22 * FPS))) if move == "wave" else (12, max(3, int(0.33 * FPS)))
            fr, j = up + step, 0
            while fr < down_at:
                at(fr, math.radians(deg + (amp if j % 2 == 0 else -amp)))
                fr, j = fr + step, j + 1
        at(down_at, math.radians(deg))
        at(f1, after)

_EMOTIONS = {c.get("id"): [(1, c.get("expression") or "neutral")] for c in (S.get("characters") or [])}
for a in acts:
    if (a.get("type") or "").lower() in ("expression", "emotion") and a.get("character") in _EMOTIONS:
        _EMOTIONS[a["character"]].append((ms_to_frame(a.get("startMs")), a.get("emotion") or a.get("expression")))


def _emotion_at(cid, fr):
    e = "neutral"
    for f, emo in sorted(_EMOTIONS.get(cid) or [], key=lambda x: x[0]):
        if f <= fr:
            e = emo
    return e


for a in acts:
    typ = (a.get("type") or "").lower()
    ch = CHARS.get(a.get("character"))
    if typ not in ("speak", "talk") or not ch or "open" not in (ch.get("face") or {}):
        continue  # no mouth, nothing to move: the line stays in the action (subtitles)
    cid = ch["id"]
    f0 = ms_to_frame(a.get("startMs"))
    f1 = max(f0 + 3, ms_to_frame(a.get("endMs") or (int(a.get("startMs") or 0) + 1500)))
    # Syllables: the mouth opens and shuts four to six times a second, by
    # varying amounts, with a short breath now and then.
    rnd = random.Random(f"{cid}:{f0}")
    u = FPS / 24.0
    _set_face(ch, _emotion_at(cid, f0))
    _key_face(ch, max(1, f0 - 1))
    fr = f0
    while fr < f1 - 1:
        emo = _emotion_at(cid, fr)
        if fr > f0 + 8 * u and rnd.random() < 0.1:
            _set_face(ch, emo, talk=0.0)
            _key_face(ch, fr)
            fr += max(3, int(round(rnd.choice((5, 6, 8)) * u)))
            continue
        _set_face(ch, emo, talk=rnd.uniform(0.55, 1.0))
        _key_face(ch, fr)
        shut = fr + max(2, int(round(rnd.choice((2, 2, 3)) * u)))
        if shut < f1:
            _set_face(ch, emo, talk=rnd.uniform(0.0, 0.15))
            _key_face(ch, shut)
        fr += max(3, int(round(rnd.choice((3, 4, 4, 5)) * u)))
    _set_face(ch, _emotion_at(cid, f1))
    _key_face(ch, f1)

# ── interactions that change the picture: hold / grab / give / put / kick ──
#
# Only what the viewer must READ (who has the ball, the kick) moves a limb.
# Arms reach with a small 2-bone IK; held props follow the hand every frame.

HAND_AT = {  # hand targets in the character's own frame (faces +y), metres for 1.75 m
    "chest": (0.0, 0.3, 1.25), "chin": (0.0, 0.24, 1.47), "face": (0.0, 0.26, 1.58),
    "head": (0.0, 0.15, 1.85), "waist": (0.0, 0.3, 1.0), "navel": (0.0, 0.3, 1.0),
    "low": (0.0, 0.32, 0.82), "front": (0.0, 0.55, 1.3), "out": (0.0, 0.6, 1.2),
}
ARM = {"L1": 0.34, "L2": 0.34}


_EULER = {"XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX"}
_FMAP = {}


def _fmap(ob, cache=True):
    if cache and ob.name in _FMAP:
        return _FMAP[ob.name]
    m = {(fc.data_path, fc.array_index): fc for fc in fcurves_of(ob)
         if fc.data_path in ("location", "rotation_euler", "scale")}
    if cache:
        _FMAP[ob.name] = m
    return m


def _chan_at(ob, path, fr, cache=True):
    v = list(getattr(ob, path))
    for (p_, i_), fc in _fmap(ob, cache).items():
        if p_ == path and i_ < len(v):
            v[i_] = fc.evaluate(fr)
    return v


def _mw_at(ob, fr, cache=True):
    m = Matrix.LocRotScale(Vector(_chan_at(ob, "location", fr, cache)),
                           Euler(_chan_at(ob, "rotation_euler", fr, cache), ob.rotation_mode),
                           Vector(_chan_at(ob, "scale", fr, cache)))
    if ob.parent is not None:
        m = _mw_at(ob.parent, fr, cache) @ ob.matrix_parent_inverse @ m
    return m


def _plain_chain(ob):
    while ob is not None:
        ad = ob.animation_data
        if ob.constraints or ob.rotation_mode not in _EULER or ob.parent_type != "OBJECT" \
                or (ad is not None and (len(ad.drivers) or len(ad.nla_tracks))) or any(abs(x) > 1e-9 for x in ob.delta_location) \
                or any(abs(x) > 1e-9 for x in ob.delta_rotation_euler) or any(abs(x - 1) > 1e-9 for x in ob.delta_scale):
            return False
        ob = ob.parent
    return True


def _hand_at(ch, side, fr):
    fa_ = bpy.data.objects.get(f"{ch['id']}_forearm{side}")
    if fa_ is None:
        return _mw_at(ch[f"elbow{side}"], fr).translation.copy()
    return _mw_at(fa_, fr) @ Vector((0, 0, -0.5))


def _fast_pose(ch):
    """A figure whose arms and root can be posed from their keys alone."""
    return all(_plain_chain(ch[k_]) for k_ in ("root", "shoulderL", "shoulderR", "elbowL", "elbowR") if ch.get(k_) is not None) \
        and not os.environ.get("KOI_HOLD_SLOW")


def _hand_world(ch, side):
    fa = bpy.data.objects.get(f"{ch['id']}_forearm{side}")
    if fa is None:
        return ch[f"elbow{side}"].matrix_world.translation.copy()
    return fa.matrix_world @ Vector((0, 0, -0.5))


def _arm_ik(ch, side, target_world, frame, evaluated=False):
    """Pose shoulder (x, y) + elbow (x) so the hand lands on target_world.
    A toy figure's arm (rigid, bent at the elbow) only swings forwards /
    backwards at the shoulder: it turns so the hand comes as near the target
    as that swing allows."""
    fast = _fast_pose(ch)
    if ch.get("rigid"):
        sh = ch[f"shoulder{side}"]
        if fast:
            T = _mw_at(sh.parent, frame, False).to_3x3().inverted() @ (Vector(target_world) - _mw_at(sh, frame, False).translation)
        else:
            if not evaluated:  # the caller just evaluated this frame
                scn.frame_set(frame)
            T = sh.parent.matrix_world.to_3x3().inverted() @ (Vector(target_world) - sh.matrix_world.translation)
        b = math.radians(ARM_BEND)
        a = math.atan2(T.z, T.y) - math.atan2(-(TOY_UPPER + TOY_FORE * math.cos(b)), TOY_FORE * math.sin(b))
        a = (a + math.pi) % (2 * math.pi) - math.pi
        sh.rotation_euler = (max(math.radians(-60), min(math.radians(180), a)), 0, 0)
        ch[f"elbow{side}"].rotation_euler = (0, 0, 0)
        key(sh, "rotation_euler", frame)
        key(ch[f"elbow{side}"], "rotation_euler", frame)
        return
    if not evaluated and not fast:  # the caller just evaluated this frame
        scn.frame_set(frame)
    k = ch["k"]
    L1, L2 = ARM["L1"] * k, ARM["L2"] * k
    sh, el = ch[f"shoulder{side}"], ch[f"elbow{side}"]
    if fast:
        S = _mw_at(sh, frame, False).translation
        parent_rot = _mw_at(sh.parent, frame, False).to_3x3().inverted() if sh.parent else Matrix.Identity(3)
    else:
        S = sh.matrix_world.translation
        parent_rot = sh.parent.matrix_world.to_3x3().inverted() if sh.parent else Matrix.Identity(3)
    T = parent_rot @ (Vector(target_world) - S)
    d = max(0.05, min(L1 + L2 - 1e-3, T.length))
    theta = math.pi - math.acos(max(-1.0, min(1.0, (L1 * L1 + L2 * L2 - d * d) / (2 * L1 * L2))))
    if ch.get("rigid"):
        theta = 0.0  # a rigid toy arm never bends: it points straight at the target

    def fk(a, b):
        rx = Matrix.Rotation(a, 3, "X")
        ry = Matrix.Rotation(b, 3, "Y")
        local = Vector((0, 0, -L1)) + Matrix.Rotation(theta, 3, "X") @ Vector((0, 0, -L2))
        return ry @ rx @ local

    want = T.normalized() * d
    # The arm, bent by theta, turned straight onto the target: exact, so the
    # hand really reaches what it takes (an iterative solve stalled with the
    # arm held out level while the target was low, and the object then
    # jumped up to the hand).
    reach = fk(0.0, 0.0)
    q = reach.rotation_difference(want)
    sh.rotation_euler = q.to_euler("XYZ")
    el.rotation_euler = (theta, 0, 0)
    key(sh, "rotation_euler", frame)
    key(el, "rotation_euler", frame)


def _rest_arm(ch, side, frame):
    ch[f"shoulder{side}"].rotation_euler = (0, 0, 0)
    ch[f"elbow{side}"].rotation_euler = (0, 0, 0) if ch.get("rigid") else (math.radians(6), 0, 0)
    key(ch[f"shoulder{side}"], "rotation_euler", frame)
    key(ch[f"elbow{side}"], "rotation_euler", frame)


def _local_to_world(ch, p, frame, evaluated=False):
    k = ch["k"]
    if _fast_pose(ch):
        return _mw_at(ch["root"], frame, False) @ Vector((p[0] * k, p[1] * k, p[2] * k))
    if not evaluated:  # the caller just evaluated this frame
        scn.frame_set(frame)
    return ch["root"].matrix_world @ Vector((p[0] * k, p[1] * k, p[2] * k))


def _hand_target(ch, at, side, frame, evaluated=False):
    if isinstance(at, (list, tuple)) and len(at) == 3 and not isinstance(at[0], str):
        return _local_to_world(ch, at, frame, evaluated)
    base = HAND_AT.get(str(at or "chest"), HAND_AT["chest"])
    x = base[0] + (0.09 if side == "R" else -0.09)  # two hands side by side
    return _local_to_world(ch, (x, base[1], base[2]), frame, evaluated)


HOLDS = []  # (prop root, character, sides, from frame, to frame, at)
HOLD_TURN = {}  # (prop name, from frame) -> (turn deg, tilt deg) of a hold


def _hold_turn(a):
    """(turn, tilt) of a hold. "rotation": [x, y, z] degrees is read the same
    way, relative to the holder: z = turn, x = tilt (an agent reaches for
    rotation first; ignoring it left a phone showing its back)."""
    turn, tilt = a.get("turn"), a.get("tilt")
    r = a.get("rotation")
    if isinstance(r, (int, float)):
        r = [0, 0, r]
    if isinstance(r, (list, tuple)) and len(r) >= 3:
        if turn is None:
            turn = float(r[2])
        if tilt is None and r[0]:
            tilt = float(r[0])
    return (turn, tilt)
_ramp = max(2, int(0.3 * FPS))


def _hold_ends(a, f0):
    """Where a hold with no endMs really ends. A scene3d is a whole sequence
    (a minute or more), so "until the end" would be held through every later
    scene: it ends when the thing changes hands (put, drop, give, grab, a
    hold by someone else). Returns (prop end, arm end): the arms stop
    re-solving where the same person's next open hold of it takes over."""
    end = scn.frame_end
    arm_end = end
    pid, who = a.get("prop"), a.get("character")
    if not pid:
        return end, end
    for b in acts:
        if b is a or b.get("prop") != pid:
            continue
        s = ms_to_frame(b.get("startMs"))
        if s <= f0:
            continue
        t = (b.get("type") or "").lower()
        if t == "give":
            end = min(end, max(s + 1, ms_to_frame(b.get("endMs") or (int(b.get("startMs") or 0) + 1000))))
        elif t in ("put", "drop", "grab", "kick") or (t in ("hold", "carry") and b.get("character") != who):
            end = min(end, s)
        elif t in ("hold", "carry") and not b.get("endMs"):
            arm_end = min(arm_end, s)
    return end, min(end, arm_end)


def _take_over(prop, f, until):
    """A new hold of [prop] from frame f to [until] that covers the rest of
    an earlier one ends that one at f (no frame is baked twice)."""
    HOLDS[:] = [(p, c, s_, a_, (min(b_, f) if p == prop and a_ < f <= b_ <= until else b_), at_)
                for (p, c, s_, a_, b_, at_) in HOLDS]


for a in acts:
    typ = (a.get("type") or "").lower()
    if typ not in ("hold", "grab", "give", "put", "drop", "kick", "carry"):
        continue
    ch = CHARS.get(a.get("character"))
    if not ch:
        continue
    f0 = ms_to_frame(a.get("startMs"))
    f1 = max(f0 + 1, ms_to_frame(a.get("endMs") or (int(a.get("startMs") or 0) + 1000)))
    hands = (a.get("hands") or a.get("hand") or "both").lower()
    sides = ["L", "R"] if hands.startswith("both") else (["R"] if hands.startswith("r") else ["L"])
    prop = bpy.data.objects.get(f"prop_{a.get('prop')}") if a.get("prop") else None
    # Freeze every arm/leg where it is at the start of this beat, so the
    # new pose blends from THAT and not from some far-away earlier key.
    # Read from the keys when the figures (and the prop) are plain parented
    # parts: evaluating the whole world here cost ~20 ms an action.
    whos_ = [ch] + ([CHARS[a["to"]]] if typ == "give" and CHARS.get(a.get("to")) else [])
    _FREEZE = ("shoulderL", "shoulderR", "elbowL", "elbowR", "hipL", "hipR", "kneeL", "kneeR")
    if all(_fast_pose(w_) and all(_plain_chain(w_[p_]) for p_ in _FREEZE) for w_ in whos_) \
            and (prop is None or _plain_chain(prop)):
        for who in whos_:
            for part in _FREEZE:
                who[part].rotation_euler = _chan_at(who[part], "rotation_euler", f0, False)
                key(who[part], "rotation_euler", f0)
        if prop is not None:
            # As the evaluated frame left it (put / kick key it from here).
            prop.location = _chan_at(prop, "location", f0, False)
            prop.rotation_euler = _chan_at(prop, "rotation_euler", f0, False)
            prop.scale = _chan_at(prop, "scale", f0, False)
    else:
        scn.frame_set(f0)
        for who in whos_:
            for part in _FREEZE:
                key(who[part], "rotation_euler", f0)
    if typ in ("hold", "carry"):
        if a.get("endMs"):
            end = arm_end = ms_to_frame(a["endMs"])
        else:
            end, arm_end = _hold_ends(a, f0)
        for sd in sides:
            _rest_arm(ch, sd, f0)
            _arm_ik(ch, sd, _hand_target(ch, a.get("at"), sd, f0 + _ramp), f0 + _ramp)
        # Re-solve along the hold so the hands follow the body (walks, turns):
        # one evaluation of the frame serves both hands (an arm's keys move
        # neither the body nor the other arm).
        fr = f0 + _ramp + max(4, FPS // 2)
        while fr < arm_end:
            for i, sd in enumerate(sides):
                _arm_ik(ch, sd, _hand_target(ch, a.get("at"), sd, fr, evaluated=i > 0), fr, evaluated=True)
            fr += max(4, FPS // 2)
        if a.get("endMs"):
            for sd in sides:
                _rest_arm(ch, sd, end + _ramp)
        if prop:
            _take_over(prop, f0 + _ramp, end)
            HOLDS.append((prop, ch, sides, f0 + _ramp, end, a.get("at")))
            HOLD_TURN[(prop.name, f0 + _ramp)] = _hold_turn(a)
    elif typ == "grab" and prop:
        # As a person really takes it: a small thing in one hand (both only
        # for something big or when the action says so), and a thing below
        # the reach of an upright body is reached by getting down to it,
        # smoothly, then standing up again with it; never an arm stretching
        # into the air and the object jumping up to the hand.
        if not (a.get("hands") or a.get("hand")):
            sides = ["L", "R"] if max(prop.dimensions) > 0.45 else ["R"]
        scn.frame_set(f1)
        grip = prop.matrix_world.translation + Vector((0, 0, (prop.get("h") or 0.1) * 0.5))
        k = ch["k"]
        shoulder = ch[f"shoulder{sides[0]}"].matrix_world.translation
        upright = ch["hips"].matrix_world.translation.z - ch["root"].matrix_world.translation.z > 0.8 * k
        low = upright and grip.z < shoulder.z - (ARM["L1"] + ARM["L2"]) * k * 0.92
        if low:
            down = max(2, int(round(_pose_seconds("standing", "crouching") * FPS)))
            scn.frame_set(max(1, f1 - down))
            _switch_pose(ch, f1 - down, f1, "crouching")
            scn.frame_set(f1)
        for sd in sides:
            if not low:
                _rest_arm(ch, sd, f0)
            _arm_ik(ch, sd, grip, f1)
        _take_over(prop, f1, scn.frame_end)
        HOLDS.append((prop, ch, sides, f1, scn.frame_end, a.get("at") or "chest"))
        HOLD_TURN[(prop.name, f1)] = _hold_turn(a)
        carried = f1 + _ramp
        if low:
            up = max(2, int(round(_pose_seconds("crouching", "standing") * FPS)))
            s0 = f1 + max(2, FPS // 6)  # a beat on the ground with it
            scn.frame_set(s0)
            _switch_pose(ch, s0, s0 + up, "standing")
            carried = s0 + up + _ramp
        for sd in sides:  # bring it in to the body
            _arm_ik(ch, sd, _hand_target(ch, a.get("at") or "chest", sd, carried), carried)
    elif typ == "give" and prop and CHARS.get(a.get("to")):
        rc = CHARS[a["to"]]
        scn.frame_set(f1)
        mid = (ch["root"].matrix_world.translation + rc["root"].matrix_world.translation) / 2
        mid.z = 1.2 * ch["k"]
        for sd in sides:
            _arm_ik(ch, sd, mid, f1)
            _rest_arm(ch, sd, f1 + _ramp)
        for sd in ("L", "R"):
            _rest_arm(rc, sd, f0)
            _arm_ik(rc, sd, mid, f1)
            _arm_ik(rc, sd, _hand_target(rc, "chest", sd, f1 + _ramp), f1 + _ramp)
        # Cut the giver's hold at the hand-over; the receiver holds from there.
        HOLDS[:] = [(p, c, s_, a_, (min(b_, f1) if p == prop and a_ < f1 else b_), at_) for (p, c, s_, a_, b_, at_) in HOLDS]
        HOLDS.append((prop, rc, ["L", "R"], f1, scn.frame_end, "chest"))
    elif typ in ("put", "drop") and prop:
        HOLDS[:] = [(p, c, s_, a_, (min(b_, f0) if p == prop and a_ < f0 else b_), at_) for (p, c, s_, a_, b_, at_) in HOLDS]
        dest = resolve_point(a.get("on") or a.get("to"), None)
        for sd in sides:
            _rest_arm(ch, sd, f1)
        if dest is not None:
            prop.keyframe_insert("location", frame=f0)
            prop.location = dest
            prop.keyframe_insert("location", frame=f1)
        if a.get("rotation") is not None and prop.parent is None:
            # How it is left lying (degrees).
            prop.rotation_euler = _rot3(a.get("rotation"))
            prop.keyframe_insert("rotation_euler", frame=f1)
    elif typ == "kick":
        # No leg swing (the video model performs the kick): only the ball flies.
        mid = (f0 + f1) // 2
        if prop and a.get("to") is not None:
            dest = resolve_point(a.get("to"), None)
            if dest is not None:
                prop.keyframe_insert("location", frame=mid)
                prop.location = dest
                prop.keyframe_insert("location", frame=f1)

for cid_, ch in CHARS.items():
    if _HOT_ONLY is not None and cid_ not in _HOT_ONLY:
        continue
    for part in ("root", "hips") + JOINTS:
        set_key_interp(ch[part], "BEZIER")

# Held props ride the hands (baked every frame of each hold). Taken from
# where it lies: when the hand is not exactly on it at that frame, the
# object travels into the hand over a moment, never jumps there.
# ONE pass over the frames for every hold: each frame_set evaluates the
# whole world (a sequence holds every place), so a frame is evaluated once,
# never once per hold. Holds are applied in list order (a later one wins).
def _prop_box(root):
    """The box round a prop's meshes in its own frame (its scale not
    applied): (centre, size)."""
    lo_, hi_ = Vector((1e9, 1e9, 1e9)), Vector((-1e9, -1e9, -1e9))
    def walk(o_, m_):
        for c_ in o_.children:
            mc_ = m_ @ c_.matrix_parent_inverse @ c_.matrix_basis
            if c_.type == "MESH":
                for co_ in c_.bound_box:
                    v_ = mc_ @ Vector(co_)
                    for i_ in range(3):
                        lo_[i_], hi_[i_] = min(lo_[i_], v_[i_]), max(hi_[i_], v_[i_])
            walk(c_, mc_)
    walk(root, Matrix.Identity(4))
    if root.type == "MESH":
        for co_ in root.bound_box:
            for i_ in range(3):
                lo_[i_], hi_[i_] = min(lo_[i_], co_[i_]), max(hi_[i_], co_[i_])
    if lo_.x > hi_.x:
        return None
    return (lo_ + hi_) / 2, hi_ - lo_


def _wrist(bend, roll):
    """A toy hand's grip rotation: the forearm's bend, then a ROLL about the
    forearm itself (the grip's own z): the hand turns on itself, on the arm."""
    return (Matrix.Rotation(bend, 3, "X") @ Matrix.Rotation(roll, 3, "Z")).to_euler("XYZ")


def _thru_info(prop, force=False):
    """(its centre, its long axis, half its length) for holding PROP through
    a toy hand's hole; None when it is not long (unless FORCE)."""
    b_ = _prop_box(prop)
    if b_ is None:
        return None
    ctr_, ext_ = b_
    sc_ = [ext_[i] * abs(prop.scale[i]) for i in range(3)]
    li_ = max(range(3), key=lambda i: sc_[i])
    rest_ = sorted(sc_[i] for i in range(3) if i != li_)[-1]
    if sc_[li_] < 1.8 * rest_ and not force:
        return None
    return ctr_, li_, ext_[li_] / 2


def _through(prop, sides, ch):
    """A long thing held in ONE toy hand passes through the hand's hole
    (user, 22/12/2026: what they hold sits in the hollow of the hand, like a
    construction-toy figure); None for anything else (held as before)."""
    if len(sides) != 1 or not ch.get("rigid") or bpy.data.objects.get(f"{ch['id']}_grip{sides[0]}") is None:
        return None
    return _thru_info(prop)


def _rim_info(prop, sides, ch):
    """A wide thing (a plate, a stack of plates, a tray) held in ONE toy
    hand: its edge sits IN the hand's hole and it reaches out in front, like
    a construction-toy waiter (user, 22/12/2026). Half its width; None when
    it is long (held through the hole) or not held in one toy hand."""
    if len(sides) != 1 or not ch.get("rigid") or bpy.data.objects.get(f"{ch['id']}_grip{sides[0]}") is None:
        return None
    if _thru_info(prop) is not None:
        return None
    b_ = _prop_box(prop)
    if b_ is None:
        return None
    ext_ = b_[1]
    return max(ext_.x * abs(prop.scale.x), ext_.y * abs(prop.scale.y)) / 2


def _rim_centre(grip_t, hips_m, half):
    """Where a wide thing held by its edge has its centre: in front of the
    hand by its half width (its edge in the hole)."""
    f_ = hips_m.to_3x3() @ Vector((0, 1, 0))
    f_.z = 0
    f_ = f_.normalized() if f_.length > 1e-6 else Vector((0, 1, 0))
    return grip_t + f_ * max(0.0, half - 0.012)


def _lego_pose(prop, gm, info):
    """Where PROP goes (world location, rotation) held through the hole of
    the hand whose grip is at GM: its long axis the way the hole runs (its
    far end up), held towards its lower end."""
    ctr_, li_, half_ = info
    ax_ = (gm.to_3x3() @ Vector((0, -1, 0))).normalized()
    if ax_.z < 0:
        ax_ = -ax_
    q_ = ax_.to_track_quat("XYZ"[li_], "Y" if li_ == 2 else "Z")
    off_ = ctr_.copy()
    off_[li_] -= half_ * 0.4
    off_ = Vector((off_.x * prop.scale.x, off_.y * prop.scale.y, off_.z * prop.scale.z))
    return gm.translation - q_.to_matrix() @ off_, q_


_HB = [dict(prop=p, ch=c, sides=s_, fa=a_, fb=b_, was=None, into=None, turn=HOLD_TURN.get((p.name, a_), (None, None)),
            rot0=None, rel=None, lastz=None, thru=_through(p, s_, c), rim=_rim_info(p, s_, c))
       for (p, c, s_, a_, b_, _at) in HOLDS if b_ > a_]


def _yaw(ch):
    """Which way a figure faces (rad about z; 0 = +y)."""
    f_ = ch["hips"].matrix_world.to_3x3() @ Vector((0, 1, 0))
    return math.atan2(-f_.x, f_.y)
_hb_lo = min((max(1, h["fa"] - 1) for h in _HB), default=0)
_hb_hi = max((h["fb"] for h in _HB), default=-1)


def _hb_wants(h, fr):
    """Every frame of the move into the hand, then every 4th frame (linear
    keys in between: the arms themselves are keyed every half second, so
    the hand moves smoothly and a quarter of the evaluations follow it)."""
    if fr == max(1, h["fa"] - 1) and h["was"] is None:
        return True
    if not (h["fa"] <= fr <= h["fb"]):
        return False
    # On the same frames for every hold (fr % 4, not counted from each
    # hold's start): together they would otherwise touch every frame.
    return fr == h["fb"] or fr - h["fa"] <= _ramp + 1 or fr % 4 == 0


# Where a hand is at a frame, worked out from the figure's OWN keys up its
# parent chain, never by evaluating the whole world (frame_set): a
# sequence's world is thousands of objects, ~15 ms a frame, and the holds
# of a long scene asked for hundreds of frames (7 of a 13 s build). A
# figure is plain parented parts with keyed loc / rot / scale; anything else
# (a constraint, a driver, quaternions) falls back to frame_set.
for h in _HB:
    ch_ = h["ch"]
    parts_ = [bpy.data.objects.get(f"{ch_['id']}_forearm{sd}") or ch_[f"elbow{sd}"] for sd in h["sides"]] + [ch_["hips"]]
    h["fast"] = all(_plain_chain(o_) for o_ in parts_) and (h["prop"].parent is None or _plain_chain(h["prop"].parent)) \
        and not os.environ.get("KOI_HOLD_SLOW")

for fr in range(_hb_lo, _hb_hi + 1):
    wants = [h for h in _HB if _hb_wants(h, fr)]
    if not wants:
        continue
    slow = any(not h["fast"] for h in wants)
    if slow:
        scn.frame_set(fr)
    keyed = set()
    for h in _HB:
        prop, ch, sides, fa = h["prop"], h["ch"], h["sides"], h["fa"]
        fast = h["fast"] and not slow
        if fr == max(1, fa - 1) and h["was"] is None:
            # Taken from where it lies right now (or where an earlier hold
            # just put it in this same frame).
            if prop.parent is not None or prop.name in keyed:
                h["was"] = Vector(_chan_at(prop, "location", fr, False)) if fast and prop.name not in keyed \
                    else prop.location.copy()
            else:
                h["was"] = _mw_at(prop, fr, False).translation.copy() if fast else prop.matrix_world.translation.copy()
            prop.location = h["was"]
            prop.keyframe_insert("location", frame=fr)
            if prop.parent is None:
                h["rot0"] = Euler(_chan_at(prop, "rotation_euler", fr, False)) if fast else prop.rotation_euler.copy()
                prop.rotation_euler = h["rot0"]
                prop.keyframe_insert("rotation_euler", frame=fr)
        if not _hb_wants(h, fr):
            continue
        if h["was"] is None:
            h["was"] = Vector(_chan_at(prop, "location", fr, False)) if fast and prop.name not in keyed \
                else prop.location.copy()
        was = h["was"]
        hgt = (prop.get("h") or 0.2)
        pts = [_hand_at(ch, sd, fr) if fast else _hand_world(ch, sd) for sd in sides]
        c = sum(pts, Vector((0, 0, 0))) / len(pts)
        hips_m = _mw_at(ch["hips"], fr) if fast else ch["hips"].matrix_world
        if ch.get("rigid") and len(pts) > 1:
            # Carried in both hands: in front of the body, never inside it.
            fwd = (hips_m.to_3x3() @ Vector((0, 1, 0))).normalized()
            ahead = (c - hips_m.translation).dot(fwd)
            need = 0.11 * ch["k"] + max(prop.dimensions) * 0.4
            if ahead < need:
                c = c + fwd * (need - ahead)
        if h["thru"] is not None and prop.parent is None:
            # Through the hole, its long axis the way the hole runs (its
            # far end up), held towards its lower end.
            gp_ = bpy.data.objects.get(f"{ch['id']}_grip{sides[0]}")
            gm_ = _mw_at(gp_, fr) if fast else gp_.matrix_world
            goal, q_ = _lego_pose(prop, gm_, h["thru"])
            if h["into"] is None:
                h["into"] = max(1, _ramp) if (goal - was).length > 0.05 else 0
            into = h["into"]
            u = (fr - fa + 1) / into if into else 1.0
            w = 1.0 if u >= 1 else u * u * (3 - 2 * u)
            prop.location = was.lerp(goal, w)
            prop.keyframe_insert("location", frame=fr)
            r0 = h["rot0"] if h["rot0"] is not None else prop.rotation_euler.copy()
            h["rot0"] = r0
            prev_ = h["lastz"] if h["lastz"] is not None else r0
            e_ = r0.to_quaternion().slerp(q_, w).to_euler("XYZ", prev_)
            h["lastz"] = e_
            prop.rotation_euler = e_
            prop.keyframe_insert("rotation_euler", frame=fr)
            keyed.add(prop.name)
            continue
        if h.get("rim") is not None:
            gp_ = bpy.data.objects.get(f"{ch['id']}_grip{sides[0]}")
            c = _rim_centre(_mw_at(gp_, fr).translation if fast else gp_.matrix_world.translation, hips_m, h["rim"])
        # The prop's origin is its base: lift it so its centre sits in the hands.
        goal = c - Vector((0, 0, hgt / 2))
        if h["into"] is None:
            h["into"] = max(1, _ramp) if (goal - was).length > 0.05 else 0
        into = h["into"]
        u = (fr - fa + 1) / into if into else 1.0
        w = 1.0 if u >= 1 else u * u * (3 - 2 * u)
        prop.location = was.lerp(goal, w)
        prop.keyframe_insert("location", frame=fr)
        # It turns WITH the hands that hold it: kept at the angle it had
        # to the holder when taken (or the hold's "turn" from the holder's
        # facing, and its "tilt"), never left facing where it lay.
        if prop.parent is None:
            r0 = h["rot0"] if h["rot0"] is not None else prop.rotation_euler.copy()
            h["rot0"] = r0
            turn, tilt = h["turn"]
            f_ = hips_m.to_3x3() @ Vector((0, 1, 0))
            yw = math.atan2(-f_.x, f_.y)
            if h["rel"] is None:
                h["rel"] = math.radians(float(turn)) if turn is not None else r0.z - yw
            z = yw + h["rel"]
            ref = h["lastz"] if h["lastz"] is not None else r0.z
            z = ref + (z - ref + math.pi) % (2 * math.pi) - math.pi  # no spin round
            h["lastz"] = z
            x = math.radians(float(tilt)) if tilt is not None else r0.x
            prop.rotation_euler = (r0.x + (x - r0.x) * w, r0.y, r0.z + (z - r0.z) * w)
            prop.keyframe_insert("rotation_euler", frame=fr)
        keyed.add(prop.name)
for _p in {h["prop"].name: h["prop"] for h in _HB}.values():
    set_key_interp(_p, "LINEAR")

# ───────────────────────────────────────────────────────── vehicles ──
# "drive": a prop travels to "to" over [startMs, endMs], nose first (heading
# from the path, eased through each waypoint); legs chain. "ride": a character
# sits in a prop and travels with it (the driver of a car, a pilot).
_SEATS = {  # character root in the vehicle's frame (sitting: hips 0.54 m above it)
    "racecar": (0.0, -0.1, -0.4), "car": (-0.37, -0.1, -0.1), "van": (-0.5, 1.3, 0.36),
    "truck": (-0.6, 2.8, 0.95), "bus": (-0.8, 5.2, 0.55), "motorbike": (0.0, -0.25, 0.26),
    "bicycle": (0.0, -0.2, 0.36),
}


def _prop_ob(pid):
    return bpy.data.objects.get(f"prop_{pid}") if pid else None


_legs = {}
for a in acts:
    if (a.get("type") or "").lower() == "drive" and _prop_ob(a.get("prop")) is not None \
            and isinstance(a.get("to"), (list, tuple)) and len(a["to"]) >= 2:
        _legs.setdefault(a["prop"], []).append(a)
for pid, legs in _legs.items():
    ob = _prop_ob(pid)
    z0 = ob.location.z
    pts = [(ms_to_frame(legs[0].get("startMs") or 0), ob.location.copy())]
    for a in legs:
        f0 = ms_to_frame(a.get("startMs") or 0)
        f1 = max(f0 + 1, ms_to_frame(a.get("endMs") or (int(a.get("startMs") or 0) + 1000)))
        if f0 > pts[-1][0]:
            pts.append((f0, pts[-1][1].copy()))  # waits where it is until this leg
        to = a["to"]
        pts.append((f1, Vector((float(to[0]), float(to[1]), float(to[2]) if len(to) > 2 else z0))))
    yaw_prev = ob.rotation_euler.z
    for i, (fr, pt) in enumerate(pts):
        dirs = []
        if i > 0:
            dirs.append((pt - pts[i - 1][1]).to_2d())
        if i + 1 < len(pts):
            dirs.append((pts[i + 1][1] - pt).to_2d())
        dirs = [d.normalized() for d in dirs if d.length > 1e-3]
        yaw = yaw_prev
        if dirs:
            d = sum(dirs, Vector((0.0, 0.0)))
            if d.length > 1e-6:
                yaw = math.atan2(-d.x, d.y)  # nose at +y, like yaw_to
        while yaw - yaw_prev > math.pi:
            yaw -= 2 * math.pi
        while yaw - yaw_prev < -math.pi:
            yaw += 2 * math.pi
        yaw_prev = yaw
        ob.location = pt
        ob.rotation_euler.z = yaw
        ob.keyframe_insert("location", frame=fr)
        ob.keyframe_insert("rotation_euler", frame=fr)
    set_key_interp(ob, "LINEAR")  # a steady speed along each leg

for a in acts:
    if (a.get("type") or "").lower() != "ride":
        continue
    ch, ob = CHARS.get(a.get("character")), _prop_ob(a.get("prop"))
    if not ch or ob is None:
        continue
    seat = Vector([float(v) for v in (a.get("seat") or _SEATS.get(ob.get("kind"), (0.0, 0.0, 0.0)))][:3])
    root = ch["root"]
    kind = str(ob.get("kind") or "")
    shape = a.get("pose") or ("riding" if kind in ("motorbike", "bicycle", "horse", "scooter") else
                              "driving" if kind in ("car", "racecar", "van", "truck", "bus") else "sitting")
    if a.get("startMs") is None:
        _set_pose(ch, shape)
        _key_pose(ch, 1)
    else:
        fa = ms_to_frame(a.get("startMs"))
        _switch_pose(ch, fa, max(2, fa), shape)
    if a.get("endMs") is not None:
        fe = ms_to_frame(a.get("endMs"))
        _switch_pose(ch, fe, fe + 1, "standing")
    if a.get("startMs") is None and a.get("endMs") is None:
        # The whole scene in it: seated in the vehicle, moving with it.
        if root.animation_data:
            root.animation_data_clear()
        root.parent = ob
        root.location = seat
        root.rotation_euler = (0, 0, 0)
    else:
        fa = ms_to_frame(a.get("startMs") or 0)
        fb = ms_to_frame(a.get("endMs")) if a.get("endMs") is not None else scn.frame_end
        for fr in range(fa, fb + 1):
            scn.frame_set(fr)
            mw = ob.matrix_world
            root.location = mw @ seat
            root.rotation_euler = (0, 0, mw.to_euler().z)
            root.keyframe_insert("location", frame=fr)
            root.keyframe_insert("rotation_euler", frame=fr)

# ──────────────────────────────────────────────────────────── camera ──

SHOT_SIZES = {  # vertical framing extent in metres for a 1.75 m subject
    "extreme_wide": 10.0, "wide": 3.6, "full": 2.3, "medium_full": 1.6, "american": 1.6,
    "medium": 1.05, "medium_close": 0.7, "close_up": 0.42, "close": 0.42, "extreme_close_up": 0.2,
}
AIM_Z = {  # aim height as a fraction of subject height
    "extreme_wide": 0.5, "wide": 0.5, "full": 0.52, "medium_full": 0.68, "american": 0.68,
    "medium": 0.78, "medium_close": 0.86, "close_up": 0.92, "close": 0.92, "extreme_close_up": 0.93,
}

res = S.get("resolution") or {}
RW = args.width or int(res.get("width") or 960)
RH = args.height or int(res.get("height") or 540)
aspect = RW / RH


def subject_info(sid):
    if isinstance(sid, str) and sid in CHARS:
        ch = CHARS[sid]
        return ch["root"].matrix_world.translation.copy(), ch["height"], ch["root"].matrix_world.to_euler().z
    if isinstance(sid, list) and sid:
        pts = [CHARS[x]["root"].matrix_world.translation.copy() for x in sid if x in CHARS]
        if pts:
            c = sum(pts, Vector((0, 0, 0))) / len(pts)
            return c, max(CHARS[x]["height"] for x in sid if x in CHARS), None
    return Vector((0, 0, 0)), 1.75, None


def framing_pose(C, at_frame):
    """Camera position + aim from a declarative description."""
    scn.frame_set(at_frame)
    subj = C.get("subject")
    if isinstance(subj, str) and subj.startswith("char:"):
        subj = subj[5:]
    base, h, yaw = subject_info(subj)
    size = (C.get("shotSize") or C.get("size") or "medium").lower().replace("-", "_").replace(" ", "_")
    ext = SHOT_SIZES.get(size, 1.05) * (h / 1.75)
    if isinstance(subj, list) and len(subj) > 1:  # two-shot: widen to fit both
        pts = [CHARS[x]["root"].matrix_world.translation.copy() for x in subj if x in CHARS]
        spread = max((p - q).length for p in pts for q in pts)
        ext = max(ext, spread / aspect * 1.4)
    aim = base + Vector((0, 0, h * AIM_Z.get(size, 0.78)))
    if isinstance(subj, str) and subj in CHARS:
        aim = body_point(CHARS[subj], AIM_Z.get(size, 0.78))
    if C.get("target") is not None:
        aim = resolve_point(C["target"], aim)
        if isinstance(C["target"], str) and C["target"] in CHARS:
            aim = char_head(C["target"])
    vfov = 2 * math.atan((36.0 / aspect) / (2 * float(C.get("lens") or 35)))
    dist = (ext / 2) / math.tan(vfov / 2)
    ang = math.radians(float(C.get("angle") or 0))  # 0 frontal, 90 profile (subject's left), 180 back
    face = yaw if yaw is not None else math.pi
    heading = face + ang
    # Direction the subject looks: yaw 0 = +y → (−sin, cos).
    dirv = Vector((-math.sin(heading), math.cos(heading), 0))
    height = (C.get("height") or "eye").lower() if isinstance(C.get("height"), str) else C.get("height")
    pos = aim + dirv * dist
    if isinstance(height, (int, float)):
        pos.z = float(height)
    elif height == "low":
        pos.z = max(0.3, aim.z - dist * 0.35)
    elif height == "high":
        pos.z = aim.z + dist * 0.45
    elif height in ("overhead", "top"):
        pos = aim + Vector((0, 0.01, max(3.0, dist)))
    elif height == "ground":
        pos.z = 0.15
    ch = CHARS.get(subj) if isinstance(subj, str) else None
    if ch and ch.get("rigid") and C.get("position") is None:
        m = ch["hips"].matrix_world.to_3x3()
        along = (m @ Vector((0, 0, 1))).normalized()  # towards the head
        if abs(along.z) < 0.5:
            # Lying: "frontal" is above the face. The camera comes from the
            # feet side so the face reads upright; "angle" rolls it round the
            # body, "height" sets how steeply it looks down.
            front = (m @ Vector((0, 1, 0))).normalized()
            front = Quaternion(along, ang) @ front
            tilt = {"overhead": 0.0, "top": 0.0, "high": 0.45, "low": 1.6, "ground": 2.5}.get(height, 1.0) \
                if isinstance(height, str) else 1.0
            v = (front - along * tilt).normalized()
            if v.z < 0.08:
                v = Vector((v.x, v.y, 0.08)).normalized()
            pos = aim + v * dist
    # Over-the-shoulder: slide behind the shoulder of "ots" character.
    if C.get("ots") and C["ots"] in CHARS:
        o = CHARS[C["ots"]]
        op = o["root"].matrix_world.translation
        towards = (aim - op)
        towards.z = 0
        towards.normalize()
        side = Vector((towards.y, -towards.x, 0)) * (0.5 if (C.get("otsSide") or "right") == "right" else -0.5)
        pos = op - towards * 1.5 + side + Vector((0, 0, 1.68 * o["k"]))
    pos = _keep_inside(pos, aim, C)
    # Framing an OBJECT (a prop id / a point) means it is meant to fill the
    # frame — only a character subject gets obstacles cleared.
    tgt = C.get("target")
    if tgt is None or (isinstance(tgt, str) and tgt in CHARS):
        pos = _clear_view(pos, aim, C)
    return pos, aim


FRAMING = {}


def _char_of(ob):
    for cid in CHARS:
        if ob.name.startswith(f"{cid}_") or ob.name == f"char_{cid}":
            return cid
    return None


def _clear_view(pos, aim, C=None):
    """A solved camera must SEE its subject: if a prop / wall sits between the
    aim point and the camera, move the camera in front of the first
    obstacle and widen the lens by the same ratio (framing kept, like a DP
    stepping round a desk). Characters never count — an over-the-shoulder
    foreground is intended."""
    dg = bpy.context.evaluated_depsgraph_get()
    d = pos - aim
    dist = d.length
    if dist < 0.4:
        return pos
    dirv = d.normalized()
    # Start just outside the subject so its own head never blocks the ray.
    start = 0.3
    nearest = None
    origin = aim + dirv * start
    travelled = start
    for _ in range(8):
        hit, loc, _n, _i, ob, _m = scn.ray_cast(dg, origin, dirv, distance=dist - travelled)
        if not hit:
            break
        step = (loc - origin).length
        who = _char_of(ob)
        # A character in front of the subject blocks it too — unless it is
        # the shoulder we shoot over or a foreground the shot asks for.
        _subj = (C or {}).get("subject")
        # subject may be one id or a list of ids (a two-shot): all are allowed.
        allowed = set(((C or {}).get("foreground") or [])) | {(C or {}).get("ots")} | set(_subj if isinstance(_subj, list) else [_subj])
        if who is not None and who in allowed:
            pass
        elif not ob.name.startswith("wall_") and ob.name not in ("floor", "ceiling", "backdrop"):
            nearest = travelled + step
            break
        travelled += step + 0.01
        origin = loc + dirv * 0.01
    if nearest is None:
        return pos
    t = max(0.08, (nearest - 0.15) / dist)
    FRAMING["lens"] = max(12.0, FRAMING.get("lens", 35.0) * t)
    return aim + d * t


def _keep_inside(pos, aim, C):
    """In a room, a solved camera must stay inside the walls. Pull it in
    along the aim line and widen the lens by the same ratio, so the
    framing the author asked for survives (what a DP does in a tight set)."""
    base_lens = float(C.get("lens") or 35)
    FRAMING["lens"] = base_lens
    if set_kind != "room":
        return pos
    m = 0.3
    lo_x, hi_x, lo_y, hi_y = -W / 2 + m, W / 2 - m, -D / 2 + m, D / 2 - m
    d = pos - aim
    t = 1.0
    for comp, lo, hi in ((0, lo_x, hi_x), (1, lo_y, hi_y)):
        a, dv = aim[comp], d[comp]
        if abs(dv) < 1e-6:
            continue
        if aim[comp] + dv * t > hi:
            t = min(t, (hi - a) / dv)
        if aim[comp] + dv * t < lo:
            t = min(t, (lo - a) / dv)
    t = max(0.05, t)
    if t < 0.999:
        pos = aim + d * t
        pos.z = max(0.15, min(H - 0.15, pos.z))
        FRAMING["lens"] = max(12.0, base_lens * t)
    return pos


def _compose(pos, aim, C):
    """frame.at = [x, y] (0..1, y down): put the subject (the aim point) at
    that point of the frame instead of dead centre — thirds, lead room."""
    fr = C.get("frame") or {}
    at = fr.get("at") if isinstance(fr, dict) else None
    if not (isinstance(at, (list, tuple)) and len(at) == 2):
        return aim
    lens_mm = FRAMING.get("lens") or float(C.get("lens") or 35)
    tx = 18.0 / lens_mm
    ty = tx / aspect
    hx = (float(at[0]) - 0.5) * 2 * tx
    vy = (0.5 - float(at[1])) * 2 * ty
    d = aim - pos
    dist = d.length
    if dist < 1e-4:
        return aim
    yaw = math.atan2(d.y, d.x) + math.atan(hx)
    pitch = math.asin(max(-1.0, min(1.0, d.z / dist))) - math.atan(vy)
    f = Vector((math.cos(pitch) * math.cos(yaw), math.cos(pitch) * math.sin(yaw), math.sin(pitch)))
    return pos + f * dist


def explicit_or_framed(C, at_frame):
    if C.get("position") is not None:
        FRAMING["lens"] = float(C.get("lens") or 35)
        pos = v3(C["position"], 1.6)
        tg = C.get("target")
        tob = bpy.data.objects.get(f"prop_{tg}") if isinstance(tg, str) else None
        if isinstance(tg, str) and (tg in CHARS or tg.startswith("char:") or tob is not None):
            # Someone / something that moves is aimed at where it is WHEN the
            # shot starts (it was read wherever the build last left the clock:
            # the end of the scene, or the stage's playhead).
            scn.frame_set(at_frame)
        aim = resolve_point(tg, None)
        if tob is not None and tg not in CHARS:
            aim = tob.matrix_world.translation.copy()
        if isinstance(tg, str) and tg in CHARS:
            aim = char_head(tg)
        if aim is None:
            aim = pos + Vector((0, 4, 0))
        return pos, _compose(pos, aim, C)
    pos, aim = framing_pose(C, at_frame)
    return pos, _compose(pos, aim, C)



def build_camera(SHOT, reuse=None):
    """One camera (+ aim target) animated for SHOT's window. REUSE: the
    shot's (camera, aim) already in the scene, keyed again in place (live
    edits): deleting and re-creating them made Blender rebuild the whole
    scene graph on every step of a drag (~50 ms each, the drag stuttered)."""
    if reuse is not None:
        cam, tgt = reuse
        cam_d = cam.data
        for id_ in (cam, cam_d, tgt):
            id_.animation_data_clear()
        cam_d.dof.use_dof = False
        cam_d.dof.focus_object = None
        trk = next((c_ for c_ in cam.constraints if c_.type == "TRACK_TO"), None) or cam.constraints.new("TRACK_TO")
    else:
        cam_d = bpy.data.cameras.new(f"cam_{SHOT['id']}")
        cam = bpy.data.objects.new(f"cam_{SHOT['id']}", cam_d)
        link(cam)
        tgt = empty(f"cam_target_{SHOT['id']}")
        trk = cam.constraints.new("TRACK_TO")
    cam_d.sensor_fit = "HORIZONTAL"
    cam_d.sensor_width = 36.0
    cam_d.clip_start = 0.05
    cam_d.clip_end = 500
    trk.target = tgt
    trk.track_axis = "TRACK_NEGATIVE_Z"
    trk.up_axis = "UP_Y"

    C = SHOT.get("camera") or {}
    lens = float(C.get("lens") or 35)
    cam_d.lens = lens

    s_ms = int(SHOT.get("startMs") or 0)
    e_ms = s_ms + int(SHOT.get("durationMs") or 3000)
    f_s, f_e = ms_to_frame(s_ms), ms_to_frame(e_ms)
    # A shot trimmed on the montage keeps the camera of the window it was
    # staged for (camWindow): its move is solved over that window and the
    # shot only shows its part of it.
    cw = SHOT.get("camWindow")
    w_s, w_e = s_ms, e_ms
    if isinstance(cw, (list, tuple)) and len(cw) == 2:
        w_s, w_e = int(cw[0]), int(cw[0]) + max(200, int(cw[1]))
    f_ws, f_we = ms_to_frame(w_s), ms_to_frame(w_e)

    keys_ = SHOT.get("keyframes") or C.get("keyframes")
    if keys_ and all(isinstance(k_.get("position"), (list, tuple)) and isinstance(k_.get("target"), (list, tuple))
                     and k_.get("lens") for k_ in keys_):
        # Every key says where the camera is, where it looks and its lens:
        # no framing to work out (it moved the clock to the shot's start,
        # and the whole world was evaluated there and back on every step of
        # a drag on the stage).
        pos0, aim0 = v3(keys_[0]["position"], 1.6), v3(keys_[0]["target"], 1.6)
    else:
        pos0, aim0 = explicit_or_framed(C, f_ws)
        if C.get("position") is None and FRAMING.get("lens"):
            lens = FRAMING["lens"]


    # Zoom keyed by hand on the stage: lens keys of their own, apart from
    # the pose keys (which then leave the focal length alone).
    LK = [(ms_to_frame(s_ms + int(x.get("t") or 0)), float(x["mm"])) for x in _lane_fit(C.get("lensKeys"), "mm", e_ms - s_ms)
          if isinstance(x, dict) and isinstance(x.get("mm"), (int, float)) and x["mm"] > 0]

    def place(p, a, lens_mm, frame):
        cam.location = p
        tgt.location = a
        cam.keyframe_insert("location", frame=frame)
        tgt.keyframe_insert("location", frame=frame)
        if not LK:
            cam_d.lens = lens_mm
            cam_d.keyframe_insert("lens", frame=frame)


    # Follow mode re-frames on the subject every few frames (tracking shot).
    move = SHOT.get("move") or C.get("move") or {}
    if isinstance(move, str):
        move = {"type": move}
    mtype = (move.get("type") or "static").lower().replace("-", "_")
    amount = move.get("amount")
    keys = SHOT.get("keyframes") or C.get("keyframes")

    kfocus = []  # (frame, metres): focus pulled by hand on the stage
    if keys:
        # Fully explicit camera path (ms relative to the shot start).
        for kf in keys:
            fr = ms_to_frame(s_ms + int(kf.get("t") or kf.get("ms") or 0))
            p, a = explicit_or_framed({**C, **kf}, fr)
            place(p, a, float(kf.get("lens") or lens), fr)
            if isinstance(kf.get("focus"), (int, float)) and kf["focus"] > 0:
                kfocus.append((fr, float(kf["focus"])))
    elif mtype in ("follow", "track", "tracking"):
        step = max(2, int(FPS / 4))
        fr = f_ws
        while fr <= f_we:
            p, a = framing_pose(C, fr)
            place(p, a, FRAMING.get("lens", lens), fr)
            fr += step
        p, a = framing_pose(C, f_we)
        place(p, a, FRAMING.get("lens", lens), f_we)
    else:
        place(pos0, aim0, lens, f_ws)
        p1, a1, l1 = pos0.copy(), aim0.copy(), lens
        # Real camera moves have a SPEED, not a destination: "dolly in muy
        # lento" over 3.5 s travels ~25 cm, not a third of the way to the
        # subject. Defaults to "slow"; an explicit "amount" still wins.
        dur_s = max(0.2, (w_e - w_s) / 1000.0)
        spd = str(move.get("speed") or "slow").lower().replace("-", "_").replace(" ", "_")
        M_PER_S = {"very_slow": 0.07, "muy_lento": 0.07, "slow": 0.18, "lento": 0.18,
                   "medium": 0.4, "medio": 0.4, "fast": 0.9, "rapido": 0.9, "rápido": 0.9}
        DEG_PER_S = {"very_slow": 2.5, "muy_lento": 2.5, "slow": 6.0, "lento": 6.0,
                     "medium": 14.0, "medio": 14.0, "fast": 30.0, "rapido": 30.0, "rápido": 30.0}
        # ...and a dolly's travel scales with how close we already are: a "slow"
        # push on a medium shot is ~20% of the distance, not 70 cm.
        FRAC = {"very_slow": 0.1, "muy_lento": 0.1, "slow": 0.2, "lento": 0.2,
                "medium": 0.35, "medio": 0.35, "fast": 0.55, "rapido": 0.55, "rápido": 0.55}
        travel = min(M_PER_S.get(spd, 0.18) * dur_s, (aim0 - pos0).length * FRAC.get(spd, 0.2))
        turn = DEG_PER_S.get(spd, 6.0) * dur_s
        fwd = (aim0 - pos0)
        dist = fwd.length
        fwd_n = fwd.normalized()
        right = Vector((fwd_n.y, -fwd_n.x, 0)).normalized()
        if mtype in ("dolly_in", "push_in"):
            p1 = pos0 + fwd_n * (float(amount) if amount else min(travel, dist * 0.6))
        elif mtype in ("dolly_out", "pull_out", "pull_back"):
            p1 = pos0 - fwd_n * (float(amount) if amount else travel)
        elif mtype in ("truck_left", "truck_right"):
            d = float(amount or travel) * (-1 if mtype == "truck_left" else 1)
            p1 , a1 = pos0 + right * d, aim0 + right * d
        elif mtype in ("pan_left", "pan_right", "tilt_up", "tilt_down"):
            ang = math.radians(float(amount or (turn if mtype.startswith("pan") else turn * 0.6)))
            rel = aim0 - pos0
            if mtype.startswith("pan"):
                rel.rotate(Euler((0, 0, ang if mtype == "pan_left" else -ang)))
                a1 = pos0 + rel
            else:
                a1 = aim0 + Vector((0, 0, math.tan(ang) * dist * (1 if mtype == "tilt_up" else -1)))
        elif mtype in ("crane_up", "crane_down", "pedestal_up", "pedestal_down"):
            d = float(amount or travel) * (1 if mtype.endswith("up") else -1)
            p1 = pos0 + Vector((0, 0, d))
            p1.z = max(0.2, p1.z)
        elif mtype in ("orbit_left", "orbit_right", "arc_left", "arc_right"):
            ang = math.radians(float(amount or turn)) * (1 if mtype.endswith("left") else -1)
            rel = pos0 - aim0
            rel.rotate(Euler((0, 0, ang)))
            p1 = aim0 + rel
        elif mtype in ("zoom_in", "zoom_out"):
            zf = float(amount or (1.0 + travel / max(0.5, dist)))
            l1 = lens * (zf if mtype == "zoom_in" else 1 / zf)
        # Never drive into the subject: it may walk towards camera while we
        # dolly in. Keep at least half the opening distance to where it ENDS.
        subj_id = C.get("subject") if isinstance(C.get("subject"), str) else None
        if subj_id in CHARS and mtype in ("dolly_in", "push_in", "truck_left", "truck_right", "crane_up", "crane_down"):
            scn.frame_set(f_ws)
            head_start = char_head(subj_id)
            scn.frame_set(f_we)
            head_end = char_head(subj_id)
            # The subject moved during the shot: the aim travels with it.
            a1 = a1 + (head_end - head_start)
            min_d = max(0.6, 0.5 * dist)
            gap = p1 - head_end
            gap.z = 0
            if gap.length < min_d:
                back_dir = (pos0 - head_end)
                back_dir.z = 0
                back_dir = back_dir.normalized() if back_dir.length > 1e-4 else -fwd_n
                p1 = Vector((head_end.x, head_end.y, p1.z)) + back_dir * min_d
            scn.frame_set(f_ws)
        if mtype != "static":
            place(p1, a1, l1, f_we)
        if mtype == "handheld" or move.get("handheld"):
            for ob in (cam, tgt):
                if ob.animation_data is None:
                    ob.keyframe_insert("location", frame=f_ws)
            try:
                for fc in fcurves_of(tgt):
                    mod = fc.modifiers.new("NOISE")
                    mod.scale = 18
                    mod.strength = 0.06
            except Exception:
                pass

    for fr_, mm_ in LK:
        cam_d.lens = mm_
        cam_d.keyframe_insert("lens", frame=fr_)

    # Constant speed like a dolly on rails; "ease": true for a soft start/stop.
    interp = "BEZIER" if (move.get("ease") or keys or mtype in ("follow", "track", "tracking")) else "LINEAR"
    set_key_interp(cam, interp)
    set_key_interp(tgt, interp)
    try:
        set_key_interp(cam_d, interp)
    except Exception:
        pass

    # Depth of field (focus on the subject / target).
    focus = C.get("focus")
    fdist = C.get("focusDistance")
    for fk in _lane_fit(C.get("focusKeys"), "d", int(SHOT.get("durationMs") or 3000)):  # focus pulled by hand on the stage
        if isinstance(fk, dict) and isinstance(fk.get("d"), (int, float)) and fk["d"] > 0:
            kfocus.append((ms_to_frame(s_ms + int(fk.get("t") or 0)), float(fk["d"])))
    if C.get("dof") or (move.get("dof")) or focus or fdist or kfocus:
        cam_d.dof.use_dof = True
        cam_d.dof.aperture_fstop = float(C.get("fstop") or 2.0)
        if kfocus:
            # Keyed on the camera's keyframes: a focus pull in metres.
            for fr_, d_ in kfocus:
                cam_d.dof.focus_distance = max(0.1, d_)
                cam_d.dof.keyframe_insert("focus_distance", frame=fr_)
        elif isinstance(fdist, (int, float)) and fdist > 0 and not (isinstance(focus, list) and focus):
            # Set by hand on the stage: a fixed distance in metres.
            cam_d.dof.focus_distance = max(0.1, float(fdist))
        elif isinstance(focus, list) and focus:
            # Rack focus: [{t: ms from shot start, target: char | prop | [x,y,z]}]
            for fk in focus:
                fr_ = ms_to_frame(s_ms + int(fk.get("t") or 0))
                scn.frame_set(fr_)
                tp = fk.get("target")
                pt = char_head(tp) if isinstance(tp, str) and tp in CHARS else resolve_point(tp, None)
                if pt is None:
                    continue
                cam_d.dof.focus_distance = max(0.1, (pt - cam.matrix_world.translation).length)
                cam_d.dof.keyframe_insert("focus_distance", frame=fr_)
        else:
            # "focus" may also name ONE target ("hermana", "basket"): same as focusOn.
            ft = C.get("focusOn") or (focus if isinstance(focus, str) else None)
            if isinstance(ft, str) and ft in CHARS:
                fo = CHARS[ft]["neck"]
            elif isinstance(ft, str) and bpy.data.objects.get(f"prop_{ft}"):
                fo = bpy.data.objects.get(f"prop_{ft}")
            else:
                fo = tgt
            cam_d.dof.focus_object = fo
    return cam


CAMS = {j["shot"]: build_camera(_by_id[j["shot"]]) for j in JOBS}
scn.camera = CAMS[JOBS[0]["shot"]]


def _key_shape():
    """Keys of the script's dict state (and of its dict entries): what the
    animation sections leave, so a hot re-animation tells what the later
    sections added (kept) from what the old animation added (dropped)."""
    out = {}
    for k_ in (_ANIM_SNAP or {}).get("py", {}) if args.live else ():
        v_ = globals().get(k_)
        if isinstance(v_, dict):
            out[k_] = (set(v_), {kk: set(vv) for kk, vv in v_.items() if isinstance(vv, dict)})
    return out


_A_END_KEYS = _key_shape() if args.live else {}

# ───────────────────────────────────────────── one place at a time ──
# A sequence is ONE world holding all its places, far apart. Each shot shows
# only ITS place (set, people, objects): the others are hidden, so the file
# reads as that one place, and the next shot in another place swaps them
# (user, 21/12/2026: "dando la falsa sensación de que el fichero 3D solo
# contiene ese escenario"). A place is the main set or a prop with
# "locationId"; everything else goes to the place it stands in.
PLACES = {}      # key -> (collection, centre xy)
SHOT_PLACE = {}  # shot id -> key
_PLACE_SHOWN = [None]
# Everything a place is lit by is ITS OWN (user, 21/12/2026: "ningún escenario
# debe compartir luz ni nada con otro; comparten el fichero solo para que
# cambiar de escena sea rápido"): its sun, its fill, its world (sky / ambient)
# and its scene key rig. key -> {"sun", "fill", "world", "preset", "extent"}
PLACE_LIGHT = {}


def _xy(v):
    return Vector((v.x, v.y, 0.0))


def _tree_centre(root):
    cs = []
    for o in [root] + list(root.children_recursive):
        if o.type == "MESH" and not o.name.startswith("sky_dome"):
            cs += [o.matrix_world @ Vector(c) for c in o.bound_box]
    if not cs:
        return _xy(root.matrix_world.translation)
    lo = Vector((min(c.x for c in cs), min(c.y for c in cs), 0.0))
    hi = Vector((max(c.x for c in cs), max(c.y for c in cs), 0.0))
    return (lo + hi) / 2


def _build_places():
    roots = {}
    if SET_MODEL:  # (holder, min, max)
        roots["set"] = SET_MODEL[0]
    for p in SETD.get("props") or []:
        ob = bpy.data.objects.get(f"prop_{p.get('id')}")
        if p.get("locationId") and ob is not None and ob.parent is None:
            roots[f"prop_{p.get('id')}"] = ob
    if len(roots) < 2:
        return
    bpy.context.view_layer.update()
    centre = {k: _tree_centre(r) for k, r in roots.items()}
    if "set" not in centre:
        centre["set"] = Vector((0.0, 0.0, 0.0))

    def nearest(v):
        return min(centre, key=lambda k: (centre[k] - _xy(v)).length)

    # Where each free thing stands: a character where it first acts, a prop
    # where it starts, anything else where it is.
    first = {}
    for a in acts:
        first.setdefault(a.get("character"), ms_to_frame(a.get("startMs")))
        if isinstance(a.get("prop"), str):
            first.setdefault(f"prop_{a['prop']}", ms_to_frame(a.get("startMs")))
    keep_fr = scn.frame_current
    owner = {}
    for o in list(scn.collection.objects):
        if o.parent is not None or o.name.startswith(("cam_", "shot_")) or o.type in ("CAMERA",):
            continue
        if o.type == "LIGHT" and o.data.type == "SUN":
            # The scene's own sun is the main set's: other places get theirs.
            owner[o] = "set"
            continue
        if o.name == "fill" and o.type == "LIGHT":
            owner[o] = "set"
            continue
        k = next((k for k, r in roots.items() if r is o), None)
        if k is None:
            if any(o is CAMS.get(s) for s in CAMS) or o.name.startswith("cam_target_"):
                continue
            cid = next((c for c, ch in CHARS.items() if ch["root"] is o), None)
            if cid is not None:
                scn.frame_set(first.get(cid, 1))
            else:
                scn.frame_set(first.get(o.name, keep_fr))
            if o.type == "MESH":
                # Something spanning several places (the scene's own ground)
                # is the MAIN set's: no place shares anything with another,
                # each stands on its own set's ground.
                cs = [o.matrix_world @ Vector(c) for c in o.bound_box]
                lo = Vector((min(c.x for c in cs), min(c.y for c in cs), 0.0))
                hi = Vector((max(c.x for c in cs), max(c.y for c in cs), 0.0))
                if sum(1 for c in centre.values() if lo.x <= c.x <= hi.x and lo.y <= c.y <= hi.y) >= 2:
                    owner[o] = "set"
                    continue
            k = nearest(o.matrix_world.translation)
        owner[o] = k
    scn.frame_set(keep_fr)
    for k in centre:
        co = bpy.data.collections.new(f"place_{k}")
        scn.collection.children.link(co)
        PLACES[k] = (co, centre[k])
    for o, k in owner.items():
        co = PLACES[k][0]
        for x in [o] + list(o.children_recursive):
            for c in list(x.users_collection):
                c.objects.unlink(x)
            co.objects.link(x)
    # The main set keeps the scene's lighting; every other place gets its own
    # from its prop's "lighting" (same form as the scene's; the scene's
    # preset when it has none).
    PLACE_LIGHT["set"] = {"sun": bpy.data.objects.get("sun"), "fill": bpy.data.objects.get("fill"),
                          "world": scn.world, "preset": preset, "extent": None}
    for p in SETD.get("props") or []:
        k = f"prop_{p.get('id')}"
        if k in roots:
            PLACE_LIGHT[k] = _place_lighting(k, p.get("lighting") or L, roots[k])
    for sh in shots:
        t = (sh.get("camera") or {}).get("target")
        if isinstance(t, (list, tuple)) and len(t) >= 2 and not isinstance(t[0], str):
            pt = Vector((float(t[0]), float(t[1]), 0.0))
        else:
            tob = bpy.data.objects.get(f"cam_target_{sh.get('id')}")
            cam = CAMS.get(sh.get("id"))
            if tob is None and cam is None:
                continue
            scn.frame_set(ms_to_frame(int(sh.get("startMs") or 0) + int(sh.get("durationMs") or 0) // 2))
            pt = (tob or cam).matrix_world.translation
        SHOT_PLACE[sh.get("id")] = nearest(pt)
    scn.frame_set(keep_fr)


def _set_ambient(w_, amb):
    """lighting.ambient = { color?, strength? } (or a "#hex"): the place's
    even, shadowless fill light, exactly as asked (never dimmed after)."""
    if not amb:
        return
    if isinstance(amb, str):
        amb = {"color": amb}
    try:
        b_ = w_.node_tree.nodes.get("Background")
        for l_ in list(b_.inputs["Color"].links):
            w_.node_tree.links.remove(l_)
        b_.inputs["Color"].default_value = hex_rgba(amb.get("color") or "#808080")
        b_.inputs["Strength"].default_value = float(amb.get("strength") if amb.get("strength") is not None else 0.5)
        w_["_ambient"] = True
    except Exception as e:
        print(f"[scene3d] ambient: {e}", file=sys.stderr)


def _extra_lights(specs, prefix, coll=None):
    """lighting.lights: the scene's / place's own lamps, as many as wanted."""
    out = []
    for i, extra in enumerate(specs or []):
        if not isinstance(extra, dict):
            continue
        ld = bpy.data.lights.new(f"{prefix}{i}", (extra.get("type") or "POINT").upper())
        ld.energy = float(extra.get("energy") or 200)
        ld.color = hex_rgba(extra.get("color") or "#ffffff")[:3]
        lo = bpy.data.objects.new(f"{prefix}{i}", ld)
        if coll is not None:
            coll.objects.link(lo)
        else:
            link(lo)
        lo.location = v3(extra.get("position"), 2.5)
        if extra.get("target") is not None:
            t = resolve_point(extra["target"])
            if t is not None:
                lo.rotation_euler = (Vector(t) - lo.location).to_track_quat("-Z", "Y").to_euler()
        out.append(lo)
    return out


def _place_lighting(k, Lk, root):
    """A place's own light: a sun (and a ceiling fill indoors) in its own
    collection, and its own world (sky colour / ambient), switched in with it."""
    if isinstance(Lk, str):
        Lk = {"preset": Lk}
    pr = (Lk.get("preset") or "day").lower()
    se_, sc_, el_, az_, wc_, ws_ = PRESETS.get(pr, PRESETS["day"])
    if Lk.get("azimuth") is not None:
        az_ = float(Lk["azimuth"])
    if Lk.get("elevation") is not None:
        el_ = float(Lk["elevation"])
    co = PLACES[k][0]
    sd = bpy.data.lights.new(f"sun_{k}", "SUN")
    sd.energy = se_ * float(Lk.get("intensity") or 1.0)
    sd.color = hex_rgba(Lk.get("color") or sc_)[:3]
    sd.angle = math.radians(2.0 if pr != "overcast" else 25)
    so = bpy.data.objects.new(f"sun_{k}", sd)
    co.objects.link(so)
    so.rotation_euler = Euler((math.radians(90 - el_), 0, math.radians(az_)))
    w_ = bpy.data.worlds.new(f"world_{k}")
    w_.use_nodes = True
    b_ = w_.node_tree.nodes.get("Background")
    b_.inputs["Color"].default_value = hex_rgba(Lk.get("sky") or wc_)
    b_.inputs["Strength"].default_value = ws_
    if pr in DAYLIGHT:
        try:
            sk = w_.node_tree.nodes.new("ShaderNodeTexSky")
            sk.sky_type = "NISHITA"
            sk.sun_disc = False
            sk.sun_elevation = math.radians(max(2.0, el_))
            sk.sun_rotation = math.radians(az_)
            sk.dust_density = 1.5 if pr in ("golden_hour", "sunset") else 0.8
            w_.node_tree.links.new(sk.outputs["Color"], b_.inputs["Color"])
            b_.inputs["Strength"].default_value = {"overcast": 0.5, "golden_hour": 0.3, "sunset": 0.25}.get(pr, 0.26)
            sd.energy = {"overcast": 0.9, "golden_hour": 3.6, "sunset": 3.0}.get(pr, 5.0) * float(Lk.get("intensity") or 1.0)
        except Exception as e:
            print(f"[scene3d] place sky {k}: {e}", file=sys.stderr)
    # Its size, for a fill that covers it (indoors only).
    cs = [x.matrix_world @ Vector(c) for x in [root] + list(root.children_recursive)
          if x.type == "MESH" and not x.name.startswith("sky_dome") for c in x.bound_box]
    if cs:
        lo_ = Vector((min(c.x for c in cs), min(c.y for c in cs), min(c.z for c in cs)))
        hi_ = Vector((max(c.x for c in cs), max(c.y for c in cs), max(c.z for c in cs)))
    else:
        lo_ = hi_ = root.matrix_world.translation.copy()
    fo = None
    if pr.startswith("interior"):
        fd_ = bpy.data.lights.new(f"fill_{k}", "AREA")
        fd_.energy = 120
        fd_.size = max(2.0, min(12.0, max(hi_.x - lo_.x, hi_.y - lo_.y) * 0.6))
        fd_.color = hex_rgba(sc_)[:3]
        fd_.use_shadow = False
        fo = bpy.data.objects.new(f"fill_{k}", fd_)
        co.objects.link(fo)
        fo.location = ((lo_.x + hi_.x) / 2, (lo_.y + hi_.y) / 2, min(hi_.z, lo_.z + 3.0) - 0.05)
    _set_ambient(w_, Lk.get("ambient"))
    _extra_lights(Lk.get("lights"), f"light_{k}_", co)
    return {"sun": so, "fill": fo, "world": w_, "preset": pr, "extent": (lo_, hi_)}


def _place_of_shot(sh):
    """The place shot SH films (nearest place to what its camera looks at)."""
    if not PLACES:
        return None
    t = (sh.get("camera") or {}).get("target")
    if isinstance(t, (list, tuple)) and len(t) >= 2 and not isinstance(t[0], str):
        pt = Vector((float(t[0]), float(t[1]), 0.0))
    else:
        ob = bpy.data.objects.get(f"cam_target_{sh.get('id')}") or CAMS.get(sh.get("id"))
        if ob is None:
            return None
        keep = scn.frame_current
        scn.frame_set(ms_to_frame(int(sh.get("startMs") or 0) + int(sh.get("durationMs") or 0) // 2))
        pt = ob.matrix_world.translation.copy()
        scn.frame_set(keep)
    return min(PLACES, key=lambda k: (PLACES[k][1] - _xy(pt)).length)


def _show_place(sid):
    """Show only the place shot SID is filmed in (no-op when it is shown):
    its set, people, objects, lights and its world (sky, ambient)."""
    k = SHOT_PLACE.get(sid)
    if k is None or k == _PLACE_SHOWN[0]:
        return
    _PLACE_SHOWN[0] = k
    for k2, (co, _c) in PLACES.items():
        co.hide_viewport = k2 != k
        co.hide_render = k2 != k
    w_ = (PLACE_LIGHT.get(k) or {}).get("world")
    if w_ is not None and scn.world is not w_:
        scn.world = w_
    # Live: the stage must draw the place it now shows (a frame drawn just
    # before the switch left it black: user, 23/12/2026).
    lv_ = globals().get("LIVE")
    if isinstance(lv_, dict):
        lv_["dirty"] = max(lv_.get("dirty", 0), 2)
        lv_["place_at"] = time.time()



# ───────────────────────────────────────────────────────── lighting ──

L = S.get("lighting") or {}
if isinstance(L, str):
    L = {"preset": L}
preset = (L.get("preset") or "day").lower()
PRESETS = {
    #            sun energy, sun colour, elev°, azim°, world colour, world strength
    "day":          (3.5, "#fff4e6", 55, 30, "#a9c0d8", 0.8),
    "overcast":     (1.0, "#e8ecf0", 70, 0, "#c4c9ce", 1.2),
    "golden_hour":  (3.0, "#ffb06a", 12, 60, "#e8b48a", 0.6),
    "sunset":       (2.5, "#ff8a4a", 6, 75, "#d0806a", 0.5),
    "night":        (0.25, "#8aa0d0", 40, -40, "#101828", 0.15),
    "interior_warm": (0.8, "#ffd9a8", 40, 20, "#4a3c30", 0.35),
    "interior_cool": (0.8, "#d8e6ff", 40, 20, "#30384a", 0.35),
    "rembrandt":    (2.5, "#ffe2c0", 40, 45, "#1a1612", 0.08),
    "noir":         (3.0, "#e8e8e8", 25, 80, "#050505", 0.03),
    "studio":       (2.0, "#ffffff", 50, 35, "#808080", 0.6),
}
se, sc, elev, azim, wc, ws = PRESETS.get(preset, PRESETS["day"])
if L.get("azimuth") is not None:
    azim = float(L["azimuth"])
if L.get("elevation") is not None:
    elev = float(L["elevation"])
sun_d = bpy.data.lights.new("sun", "SUN")
sun_d.energy = se * float(L.get("intensity") or 1.0)
sun_d.color = hex_rgba(L.get("color") or sc)[:3]
sun_d.angle = math.radians(2.0 if preset not in ("overcast",) else 25)
sun = bpy.data.objects.new("sun", sun_d)
link(sun)
sun.rotation_euler = Euler((math.radians(90 - elev), 0, math.radians(azim)))

world = bpy.data.worlds.new("world")
scn.world = world
world.use_nodes = True
bg = world.node_tree.nodes.get("Background")
bg.inputs["Color"].default_value = hex_rgba(L.get("sky") or wc)
bg.inputs["Strength"].default_value = ws
# Daylight = a PHYSICAL sky (Nishita) + the sun at the matching elevation, so
# ambient and key come from the same believable day — not a flat colour.
DAYLIGHT = {"day", "overcast", "golden_hour", "sunset", "studio"}
SKY = None
hdri = L.get("hdri") or SETD.get("hdri")
if CARD_OBJ:
    # The camera sees an even grey surround; reflections see a near-black
    # studio, so a dark glossy object stays dark with crisp highlights from
    # the softboxes (as in a product photo) instead of mirroring the grey.
    bg.inputs["Color"].default_value = hex_rgba("#9c9c9c")
    bg.inputs["Strength"].default_value = 0.9
    try:
        wnt = world.node_tree
        dark = wnt.nodes.new("ShaderNodeBackground")
        dark.inputs["Color"].default_value = hex_rgba("#202020")
        dark.inputs["Strength"].default_value = 0.35
        lp = wnt.nodes.new("ShaderNodeLightPath")
        mix = wnt.nodes.new("ShaderNodeMixShader")
        wout = wnt.nodes.get("World Output")
        wnt.links.new(lp.outputs["Is Camera Ray"], mix.inputs[0])
        wnt.links.new(dark.outputs["Background"], mix.inputs[1])
        wnt.links.new(bg.outputs["Background"], mix.inputs[2])
        wnt.links.new(mix.outputs[0], wout.inputs["Surface"])
    except Exception as e:
        print(f"[scene3d] card world: {e}", file=sys.stderr)
    sun_d.energy = 1.5
if preset in DAYLIGHT and not hdri and not CARD_OBJ:
    try:
        SKY = world.node_tree.nodes.new("ShaderNodeTexSky")
        SKY.sky_type = "NISHITA"
        SKY.sun_disc = False
        SKY.sun_elevation = math.radians(max(2.0, elev))
        SKY.sun_rotation = math.radians(azim)
        SKY.air_density = 1.0
        SKY.dust_density = 1.5 if preset in ("golden_hour", "sunset") else 0.8
        SKY.ozone_density = 1.0
        world.node_tree.links.new(SKY.outputs["Color"], bg.inputs["Color"])
        bg.inputs["Strength"].default_value = {"overcast": 0.5, "golden_hour": 0.3, "sunset": 0.25}.get(preset, 0.26)
        sun_d.energy = {"overcast": 0.9, "golden_hour": 3.6, "sunset": 3.0}.get(preset, 5.0) * float(L.get("intensity") or 1.0)
        if preset not in ("golden_hour", "sunset"):
            sun_d.color = hex_rgba("#fff1dc")[:3]  # warm direct sun vs the cool sky fill
        if set_kind == "room":
            # Indoors only a fraction of the sky reaches in (through the
            # windows) — without GI nothing else would block it.
            bg.inputs["Strength"].default_value *= 0.35
            sun_d.energy *= 0.6
        sun_d.angle = math.radians(1.2)
        try:
            sun_d.shadow_filter_radius = 8.0 if preset == "overcast" else 4.0
            sun_d.use_shadow_jitter = False
        except Exception:
            pass
    except Exception as e:
        SKY = None
        print(f"[scene3d] sky: {e}", file=sys.stderr)
if hdri:
    try:
        env = world.node_tree.nodes.new("ShaderNodeTexEnvironment")
        env.image = bpy.data.images.load(hdri, check_existing=True)
        world.node_tree.links.new(env.outputs["Color"], bg.inputs["Color"])
        bg.inputs["Strength"].default_value = float(L.get("hdriStrength") or 1.0)
    except Exception as e:
        print(f"[scene3d] hdri load failed: {e}", file=sys.stderr)

if preset.startswith("interior") or set_kind == "room":
    # Soft fill from the ceiling so interiors are never pitch black.
    area_d = bpy.data.lights.new("fill", "AREA")
    area_d.energy = 120 * (0.4 if preset in ("night", "noir", "rembrandt") else 1.0)
    area_d.size = max(W, D) * 0.6
    area_d.color = hex_rgba(sc)[:3]
    area_d.use_shadow = False  # fill light: shapes, never a (noisy, huge-area) shadow
    area = bpy.data.objects.new("fill", area_d)
    link(area)
    area.location = (0, 0, H - 0.05)

if CARD_OBJ:
    # Product-shot lighting sized to the object: a big soft key, a fill on
    # the other side, a rim from behind and a soft light from below so the
    # underside never goes black. Dark, glossy objects read through these
    # reflections.
    bpy.context.view_layer.update()
    lo_c, hi_c = [1e9] * 3, [-1e9] * 3
    for ob in scn.objects:
        if ob.type != "MESH":
            continue
        for c in ob.bound_box:
            w = ob.matrix_world @ Vector(c)
            for k in range(3):
                lo_c[k] = min(lo_c[k], w[k])
                hi_c[k] = max(hi_c[k], w[k])
    if lo_c[0] > hi_c[0]:
        lo_c, hi_c = [-0.5, -0.5, 0.0], [0.5, 0.5, 1.0]
    ctr = Vector([(lo_c[k] + hi_c[k]) / 2 for k in range(3)])
    rad = max(0.05, max(hi_c[k] - lo_c[k] for k in range(3)) / 2)
    for name, (az, el, dist, power, size) in {
        "key":   (35, 40, 3.0, 1.0, 1.6),
        "fill":  (-60, 20, 3.2, 0.45, 2.2),
        "rim":   (170, 35, 3.0, 0.7, 1.2),
        "under": (0, -60, 3.0, 0.45, 2.0),
    }.items():
        ld = bpy.data.lights.new(f"card_{name}", "AREA")
        ld.size = rad * size
        ld.energy = power * 60 * (rad * dist) ** 2  # same light at any object size; low, so a black object stays black
        ld.color = (1.0, 1.0, 1.0)
        try:
            ld.use_shadow = name == "key"
        except Exception:
            pass
        lo = bpy.data.objects.new(f"card_{name}", ld)
        link(lo)
        a, e = math.radians(az), math.radians(el)
        lo.location = ctr + Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e))) * rad * dist
        lo.rotation_euler = (ctr - lo.location).to_track_quat("-Z", "Y").to_euler()

for i, extra in enumerate(L.get("lights") or []):
    ld = bpy.data.lights.new(f"light{i}", (extra.get("type") or "POINT").upper())
    ld.energy = float(extra.get("energy") or 200)
    ld.color = hex_rgba(extra.get("color") or "#ffffff")[:3]
    lo = bpy.data.objects.new(f"light{i}", ld)
    link(lo)
    lo.location = v3(extra.get("position"), 2.5)
    if extra.get("target") is not None:
        t = resolve_point(extra["target"])
        if t is not None:
            c = lo.constraints.new("TRACK_TO")
            te = empty(f"light{i}_t", t)
            c.target = te
            c.track_axis = "TRACK_NEGATIVE_Z"
            c.up_axis = "UP_Y"
if not CARD_OBJ:
    _set_ambient(world, L.get("ambient"))

# ───────────────────────────────────────────── blender layers (agent) ──
# scene.blender = [{ id, label?, code }]: Blender Python the agent wrote,
# SAVED in the scene and run here on EVERY build (stage, sheets, renders,
# the video reference), after everything else so it has the last word. The
# agent works in Blender directly and nothing it does is lost on a rebuild.
# A layer that fails is skipped (the rest of the scene still builds) and its
# error is written next to the snapshot for the tools to hand back.


def _layer_ns(anchor=None):
    # A layer tied to actions (ANCHOR: [{action, at, span?}], or one) moves
    # with them: the times its code says are those of when it was written,
    # when each action started at AT. A layer may animate several moments:
    # each tie covers the written times in its SPAN [from, to] (none = the
    # nearest), and they move by as much as its action has moved since.
    ties_ = anchor if isinstance(anchor, list) else ([anchor] if isinstance(anchor, dict) else [])
    starts_ = {a_.get("id"): a_.get("startMs") for a_ in (S.get("actions") or []) if a_.get("id")}
    moves_ = []
    for t_ in ties_:
        if not isinstance(t_, dict) or not t_.get("action"):
            continue
        if t_["action"] not in starts_:
            raise RuntimeError(f"tied to action {t_['action']}, which is no longer in the scene")
        at_ = float(t_.get("at") or 0)
        sp_ = t_.get("span") if isinstance(t_.get("span"), list) and len(t_["span"]) == 2 else [at_, at_]
        moves_.append((float(sp_[0]), float(sp_[1]), float(starts_[t_["action"]] or 0) - at_))

    def _t(ms):
        # The tie whose stretch of written times holds MS (SPAN), else the
        # nearest one.
        if not moves_:
            return float(ms)
        x_ = float(ms)
        return x_ + min(moves_, key=lambda m_: max(m_[0] - x_, x_ - m_[1], 0.0))[2]

    def prop(pid):
        return bpy.data.objects.get(f"prop_{pid}")

    def char(cid, part="root"):
        c_ = CHARS.get(cid)
        return c_.get(part) if c_ else None

    def cam(sid):
        return CAMS.get(sid)

    def frame(ms):
        return ms_to_frame(int(_t(ms)))

    def key_at(ob, path, ms, value=None):
        """Set ob.<path> (optional) and key it at scene time MS."""
        if value is not None:
            setattr(ob, path, value)
        ob.keyframe_insert(path, frame=ms_to_frame(int(_t(ms))))

    def deg(*v):
        return tuple(math.radians(float(x)) for x in v)

    def clear_keys(ob, path, ms0=None, ms1=None):
        """Drop ob's keys of PATH (every channel) between scene times ms0 and
        ms1 (all when omitted), so the layer's own keys rule that stretch."""
        ad = ob.animation_data
        act = ad.action if ad else None
        if act is None:
            return
        f0 = -1e9 if ms0 is None else ms_to_frame(int(_t(ms0)))
        f1 = 1e9 if ms1 is None else ms_to_frame(int(_t(ms1)))
        curves = []
        try:
            curves = list(act.fcurves)
        except Exception:
            for ly in getattr(act, "layers", []):
                for st in ly.strips:
                    for cb in st.channelbags:
                        curves += list(cb.fcurves)
        for fc in curves:
            if fc.data_path != path:
                continue
            for kp in [k for k in fc.keyframe_points if f0 <= k.co.x <= f1][::-1]:
                fc.keyframe_points.remove(kp)

    def hold_in_hand(ob, cid, side="R", ms0=0, ms1=None, face=None):
        """OB in the hole of CID's toy hand (side "L" / "R") from scene time
        ms0 to ms1, whatever the arm does there (keyed every 2 frames after
        the arm's own keys: call it AFTER keying the arm). Its keys outside
        stay, so it travels into the hand and back. FACE: what its front
        (a phone's screen: its thinnest side, +) shows itself to: "camera"
        (the camera of the shot on screen at each moment), a shot id, a
        point or an object; the hand turns at the wrist and the thing turns
        in the hole so it does. False when it cannot."""
        gp_ = bpy.data.objects.get(f"{cid}_grip{side}")
        info_ = _thru_info(ob, True) if ob is not None else None
        if gp_ is None or info_ is None:
            return False
        f0_ = frame(ms0)
        f1_ = frame(ms1) if ms1 is not None else scn.frame_end
        # Where it lies just before (it travels from there into the hand over
        # a moment): keyed, or it would sit in the hand all along before.
        r_ = max(1, int(0.25 * FPS))
        fp_ = max(1, int(f0_) - r_)
        _FMAP.pop(ob.name, None)
        pre_ = (Vector(_chan_at(ob, "location", fp_, False)), Euler(_chan_at(ob, "rotation_euler", fp_, False)))
        for pth_ in ("location", "rotation_euler"):
            clear_keys(ob, pth_, ms0, ms1)
        if fp_ < int(f0_):
            ob.location, ob.rotation_euler = pre_
            ob.keyframe_insert("location", frame=fp_)
            ob.keyframe_insert("rotation_euler", frame=fp_)
        prev_ = ob.rotation_euler.copy()
        frs_ = list(range(int(f0_), int(f1_), 2)) + [int(f1_)]
        _HAND_KEYED.setdefault(ob.name, []).append((int(f0_), int(f1_)))  # the hold pass leaves these
        bx_ = gp_.rotation_euler.x
        if face is not None:
            for pth_ in ("rotation_euler",):
                clear_keys(gp_, pth_, ms0, ms1)
            gp_.rotation_euler = (bx_, 0, 0)
            gp_.keyframe_insert("rotation_euler", frame=fp_)
            gp_.keyframe_insert("rotation_euler", frame=int(f1_) + r_)
        ctr_, li_, half_ = info_
        b_ = _prop_box(ob)
        ti_ = min((i for i in range(3) if i != li_), key=lambda i: b_[1][i] * abs(ob.scale[i]))

        def face_pt(f_):
            tg_ = face
            if tg_ == "camera":
                ms_ = (f_ - 1) * 1000.0 / FPS
                sh_ = next((x for x in shots if (x.get("startMs") or 0) <= ms_ < (x.get("startMs") or 0) + (x.get("durationMs") or 0)), None)
                tg_ = sh_.get("id") if sh_ else None
            if isinstance(tg_, str) and tg_ in _by_id:
                # From the shot itself: its camera may not stand there yet
                # while the layers run.
                sh_ = _by_id[tg_]
                kfs_ = [k for k in (sh_.get("keyframes") or []) if k.get("position")]
                if kfs_:
                    t_ = (f_ - 1) * 1000.0 / FPS - (sh_.get("startMs") or 0)
                    a_ = max([k for k in kfs_ if k.get("t", 0) <= t_] or kfs_[:1], key=lambda k: k.get("t", 0))
                    b_ = min([k for k in kfs_ if k.get("t", 0) >= t_] or kfs_[-1:], key=lambda k: k.get("t", 0))
                    u_ = 0.0 if b_.get("t", 0) == a_.get("t", 0) else (t_ - a_.get("t", 0)) / (b_.get("t", 0) - a_.get("t", 0))
                    return Vector(a_["position"]).lerp(Vector(b_["position"]), max(0.0, min(1.0, u_)))
                if (sh_.get("camera") or {}).get("position"):
                    return Vector(sh_["camera"]["position"])
            if isinstance(tg_, str) and tg_ in CAMS:
                return _mw_at(CAMS[tg_], f_, False).translation
            if isinstance(tg_, str):
                tg_ = bpy.data.objects.get(tg_)
            if hasattr(tg_, "matrix_world"):
                return _mw_at(tg_, f_, False).translation
            if isinstance(tg_, (list, tuple, Vector)):
                return Vector(tg_)
            return None

        for f_ in frs_:
            G_ = _mw_at(gp_, f_, False)
            P_ = face_pt(f_) if face is not None else None
            if P_ is None:
                loc_, q_ = _lego_pose(ob, G_, info_)
            else:
                # The wrist roll that best shows its front: the hole (its
                # long axis) square to the line of sight, as upright as can be.
                G0_ = _mw_at(gp_.parent, f_, False) @ gp_.matrix_parent_inverse @ Matrix.LocRotScale(
                    gp_.location, Euler((bx_, 0, 0)), gp_.scale)  # the grip with no roll
                # The hand only ROLLS about the forearm (the grip's own z),
                # always on the arm (user, 22/12/2026), never swings round.
                best_ = None
                for k_ in range(-72, 73):
                    ph_ = math.radians(k_ * 2.5)
                    Gk_ = G0_ @ Euler((0, 0, ph_)).to_matrix().to_4x4()
                    ax_ = (Gk_.to_3x3() @ Vector((0, -1, 0))).normalized()
                    v_ = (P_ - Gk_.translation).normalized()
                    sc_ = abs(ax_.dot(v_)) * 4 - abs(ax_.z) * 0.15 + abs(ph_) * 0.02
                    if best_ is None or sc_ < best_[0]:
                        best_ = (sc_, ph_, Gk_)
                _, ph_, G_ = best_
                gp_.rotation_euler = _wrist(bx_, ph_)
                gp_.keyframe_insert("rotation_euler", frame=f_)
                # Its front square to the camera, whatever the arm allows; its
                # long axis as near the hole's as that leaves (it may tilt
                # in the hole: a screen must read, user 22/12/2026).
                # Upright to the camera (a screen reads portrait), held by
                # its bottom end so its whole face shows.
                fr_ = (P_ - G_.translation).normalized()
                ax_ = Vector((0, 0, 1)) - fr_ * fr_.z
                if ax_.length < 1e-3:
                    ax_ = (G_.to_3x3() @ Vector((0, -1, 0))) - fr_ * (G_.to_3x3() @ Vector((0, -1, 0))).dot(fr_)
                ax_ = ax_.normalized()
                cols_ = [None, None, None]
                cols_[li_], cols_[ti_] = ax_, fr_
                oi_ = 3 - li_ - ti_
                cols_[oi_] = cols_[(oi_ + 1) % 3].cross(cols_[(oi_ + 2) % 3]).normalized()
                q_ = Matrix((cols_[0], cols_[1], cols_[2])).transposed().to_quaternion()
                off_ = ctr_.copy()
                off_[li_] -= half_ * 0.88
                off_ = Vector((off_.x * ob.scale.x, off_.y * ob.scale.y, off_.z * ob.scale.z))
                loc_ = G_.translation - q_.to_matrix() @ off_
            M_ = Matrix.Translation(loc_) @ q_.to_matrix().to_4x4()
            if ob.parent is not None:
                M_ = (_mw_at(ob.parent, f_, False) @ ob.matrix_parent_inverse).inverted() @ M_
            ob.location = M_.to_translation()
            ob.rotation_euler = M_.to_euler("XYZ", prev_)
            prev_ = ob.rotation_euler.copy()
            ob.keyframe_insert("location", frame=f_)
            ob.keyframe_insert("rotation_euler", frame=f_)
        return True

    return {"bpy": bpy, "math": math, "Vector": Vector, "Euler": Euler, "scn": scn, "S": S, "_G": globals(),
            "CHARS": CHARS, "CAMS": CAMS, "FPS": FPS, "prop": prop, "char": char, "cam": cam,
            "frame": frame, "key_at": key_at, "deg": deg, "clear_keys": clear_keys,
            "hold_in_hand": hold_in_hand, "wrist_roll": _wrist, "__name__": "scene_layer"}


_HAND_KEYED = {}  # prop name -> [(frame from, frame to)] a layer put in a hand itself


def _purge_cut_keys():
    """A layer's keys for a stretch taken out of the scene (clips removed:
    _clock.js layoutShots ties them far past the end): gone."""
    lim_ = ms_to_frame(5e9)
    for ob_ in list(bpy.data.objects) + list(bpy.data.materials) + list(bpy.data.lights):
        for fc_ in fcurves_of(ob_):
            for kp_ in [k_ for k_ in fc_.keyframe_points if k_.co.x > lim_][::-1]:
                fc_.keyframe_points.remove(kp_)


def _rebake_thru_holds():
    """After the Blender layers: a layer may have posed an arm that holds
    something (a phone to the mouth). What a toy hand holds stays IN its
    hole whatever the arm does (user rule, 22/12/2026: for every figure,
    always), so every one-hand hold of a long thing is keyed again from the
    arm as the layers left it."""
    for h_ in _HB:
        pr_ = h_["prop"]
        if (h_.get("thru") is None and h_.get("rim") is None) or pr_.parent is not None:
            continue
        gp_ = bpy.data.objects.get(f"{h_['ch']['id']}_grip{h_['sides'][0]}")
        if gp_ is None:
            continue
        f0_ = h_["fa"] + int(h_.get("into") or 0)
        f1_ = h_["fb"]
        if f1_ <= f0_:
            continue
        paths_ = ("location", "rotation_euler") if h_.get("thru") is not None else ("location",)
        own0_ = _HAND_KEYED.get(pr_.name) or []
        for fc_ in fcurves_of(pr_):
            if fc_.data_path in paths_:
                for kp_ in [k_ for k_ in fc_.keyframe_points if f0_ <= k_.co.x <= f1_
                            and not any(a_ - 2 <= k_.co.x <= b_ + 2 for a_, b_ in own0_)][::-1]:
                    fc_.keyframe_points.remove(kp_)
        _FMAP.pop(pr_.name, None)
        prev_ = Euler(_chan_at(pr_, "rotation_euler", f0_, False))
        own_ = _HAND_KEYED.get(pr_.name) or []
        for f_ in list(range(f0_, f1_, 2)) + [f1_]:
            if any(a_ - 2 <= f_ <= b_ + 2 for a_, b_ in own_):
                continue
            if h_.get("thru") is None:
                c_ = _rim_centre(_mw_at(gp_, f_, False).translation, _mw_at(h_["ch"]["hips"], f_, False), h_["rim"])
                pr_.location = c_ - Vector((0, 0, (pr_.get("h") or 0.2) / 2))
                pr_.keyframe_insert("location", frame=f_)
                continue
            loc_, q_ = _lego_pose(pr_, _mw_at(gp_, f_, False), h_["thru"])
            pr_.location = loc_
            pr_.rotation_euler = q_.to_euler("XYZ", prev_)
            prev_ = pr_.rotation_euler.copy()
            pr_.keyframe_insert("location", frame=f_)
            pr_.keyframe_insert("rotation_euler", frame=f_)
        set_key_interp(pr_, "LINEAR")


_LAYER_ERR = {}
for _ly in (S.get("blender") or []):
    if not isinstance(_ly, dict) or not isinstance(_ly.get("code"), str) or not _ly["code"].strip():
        continue
    _lid = str(_ly.get("id") or "layer")
    try:
        exec(compile(_ly["code"], f"blender-layer:{_lid}", "exec"), _layer_ns(_ly.get("anchor")))
        print(f"[scene3d] blender layer {_lid}: ok", flush=True)
    except Exception as _e:
        import traceback as _tb
        _fr = [f_ for f_ in _tb.extract_tb(_e.__traceback__) if f_.filename == f"blender-layer:{_lid}"]
        _ln = _fr[-1].lineno if _fr else None
        _src = _ly["code"].splitlines()[_ln - 1].strip() if _ln and _ln <= len(_ly["code"].splitlines()) else ""
        _LAYER_ERR[_lid] = f"{type(_e).__name__}: {_e}" + (f" (line {_ln}: {_src})" if _ln else "")
        # No "Traceback" header: one failing layer must not fail the build.
        print(f"[scene3d] blender layer {_lid} FAILED: {_LAYER_ERR[_lid]}", flush=True)
if S.get("blender"):
    try:
        _purge_cut_keys()
        _rebake_thru_holds()
    except Exception as _e:
        print(f"[scene3d] hold rebake failed: {_e}", flush=True)
try:
    _lf = os.path.join(os.path.dirname(os.path.abspath(args.scene)), "blender-layers.json")
    if S.get("blender"):
        with open(_lf, "w") as _f:
            json.dump({"errors": _LAYER_ERR}, _f)
    elif os.path.exists(_lf):
        os.remove(_lf)
except Exception:
    pass

# Each place is lit on its own (built after the main lighting above, which
# becomes the main set's): see _place_lighting.
try:
    _build_places()
    _show_place(JOBS[0]["shot"])
except Exception as e:
    print("[scene3d] places failed:", repr(e), flush=True)

# ─────────────────────────────────────────────────── render settings ──

r = scn.render
r.resolution_x = RW
r.resolution_y = RH
r.resolution_percentage = 100
r.film_transparent = False


def eevee_clean(live=False):
    """EEVEE without stochastic noise: no shadow jitter, no fast-GI / ray-traced
    passes (they need hundreds of accumulated samples, which an always-moving
    viewport never gets), temporal reprojection on, soft shadows by FILTERING.
    Reads as a clean, softly lit 3D scene at real-time rates."""
    e = scn.eevee
    # No view-dependent shading at all (screen-space AO = patches that move
    # with the camera).
    for attr, val in (("use_shadow_jitter_viewport", False), ("use_fast_gi", False), ("use_raytracing", False),
                      ("use_gtao", False),
                      ("use_bokeh_jittered", False), ("use_taa_reprojection", True), ("use_shadows", True),
                      ("shadow_ray_count", 1), ("shadow_step_count", 16), ("shadow_resolution_scale", 1.0),
                      ("clamp_surface_indirect", 10.0), ("gi_diffuse_bounces", 2)):
        try:
            setattr(e, attr, val)
        except Exception:
            pass
    try:
        e.taa_samples = 8 if live else 16
        e.taa_render_samples = args.samples or 32
    except Exception:
        pass
    if live:
        # The shadow page pool is GPU memory held for the whole session: the
        # default 512 MB made each live Blender ~2 GB (and every open scene
        # runs one). 128 MB keeps the shadows of a previz set (~1.3 GB each).
        try:
            e.shadow_pool_size = "128"
        except Exception:
            pass
    for ld in bpy.data.lights:
        # Small physical penumbra (traced = noisy) + wide FILTER (smooth).
        for attr, val in (("use_shadow_jitter", False),):
            try:
                setattr(ld, attr, val)
            except Exception:
                pass
    # Directional, contrasty light like a lit set: low ambient, a strong key,
    # and the room shell (walls / ceiling) lets the key in instead of
    # throwing the whole interior into one flat shadow.
    # Every place's world (each place has its own sky / ambient).
    for w_ in {id(x): x for x in [scn.world] + [v.get("world") for v in PLACE_LIGHT.values()] if x}.values():
        try:
            bgn = w_.node_tree.nodes.get("Background")
            flat = not any(n.bl_idname == "ShaderNodeTexSky" for n in w_.node_tree.nodes)
            if bgn and flat and not w_.get("_ambient"):  # a flat-colour world: keep it as a low ambient
                # From the world's own strength (kept on it): applied twice, the
                # ambient would sink to a third of a third.
                raw = w_.get("_raw_strength")
                if raw is None:
                    raw = w_["_raw_strength"] = float(bgn.inputs["Strength"].default_value)
                bgn.inputs["Strength"].default_value = min(raw, 1.0) * 0.35
        except Exception:
            pass
    for ob in bpy.data.objects:
        if ob.name.startswith("wall_") or ob.name in ("ceiling", "backdrop"):
            try:
                ob.visible_shadow = False
            except Exception:
                pass
    for sun_ob in [bpy.data.objects.get("sun")] + [v.get("sun") for k, v in PLACE_LIGHT.items() if k != "set"]:
        try:
            # A sun switched off (a night / interior place's key is its rig)
            # stays off.
            if sun_ob and sun_ob.data.energy > 0:
                sun_ob.data.energy = max(sun_ob.data.energy, 4.5)
                sun_ob.data.angle = min(sun_ob.data.angle, math.radians(1.2))
        except Exception:
            pass
    vt, lk, ex = "AgX", "AgX - Medium High Contrast", (-0.1 if SKY is None else 0.0)
    if args.grade:
        g = (args.grade.split(":") + ["", "", ""])[:3]
        vt, lk, ex = g[0] or vt, g[1] or "None", float(g[2] or 0)
    try:
        scn.view_settings.view_transform = vt
        scn.view_settings.look = lk
        scn.view_settings.exposure = ex
    except Exception as e:
        print(f"[scene3d] grade: {e}", flush=True)


def workbench_studio():
    """The clean "Blender previz" look: Solid/Workbench with studio light,
    no specular highlights (they swim across surfaces as the camera moves),
    cavity edges, soft shadows that the room shell
    (walls / ceiling) does NOT cast, light true colours. Real-time fast."""
    set_engine("BLENDER_WORKBENCH")
    sh = scn.display.shading
    sh.light = "STUDIO"
    try:
        sh.studio_light = "Default"
    except Exception:
        pass
    sh.color_type = "MATERIAL"
    sh.show_backface_culling = True
    sh.show_specular_highlight = False
    sh.show_shadows = True
    sh.shadow_intensity = 0.25
    sh.show_cavity = True
    sh.cavity_type = "BOTH"
    sh.cavity_ridge_factor = 0.9
    sh.cavity_valley_factor = 1.1
    try:
        sh.curvature_ridge_factor = 0.6
        sh.curvature_valley_factor = 0.8
    except Exception:
        pass
    sh.background_type = "VIEWPORT"
    sh.background_color = (0.08, 0.08, 0.09)
    try:
        scn.display.shadow_focus = 0.35
        scn.display.light_direction = Vector((-0.45, -0.55, 0.7)).normalized()
        scn.display.render_aa = "16"
        scn.display.viewport_aa = "8"
    except Exception:
        pass
    # The room shell must not throw the whole interior into shadow.
    for ob in bpy.data.objects:
        if ob.name.startswith("wall_") or ob.name in ("ceiling", "floor", "backdrop"):
            try:
                ob.visible_shadow = False
            except Exception:
                pass
    scn.view_settings.view_transform = "Standard"
    scn.view_settings.look = "None"
    scn.view_settings.exposure = 0.45
    scn.view_settings.gamma = 1.05


def set_engine(name):
    for n in ([name] if name != "EEVEE" else ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"]):
        try:
            r.engine = n
            return n
        except TypeError:
            continue
    return r.engine


def override_material(mat):
    # EEVEE Next ignores ViewLayer.material_override in background renders,
    # so swap every slot explicitly.
    for ob in bpy.data.objects:
        if ob.type != "MESH":
            continue
        if not ob.material_slots:
            ob.data.materials.append(None)
        # Object-level links: instanced unit meshes share their mesh data.
        for slot in ob.material_slots:
            slot.link = "OBJECT"
            slot.material = mat


# The scene's own shapes are matte (mannequins, library props). A MODEL's
# materials keep the shine its modeler measured on the photo: a highlight
# laid in the texture stays put as the camera moves and reads as a stain;
# a real one moves like the photo's. Object cards keep everything as is.
_MODEL_SHINE = any(m_.get("model_mat") for m_ in bpy.data.materials)
for m_ in ([] if CARD_OBJ else [m_ for m_ in bpy.data.materials if not m_.get("model_mat")]):
    try:
        m_.roughness, m_.metallic, m_.specular_intensity = 1.0, 0.0, 0.0
        b_ = m_.node_tree.nodes.get("Principled BSDF") if m_.use_nodes else None
        if b_:
            b_.inputs["Roughness"].default_value = 1.0
            b_.inputs["Metallic"].default_value = 0.0
            for k_ in ("Specular IOR Level", "Specular", "Coat Weight", "Sheen Weight"):
                if k_ in b_.inputs:
                    b_.inputs[k_].default_value = 0.0
    except Exception:
        pass
# Lights give no highlights either, unless a model has shine of its own.
for ld_ in ([] if CARD_OBJ or _MODEL_SHINE else bpy.data.lights):
    try:
        ld_.specular_factor = 0.0
    except Exception:
        pass

if PASS == "depth":
    # View-space distance → white (near) … black (far), the convention
    # depth-conditioned video models expect.
    set_engine("EEVEE")
    m = bpy.data.materials.new("depth")
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    emi = nt.nodes.new("ShaderNodeEmission")
    camd = nt.nodes.new("ShaderNodeCameraData")
    mr = nt.nodes.new("ShaderNodeMapRange")
    mr.inputs["From Min"].default_value = 0.3
    mr.inputs["From Max"].default_value = float(S.get("depthFar") or (max(W, D) * 1.15 if set_kind == "room" else 40.0))
    mr.inputs["To Min"].default_value = 1.0
    mr.inputs["To Max"].default_value = 0.0
    nt.links.new(camd.outputs["View Z Depth"], mr.inputs["Value"])
    # Undo the sRGB encode so the written grey is linear in depth.
    pw = nt.nodes.new("ShaderNodeMath")
    pw.operation = "POWER"
    pw.inputs[1].default_value = 2.2
    nt.links.new(mr.outputs["Result"], pw.inputs[0])
    nt.links.new(pw.outputs["Value"], emi.inputs["Color"])
    nt.links.new(emi.outputs["Emission"], out.inputs["Surface"])
    m.use_backface_culling = True  # culled walls must stay invisible
    override_material(m)
    try:  # flat emission: one sample is exact and ~50× faster
        scn.eevee.taa_render_samples = 1
        scn.eevee.use_shadows = False
        scn.eevee.use_raytracing = False
    except Exception:
        pass
    bg.inputs["Color"].default_value = (0, 0, 0, 1)
    bg.inputs["Strength"].default_value = 0
    scn.view_settings.view_transform = "Standard"
elif PASS == "mask":
    # Flat ID colours: each character its own primary, everything else black.
    set_engine("BLENDER_WORKBENCH")
    sh = scn.display.shading
    sh.light = "FLAT"
    sh.show_backface_culling = True
    sh.color_type = "OBJECT"
    sh.background_type = "VIEWPORT"
    sh.background_color = (0, 0, 0)
    for ob in bpy.data.objects:
        if ob.type == "MESH":
            ob.color = (0, 0, 0, 1)
    for ch in CHARS.values():
        col = hex_rgba(ch["mask"])
        for ob in bpy.data.objects:
            if ob.type == "MESH" and ob.name.startswith(f"{ch['id']}_"):
                ob.color = col
    scn.view_settings.view_transform = "Standard"
elif STYLE == "sketch":
    # Pencil-sketch look matching the storyboard panels: paper-white
    # surfaces + Freestyle ink lines.
    set_engine("BLENDER_WORKBENCH")
    sh = scn.display.shading
    sh.light = "STUDIO"
    sh.show_backface_culling = True
    sh.color_type = "SINGLE"
    sh.single_color = (0.93, 0.92, 0.89)
    sh.show_shadows = True
    sh.shadow_intensity = 0.35
    sh.show_cavity = True
    sh.background_type = "VIEWPORT"
    sh.background_color = (0.96, 0.95, 0.92)
    r.use_freestyle = True
    r.line_thickness_mode = "ABSOLUTE"
    r.line_thickness = 1.3
    fs = scn.view_layers[0].freestyle_settings
    lset = fs.linesets[0] if len(fs.linesets) else fs.linesets.new("ink")
    if lset.linestyle is None:
        lset.linestyle = bpy.data.linestyles.new("ink")
    lset.linestyle.color = (0.18, 0.17, 0.16)
    lset.linestyle.thickness = 1.3
    lset.select_by_visibility = True
    lset.select_silhouette = True
    lset.select_border = True
    lset.select_crease = True
    scn.view_settings.view_transform = "Standard"
elif STYLE == "lit":
    set_engine("EEVEE")
    eevee_clean(live=bool(args.live))  # samples come from --samples (cards use few: no noise left to average)
else:  # clay = Blender's Solid viewport look, tuned (fast + clean)
    workbench_studio()

if args.flat_surfaces and PASS == "beauty":
    # The video model re-renders whatever surface it sees (a texture, a
    # weathered patch, a painted marking). Its reference carries form, light
    # and placement only: one matte grey on everything but the characters
    # (their tints map them to the cast) and the emitters (lamps, windows).
    flat = material("reference_flat", "#a8a59f", 0.85)
    keep = tuple(f"{cid}_" for cid in CHARS)

    def _emits(m):
        bsdf = m.node_tree.nodes.get("Principled BSDF") if m and m.use_nodes else None
        try:
            return bsdf is not None and bsdf.inputs["Emission Strength"].default_value > 0 \
                and not any(n.type == "TEX_IMAGE" for n in m.node_tree.nodes)
        except Exception:
            return False

    for ob in bpy.data.objects:
        if ob.type != "MESH" or ob.name.startswith(keep):
            continue
        # A model's photo sky (photo_sky) is a picture: gone, the plain
        # background below shows instead.
        if ob.name.startswith("sky_dome"):
            ob.hide_render = True
            ob.hide_viewport = True
            continue
        if ob.material_slots and all(_emits(sl.material) for sl in ob.material_slots):
            continue
        if not ob.material_slots:
            ob.data.materials.append(None)
        for slot in ob.material_slots:
            slot.link = "OBJECT"
            slot.material = flat

    # The background seen by the camera is plain too: an HDRI is a photo
    # (sky, skyline, a room) the video model would copy. It still lights the
    # scene; only what the camera sees directly turns flat.
    try:
        wt = scn.world.node_tree if scn.world and scn.world.use_nodes else None
        outn = next((n for n in wt.nodes if n.type == "OUTPUT_WORLD"), None) if wt else None
        if outn is not None and outn.inputs["Surface"].links:
            src_ = outn.inputs["Surface"].links[0].from_socket
            lp = wt.nodes.new("ShaderNodeLightPath")
            plain = wt.nodes.new("ShaderNodeBackground")
            plain.inputs["Color"].default_value = (0.32, 0.32, 0.31, 1.0)
            plain.inputs["Strength"].default_value = 1.0
            mix = wt.nodes.new("ShaderNodeMixShader")
            wt.links.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
            wt.links.new(src_, mix.inputs[1])
            wt.links.new(plain.outputs["Background"], mix.inputs[2])
            wt.links.new(mix.outputs["Shader"], outn.inputs["Surface"])
    except Exception as e_:
        print(f"[scene3d] flat background failed: {e_}", file=sys.stderr)

# ───────────────────────────────────────────────────────────── output ──

if args.live:
    import socket
    import struct
    import time
    import os
    # Live views draw no shadows at all: they add little to a previz and,
    # switched off while the clock ran (~20 ms each per view) and back on when
    # it stopped, they popped in and out = flicker. With none, the shadow page
    # pool (GPU memory held all session) can be the minimum.
    def _live_look():
        try:
            if scn.eevee.use_shadows:
                scn.eevee.use_shadows = False
            if scn.eevee.shadow_pool_size != "16":
                scn.eevee.shadow_pool_size = "16"
        except Exception:
            pass
    _live_look()
    # On by default (one line every 2 s in the engine log): to find out why
    # orbiting a set is not smooth. KOI_LIVE_PERF=0 turns it off.
    _PERF_ON = os.environ.get("KOI_LIVE_PERF", "1") != "0"
    _PERF = {}
    def _perf(key, t0):
        if _PERF_ON:
            a = _PERF.setdefault(key, [0, 0.0, 0.0])
            d = (time.perf_counter() - t0) * 1000.0
            a[0] += 1
            a[1] += d
            a[2] = max(a[2], d)
    def _perf_dump():
        if not _PERF_ON:
            return
        now_ = time.time()
        if now_ - _PERF.get("_at", now_) < 2.0:
            _PERF.setdefault("_at", now_)
            return
        span = now_ - _PERF.get("_at", now_)
        _PERF["_at"] = now_
        parts = []
        for k_, v_ in sorted(_PERF.items()):
            if k_ == "_at" or not v_[0]:
                continue
            parts.append(f"{k_} {v_[0] / span:.1f}/s avg {v_[1] / v_[0]:.1f} max {v_[2]:.1f}ms")
            _PERF[k_] = [0, 0.0, 0.0]
        print("[live-perf] " + " | ".join(parts), flush=True)
    import gpu
    import blf

    LIVE = {"w": 960, "h": 540, "shot": JOBS[0]["shot"], "ms": 0.0, "playing": True, "seq": False,
            "free": None, "clients": [], "buf": {}, "last": time.time(), "frames": 0, "t0": time.time(),
            "state_at": 0.0,
            # STAGE: the whole set seen from a free orbit camera, every shot
            # camera drawn where it is; the GUI drives the scene clock.
            "stage": False, "stage_view": None, "stage_ms": 0.0, "stage_shot": None,
            "paths": {}, "proj_at": 0.0,
            # FOLLOW clients (the timeline preview): each one sees ONE shot
            # camera at the scene time it sends, at its own size — the shot
            # interpreted live instead of a pre-rendered video.
            "views": {}, "clock": None, "surf": {}}
    import ctypes
    _SURF = None
    if args.surface_lib:
        try:
            _SURF = ctypes.CDLL(args.surface_lib)
            _SURF.bls_create.restype = ctypes.c_void_p
            _SURF.bls_create.argtypes = [ctypes.c_int, ctypes.c_int]
            _SURF.bls_id.restype = ctypes.c_uint32
            _SURF.bls_id.argtypes = [ctypes.c_void_p]
            _SURF.bls_write_rgba.restype = ctypes.c_int
            _SURF.bls_write_rgba.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
            _SURF.bls_release.argtypes = [ctypes.c_void_p]
        except Exception as e:
            print(f"[scene3d] live surface: {e}", flush=True)
            _SURF = None
    ORDER = [j["shot"] for j in JOBS]
    from gpu_extras.batch import batch_for_shader

    def _section_code(first, upto, stop_at=None):
        """This script's code from section FIRST to section UPTO (or to the
        line STOP_AT), compiled with its own line numbers."""
        import re as re_
        src_ = open(globals()["__file__"], "r", encoding="utf-8").read().split("\n")
        def at_(name):
            for i_, ln_ in enumerate(src_):
                m_ = re_.match(r"^# ─+ ?([^─]+?) ─+$", ln_)
                if m_ and m_.group(1).strip().startswith(name):
                    return i_
            raise RuntimeError(f"section {name} not found")
        a_, b_ = at_(first), at_(upto)
        if stop_at:
            b_ = next(i_ for i_ in range(a_, b_) if src_[i_].startswith(stop_at))
        return compile("\n" * a_ + "\n".join(src_[a_:b_]), globals()["__file__"], "exec")

    def _hot_places(only=None):
        """Who stands in which place, again, from where each one first acts:
        only someone whose place changed moves to its collection."""
        if not PLACES or len(PLACES) < 2:
            return
        first = {}
        for a in acts:
            first.setdefault(a.get("character"), ms_to_frame(a.get("startMs")))
            if isinstance(a.get("prop"), str):
                first.setdefault(f"prop_{a['prop']}", ms_to_frame(a.get("startMs")))
        keep = scn.frame_current
        for name_, fr_ in first.items():
            if only is not None and name_ not in only:
                continue
            ch_ = CHARS.get(name_)
            o = ch_["root"] if ch_ else bpy.data.objects.get(str(name_))
            # A place's own root (its set / its location prop) never moves.
            if o is None or o.parent is not None or o.name in PLACES:
                continue
            scn.frame_set(fr_)
            p_ = Vector((o.matrix_world.translation.x, o.matrix_world.translation.y, 0.0))
            k = min(PLACES, key=lambda k_: (PLACES[k_][1] - p_).length)
            co = PLACES[k][0]
            if co in o.users_collection:
                continue
            for x in [o] + list(o.children_recursive):
                for c_ in list(x.users_collection):
                    c_.objects.unlink(x)
                co.objects.link(x)
        scn.frame_set(keep)

    def _snap_entry(ob):
        return (ob, _act_copy(ob), (ob.location.copy(), ob.rotation_euler.copy(), ob.rotation_quaternion.copy(),
                                    ob.rotation_axis_angle[:], ob.scale.copy()), ob.parent, ob.parent_type,
                ob.parent_bone, ob.matrix_parent_inverse.copy(), ob.rotation_mode, ob.hide_viewport, ob.hide_render)

    def _alive(ob):
        try:
            ob.name
            return True
        except ReferenceError:
            return False

    def _hot_rebuild(old_s, new_s):
        """Props and characters whose card changed (look, size, position,
        model…) are built again, ALONE, in this world: the old ones go, the
        new ones take their place in the kept pre-animation world. Returns
        (characters, props) rebuilt, for the re-animation to start from."""
        def props_of(s_):
            return {str(p_.get("id") or p_.get("shape") or p_.get("kind")): p_
                    for p_ in ((s_.get("set") or {}).get("props") or s_.get("props") or [])}

        def chars_of(s_):
            return {c_.get("id") or f"char{i_}": c_ for i_, c_ in enumerate(s_.get("characters") or [])}

        same = lambda a_, b_: json.dumps(a_, sort_keys=True) == json.dumps(b_, sort_keys=True)
        op_, np_ = props_of(old_s), props_of(new_s)
        oc_, nc_ = chars_of(old_s), chars_of(new_s)
        ch_p = {k_ for k_ in set(op_) | set(np_) if not same(op_.get(k_), np_.get(k_))}
        ch_c = {k_ for k_ in set(oc_) | set(nc_) if not same(oc_.get(k_), nc_.get(k_))}
        if list(oc_) != [k_ for k_ in nc_ if k_ in oc_] and not ch_c >= set(nc_):
            raise RuntimeError("the cast was reordered")
        # A prop standing on / referring to a rebuilt one is rebuilt with it.
        grow = True
        while grow:
            grow = False
            for k_, p_ in np_.items():
                if k_ not in ch_p and any(isinstance(v_, str) and v_ in ch_p for v_ in p_.values()):
                    ch_p.add(k_)
                    grow = True
        if not ch_p and not ch_c:
            return set(), set()
        for k_ in ch_p:
            for p_ in (op_.get(k_), np_.get(k_)):
                if p_ and (p_.get("locationId") or p_.get("lighting")):
                    raise RuntimeError(f"a place's own prop changed ({k_})")
        dead = []
        for k_ in ch_p:
            r_ = bpy.data.objects.get(f"prop_{k_}")
            if r_ is not None:
                dead += [r_, *r_.children_recursive]
        for k_ in ch_c:
            c_ = CHARS.pop(k_, None)
            _ANIM_SNAP["py"].get("CHARS", {}).pop(k_, None)
            if c_ is not None:
                dead += [c_["root"], *c_["root"].children_recursive]
        if dead:
            bpy.data.batch_remove(list({id(o_): o_ for o_ in dead}.values()))
        before = set(bpy.data.objects)
        for k_, p_ in np_.items():
            if k_ in ch_p:
                build_prop(p_)
        for i_, c_ in enumerate(new_s.get("characters") or []):
            cid_ = c_.get("id") or f"char{i_}"
            if cid_ in ch_c:
                build_block_figure(c_, i_)
        # The cast in its order (loops over CHARS run in it).
        order_ = list(nc_)
        for d_ in (CHARS, _ANIM_SNAP["py"].setdefault("CHARS", {})):
            if d_ is not CHARS:
                for cid_ in ch_c:
                    if cid_ in CHARS:
                        d_[cid_] = _snap_copy(CHARS[cid_])
            kept_ = {k_: d_[k_] for k_ in order_ if k_ in d_}
            d_.clear()
            d_.update(kept_)
        new_objs = [o_ for o_ in bpy.data.objects if o_ not in before]
        for e_ in _ANIM_SNAP["objs"]:
            if not _alive(e_[0]) and e_[1] is not None and _alive(e_[1]):
                bpy.data.actions.remove(e_[1])  # the kept keys of what is gone
        _ANIM_SNAP["objs"] = [e_ for e_ in _ANIM_SNAP["objs"] if _alive(e_[0])] + [_snap_entry(o_) for o_ in new_objs]
        _ANIM_SNAP["others"] = [e_ for e_ in _ANIM_SNAP["others"] if _alive(e_[0])]
        _ANIM_SNAP["names"] |= {o_.name for o_ in new_objs}
        LIVE["_rebuilt_roots"] = [o_ for o_ in new_objs if o_.parent is None]
        print(f"[scene3d] hot rebuilt props {sorted(k_ for k_ in ch_p if k_ in np_)} characters {sorted(k_ for k_ in ch_c if k_ in nc_)}", flush=True)
        return {k_ for k_ in ch_c if k_ in nc_}, ch_p

    def _place_tree(o, fr):
        """A rebuilt thing into the place it stands in (at frame FR)."""
        if not PLACES or len(PLACES) < 2 or not _alive(o) or o.parent is not None:
            return
        scn.frame_set(fr)
        p_ = Vector((o.matrix_world.translation.x, o.matrix_world.translation.y, 0.0))
        co = PLACES[min(PLACES, key=lambda k_: (PLACES[k_][1] - p_).length)][0]
        for x in [o] + list(o.children_recursive):
            for c_ in list(x.users_collection):
                c_.objects.unlink(x)
            co.objects.link(x)

    def _touched(old_s, new_s, seed_c=(), seed_p=()):
        """(characters, props) an edit of the actions re-animates: who has an
        action that changed, whoever acts on or toward them (looks at them,
        walks to them, receives from them), and every prop those touch with
        everyone else who handles it. None = everything (the clock, the
        first shot's camera or a fall changed, or it reaches most people)."""
        def dur_(s_):
            d_ = int(s_.get("durationMs") or 0)
            for x_ in s_.get("shots") or []:
                d_ = max(d_, int(x_.get("startMs") or 0) + int(x_.get("durationMs") or 0))
            for x_ in s_.get("actions") or []:
                d_ = max(d_, int(x_.get("endMs") or x_.get("startMs") or 0))
            return max(d_, 1000)
        if dur_(old_s) != dur_(new_s):  # holds run to the end of the clock
            return None
        def _layer_at(s_):  # where each tied layer plays: one moved = all again
            st_ = {a_.get("id"): a_.get("startMs") for a_ in s_.get("actions") or [] if a_.get("id")}
            out_ = {}
            for l_ in s_.get("blender") or []:
                if not isinstance(l_, dict) or not l_.get("anchor"):
                    continue
                an_ = l_["anchor"] if isinstance(l_["anchor"], list) else [l_["anchor"]]
                out_[l_.get("id")] = [st_.get((x_ or {}).get("action")) for x_ in an_]
            return out_
        if _layer_at(old_s) != _layer_at(new_s):
            return None
        old_shots, new_shots = old_s.get("shots") or [], new_s.get("shots") or []
        if (old_shots[:1] and new_shots[:1] and json.dumps(old_shots[0].get("camera"), sort_keys=True)
                != json.dumps(new_shots[0].get("camera"), sort_keys=True)):
            return None
        from collections import Counter
        oa, na = old_s.get("actions") or [], new_s.get("actions") or []
        co_ = Counter(json.dumps(a_, sort_keys=True) for a_ in oa)
        cn_ = Counter(json.dumps(a_, sort_keys=True) for a_ in na)
        changed = [json.loads(k_) for k_ in ((co_ - cn_) + (cn_ - co_)).elements()]
        props_all = {str(p_.get("id")) for p_ in (SETD.get("props") or [])}
        # Who may stand / face somewhere else after the edit: only then do the
        # ones looking at them, walking to them or turning to them change.
        # A gesture, a face, a line or a glance moves nobody.
        still_ = ("gesture", "expression", "emotion", "speak", "talk", "look_at", "look")
        aff_c, aff_p = set(seed_c), set(seed_p)
        moved = set(seed_c)
        for a_ in changed:
            if (a_.get("type") or "").lower() in ("tumble", "impact"):
                return None
            if a_.get("character") in CHARS:
                aff_c.add(a_.get("character"))
                if (a_.get("type") or "").lower() not in still_:
                    moved.add(a_.get("character"))
            aff_p |= {v_ for v_ in a_.values() if isinstance(v_, str) and v_ in props_all}
        grow = True
        while grow:
            grow = False
            for a_ in oa + na:
                x_ = a_.get("character")
                if x_ not in CHARS:
                    continue
                refs = {v_ for k_, v_ in a_.items() if k_ != "character" and isinstance(v_, str)}
                rc, rp = {v_ for v_ in refs if v_ in CHARS}, {v_ for v_ in refs if v_ in props_all}
                typ_ = (a_.get("type") or "").lower()
                mutual = typ_ == "give"
                # A hand-over keys the receiver's arms too: giver and receiver
                # re-animate together, whichever of them is touched.
                if x_ not in aff_c and ((rc & moved) or (rp & aff_p) or (mutual and rc & aff_c)):
                    aff_c.add(x_)
                    grow = True
                if x_ not in moved and (rc & moved) and typ_ not in still_:
                    moved.add(x_)  # walks / turns toward someone who moved
                    grow = True
                if x_ in aff_c and not rp <= aff_p:
                    aff_p |= rp
                    grow = True
                if mutual and x_ in aff_c and not rc <= aff_c:
                    aff_c |= rc
                    grow = True
        if len(aff_c) > 0.6 * len(CHARS):
            return None
        return aff_c, aff_p

    def _hot_anim(path_):
        """Re-animate THIS world from the scene at PATH_ (its actions, timing
        and cameras changed; the set, the cast and the props did not): the
        world goes back to how it was before anything moved, then only the
        animation, the cameras, who-is-where and the Blender layers run."""
        global S, shots, _by_id, JOBS, SHOT, DUR_MS, SETD, ORDER, _HOT_ANIM, acts, _HOT_ONLY, RW, RH, aspect
        t0_ = time.time()
        with open(path_, "r", encoding="utf-8") as f_:
            new_ = json.load(f_)
        pre = {k_: globals().get(k_) for k_ in _ANIM_SNAP["py"]}
        a_end = _A_END_KEYS
        LIVE["_rebuilt_roots"] = []
        seed_c, seed_p = _hot_rebuild(S, new_)
        part_ = _touched(S, new_, seed_c, seed_p)
        t1_ = time.time()
        if part_ is None:
            _anim_restore(_ANIM_SNAP)
        else:
            aff_c, aff_p = part_
            objs_ = set()
            for cid_ in aff_c:
                if cid_ not in CHARS:
                    continue
                r_ = CHARS[cid_]["root"]
                objs_ |= {r_, *r_.children_recursive}
            for pid_ in aff_p:
                r_ = bpy.data.objects.get(f"prop_{pid_}")
                if r_ is not None:
                    objs_ |= {r_, *r_.children_recursive}
            _anim_restore(_ANIM_SNAP, only=objs_, chars=aff_c)
        print(f"[scene3d] hot restore {time.time() - t1_:.2f}"
              + (f" (only {sorted(part_[0])} + props {sorted(part_[1])})" if part_ else " (all)"), flush=True)
        S = new_
        res_ = S.get("resolution") or {}
        new_res = (args.width or int(res_.get("width") or 960), args.height or int(res_.get("height") or 540))
        res_changed = new_res != (RW, RH)
        if res_changed:  # the frame's shape: the cameras below frame for it
            RW, RH = new_res
            aspect = RW / RH
        shots = S.get("shots") or []
        _by_id = {s_.get("id"): s_ for s_ in shots}
        JOBS = [{"shot": s_.get("id")} for s_ in shots]
        SHOT = _by_id[JOBS[0]["shot"]]
        DUR_MS = scene_duration_ms()
        scn.frame_end = ms_to_frame(DUR_MS)
        SETD = S.get("set") or {}
        _HOT_ANIM = True
        for ob_ in [o_ for o_ in bpy.data.objects if o_.name.startswith(("cam_", "cam_target_")) and o_.name not in _ANIM_SNAP["names"]]:
            d_ = ob_.data
            bpy.data.objects.remove(ob_, do_unlink=True)
            if d_ is not None and d_.users == 0 and isinstance(d_, bpy.types.Camera):
                bpy.data.cameras.remove(d_)
        # Every place shown while it animates: a hidden collection is not
        # evaluated, so who stands in another place than the one on screen
        # would be read where they were (keys built on stale positions).
        # (When only some people re-animate, only the places holding them and
        # whoever / whatever their actions refer to: each place shown makes
        # every frame step slower.)
        need_ = None
        if part_ is not None:
            names_ = set(part_[0]) | set(part_[1])
            for a_ in new_.get("actions") or []:
                if a_.get("character") in part_[0]:
                    names_ |= {v_ for v_ in a_.values() if isinstance(v_, str)}
            need_ = set()
            for n_ in names_:
                o_ = CHARS[n_]["root"] if n_ in CHARS else bpy.data.objects.get(f"prop_{n_}")
                if o_ is not None:
                    need_.add(o_)
        for co_, _c in PLACES.values():
            show_ = need_ is None or any(co_ in o_.users_collection for o_ in need_)
            co_.hide_viewport = not show_
            co_.hide_render = not show_
        # The viewport must not redraw (EEVEE) at every frame the animation
        # steps through: solid while it runs, its own look again after.
        sp_, _r_ = _view3d()
        shade_ = sp_.shading.type if sp_ else None
        if sp_:
            sp_.shading.type = "SOLID"
        full_acts = S.get("actions") or []
        if part_ is not None:
            # Only the actions of who is re-animated (the rest keep their keys).
            S = dict(S)
            S["actions"] = [a_ for a_ in full_acts if a_.get("character") in part_[0]]
            _HOT_ONLY = set(part_[0])
        try:
            tl_ = []
            for a_, b_ in (("actions", "gestures"), ("gestures", "interactions"), ("interactions", "vehicles"),
                           ("vehicles", "camera")):
                t1_ = time.time()
                exec(_section_code(a_, b_), globals())
                tl_.append(f"{a_} {time.time() - t1_:.2f}")
            print("[scene3d] hot sections: " + ", ".join(tl_), flush=True)
        finally:
            S = new_
            _HOT_ONLY = None
            acts = sorted(S.get("actions") or [], key=lambda a__: int(a__.get("startMs") or 0))
            if sp_ and shade_:
                sp_.shading.type = shade_
        # Every camera again, with the whole scene (they frame its people,
        # wherever they stand: every place shown).
        for co_, _c in PLACES.values():
            co_.hide_viewport = False
            co_.hide_render = False
        t1_ = time.time()
        exec(_section_code("camera", "one place at a time"), globals())
        print(f"[scene3d] hot cameras {time.time() - t1_:.2f}", flush=True)
        # What the later sections (lighting, places, the stage) added to the
        # script's state stays; what the old animation added does not.
        for k_, (keys_, sub_) in a_end.items():
            old_, cur_ = pre.get(k_), globals().get(k_)
            if not isinstance(old_, dict) or not isinstance(cur_, dict):
                continue
            for kk in old_:
                if kk not in cur_ and kk not in keys_:
                    cur_[kk] = old_[kk]
                elif isinstance(old_[kk], dict) and isinstance(cur_.get(kk), dict):
                    for k3 in old_[kk]:
                        if k3 not in cur_[kk] and k3 not in sub_.get(kk, ()):
                            cur_[kk][k3] = old_[kk][k3]
        t1_ = time.time()
        _hot_places(None if part_ is None else set(part_[0]) | {f"prop_{p_}" for p_ in part_[1]})
        first_ = {}
        for a_ in acts:
            first_.setdefault(a_.get("character"), ms_to_frame(a_.get("startMs")))
            if isinstance(a_.get("prop"), str):
                first_.setdefault(f"prop_{a_['prop']}", ms_to_frame(a_.get("startMs")))
        for o_ in LIVE.get("_rebuilt_roots") or []:
            if not _alive(o_) or any(c_ is PLACES[k_][0] for k_ in PLACES for c_ in o_.users_collection):
                continue
            cid_ = next((c_ for c_, ch_ in CHARS.items() if ch_["root"] is o_), None)
            _place_tree(o_, first_.get(cid_ or o_.name, 1))
        if LIVE.get("_rebuilt_roots") or res_changed:
            # The look passes every material / light of the world went through
            # (and the render's frame size).
            exec(_section_code("render settings", "output"), globals())
            _live_look()  # the stage's own (no shadows): those passes turn them on
        print(f"[scene3d] hot places {time.time() - t1_:.2f}", flush=True)
        for sh_ in shots:
            pk_ = _place_of_shot(sh_)
            if pk_ is not None:
                SHOT_PLACE[sh_.get("id")] = pk_
        t1_ = time.time()
        exec(_layers_code(), globals())
        print(f"[scene3d] hot layers {time.time() - t1_:.2f}", flush=True)
        ORDER = [j_["shot"] for j_ in JOBS]
        if LIVE.get("shot") not in CAMS:
            LIVE["shot"] = ORDER[0]
        for k_ in ("home_bvh", "boxes", "occl_boxes", "on_wall", "slabs", "walls_box", "cut_want"):
            LIVE.pop(k_, None)
        LIVE["paths"] = {}
        LIVE.get("aim_paths", {}).clear()
        LIVE["lit_for"] = None
        LIVE["cut_dirty"] = True
        _PLACE_SHOWN[0] = None
        LIVE["dirty"] = max(LIVE.get("dirty", 0), 2)
        print(f"[scene3d] hot re-animation in {time.time() - t0_:.2f}s", flush=True)
        return time.time() - t0_

    def _layers_code():
        """The 'blender layers' section without its last part (the places,
        built once)."""
        import re as re_
        src_ = open(globals()["__file__"], "r", encoding="utf-8").read().split("\n")
        a_ = next(i_ for i_, l_ in enumerate(src_) if re_.match(r"^# ─+ blender layers \(agent\) ─+$", l_))
        b_ = next(i_ for i_ in range(a_, len(src_)) if src_[i_] == "try:" and src_[i_ + 1].strip() == "_build_places()")
        return compile("\n" * a_ + "\n".join(src_[a_:b_]), globals()["__file__"], "exec")

    def _scene_window():
        """The stretch of the clock filmed by the story scene under the
        playhead (a scene3d holds a whole sequence): its shots' span. The
        whole clock when the shots carry no story scene."""
        sh = _by_id.get(LIVE.get("stage_shot"))
        if sh is None:
            now = float(LIVE.get("stage_ms") or 0)
            sh = next((x for x in shots if float(x.get("startMs") or 0) <= now
                       < float(x.get("startMs") or 0) + float(x.get("durationMs") or 0)), None)
        tag = (sh or {}).get("storyScene")
        if not tag:
            return 0.0, float(DUR_MS)
        mine = [x for x in shots if x.get("storyScene") == tag]
        return (min(float(x.get("startMs") or 0) for x in mine),
                max(float(x.get("startMs") or 0) + float(x.get("durationMs") or 0) for x in mine))

    def _participants(who):
        """Who takes part in the scene under the playhead: someone with an
        action in its stretch of the clock (user, 21/12/2026: the overview
        shows the actors of THIS scene, never the people of the other
        places of the sequence)."""
        w0, w1 = _scene_window()
        busy = set()
        for a in acts:
            t0 = float(a.get("startMs") or 0)
            t1 = float(a.get("endMs") or t0)
            if t0 < w1 and t1 >= w0:
                # "to" may be a point ([x, y]) as well as a character id.
                for who_ in (a.get("character"), a.get("to")):
                    if isinstance(who_, str):
                        busy.add(who_)
        return [cid for cid in who if cid in busy] or who

    def _near_active_cam(who):
        """Of those, the ones the active camera films and whoever is near
        them: someone far off (in another place, left behind on a train)
        would shrink everything to specks. The camera's subject is the
        participants nearest what it looks at; the rest count within a few
        metres of them."""
        sid = LIVE.get("stage_shot")
        cam = CAMS.get(sid)
        if cam is None or not who:
            return who
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        try:
            p = (tob or cam).matrix_world.translation
        except ReferenceError:  # the camera was deleted (shot removed)
            return who
        flat = lambda v: Vector((v.x, v.y, 0.0))
        d = {cid: (flat(CHARS[cid]["root"].matrix_world.translation) - flat(p)).length for cid in who}
        if min(d.values()) > 15.0:
            # The camera films somewhere none of them is (a photo of another
            # place, an empty shot): whoever is there, else nobody (the view
            # then holds the camera and what it looks at).
            who = [cid for cid in CHARS if (flat(CHARS[cid]["root"].matrix_world.translation) - flat(p)).length <= 15.0]
            if not who:
                return []
            d = {cid: (flat(CHARS[cid]["root"].matrix_world.translation) - flat(p)).length for cid in who}
        pos = {cid: CHARS[cid]["root"].matrix_world.translation.copy() for cid in who}
        near = min(d.values())
        focus = [cid for cid in who if d[cid] <= near + 3.0]
        return [cid for cid in who if min((flat(pos[cid]) - flat(pos[f])).length for f in focus) <= 8.0]

    def _stage_home():
        """The stage's opening view: framed on the ACTION, not the whole set
        (an exterior set is tens of metres — framing it left everything
        tiny). Holds the CAST (characters with a sheet; extras crossing the
        street would blow the frame up) around the playhead, seen 3/4 from the
        side, across the axis the action spreads along, as close as fits."""
        cast = [c.get("id") for c in S.get("characters") or [] if c.get("characterId") and c.get("id") in CHARS]
        who = _participants(cast or list(CHARS))
        pts = []
        keep = scn.frame_current
        # Around NOW (the playhead), not the whole scene: a cast walking
        # down a street covers tens of metres over the scene.
        now_ms = float(LIVE.get("stage_ms") or 0)
        for k in range(5):
            scn.frame_set(ms_to_frame(min(max(0.0, now_ms - 1500 + 750 * k), float(DUR_MS))))
            for cid in _near_active_cam(who):
                root = CHARS[cid]["root"].matrix_world.translation
                hgt = float(CHARS[cid].get("height") or 1.7)
                pts += [root.copy(), root + Vector((0, 0, hgt))]
        # The side it looks from is the SCENE's (taken from around the
        # playhead it flipped from one moment to the next): the side the
        # shots are filmed from, so what they frame faces the view instead
        # of the back of a wall. No cameras: across the cast's long axis.
        # With a shot on the playhead the view stands on THAT camera's side
        # (user, 20/12/2026: the stage must show the scene the right way round
        # for the camera, not from behind what it films); a set piece in the
        # way still moves it (below). No shot: every camera's side, averaged.
        _act = LIVE.get("stage_shot") if LIVE.get("stage_shot") in CAMS else None
        hs = LIVE.get("home_side")
        if not hs or hs[0] != (S.get("id"), DUR_MS, _act):
            look = Vector((0.0, 0.0, 0.0))
            for sid_, cam_ in CAMS.items():
                if _act is not None and sid_ != _act:
                    continue
                tob_ = bpy.data.objects.get(f"cam_target_{sid_}")
                sh_ = _by_id.get(sid_)
                if tob_ is None or sh_ is None:
                    continue
                scn.frame_set(ms_to_frame(int(sh_.get("startMs") or 0) + int(sh_.get("durationMs") or 0) / 2))
                v_ = cam_.matrix_world.translation - tob_.matrix_world.translation
                v_ = Vector((v_.x, v_.y, 0.0))
                if v_.length > 1e-4:
                    look += v_.normalized()
            if look.length > 0.2:
                side = look.normalized()
            else:
                run = []
                for k in range(9):
                    scn.frame_set(ms_to_frame(float(DUR_MS) * k / 8))
                    run += [CHARS[cid]["root"].matrix_world.translation.copy() for cid in who]
                wide = (max(p.x for p in run) - min(p.x for p in run) >= max(p.y for p in run) - min(p.y for p in run)
                        if run else True)
                a = math.radians(35)  # 3/4: 35 deg off square
                sq = Vector((0.0, -1.0, 0.0)) if wide else Vector((-1.0, 0.0, 0.0))
                side = Vector((sq.x * math.cos(a) - sq.y * math.sin(a), sq.x * math.sin(a) + sq.y * math.cos(a), 0))
            hs = LIVE["home_side"] = ((S.get("id"), DUR_MS, _act), side)
        scn.frame_set(keep)
        had_cast = bool(pts)
        if CAMS and not S.get("cardPreview"):
            # The shot's camera is part of the picture: the view holds it
            # with the cast (or alone, on a blank shot) and what it looks at,
            # seen a little from the SIDE so the camera reads in the view and
            # the scene is understood (from the side it films from, the view
            # sat behind it and the camera was out of frame).
            active = CAMS.get(LIVE.get("stage_shot"))
            for sid_, cam_ in CAMS.items():
                if active is not None and cam_ is not active:
                    continue
                tob_ = bpy.data.objects.get(f"cam_target_{sid_}")
                cp_ = cam_.matrix_world.translation.copy()
                pts.append(cp_)
                if tob_ is not None and not had_cast:
                    tp_ = tob_.matrix_world.translation.copy()
                    pts += [tp_, Vector((tp_.x, tp_.y, 0.0))]
            a = math.radians(35)
            sd = hs[1]
            hs = (hs[0], Vector((sd.x * math.cos(a) - sd.y * math.sin(a), sd.x * math.sin(a) + sd.y * math.cos(a), 0.0)))
        if not pts:
            # No cast (a card's 3D view): frame what the set holds — a
            # single object fills the view, a room shows whole.
            for _ob, lo_, hi_ in _stage_boxes():
                pts += [lo_.copy(), hi_.copy()]
        if not pts:
            pts = [Vector((-3, -3, 0)), Vector((3, 3, 1.8))]
        lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
        hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
        c = (lo + hi) / 2
        lens = 24.0
        tan_h = 18.0 / lens               # 36 mm sensor, horizontal
        tan_v = tan_h * 0.7               # the panel is about 10:7

        def _dir(az, el):
            return Vector((az.x * math.cos(el), az.y * math.cos(el), math.sin(el))).normalized()

        def _fit(d):
            # Distance at which every point fits, measured in the view itself
            # (a point nearer the lens needs more room than the centre).
            right = d.cross(Vector((0, 0, 1))).normalized()
            up = right.cross(d).normalized()
            dist = 3.0 if who else 0.3
            for p in pts:
                q = p - c
                along = q.dot(d)
                dist = max(dist, abs(q.dot(right)) / tan_h + along, abs(q.dot(up)) / tan_v + along)
            return dist * 1.25 + (0.8 if who else 0.05)  # a little air around it

        # From that side and 38 deg up: depth readable. Unless a building (or
        # a tree) stands between the view and the action: then the nearest
        # direction round the action from which nothing hides it wins (user
        # rule, 17/12/2026: a clear view goes before the preferred side).
        rot = hs[1]
        el = math.radians(38)
        d = _dir(rot, el)
        dist = _fit(d)
        if who and _stage_boxes():
            try:
                bvh = _home_bvh()
                probe = [c] + pts[::max(1, len(pts) // 10)]

                def _hidden(d_, dist_):
                    """How many of the cast's points a set piece hides."""
                    n = 0
                    for p in probe:
                        o_ = p + d_ * 0.3
                        to = (c + d_ * dist_) - o_
                        if bvh.ray_cast(o_, to.normalized(), to.length)[0] is not None:
                            n += 1
                    return n

                def _front(d_, dist_):
                    """Share of the picture a set piece fills IN FRONT of the
                    action (a facade, a roof, a tree between the view and it)."""
                    pos_ = c + d_ * dist_
                    fwd = -d_
                    right = fwd.cross(Vector((0, 0, 1))).normalized()
                    up = right.cross(fwd).normalized()
                    n = tot = 0
                    for i in range(9):
                        for j in range(7):
                            ray = (fwd + right * ((i / 4 - 1) * tan_h) + up * ((j / 3 - 1) * tan_v)).normalized()
                            tot += 1
                            loc = bvh.ray_cast(pos_, ray, dist_ * 0.85 / max(0.2, ray.dot(fwd)))[0]
                            if loc is not None and loc.z > 1.2:
                                n += 1
                    return n / max(1, tot)

                # Cost: hidden cast first, then how much of the picture is
                # blocked in front, then how far from the preferred side.
                best = None
                for el_deg in (38, 25, 55):
                    for k in range(24):
                        turn = math.radians(15 * ((k + 1) // 2) * (1 if k % 2 else -1))
                        az = Vector((rot.x * math.cos(turn) - rot.y * math.sin(turn),
                                     rot.x * math.sin(turn) + rot.y * math.cos(turn), 0.0))
                        d_ = _dir(az, math.radians(el_deg))
                        dist_ = _fit(d_)
                        cost = 2.0 * _hidden(d_, dist_) + 8.0 * _front(d_, dist_) \
                            + abs(turn) / math.pi + (0.25 if el_deg != 38 else 0.0)
                        if best is None or cost < best[0]:
                            best = (cost, d_, dist_)
                d, dist = best[1], best[2]
            except Exception:
                pass
        return c + d * dist, c, lens

    def _home_bvh():
        """The set alone (no figures, no cameras) as one ray-cast tree, built
        once: the home view looks for a clear angle with hundreds of rays,
        and casting them at the whole scene (a crowd of figures, thousands of
        parts) froze Blender for seconds on every scene switch."""
        # One tree per place shown (each shot shows only its place; a hidden
        # place has no evaluated mesh).
        cache = LIVE.setdefault("home_bvh", {})
        if _PLACE_SHOWN[0] in cache:
            return cache[_PLACE_SHOWN[0]]
        from mathutils.bvhtree import BVHTree
        dg_ = bpy.context.evaluated_depsgraph_get()
        verts, polys = [], []
        for ob, _lo, _hi in _stage_boxes():
            if ob.name.startswith(("cam", "Cam")) or not ob.visible_get():
                continue
            ev = ob.evaluated_get(dg_)
            try:
                me = ev.to_mesh()
            except Exception:
                continue
            if me is None:
                continue
            mw = ev.matrix_world.copy()
            base = len(verts)
            verts += [mw @ v.co for v in me.vertices]
            polys += [[base + k for k in p.vertices] for p in me.polygons]
            ev.to_mesh_clear()
        cache[_PLACE_SHOWN[0]] = BVHTree.FromPolygons(verts, polys) if polys else BVHTree.FromPolygons([], [])
        return cache[_PLACE_SHOWN[0]]

    def _stage_boxes():
        """World bounds of every set mesh (cached: the set does not move)."""
        if "boxes" in LIVE:
            return LIVE["boxes"]
        out = []
        for ob in scn.objects:
            if ob.type != "MESH" or ob.name in ("floor",) or ob.name.startswith("sky_dome") \
                    or any(ob.name.startswith(f"{cid}_") for cid in CHARS):
                continue
            vs = [ob.matrix_world @ Vector(c) for c in ob.bound_box]
            lo = Vector((min(v.x for v in vs), min(v.y for v in vs), min(v.z for v in vs)))
            hi = Vector((max(v.x for v in vs), max(v.y for v in vs), max(v.z for v in vs)))
            out.append((ob, lo, hi))
        LIVE["boxes"] = out
        return out

    def _cast_relation(lo, hi):
        """Does anyone stand on this piece, or anyone pass under it, at any
        point of the scene? A deck people cross is ground, never a roof."""
        if "cast_marks" not in LIVE:
            marks = [p_.get("position") for p_ in SETD.get("props") or []]
            for c in S.get("characters") or []:
                here = list(c.get("position") or [0, 0])
                here = here + [0.0] * (3 - len(here))
                marks.append(here)
                for a_ in sorted(S.get("actions") or [], key=lambda a_: int(a_.get("startMs") or 0)):
                    to = a_.get("to")
                    if a_.get("character") != c.get("id") or not isinstance(to, list) or len(to) < 2:
                        continue
                    dst = [to[0], to[1], to[2] if len(to) > 2 else here[2]]
                    marks += [[here[i] + (dst[i] - here[i]) * k / 8.0 for i in range(3)] for k in range(1, 9)]
                    here = dst
            LIVE["cast_marks"] = [m for m in marks if isinstance(m, list) and len(m) >= 3]
        on_top, under = False, False
        for m in LIVE["cast_marks"]:
            if lo.x <= m[0] <= hi.x and lo.y <= m[1] <= hi.y:
                on_top = on_top or abs(m[2] - hi.z) <= 0.3
                under = under or m[2] < lo.z
        return on_top, under

    def _slabs():
        """The wall / facade slabs of the set, as they really stand (cached):
        (object, centre, horizontal normal). Judged in the slab's OWN axes, not
        its world box: a wall of a room squared to the photo at 10 degrees has
        a world box over a metre thick and would not read as a wall at all."""
        if "slabs" in LIVE:
            return LIVE["slabs"]
        out = []
        for ob, lo, hi in _stage_boxes():
            m3 = ob.matrix_world.to_3x3()
            bb = [Vector(c_) for c_ in ob.bound_box]
            ax = []
            for i in range(3):
                ext = (max(v[i] for v in bb) - min(v[i] for v in bb))
                w = m3 @ Vector([1.0 if j == i else 0.0 for j in range(3)])
                ax.append((ext * w.length, w.normalized() if w.length > 1e-9 else Vector((0, 0, 1))))
            up = [a for a in ax if abs(a[1].z) >= 0.9]
            flat = [a for a in ax if abs(a[1].z) < 0.3]
            if len(up) != 1 or len(flat) != 2:
                continue
            thin, longa = sorted(flat, key=lambda a: a[0])
            if up[0][0] >= 2.2 and thin[0] <= 1.2 and longa[0] >= 3.0:
                n = Vector((thin[1].x, thin[1].y, 0.0)).normalized()
                c = ob.matrix_world @ (sum(bb, Vector()) / 8.0)
                out.append((ob, c, n))
        LIVE["slabs"] = out
        return out

    def _view_inside(pos):
        """Is the stage view inside the set's walls? The box the wall slabs
        enclose (procedural or modeled), below their top — in the walls' own
        frame, so a room turned off the axes still holds its view."""
        if "walls_box" not in LIVE:
            box = None
            sl = _slabs()
            if sl:
                # The frame: the normal of the longest-standing slab.
                n0 = sl[0][2]
                e1, e2 = Vector((n0.x, n0.y, 0.0)), Vector((-n0.y, n0.x, 0.0))
                for ob, _c, _n in sl:
                    m = ob.matrix_world
                    for c_ in ob.bound_box:
                        p = m @ Vector(c_)
                        q = Vector((p.dot(e1), p.dot(e2), p.z))
                        box = (q.copy(), q.copy()) if box is None else (
                            Vector((min(box[0].x, q.x), min(box[0].y, q.y), min(box[0].z, q.z))),
                            Vector((max(box[1].x, q.x), max(box[1].y, q.y), max(box[1].z, q.z))))
                # Its height: the LOWEST wall top. A backdrop outside a window
                # (a night sky slab) stands taller than the room and made a
                # view above the ceiling read as "inside".
                top_ = min(max((ob.matrix_world @ Vector(c_)).z for c_ in ob.bound_box) for ob, _c, _n in sl)
                box = (box[0], Vector((box[1].x, box[1].y, min(box[1].z, top_))), e1, e2)
            if box is None and set_kind == "room":
                box = (Vector((-W / 2, -D / 2, 0.0)), Vector((W / 2, D / 2, H)), Vector((1, 0, 0)), Vector((0, 1, 0)))
            LIVE["walls_box"] = box
        box = LIVE["walls_box"]
        if box is None:
            return False
        u, v = pos.dot(box[2]), pos.dot(box[3])
        return box[0].x < u < box[1].x and box[0].y < v < box[1].y and pos.z < box[1].z

    def _stage_cutaway(on):
        """Dollhouse cut: hide the walls between the stage camera and the set
        and whatever roofs it from above (awnings, ceilings) — never in a shot."""
        if on and LIVE.get("cut_want") is not None and not LIVE.get("cut_dirty"):
            _apply_cut(LIVE["cut_want"])
            return
        LIVE.pop("cut_dirty", None)
        want = set()
        if on and LIVE["stage_view"] and _view_inside(LIVE["stage_view"]["pos"]):
            # Standing in the room: it is seen as it is, every wall in place,
            # save what the occluder pass found standing in front of the action.
            want = set(LIVE.get("occl_hide", set()))
            LIVE["cut_want"] = want
            _apply_cut(want)
            return
        if on and LIVE["stage_view"]:
            pos, tgt = LIVE["stage_view"]["pos"], LIVE["stage_view"]["tgt"]
            slab_ = {ob.name: (c, n) for ob, c, n in _slabs()}
            for ob, lo, hi in _stage_boxes():
                d = hi - lo
                if ob.name in slab_:  # a wall / facade slab: between the view and its target?
                    c, n = slab_[ob.name]
                    sp, st = (pos - c).dot(n), (tgt - c).dot(n)
                    if sp * st < 0 and abs(sp - st) > 0.5:
                        want.add(ob.name)
                elif lo.z >= 2.0 and d.z <= 0.6 and max(d.x, d.y) >= 1.5 and pos.z > hi.z:  # a roof
                    on_top, under = _cast_relation(lo, hi)
                    if not on_top and (under or set_kind == "room"):
                        want.add(ob.name)
            want |= LIVE.get("occl_hide", set())
        if on:
            LIVE["cut_want"] = want
        _apply_cut(want)

    def _stage_occluders():
        """While the clock runs, nothing may stand between the stage view and
        the action. Rays from the view to the cast, the active camera and the
        view's target: a wall, ceiling, floor, what backs onto them or a tall
        piece mid-room they cross goes (never a table or a chair), whole when it is a slab or reaches the action, otherwise behind the
        stage camera's near clip (a dado merged across four walls, a door).
        Only the stage's own layer and camera: the shots never change."""
        sv = LIVE["stage_view"]
        if not sv:
            return
        pos = sv["pos"]
        fwd = (sv["tgt"] - pos).normalized()
        ortho = bool(sv.get("ortho"))
        pts = [sv["tgt"]]
        for ch in CHARS.values():
            pts.append(ch["hips"].matrix_world.translation.copy())
            pts.append(ch["neck"].matrix_world.translation.copy())
        cam = CAMS.get(LIVE["stage_shot"])
        if cam is not None:
            pts.append(cam.matrix_world.translation.copy())
        reach = math.atan(18.0 / sv["lens"]) * 1.2
        in_view = []
        for p in pts:
            v = p - pos
            if v.dot(fwd) > 0.1 and (ortho or v.angle(fwd, 0.0) <= reach):
                in_view.append(p)
        if not in_view:
            return
        nearest = min((p - pos).dot(fwd) for p in in_view)
        if "occl_boxes" not in LIVE:
            def _moves(ob):
                while ob is not None:
                    if ob.animation_data:
                        return True
                    ob = ob.parent
                return False
            LIVE["occl_boxes"] = [(ob, lo, hi, sorted(hi - lo)) for ob, lo, hi in _stage_boxes()
                                  if max(hi - lo) >= 1.2 and not _moves(ob)
                                  and not (hi.z >= 2.0 and _cast_relation(lo, hi)[0])]
        rays = [(p, False) for p in in_view]
        if set_kind == "room" and (abs(pos.x) > W / 2 or abs(pos.y) > D / 2 or not 0 < pos.z < H):
            # Looking in from outside, also across the frame, at the action's depth: the shell (and the
            # furniture backed against it) may not block the rest of the picture.
            right = fwd.cross(Vector((0, 0, 1))).normalized()
            up = right.cross(fwd)
            depth0 = max((p - pos).dot(fwd) for p in in_view) + 0.5
            half = depth0 * 18.0 / sv["lens"]
            for ix in range(-3, 4):
                for iz in range(-2, 3):
                    g = pos + fwd * depth0 + right * (half * ix / 3.0) + up * (half * 0.56 * iz / 2.0)
                    if abs(g.x) < W / 2 and abs(g.y) < D / 2 and 0.05 < g.z < H:
                        rays.append((g, True))

        def _outside(lo, hi):
            # The shell and what backs onto it, even merged across all its walls.
            return max(abs(lo.x), abs(hi.x)) > W / 2 - 0.6 or max(abs(lo.y), abs(hi.y)) > D / 2 - 0.6 \
                or lo.z > H - 0.3 or hi.z < 0.1

        hide, clip = set(), 0.0
        for p, shell_only in rays:
            o = p - fwd * (p - pos).dot(fwd) if ortho else pos
            d = p - o
            far = d.length - 0.15
            d = d.normalized()
            for ob, lo, hi, sz in LIVE["occl_boxes"]:
                if ob.name in hide or not (_outside(lo, hi) or (not shell_only and hi.z >= 2.0)):
                    continue
                t0, t1 = 0.0, far
                for i in range(3):
                    if abs(d[i]) < 1e-6:
                        if o[i] < lo[i] or o[i] > hi[i]:
                            t1 = -1.0
                            break
                    else:
                        a, b = (lo[i] - o[i]) / d[i], (hi[i] - o[i]) / d[i]
                        t0, t1 = max(t0, min(a, b)), min(t1, max(a, b))
                if t0 > t1:
                    continue
                # A hidden place's objects (each shot shows only its place)
                # have no evaluated mesh: they hide nothing.
                try:
                    if not ob.visible_get():
                        continue
                    inv = ob.matrix_world.inverted()
                    hit, loc, _n, _i = ob.ray_cast(inv @ o, (inv.to_3x3() @ d).normalized())
                except (RuntimeError, ReferenceError):
                    continue
                if not hit:
                    continue
                w = ob.matrix_world @ loc
                if (w - o).length >= far:
                    continue
                depth = (w - pos).dot(fwd)
                slab_like = sz[0] <= 0.6 and sz[1] >= 1.5
                if set_kind == "room" and not slab_like and _outside(lo, hi):
                    # A piece merged along the shell (a dado, the pictures of
                    # every wall) only counts where it lines a wall the view
                    # looks THROUGH: hit on a side wall or the floor, its cut
                    # would slice the room (floor, table) in front of the cast.
                    # Seen from above the room the view passes OVER every
                    # wall: only the ceiling can stand in the way (a cut at a
                    # wall's dado would slice the room above the table).
                    above = pos.z > H
                    through = (not above and abs(w.x) > W / 2 - 0.6 and w.x * pos.x > 0 and abs(pos.x) > W / 2) \
                        or (not above and abs(w.y) > D / 2 - 0.6 and w.y * pos.y > 0 and abs(pos.y) > D / 2) \
                        or (w.z > H - 0.3 and above)
                    if not through:
                        continue
                if slab_like or depth >= nearest - 0.4:
                    hide.add(ob.name)
                else:
                    clip = max(clip, depth + 0.1)
        if hide != LIVE.get("occl_hide", set()):
            LIVE["occl_hide"] = hide
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        # A place in the world, not a distance: a view moving between two
        # passes must not drag the cut through what it hides.
        pt = pos + fwd * clip if clip > 0.0 else None
        if pt != LIVE.get("occl_clip"):
            LIVE["occl_clip"] = pt
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)

    def _stage_layer():
        """The stage draws through its OWN view layer: the dollhouse cut hides
        walls there only, so the shot views (main layer) never lose them and
        both can draw every frame without toggling visibility."""
        vl = scn.view_layers.get("stage")
        if vl is None:
            vl = scn.view_layers.new("stage")
        return vl

    def _on_wall():
        """What hangs on each wall slab (a picture, a door, a window, a
        shelf, a clock): thin along the wall's normal, touching its face,
        inside its span. A wall the cut hides takes these with it (user: the
        pictures and doors of a hidden wall must go too). Cached."""
        if "on_wall" in LIVE:
            return LIVE["on_wall"]
        out = {}
        sl = _slabs()
        slab_names = {ob.name for ob, _c, _n in sl}
        cast = {o_.name for ch in CHARS.values() for o_ in [ch["root"]] + list(ch["root"].children_recursive)}
        cands = []
        for o_ in scn.objects:
            if o_.type != "MESH" or o_.name in slab_names or o_.name in cast or o_.name.startswith(("cam", "Cam", "sky_dome")):
                continue
            moving, x_ = False, o_
            while x_ is not None:
                if x_.animation_data:
                    moving = True
                    break
                x_ = x_.parent
            if moving:
                continue
            cands.append((o_, [o_.matrix_world @ Vector(c_) for c_ in o_.bound_box]))
        for ob, c, n in sl:
            t = Vector((-n.y, n.x, 0.0))
            wc = [ob.matrix_world @ Vector(c_) for c_ in ob.bound_box]
            wn = [(v - c).dot(n) for v in wc]
            wt = [(v - c).dot(t) for v in wc]
            half = (max(wn) - min(wn)) / 2
            t0, t1 = min(wt) - 0.05, max(wt) + 0.05
            z0, z1 = min(v.z for v in wc) - 0.05, max(v.z for v in wc) + 0.05
            mine = []
            for o_, cs in cands:
                on_ = [(v - c).dot(n) for v in cs]
                ot = [(v - c).dot(t) for v in cs]
                oz = [v.z for v in cs]
                thick = max(on_) - min(on_)
                near = min(abs(x) for x in on_) <= half + 0.12
                if thick <= 0.45 and near and max(abs(x) for x in on_) <= half + 0.5 \
                        and min(ot) >= t0 and max(ot) <= t1 and min(oz) >= z0 and max(oz) <= z1 \
                        and max(max(ot) - min(ot), max(oz) - min(oz)) >= 0.15:
                    mine.append(o_.name)
            out[ob.name] = mine
        LIVE["on_wall"] = out
        return out

    def _apply_cut(want):
        # A hidden wall takes what hangs on it.
        try:
            ow = _on_wall()
            want = set(want) | {m for w_ in want for m in ow.get(w_, ())}
        except Exception as e:
            print("[scene3d] on-wall:", repr(e), flush=True)
        hidden = LIVE.setdefault("cut", set())
        vl = _stage_layer()
        for name in hidden - want:
            ob = scn.objects.get(name)
            if ob:
                ob.hide_set(False, view_layer=vl)
        for name in want - hidden:
            ob = scn.objects.get(name)
            if ob:
                ob.hide_set(True, view_layer=vl)
        LIVE["cut"] = want

    def _cam_path(sid):
        """The shot camera's positions over its own window (drawn as a path)."""
        if sid in LIVE["paths"]:
            return LIVE["paths"][sid]
        sh = _by_id[sid]
        cam = CAMS[sid]
        f0 = ms_to_frame(int(sh.get("startMs") or 0))
        f1 = ms_to_frame(int(sh.get("startMs") or 0) + int(sh.get("durationMs") or 3000))
        keep = scn.frame_current
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        pts, aims = [], []
        for fr in list(range(f0, f1 + 1, max(1, FPS // 8))) + [f1]:
            scn.frame_set(fr)
            pts.append(cam.matrix_world.translation.copy())
            if tob is not None:
                aims.append(tob.matrix_world.translation.copy())
        scn.frame_set(keep)
        moved = max((p - pts[0]).length for p in pts) > 0.05
        LIVE["paths"][sid] = pts if moved else []
        # Where it looks over the shot: drawn too, so a pan reads as a path.
        LIVE.setdefault("aim_paths", {})[sid] = aims if aims and max((a - aims[0]).length for a in aims) > 0.05 else []
        return LIVE["paths"][sid]

    def _shot_at(ms):
        hits = [sid for sid in ORDER
                if int(_by_id[sid].get("startMs") or 0) <= ms < int(_by_id[sid].get("startMs") or 0) + int(_by_id[sid].get("durationMs") or 3000)]
        return hits

    _POLY = gpu.shader.from_builtin("POLYLINE_UNIFORM_COLOR")
    _FILL = gpu.shader.from_builtin("UNIFORM_COLOR")

    def _frame_font():
        """A fine monospace with a cursive f-stop sign, once; Blender's own
        monospace where the system has none, its default font as a last resort."""
        fid = LIVE.get("frame_font")
        if fid is None:
            fid = -1
            for path_ in ("/System/Library/Fonts/Menlo.ttc", "C:/Windows/Fonts/consola.ttf",
                          os.path.join(bpy.utils.system_resource("DATAFILES", path="fonts"), "bmonofont-i18n.ttf")):
                if os.path.exists(path_):
                    fid = blf.load(path_)
                    if fid >= 0:
                        break
            fid = LIVE["frame_font"] = fid if fid >= 0 else 0
        return fid

    def _hull2d(pts):
        """Convex hull of 2D points (monotone chain), counter-clockwise."""
        pts = sorted(set(pts))
        if len(pts) < 3:
            return pts
        cross = lambda o, a, b: (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
        lo, hi = [], []
        for p_ in pts:
            while len(lo) >= 2 and cross(lo[-2], lo[-1], p_) <= 0:
                lo.pop()
            lo.append(p_)
        for p_ in reversed(pts):
            while len(hi) >= 2 and cross(hi[-2], hi[-1], p_) <= 0:
                hi.pop()
            hi.append(p_)
        return lo[:-1] + hi[:-1]

    def _lines(coords, color, width, w, h):
        if not coords:
            return
        _POLY.bind()
        _POLY.uniform_float("viewportSize", (w, h))
        _POLY.uniform_float("lineWidth", width * LIVE.get("px", 1.0))  # stage drawn at screen pixels
        _POLY.uniform_float("color", color)
        batch_for_shader(_POLY, "LINES", {"pos": coords}).draw(_POLY)

    def _cam_model():
        """Wireframe film camera in camera space (looks down -Z, +Y up), the
        lens at the origin: (points, edges). Metres, about 0.7 m long."""
        pts, edges = [], []

        def add(vs, es):
            o_ = len(pts)
            pts.extend(Vector(v) for v in vs)
            edges.extend((a + o_, b + o_) for a, b in es)

        def box(x0, x1, y0, y1, z0, z1):
            vs = [(x, y, z) for z in (z0, z1) for y in (y0, y1) for x in (x0, x1)]
            es = [(0, 1), (2, 3), (0, 2), (1, 3), (4, 5), (6, 7), (4, 6), (5, 7), (0, 4), (1, 5), (2, 6), (3, 7)]
            add(vs, es)

        # Body behind the lens.
        box(-0.09, 0.09, -0.12, 0.12, 0.14, 0.62)
        # Lens hood: a short truncated pyramid opening forward.
        n_, f_ = (0.045, 0.045), (0.085, 0.065)
        add([(-n_[0], -n_[1], 0.14), (n_[0], -n_[1], 0.14), (n_[0], n_[1], 0.14), (-n_[0], n_[1], 0.14),
             (-f_[0], -f_[1], 0.0), (f_[0], -f_[1], 0.0), (f_[0], f_[1], 0.0), (-f_[0], f_[1], 0.0)],
            [(0, 1), (1, 2), (2, 3), (3, 0), (4, 5), (5, 6), (6, 7), (7, 4), (0, 4), (1, 5), (2, 6), (3, 7)])
        # Two reels on top, their axis across the body (X).
        import math as _m
        k_, r_ = 12, 0.13
        for zc in (0.25, 0.51):
            vs = []
            for x in (-0.04, 0.04):
                for i in range(k_):
                    a = 2 * _m.pi * i / k_
                    vs.append((x, 0.12 + r_ + r_ * _m.sin(a), zc + r_ * _m.cos(a)))
            es = [(i, (i + 1) % k_) for i in range(k_)] + [(k_ + i, k_ + (i + 1) % k_) for i in range(k_)]
            es += [(i, k_ + i) for i in range(0, k_, 2)]
            add(vs, es)
        return pts, edges

    _CAM_MODEL = _cam_model()

    def _draw_cams(view, proj, w, h):
        """The active shot camera only, amber (white while selected) with its
        frustum (+ its move as a path); the other cameras stay hidden."""
        active = LIVE["stage_shot"]
        if LIVE.get("stage_noshot"):
            return
        gpu.state.depth_test_set("NONE")
        gpu.state.blend_set("ALPHA")
        with gpu.matrix.push_pop():
            gpu.matrix.load_matrix(view)
            with gpu.matrix.push_pop_projection():
                gpu.matrix.load_projection_matrix(proj)
                for sid in ORDER:
                    if sid != active or LIVE.get("stage_pov"):  # through it: no frame of its own
                        continue
                    cam = _cam_for(sid)
                    mw = cam.matrix_world
                    apex = mw.translation
                    # Behind the camera the frame overlay (_draw_frame) stands
                    # for it. Otherwise a film camera (body, two reels, lens
                    # hood) in wireframe, and its field of view.
                    if not LIVE.get("stage_follow"):
                        seg = []
                        for a_, b_ in _CAM_MODEL[1]:
                            seg += [mw @ _CAM_MODEL[0][a_], mw @ _CAM_MODEL[0][b_]]
                        _lines(seg, (1.0, 1.0, 1.0, 1.0) if LIVE.get("stage_sel") else (1.0, 0.62, 0.25, 1.0), 1.8, w, h)
                        fp, _fd = _frame_at(sid)
                        segf, segr = [], []
                        for i in range(4):
                            segf += [apex, fp[i]]
                            segr += [fp[i], fp[(i + 1) % 4]]
                        _lines(segf, (0.92, 0.92, 0.9, 0.55), 1.1, w, h)
                        _lines(segr, (0.92, 0.92, 0.9, 0.8), 1.4, w, h)
                    else:
                        # No camera, but the rays from where it stands to its
                        # frame's corners: which way it points.
                        segf = []
                        for v_ in _frame_at(sid)[0]:
                            segf += [apex, v_]
                        _lines(segf, (1.0, 1.0, 1.0, 0.35), 1.0 / LIVE.get("px", 1.0), w, h)
                    if not LIVE.get("stage_sel"):  # the move shows only on the selected camera
                        continue
                    pts = LIVE["paths"].get(sid) or []
                    segp = []
                    for a, b in zip(pts, pts[1:]):
                        segp += [a, b]
                    _lines(segp, (1.0, 0.62, 0.25, 0.7), 1.4, w, h)
                    aims = LIVE.get("aim_paths", {}).get(sid) or []
                    sega = []
                    for a, b in zip(aims, aims[1:]):
                        sega += [a, b]
                    _lines(sega, (0.92, 0.92, 0.9, 0.55), 1.2, w, h)
                    tob = bpy.data.objects.get(f"cam_target_{sid}")
                    if tob is not None:  # the line of sight, now
                        _lines([apex, tob.matrix_world.translation.copy()], (1.0, 0.62, 0.25, 0.35), 1.0, w, h)
        gpu.state.blend_set("NONE")

    def _frame_at(sid):
        """The camera's frame in the world, out to where it focuses (the focus
        distance with depth of field, else its aim point): (top right, bottom
        right, bottom left, top left), distance."""
        cam = _cam_for(sid)
        mw = cam.matrix_world
        apex = mw.translation
        cd_ = cam.data
        fwd = -(mw.to_3x3() @ Vector((0, 0, 1)))
        tob = bpy.data.objects.get(f"cam_target_{sid}") if cam is CAMS[sid] else None
        if cam is not CAMS[sid]:
            fd = LIVE.get("rig_dist", 3.0)
        elif cd_.dof.use_dof:
            fo = cd_.dof.focus_object
            fd = (fo.matrix_world.translation - apex).dot(fwd) if fo is not None else float(cd_.dof.focus_distance)
        elif tob is not None:
            fd = (tob.matrix_world.translation - apex).dot(fwd)
        else:
            fd = 5.0
        fd = max(0.3, min(80.0, fd))
        return [mw @ (v * (fd / max(1e-4, -v.z))) for v in cd_.view_frame(scene=scn)], fd

    def _fit_frame(sid, view, proj, w, h):
        """Through the camera: a projection showing its whole frame with room
        around it, whatever the stage's shape, clear of the stage's tool column
        on the right. It only changes what surrounds the frame."""
        m = proj @ view
        xs, ys = [], []
        for v in _frame_at(sid)[0]:
            q = m @ Vector((v.x, v.y, v.z, 1.0))
            if q.w <= 1e-4:
                return proj
            xs.append(q.x / q.w)
            ys.append(q.y / q.w)
        bw, bh = max(xs) - min(xs), max(ys) - min(ys)
        if bw <= 1e-4 or bh <= 1e-4:
            return proj
        px = LIVE.get("px", 1.0)
        pad, tools = 28.0 * px, 96.0 * px
        if w - pad - tools < w * 0.4:  # too narrow to give the tools a column
            tools = pad
        lo_x, hi_x = -1 + 2 * pad / w, 1 - 2 * tools / w
        lo_y, hi_y = -1 + 2 * pad / h, 1 - 2 * pad / h
        s_ = min((hi_x - lo_x) / bw, (hi_y - lo_y) / bh)
        tx = (lo_x + hi_x) / 2 - s_ * (max(xs) + min(xs)) / 2
        ty = (lo_y + hi_y) / 2 - s_ * (max(ys) + min(ys)) / 2
        return Matrix(((s_, 0, 0, tx), (0, s_, 0, ty), (0, 0, 1, 0), (0, 0, 0, 1))) @ proj

    def _draw_frame(sid, view, proj, w, h):
        """What the camera captures, as a viewfinder: outside darkened, rounded
        corners, thirds, centre cross, lens and aperture. Screen space, on the
        stage image, so it never lags behind the frame it marks."""
        fp, fd = _frame_at(sid)
        m = proj @ view

        def ndc(v):
            q = m @ Vector((v.x, v.y, v.z, 1.0))
            return None if q.w <= 1e-4 else (q.x / q.w, q.y / q.w)

        def mix(a, b, u):
            return a + (b - a) * u

        corners = [ndc(v) for v in fp]
        if any(c_ is None for c_ in corners):
            return
        # Where it is on the stage (0..1, y down; top left first, clockwise).
        LIVE["frame_at"] = [round(q_, 4) for c_ in (corners[3], corners[0], corners[1], corners[2])
                            for q_ in ((c_[0] + 1) / 2, (1 - c_[1]) / 2)]
        px = LIVE.get("px", 1.0)
        pix = [Vector(((c_[0] + 1) * w / 2, (c_[1] + 1) * h / 2)) for c_ in corners]
        sides = [(pix[(i + 1) % 4] - pix[i]).length for i in range(4)]
        rad = min(12.0 * px, min(sides) * 0.2)
        ring = []
        for i in range(4):  # each corner, rounded with a quadratic curve
            at = pix[i]
            a_ = at + (pix[i - 1] - at).normalized() * rad
            b_ = at + (pix[(i + 1) % 4] - at).normalized() * rad
            for k_ in range(7):
                u = k_ / 6
                ring.append(a_ * (1 - u) ** 2 + at * (2 * u * (1 - u)) + b_ * (u * u))
        rc = sum(pix, Vector((0.0, 0.0))) / 4
        far = [p_ + (p_ - rc).normalized() * (4.0 * (w + h)) for p_ in ring]

        def to3(p_):
            return (p_.x * 2 / w - 1, p_.y * 2 / h - 1, 0.0)

        tris = []
        n_ = len(ring)
        for i in range(n_):
            j = (i + 1) % n_
            tris += [to3(ring[i]), to3(ring[j]), to3(far[i]), to3(ring[j]), to3(far[j]), to3(far[i])]
        ln_ = []
        for i in range(n_):
            ln_ += [to3(ring[i]), to3(ring[(i + 1) % n_])]
        guides = []
        for u in (1 / 3, 2 / 3):
            for a_, b_ in ((mix(fp[3], fp[0], u), mix(fp[2], fp[1], u)), (mix(fp[3], fp[2], u), mix(fp[0], fp[1], u))):
                qa, qb = ndc(a_), ndc(b_)
                if qa and qb:
                    guides += [(qa[0], qa[1], 0.0), (qb[0], qb[1], 0.0)]
        ctr = ndc(sum(fp, Vector((0.0, 0.0, 0.0))) / 4)
        cross = []
        if ctr:
            cx_, cy_ = 5.0 * px * 2 / w, 5.0 * px * 2 / h
            cross = [(ctr[0] - cx_, ctr[1], 0.0), (ctr[0] + cx_, ctr[1], 0.0), (ctr[0], ctr[1] - cy_, 0.0), (ctr[0], ctr[1] + cy_, 0.0)]
        gpu.state.depth_test_set("NONE")
        gpu.state.blend_set("ALPHA")
        with gpu.matrix.push_pop():
            gpu.matrix.load_identity()
            with gpu.matrix.push_pop_projection():
                gpu.matrix.load_projection_matrix(Matrix.Identity(4))
                _FILL.bind()
                _FILL.uniform_float("color", (0.0, 0.0, 0.0, float(LIVE.get("stage_dim") or 0.3)))
                batch_for_shader(_FILL, "TRIS", {"pos": tris}).draw(_FILL)
                # Hairlines: one physical pixel, whatever the screen's density.
                _lines(guides, (1.0, 1.0, 1.0, 0.22), 1.0 / px, w, h)
                _lines(cross, (1.0, 1.0, 1.0, 0.9), 1.0 / px, w, h)
                # Hovered or selected (it stands for the camera): brighter.
                lit = LIVE.get("frame_hover") or LIVE.get("stage_sel")
                _lines(ln_, (1.0, 1.0, 1.0, 0.95 if lit else 0.5), (1.6 if lit else 1.0) / px, w, h)
                # The readout, in the frame's top corners, kept on screen.
                gpu.matrix.load_projection_matrix(Matrix(((2 / w, 0, 0, -1), (0, 2 / h, 0, -1), (0, 0, 1, 0), (0, 0, 0, 1))))
                cd_ = CAMS[sid].data
                fid = _frame_font()
                # Sized to the frame: full size on a large frame, smaller on a
                # small one, gone when it would only cover what it frames.
                fw_ = min((pix[0] - pix[3]).length, (pix[1] - pix[2]).length)
                fh_ = min((pix[3] - pix[2]).length, (pix[0] - pix[1]).length)
                k_ = min(1.0, fw_ / (520.0 * px), fh_ / (290.0 * px))
                pad = 10.0 * px * k_
                big_, small_ = 10.5 * px * k_, 8.0 * px * k_

                def text(s_, x_, y_, size, alpha, right=False):
                    blf.size(fid, size)
                    blf.color(fid, 1.0, 1.0, 1.0, alpha)
                    tw = blf.dimensions(fid, s_)[0]
                    x0 = x_ - tw if right else x_
                    blf.position(fid, max(4.0, min(w - tw - 4.0, x0)), max(4.0, min(h - size - 4.0, y_)), 0)
                    blf.draw(fid, s_)

                if k_ < 0.55:
                    gpu.state.blend_set("NONE")
                    return
                blf.enable(fid, blf.SHADOW)
                blf.shadow(fid, 3, 0.0, 0.0, 0.0, 0.45)
                blf.shadow_offset(fid, 1, -1)
                tl, tr_ = pix[3], pix[0]
                text(f"{cd_.lens:.0f}mm", tl.x + pad, tl.y - pad - big_, big_, 1.0)
                text(f"FOV {math.degrees(cd_.angle_x):.0f}" + chr(176), tl.x + pad, tl.y - pad - big_ - small_ - 4 * px * k_, small_, 0.6)
                if cd_.dof.use_dof:
                    text(chr(402) + f"/{cd_.dof.aperture_fstop:g}", tr_.x - pad, tr_.y - pad - big_, big_, 1.0, right=True)
                    text(f"AF {fd:.1f}m", tr_.x - pad, tr_.y - pad - big_ - small_ - 4 * px * k_, small_, 0.6, right=True)
                label = LIVE.get("stage_label")
                if label:  # the take, named by the app (its number and language)
                    text(str(label), pix[1].x - pad, pix[1].y + pad, small_, 0.6, right=True)
                blf.disable(fid, blf.SHADOW)
        gpu.state.blend_set("NONE")

    def _track_cast():
        """What the overview keeps centred: what the home view frames — the
        cast (characters with a sheet; else everyone) — where it is NOW:
        (centre, points). Falls back to the active camera's aim."""
        cast = [c.get("id") for c in S.get("characters") or [] if c.get("characterId") and c.get("id") in CHARS]
        pts = []
        for cid in _near_active_cam(_participants(cast or list(CHARS))):
            root = CHARS[cid]["root"].matrix_world.translation
            pts += [root.copy(), root + Vector((0, 0, float(CHARS[cid].get("height") or 1.7)))]
        tob = bpy.data.objects.get(f"cam_target_{LIVE['stage_shot']}")
        if not pts:
            if tob is None:
                return None, []
            pts = [tob.matrix_world.translation.copy()]
        # The shot's camera is part of the overview: always in frame, so the
        # scene reads (who is filmed, and from where).
        cam = CAMS.get(LIVE.get("stage_shot"))
        if cam is not None and not S.get("cardPreview"):
            pts.append(cam.matrix_world.translation.copy())
        lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
        hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
        return (lo + hi) / 2, pts

    def _fit_dist(c, pts, d, lens):
        """Distance along view direction d (pointing from the target to the
        lens) at which every point fits — as the home view measures it."""
        right = d.cross(Vector((0, 0, 1)))
        right = right.normalized() if right.length > 1e-5 else Vector((1, 0, 0))
        up = right.cross(d).normalized()
        tan_h = 18.0 / max(1.0, lens)
        tan_v = tan_h * 0.7
        dist = 3.0
        for p in pts:
            q = p - c
            along = q.dot(d)
            dist = max(dist, abs(q.dot(right)) / tan_h + along, abs(q.dot(up)) / tan_v + along)
        return dist * 1.25 + 0.8

    def _track_overview():
        """Centred overview — as if the home button were pressed every frame,
        from one angle: the view keeps its direction (the home one, or the
        user's after orbiting), its target follows the cast, and its distance
        refits the cast (times the user's own zoom), eased so it never pumps."""
        sv = LIVE["stage_view"]
        if sv is None or time.time() - LIVE.get("cam_edit_at", 0.0) < 0.6:
            return  # a camera being dragged: the view holds still under the pointer
        c, pts = _track_cast()
        if c is None:
            return
        tr = LIVE.get("track_off")
        if tr is None:
            v = sv["pos"] - sv["tgt"]
            d = v.normalized() if v.length > 1e-4 else Vector((0, -1, 0.6)).normalized()
            fit = _fit_dist(c, pts, d, sv["lens"])
            if LIVE.pop("track_recentre", False):
                # Just switched on: centred on the cast and the camera, fitted,
                # from the home angle (a little from the side, camera in view).
                try:
                    hp, ht, _hl = _stage_home()
                    hv = hp - ht
                    if hv.length > 1e-4:
                        d = hv.normalized()
                        fit = _fit_dist(c, pts, d, sv["lens"])
                except Exception:
                    pass
                LIVE["track_off"] = {"d": d, "shift": Vector((0, 0, 0)), "zoom": 1.0, "dist": fit}
            else:
                LIVE["track_off"] = {"d": d, "shift": sv["tgt"] - c, "zoom": max(0.05, v.length / fit), "dist": v.length}
            return
        fit = _fit_dist(c, pts, tr["d"], sv["lens"])
        # Eased while playing (never pumps); paused, exact: the same moment
        # always frames the same, however the playhead got there.
        tr["dist"] += (fit * tr["zoom"] - tr["dist"]) * (0.15 if LIVE.get("playing") else 1.0)
        tgt = c + tr["shift"]
        pos = tgt + tr["d"] * tr["dist"]
        if (pos - sv["pos"]).length < 1e-4 and (tgt - sv["tgt"]).length < 1e-4:
            return
        LIVE["stage_view"] = {"pos": pos, "tgt": tgt, "lens": sv["lens"], "ortho": sv.get("ortho", False)}
        LIVE["cut_dirty"] = True
        LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)

    def _follow_active_cam():
        """Follow mode: the stage view sits behind and a little above the
        active camera, looking where it looks, so its frame and everything it
        sees are in view — as the camera moves, keys change or time runs."""
        sid = LIVE["stage_shot"]
        cam = CAMS.get(sid)
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        if cam is None or tob is None:
            return
        p = cam.matrix_world.translation.copy()
        a = tob.matrix_world.translation.copy()
        fwd = a - p
        dist = max(0.5, fwd.length)
        fwd.normalize()
        flat = Vector((fwd.x, fwd.y, 0.0))
        flat = flat.normalized() if flat.length > 1e-4 else Vector((0.0, 1.0, 0.0))
        back = max(1.8, min(6.0, 1.0 + dist * 0.22))
        pos = p - flat * back + Vector((0.0, 0.0, 0.6 + back * 0.3))
        tgt = p + fwd * min(dist, 12.0) * 0.55  # between the camera and what it frames
        lens = max(14.0, min(40.0, float(cam.data.lens) * 0.75))  # a bit wider than the camera
        key = (tuple(round(v, 3) for v in pos), tuple(round(v, 3) for v in tgt), round(lens, 1))
        if key == LIVE.get("follow_key"):
            return
        LIVE["follow_key"] = key
        LIVE["stage_view"] = {"pos": pos, "tgt": tgt, "lens": lens, "ortho": False}
        LIVE["cut_dirty"] = True
        LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)

    def _stage_proj(view, proj):
        """Where the active camera sits on the stage image (to pick it)."""
        m = proj @ view
        out = []
        for sid in ORDER:
            # Not drawn behind the camera: nothing to pick, no number beside it.
            if sid != LIVE["stage_shot"] or LIVE.get("stage_follow") or LIVE.get("stage_noshot"):
                continue
            cam = CAMS[sid]
            p = cam.matrix_world.translation
            q = m @ Vector((p.x, p.y, p.z, 1.0))
            if q.w <= 1e-4:
                continue
            # The drawn camera's points on screen (the GUI takes their hull),
            # so a click anywhere on the camera picks it, not only its label.
            mw = cam.matrix_world
            poly = []
            for v in [p] + [mw @ c for c in _CAM_MODEL[0]]:
                qq = m @ Vector((v.x, v.y, v.z, 1.0))
                if qq.w > 1e-4:
                    poly += [round((qq.x / qq.w + 1) / 2, 4), round((1 - qq.y / qq.w) / 2, 4)]
            out.append({"shot": sid, "x": (q.x / q.w + 1) / 2, "y": (1 - q.y / q.w) / 2, "frustum": poly})
        return out

    def _same_json(a, b):
        """Same value, numbers within 1e-3, a missing key == None."""
        if isinstance(a, dict) and isinstance(b, dict):
            return all(_same_json(a.get(k_), b.get(k_)) for k_ in set(a) | set(b))
        if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
            return len(a) == len(b) and all(_same_json(x_, y_) for x_, y_ in zip(a, b))
        if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool):
            return abs(float(a) - float(b)) < 1e-3
        return a == b

    def _reload(req):
        """Pool: take this Blender over for another scene without a restart.
        Everything this run owns goes (clients, socket, surfaces, offscreens,
        draw handler, the world and its data); then the builder runs again,
        in this process, on the new scene — same port. Compiled shaders stay
        in the process, so the next scene draws in a fraction of a cold start."""
        import time as _tm
        _t0 = _tm.time()
        print(f"[scene3d] live reload -> {req.get('scene')}", flush=True)
        for conn in list(LIVE["clients"]):
            try:
                conn.close()
            except Exception:
                pass
        LIVE["clients"] = []
        try:
            srv.close()
        except Exception:
            pass
        for sf in LIVE["surf"].values():
            if sf.get("s") and _SURF is not None:
                _SURF.bls_release(sf["s"])
        LIVE["surf"] = {}
        for o_ in list(offscreen.values()):
            try:
                o_.free()
            except Exception:
                pass
        offscreen.clear()
        try:
            bpy.types.SpaceView3D.draw_handler_remove(LIVE["draw_h"], "WINDOW")
        except Exception:
            pass
        # While the next world builds, the viewport must not draw it with
        # EEVEE: every frame_set of the build would re-evaluate and redraw
        # (a reload took 2.5x a cold build). The new run sets it back.
        try:
            sp_, _r_ = _view3d()
            if sp_:
                sp_.shading.type = "SOLID"
        except Exception:
            pass
        # The world and everything it made, in ONE batch (one by one, 2000+
        # objects took seconds).
        try:
            bpy.data.batch_remove(list(bpy.data.objects) + list(bpy.data.collections))
        except Exception:
            for ob_ in list(bpy.data.objects):
                bpy.data.objects.remove(ob_, do_unlink=True)
            for co_ in list(bpy.data.collections):
                bpy.data.collections.remove(co_)
        for vl_ in list(scn.view_layers)[1:]:
            scn.view_layers.remove(vl_)
        # The models this Blender imported stay (import_model's cache): their
        # meshes, materials, pictures and node groups.
        keep_ = set()

        def _keep_tree(nt_):
            if nt_ is None or nt_ in keep_:
                return
            keep_.add(nt_)
            for n_ in nt_.nodes:
                if getattr(n_, "image", None) is not None:
                    keep_.add(n_.image)
                _keep_tree(getattr(n_, "node_tree", None))

        for id_ in list(bpy.data.meshes) + list(bpy.data.lights):
            if id_.get("koi_cache"):
                keep_.add(id_)
                for m_ in getattr(id_, "materials", []):
                    if m_ is not None:
                        keep_.add(m_)
                        _keep_tree(m_.node_tree)
        try:
            bpy.data.batch_remove([id_ for coll_ in (bpy.data.actions, bpy.data.cameras, bpy.data.lights, bpy.data.meshes,
                                                     bpy.data.curves, bpy.data.materials, bpy.data.images,
                                                     bpy.data.node_groups, bpy.data.worlds) for id_ in coll_ if id_ not in keep_])
        except Exception as e_:
            print(f"[scene3d] live reload: batch remove: {e_}", flush=True)
        for coll_ in (bpy.data.actions, bpy.data.cameras, bpy.data.lights, bpy.data.meshes, bpy.data.curves,
                      bpy.data.materials, bpy.data.images, bpy.data.node_groups, bpy.data.worlds):
            for id_ in [x_ for x_ in coll_ if x_ not in keep_]:
                try:
                    coll_.remove(id_)
                except Exception:
                    pass
        try:
            bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
        except Exception:
            pass
        print(f"[scene3d] live reload: old world cleared in {_tm.time() - _t0:.1f}s", flush=True)
        argv_ = sys.argv[:]
        i_ = argv_.index("--scene")
        argv_[i_ + 1] = req["scene"]
        script_ = req.get("script") or __file__

        def _again():
            sys.argv = argv_
            _t1 = _tm.time()
            try:
                with open(script_, "r", encoding="utf-8") as f_:
                    code_ = compile(f_.read(), script_, "exec")
                exec(code_, {"__name__": "__main__", "__file__": script_})
                print(f"[scene3d] live reload: world built in {_tm.time() - _t1:.1f}s", flush=True)
            except SystemExit:
                print("Traceback: reload exited", flush=True)
            except Exception:
                import traceback
                traceback.print_exc()
                sys.stdout.flush()
            return None

        bpy.app.timers.register(_again, first_interval=0.05)

    def _strip_step(now):
        """One filmstrip frame per tick, only while nothing plays or moves:
        move the scene to that moment and ask _draw for it. The next normal
        tick puts the clock frame back (main_fr is reset)."""
        q = LIVE.get("strip_q")
        if not q or LIVE.get("strip_draw"):
            return False
        if max(LIVE.get("clock_at", 0.0), LIVE.get("moved_at", 0.0), LIVE.get("cmd_at", 0.0)) > now - 0.6:
            return False
        try:  # half-compiled shaders would land in the strip
            if bpy.app.is_job_running("SHADER_COMPILATION"):
                return False
        except Exception:
            pass
        job = q[0]
        if job["conn"] not in LIVE["clients"] or job["shot"] not in CAMS:
            q.pop(0)
            return False
        if job["i"] == 0 and LIVE.get("lit_for") != job["shot"]:
            apply_shot_light(_by_id[job["shot"]])
            LIVE["lit_for"] = job["shot"]
        _show_place(job["shot"])  # the next live tick shows the stage's again
        # Until it does, the world shows the STRIP's place: no stage or
        # preview frame may go out (the stage lit another clip's place).
        LIVE["place_lent"] = True
        scn.frame_set(ms_to_frame(job["times"][job["i"]]))
        LIVE["main_fr"] = None
        LIVE["stage_fr"] = None
        LIVE["strip_draw"] = job
        LIVE["draw_req"] = "strip"
        for win in bpy.context.window_manager.windows:
            for area in win.screen.areas:
                if area.type == "VIEW_3D":
                    area.tag_redraw()
        return True

    def _strip_draw(ctx, sp, reg, dg, used):
        job = LIVE.pop("strip_draw", None)
        if job is None:
            return
        cam = CAMS[job["shot"]]
        w, h = job["w"], job["h"]
        o = _offscreen_k(("strip", w, h), w, h, used)
        o.draw_view3d(scn, ctx.view_layer, sp, reg, cam.matrix_world.inverted(),
                      cam.calc_matrix_camera(dg, x=w, y=h), do_color_management=True)
        px = o.texture_color.read()
        px.dimensions = w * h * 4
        with open(job["out"], "ab") as f_:
            mv_ = memoryview(px)
            f_.write(mv_.cast("B") if mv_.format != "B" else mv_)
        job["i"] += 1
        if job["i"] >= len(job["times"]):
            LIVE["strip_q"].remove(job)
            _send_json({"type": "strip_done", "shot": job["shot"], "out": job["out"], "w": w, "h": h,
                        "n": len(job["times"])}, only=job["conn"])
        LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)

    def _send_json(obj, only=None):
        data = json.dumps(obj).encode()
        head = struct.pack("<4sIII", b"BRXJ", 0, 0, len(data))
        for conn in ([only] if only else list(LIVE["clients"])):
            try:
                conn.setblocking(True)
                conn.sendall(head + data)
                conn.setblocking(False)
            except Exception:
                if conn in LIVE["clients"]:
                    LIVE["clients"].remove(conn)

    def _seq_locate(t):
        """Scene mode: absolute sequence time → (shot id, ms inside it)."""
        acc = 0.0
        for sid in ORDER:
            d = int(_by_id[sid].get("durationMs") or 3000)
            if t < acc + d:
                return sid, t - acc
            acc += d
        last = ORDER[-1]
        return last, float(int(_by_id[last].get("durationMs") or 3000))

    def _seq_total():
        return float(sum(int(_by_id[sid].get("durationMs") or 3000) for sid in ORDER))

    def _active():
        """Current (shot id, ms inside the shot)."""
        return _seq_locate(LIVE["ms"]) if LIVE["seq"] else (LIVE["shot"], LIVE["ms"])

    def _cam_now():
        sid, _ms = _active()
        f = LIVE["stage_view"] if LIVE["stage"] else LIVE["free"]
        if f:
            return f["pos"], f["tgt"], f["lens"]
        cam = CAMS[sid]
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        return cam.matrix_world.translation.copy(), (tob.matrix_world.translation.copy() if tob else Vector((0, 4, 1))), cam.data.lens
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", args.live))
    srv.listen(4)
    srv.setblocking(False)
    offscreen = {}  # (w, h) → GPUOffScreen, one per size in use

    def _view3d():
        for win in bpy.context.window_manager.windows:
            for area in win.screen.areas:
                if area.type == "VIEW_3D":
                    for reg in area.regions:
                        if reg.type == "WINDOW":
                            return area.spaces.active, reg
        return None, None

    # ── camera editing from the stage (live) ───────────────────────────
    # Every edit lands on a KEYFRAME of the shot camera at the scene time it
    # is made: a key already there is changed, otherwise one is inserted
    # from the camera as it is at that moment — so changing anything at
    # another time animates the camera. A shot without explicit keyframes
    # is first baked into them from its built move (same path on screen).
    def _anim_curves(obj):
        ad = obj.animation_data
        if not ad or not ad.action:
            return []
        act = ad.action
        layers = getattr(act, "layers", None)
        if not layers:
            return list(act.fcurves)
        # Blender 5 layered actions: the camera object and its data (lens,
        # focus) can share ONE action in separate slots — read this ID's slot
        # only (the legacy "fcurves" gives the first slot, i.e. the object's).
        slot = getattr(ad, "action_slot", None)
        out = []
        for layer in layers:
            for strip in layer.strips:
                if slot is not None:
                    try:
                        bag = strip.channelbag(slot)
                    except Exception:
                        bag = None
                    if bag is not None:
                        out.extend(bag.fcurves)
                else:
                    for bag in strip.channelbags:
                        out.extend(bag.fcurves)
        return out

    def _cam_pose_at(sid, frame):
        keep = scn.frame_current
        scn.frame_set(int(frame))
        cam = CAMS[sid]
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        pose = (cam.matrix_world.translation.copy(),
                tob.matrix_world.translation.copy() if tob else cam.matrix_world.translation + Vector((0, 4, 0)),
                float(cam.data.lens))
        scn.frame_set(keep)
        return pose

    def _frame_ms(frame):
        return (frame - 1) * 1000.0 / FPS

    def _shot_keys(sid):
        """The shot camera as explicit keyframes [{t, position, target, lens}]
        (t = ms from the shot start)."""
        sh = _by_id[sid]
        keys = sh.get("keyframes") or (sh.get("camera") or {}).get("keyframes")
        s_ms = int(sh.get("startMs") or 0)
        # Keys snapped to frames can land a few ms outside the shot (its start
        # is not on a frame): clamp, or the first key sits before the shot and
        # an edit at its start keys a new one instead of changing it.
        dur_ = int(sh.get("durationMs") or 3000)
        inw = lambda t_: max(0, min(dur_, int(round(t_))))
        if keys and all(isinstance(k.get("position"), (list, tuple)) and isinstance(k.get("target"), (list, tuple))
                        for k in keys):
            return [{"t": inw(k.get("t") or k.get("ms") or 0), "position": list(k["position"]),
                     "target": list(k["target"]), "lens": float(k.get("lens") or (sh.get("camera") or {}).get("lens") or 35),
                     **({"focus": float(k["focus"])} if isinstance(k.get("focus"), (int, float)) else {})}
                    for k in keys]
        # A move (dolly, pan, zoom…) only lives in the animation: its keys
        # are where the camera, its aim or its lens are keyed in the shot.
        frames = set()
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        for id_, path_ in ((CAMS[sid], "location"), (tob, "location"), (CAMS[sid].data, "lens")):
            if id_ is None:
                continue
            for fc in _anim_curves(id_):
                if fc.data_path == path_:
                    frames.update(int(round(kp.co[0])) for kp in fc.keyframe_points)
        f0_, f1_ = ms_to_frame(s_ms), ms_to_frame(s_ms + dur_)
        # A move solved over a wider window (a trimmed shot) is keyed past
        # the shot's edges: key it where the shot starts and ends instead.
        edges = ({f0_} if any(f_ < f0_ for f_ in frames) else set()) | ({f1_} if any(f_ > f1_ for f_ in frames) else set())
        frames = {f_ for f_ in frames if f0_ <= f_ <= f1_} | edges
        if not frames:
            frames = {f0_}
        out = []
        for fr in sorted(frames):
            p, a, ln = _cam_pose_at(sid, fr)
            t_ = inw(_frame_ms(fr) - s_ms)
            if out and out[-1]["t"] == t_:
                continue
            out.append({"t": t_, "position": [round(v, 4) for v in p],
                        "target": [round(v, 4) for v in a], "lens": round(ln, 2)})
        return out

    def _rebuild_cam(sid):
        cam_ = bpy.data.objects.get(f"cam_{sid}")
        tgt_ = bpy.data.objects.get(f"cam_target_{sid}")
        fresh_ = False
        if cam_ is not None and tgt_ is not None and cam_.type == "CAMERA" and cam_.data.users == 1:
            fr_ = scn.frame_current
            CAMS[sid] = build_camera(_by_id[sid], reuse=(cam_, tgt_))
            was_scene_cam = False
            if scn.frame_current == fr_ and LIVE.get("main_fr") == fr_:
                # Same objects, same frame: only the camera's new keys to
                # evaluate, not the whole world (a full frame_set, ~50 ms).
                try:
                    bpy.context.view_layer.update()
                    _stage_layer().depsgraph.update()
                    fresh_ = True
                except Exception:
                    fresh_ = False
        else:
            for name in (f"cam_{sid}", f"cam_target_{sid}"):
                ob = bpy.data.objects.get(name)
                if ob is not None:
                    data = ob.data
                    bpy.data.objects.remove(ob, do_unlink=True)
                    if data is not None and data.users == 0:
                        bpy.data.cameras.remove(data)
            was_scene_cam = scn.camera is None
            CAMS[sid] = build_camera(_by_id[sid])
        prev_ = LIVE.setdefault("fcurves", {}).pop(sid, None)
        if prev_ is not None:
            LIVE.setdefault("fcurves_prev", {})[sid] = prev_
        LIVE.setdefault("skeys", {}).pop(sid, None)
        sh_ = _by_id[sid]
        kf_ = sh_.get("keyframes") or (sh_.get("camera") or {}).get("keyframes")
        if kf_ and all(isinstance(k_.get("position"), (list, tuple)) and isinstance(k_.get("target"), (list, tuple))
                       for k_ in kf_):
            # Explicit keys are read straight from the shot (no frame_set):
            # at once, so the stage never draws the camera with no keys (they
            # all vanished after deleting one, until the playhead moved).
            LIVE["skeys"][sid] = _shot_keys(sid)
        if was_scene_cam:
            scn.camera = CAMS[sid]
        LIVE["paths"].pop(sid, None)
        if not fresh_:
            LIVE["stage_stale"] = True  # re-evaluate the frame with the new camera

    def _screen_ray(x, y):
        """Ray from the stage camera through (x, y) of its image (0..1, y down)
        → (origin, direction, tan of half the vertical view)."""
        f = LIVE["stage_view"]
        pos, tgt, ln = f["pos"], f["tgt"], f["lens"]
        fwd = (tgt - pos).normalized()
        right = fwd.cross(Vector((0, 0, 1))).normalized()
        up = right.cross(fwd).normalized()
        half_w = 18.0 / ln
        half_h = half_w * LIVE["h"] / LIVE["w"]
        sx, sy = (x * 2 - 1), (1 - y * 2)
        if f.get("ortho"):  # parallel rays from the image plane
            dist = (tgt - pos).length
            return pos + right * (sx * half_w * dist) + up * (sy * half_h * dist), fwd, half_h
        d = (fwd + right * (sx * half_w) + up * (sy * half_h)).normalized()
        return pos, d, half_h

    def _drag_delta(point, drag, vertical):
        """World motion of POINT dragged on screen from (x0, y0) to (x1, y1):
        on the horizontal plane through it, or straight up / down."""
        o, d0, half_h = _screen_ray(drag[0], drag[1])
        _o, d1, _h = _screen_ray(drag[2], drag[3])
        if vertical:
            dist = (point - o).length
            return Vector((0, 0, (drag[1] - drag[3]) * 2 * half_h * dist))
        hits = []
        for d in (d0, d1):
            if abs(d.z) < 1e-4:
                return Vector((0, 0, 0))
            t = (point.z - o.z) / d.z
            if t <= 0:
                return Vector((0, 0, 0))
            hits.append(o + d * t)
        out = hits[1] - hits[0]
        # A grazing view would fling the point to the horizon.
        lim = max(0.5, (point - o).length * 0.5)
        return out if out.length <= lim else out.normalized() * lim

    def _cam_state(sid):
        sh = _by_id[sid]
        cp = lambda v: json.loads(json.dumps(v)) if v is not None else None
        return {"shot": sid, "keyframes": cp(sh.get("keyframes")), "move": cp(sh.get("move")), "camera": cp(sh.get("camera"))}

    # ── REC: record the shot camera live (stage button) ───────────────
    # The shot plays in real time from its start while a RIG camera is
    # recorded every frame: whatever moves it (a Blender add-on the user
    # installed, a phone camera such as VirtuCamera, or the stage's own view
    # dragged with the mouse). The rig is the scene camera meanwhile, so an
    # add-on that drives the active camera drives it. At the end the take
    # becomes the shot's camera keyframes (thinned to what the move needs),
    # one undo step.
    def _rec_rig():
        # Named for the user: a phone camera add-on lists the scene's
        # cameras by name and the user picks this one.
        rig = bpy.data.objects.get("Braxil REC camera")
        if rig is None:
            rig = bpy.data.objects.new("Braxil REC camera", bpy.data.cameras.new("Braxil REC camera"))
            scn.collection.objects.link(rig)
            rig.rotation_mode = "QUATERNION"
            sid0 = LIVE.get("stage_shot") if LIVE.get("stage_shot") in _by_id else ORDER[0]
            p0, a0, l0 = _cam_pose_at(sid0, ms_to_frame(int(_by_id[sid0].get("startMs") or 0)))
            _rig_place(rig, p0, a0, l0)
            bpy.context.view_layer.update()
            LIVE["rig_seen"] = rig.matrix_world.copy()
        return rig

    def _rig_watch():
        """Out of REC: the rig moved by an add-on (the phone). The phone IS
        the active shot's camera while it drives: the stage draws that
        camera where the phone puts it (its body, frame and zoom move, the
        view stays), and through the camera the stage looks through it."""
        rig = _rec_rig()
        seen = LIVE.get("rig_seen")
        m = rig.matrix_world.copy()
        lens_ = float(rig.data.lens)
        LIVE["rig_seen"] = m
        moved = seen is not None and (any(abs(a_ - b_) > 1e-6 for ra, rb in zip(m, seen) for a_, b_ in zip(ra, rb))
                                      or abs(lens_ - LIVE.get("rig_lens", lens_)) > 1e-4)
        LIVE["rig_lens"] = lens_
        if moved:
            LIVE["phone_at"] = time.time()
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)

    def _phone_drives():
        """The phone moved the rig a moment ago, or is connected after
        moving it: it stands in for the active shot's camera."""
        at = LIVE.get("phone_at")
        if not at:
            return False
        if time.time() - at < 2.0:
            return True
        st = getattr(scn, "virtucamera", None)
        try:
            return bool(st is not None and st.server.is_connected)
        except Exception:
            return False

    def _cam_for(sid):
        """The camera object the stage shows for shot sid: the phone's rig for
        the active shot while the phone drives it, else the shot camera."""
        if sid == LIVE.get("stage_shot") and (LIVE.get("rec") or _phone_drives()):
            rig = bpy.data.objects.get("Braxil REC camera")
            if rig is not None:
                return rig
        return CAMS[sid]

    def _rig_place(rig, pos, tgt, lens):
        rig.location = pos
        d = tgt - pos
        if d.length > 1e-6:
            rig.rotation_quaternion = d.to_track_quat("-Z", "Y")
        rig.data.lens = float(lens)

    def _rig_pose(rig, dist):
        m = rig.matrix_world
        pos = m.translation.copy()
        fwd = (m.to_3x3() @ Vector((0, 0, -1))).normalized()
        return pos, pos + fwd * dist, float(rig.data.lens)

    def _rec_start(sid):
        sh = _by_id[sid]
        s_ms, dur = int(sh.get("startMs") or 0), int(sh.get("durationMs") or 3000)
        phone = _phone_drives()
        rig = _rec_rig()
        if phone:
            # The phone holds the camera: it starts where the phone is, and
            # the view the user looks from stays.
            pos, tgt, lens = _rig_pose(rig, LIVE.get("rig_dist", 3.0))
        else:
            pos, tgt, lens = _cam_pose_at(sid, ms_to_frame(s_ms))
            _rig_place(rig, pos, tgt, lens)
            bpy.context.view_layer.update()
        keep = {f_: LIVE.get(f_) for f_ in ("stage_pov", "stage_follow", "stage_track")}
        LIVE["rec"] = {"sid": sid, "s_ms": s_ms, "dur": dur, "t0": time.time(), "samples": [],
                       "dist": max(0.5, (tgt - pos).length), "rig_m": rig.matrix_world.copy(),
                       "cam": scn.camera, "keep": keep, "sent": 0.0}
        scn.camera = rig
        try:
            for o_ in bpy.context.selected_objects:
                o_.select_set(False)
            rig.select_set(True)
            bpy.context.view_layer.objects.active = rig
        except Exception:
            pass
        if not phone or not LIVE.get("stage_view"):
            LIVE["stage_view"] = {"pos": pos.copy(), "tgt": tgt.copy(), "lens": lens, "ortho": False}
        sv_ = LIVE["stage_view"]
        LIVE["rec"]["sv"] = (sv_["pos"].copy(), sv_["tgt"].copy(), lens)
        LIVE["stage_shot"] = sid
        _send_json({"type": "rec", "on": True, "shot": sid, "ms": s_ms})

    def _rec_step(now):
        r = LIVE["rec"]
        LIVE["stage_follow"] = LIVE["stage_track"] = False
        rig = _rec_rig()
        sv = LIVE.get("stage_view") or {}
        if any(abs(a_ - b_) > 1e-6 for ra, rb in zip(rig.matrix_world, r["rig_m"]) for a_, b_ in zip(ra, rb)):
            # Something drives the rig (an add-on, a phone): the stage shows
            # the camera moving there (the view itself stays where it is).
            LIVE["phone_at"] = time.time()
            pos, tgt, lens = _rig_pose(rig, r["dist"])
        elif (not LIVE.get("stage_pov") and sv
              and (sv["pos"] - r["sv"][0]).length + (sv["tgt"] - r["sv"][1]).length > 1e-6):
            # The stage view was moved by hand: the rig goes with it.
            pos, tgt, lens = sv["pos"].copy(), sv["tgt"].copy(), float(sv.get("lens") or 35)
            _rig_place(rig, pos, tgt, lens)
            bpy.context.view_layer.update()
            r["dist"] = max(0.5, (tgt - pos).length)
        else:
            pos, tgt, lens = _rig_pose(rig, r["dist"])
        r["rig_m"] = rig.matrix_world.copy()
        LIVE["rig_seen"] = r["rig_m"]
        LIVE["rig_dist"] = r["dist"]
        if LIVE.get("stage_view"):
            r["sv"] = (LIVE["stage_view"]["pos"].copy(), LIVE["stage_view"]["tgt"].copy(), lens)
        rel = (now - r["t0"]) * 1000.0
        r["samples"].append((min(rel, r["dur"]), pos.copy(), tgt.copy(), lens))
        LIVE["stage_ms"] = LIVE["clock"] = r["s_ms"] + min(rel, r["dur"])
        LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        LIVE["cut_dirty"] = True
        if now - r["sent"] > 0.066:
            r["sent"] = now
            _send_json({"type": "rec", "on": True, "shot": r["sid"], "ms": int(LIVE["clock"])})
        if rel >= r["dur"]:
            _rec_stop(True)

    def _rec_keys(samples, dur):
        """The recorded take, one sample per frame, thinned to the keys the
        move needs (a straight stretch keeps its two ends)."""
        per = {}
        for t_, p_, a_, l_ in samples:
            per[int(round(t_ * FPS / 1000.0))] = (t_, p_, a_, l_)
        raw = [per[f_] for f_ in sorted(per)]
        if not raw:
            return []
        # Smoothed over a few frames: a hand-held phone shakes and a view
        # updated in bursts steps; the keys follow the move, not the noise.
        pts = []
        for i in range(len(raw)):
            win = raw[max(0, i - 3):i + 4]
            n_ = float(len(win))
            pts.append((raw[i][0], sum((w_[1] for w_ in win), Vector()) / n_,
                        sum((w_[2] for w_ in win), Vector()) / n_, sum(w_[3] for w_ in win) / n_))
        keep = {0, len(pts) - 1}

        def err(i, j, m):
            u = (pts[m][0] - pts[i][0]) / max(1e-6, pts[j][0] - pts[i][0])
            ep = (pts[m][1] - pts[i][1].lerp(pts[j][1], u)).length
            ea = (pts[m][2] - pts[i][2].lerp(pts[j][2], u)).length * 0.5
            el = abs(pts[m][3] - (pts[i][3] + (pts[j][3] - pts[i][3]) * u)) * 0.01
            return max(ep, ea, el)
        stack = [(0, len(pts) - 1)]
        while stack:
            i, j = stack.pop()
            if j - i < 2:
                continue
            m, e = max(((m_, err(i, j, m_)) for m_ in range(i + 1, j)), key=lambda x: x[1])
            if e > 0.012:
                keep.add(m)
                stack += [(i, m), (m, j)]
        out = []
        for i in sorted(keep):
            t_, p_, a_, l_ = pts[i]
            t_ = 0 if i == 0 else (dur if i == len(pts) - 1 and t_ >= dur - 1000.0 / FPS else t_)
            out.append({"t": int(round(t_)), "position": [round(v, 4) for v in p_],
                        "target": [round(v, 4) for v in a_], "lens": round(l_, 2)})
        return out

    def _rec_stop(save):
        r = LIVE.pop("rec", None)
        if not r:
            return False
        for f_, v_ in r["keep"].items():
            LIVE[f_] = v_
        scn.camera = r["cam"] if r["cam"] is not None and r["cam"].name in bpy.data.objects else CAMS.get(r["sid"])
        sid = r["sid"]
        keys = _rec_keys(r["samples"], r["dur"]) if save else []
        if len(keys) >= 1 and sid in _by_id:
            h = LIVE.setdefault("cam_undo", [])
            h.append(_cam_state(sid))
            del h[:-100]
            LIVE["cam_redo"] = []
            sh = _by_id[sid]
            cam_c = dict(sh.get("camera") or {})
            for f_ in ("frame", "keyframes", "move"):
                cam_c.pop(f_, None)
            if max(k_["lens"] for k_ in keys) - min(k_["lens"] for k_ in keys) > 0.3:
                cam_c.pop("lensKeys", None)  # the take zooms: its lens wins
            sh["keyframes"] = keys
            sh.pop("move", None)
            sh["camera"] = cam_c
            _rebuild_cam(sid)
            _send_json({"type": "cam_edited", "shot": sid, "keyframes": keys,
                        "camera": {f_: cam_c.get(f_) for f_ in CAM_FIELDS}})
        _send_json({"type": "rec", "on": False, "shot": sid, "saved": bool(keys), "keys": len(keys)})
        LIVE["dirty"] = 2
        return True

    # ── Phone camera add-ons, connected from Braxil ────────────────────
    # The stage's "phone camera" panel: starts the add-on's server and shows
    # its QR code in Braxil (the add-on's own panel lives in Blender's hidden
    # window). One connector per add-on Braxil knows how to drive.
    # The add-on streams the phone a picture of Blender's 3D view, read from
    # whatever window is active when its timer runs: Braxil's Blender window
    # is hidden, so the phone saw Blender's UI. Its host asks for that
    # picture through two methods; Braxil answers them with the REC camera
    # drawn offscreen (_draw renders it while the phone keeps asking).
    VC = {"want": None, "at": 0.0, "px": None, "size": None, "patched": False, "warned": False}

    def _vc_patch():
        if VC["patched"]:
            return
        host = None
        for m_ in list(sys.modules.values()):
            hc = getattr(m_, "BlenderHost", None)
            if isinstance(hc, type) and hasattr(hc, "get_capture_buffer") and hasattr(hc, "get_view_camera_rect_inputs"):
                host = hc
                break
        if host is None:
            return
        VC["mod"] = sys.modules.get(host.__module__)

        def rect_inputs(self_):
            r_ = scn.render
            asp = (r_.resolution_x * r_.pixel_aspect_x) / max(1e-6, r_.resolution_y * r_.pixel_aspect_y)
            W = 1280
            return {"zoom_value": 0.0, "offset_value_x": 0.0, "offset_value_y": 0.0,
                    "region_rect": (0, 0, W, max(2, int(round(W / asp)))),
                    "camera_aspect_ratio": asp, "fit_camera_frame_to_view": True}

        def capture(self_, x, y, w, h):
            w, h = max(2, int(w)), max(2, int(h))
            VC["want"], VC["at"] = (w, h), time.time()
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            if VC["px"] is None or VC["size"] != (w, h):
                return gpu.types.Buffer("UBYTE", (h, w, 4))
            return VC["px"]

        # The phone's moves are applied RELATIVE to an anchor: the shot
        # camera where the playhead is (set by _rig_anchor). The add-on sends
        # absolute poses from wherever the phone was when tracking began, so
        # the camera always started from the same spot whatever the shot.
        def _wrap_set(orig):
            # A pooled Blender reloads this script: wrap the add-on's own
            # function, never the previous run's wrapper.
            orig = getattr(orig, "_braxil_orig", orig)

            def setter(self_, camera_name, *a_, **kw_):
                r_ = orig(self_, camera_name, *a_, **kw_)
                try:
                    rig_ = bpy.data.objects.get(camera_name)
                    if rig_ is not None and rig_.name == "Braxil REC camera":
                        # matrix_basis: what was just set (matrix_local
                        # waits for the next depsgraph update).
                        m_ = rig_.matrix_basis.copy()
                        if VC.get("p0") is None:
                            VC["p0"] = m_.inverted()
                        anchor = VC.get("anchor")
                        if anchor is not None:
                            rig_.matrix_basis = anchor @ VC["p0"] @ m_
                except Exception as e:
                    print(f"[scene3d] phone camera anchor: {e!r}", flush=True)
                return r_
            setter._braxil_orig = orig
            return setter
        for nm_ in ("set_camera_transform", "set_camera_matrix_local_rows"):
            if hasattr(host, nm_):
                setattr(host, nm_, _wrap_set(getattr(host, nm_)))
        host.get_view_camera_rect_inputs = rect_inputs
        host.get_capture_buffer = capture
        VC["patched"] = True

    def _rig_anchor():
        """Out of REC, with the phone still a moment: when the shot or the
        playhead changes, the phone's camera starts again from that shot's
        camera there (its next moves are added to it)."""
        key = (LIVE.get("stage_shot"), ms_to_frame(LIVE.get("stage_ms") or 0))
        if key == VC.get("anchor_key") or key[0] not in CAMS:
            return
        VC["anchor_key"] = key
        if LIVE.get("playing"):
            return  # the clock running is not the user picking a moment
        pos, tgt, lens = _cam_pose_at(key[0], key[1])
        rig = _rec_rig()
        _rig_place(rig, pos, tgt, lens)
        bpy.context.view_layer.update()
        VC["anchor"] = rig.matrix_basis.copy()
        VC["p0"] = None  # the phone's next pose is the new zero
        LIVE["rig_seen"] = rig.matrix_world.copy()
        LIVE["rig_lens"] = float(lens)
        LIVE["rig_dist"] = max(0.5, (tgt - pos).length)
        LIVE["phone_at"] = None

    def _vc_watch():
        """The add-on serves from a Blender timer; an error inside it
        unregisters that timer and the phone hangs on "connecting". Bring it
        back (the error is in the live log)."""
        mod = VC.get("mod")
        st = getattr(scn, "virtucamera", None)
        fn = getattr(mod, "timer_function", None) if mod is not None else None
        if st is None or fn is None:
            return
        try:
            # Every phone connection change, in the live log (to tell a
            # phone that never reached us from one that dropped).
            state_ = (bool(st.server.is_serving), bool(st.server.is_connected))
            if state_ != VC.get("last_state"):
                VC["last_state"] = state_
                cli_ = st.server.client_ip if state_[1] else ""
                print(f"[scene3d] phone link: serving={state_[0]} connected={state_[1]} {cli_}", flush=True)
            if st.server.is_serving and not bpy.app.timers.is_registered(fn):
                print("[scene3d] phone camera add-on timer stopped (see the error above): restarted", flush=True)
                bpy.app.timers.register(fn)
        except Exception as e:
            print(f"[scene3d] phone camera watchdog: {e!r}", flush=True)

    def _vc_draw(ctx, sp, reg, dg, used):
        if not VC["want"] or time.time() - VC["at"] > 1.0:
            return
        try:
            w_, h_ = VC["want"]
            rig_ = _rec_rig()
            o_ = _offscreen_k(("vc", w_, h_), w_, h_, used)
            o_.draw_view3d(scn, ctx.view_layer, sp, reg, rig_.matrix_world.inverted(),
                           rig_.calc_matrix_camera(dg, x=w_, y=h_), do_color_management=True)
            px_ = o_.texture_color.read()
            px_.dimensions = (h_, w_, 4)
            VC["px"], VC["size"] = px_, (w_, h_)
        except Exception as e:
            if not VC["warned"]:
                VC["warned"] = True
                print(f"[scene3d] phone camera picture failed: {e!r}", flush=True)

    def _virtucamera(op):
        st = getattr(scn, "virtucamera", None)
        if st is None:
            return None
        _vc_patch()
        server = st.server

        def run(opname):
            for win in bpy.context.window_manager.windows:
                for area in win.screen.areas:
                    if area.type == "VIEW_3D":
                        reg = next((r_ for r_ in area.regions if r_.type == "WINDOW"), None)
                        with bpy.context.temp_override(window=win, area=area, region=reg, scene=scn):
                            getattr(bpy.ops.view3d, opname)()
                        return
        if op == "restart":
            # Stuck connecting: the link starts over (a new QR, the phone
            # scans again). The user asked: no start guard.
            if server.is_serving:
                run("virtucamera_stop")
            VC["started_at"] = 0
            op = "start"
        busy = False
        # One start at a time: a second start while the first is still
        # coming up (the server reports serving a moment later) restarted
        # the listener and cut the phone off while it connected (seen
        # 19/12/2026: 7 starts in a row, the phone never got in).
        if op == "start" and not server.is_serving and time.time() - VC.get("started_at", 0) > 6.0:
            _free_phone_port(int(st.tcp_port))
            VC["started_at"] = time.time()
            run("virtucamera_start")
        if not server.is_serving and time.time() - VC.get("started_at", 0) > 3.0:
            busy = _port_taken(int(st.tcp_port))
        elif op == "stop" and server.is_serving:
            run("virtucamera_stop")
        elif op == "recenter":
            # The phone's tracking drifted: the camera goes back to the shot's
            # camera here, and the phone's pose right now becomes its zero.
            VC["anchor_key"] = None
            VC["p0"] = None
            LIVE["phone_at"] = None
        qr = None
        if server.is_serving and not server.is_connected:
            import tempfile
            qp = os.path.join(tempfile.gettempdir(), "virtucamera_qr_img.png")
            try:
                with open(qp, "rb") as fh:
                    qr = base64.b64encode(fh.read()).decode()
            except OSError:
                qr = None
        connected = bool(server.is_connected)
        return {"name": "VirtuCamera", "serving": bool(server.is_serving), "connected": connected,
                "client": (server.client_ip if connected else None),
                "camera": (server.current_camera or None) if connected else None,
                "port": int(st.tcp_port), "qr": qr, "busy": busy}

    def _port_taken(port):
        """Someone else (not this Blender) listens on the phone port."""
        import subprocess
        try:
            pids = subprocess.run(["lsof", "-t", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
                                  capture_output=True, text=True, timeout=3).stdout.split()
        except Exception:
            return False
        return any(p_.isdigit() and int(p_) != os.getpid() for p_ in pids)

    def _free_phone_port(port):
        """A Blender left behind by an earlier stage (its engine gone, so
        launchd is its parent) still holds the phone port: the add-on
        cannot listen and the phone hangs connecting. That Blender is ended;
        anything else holding the port is left alone (reported as busy)."""
        import subprocess
        try:
            pids = subprocess.run(["lsof", "-t", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN"],
                                  capture_output=True, text=True, timeout=3).stdout.split()
        except Exception:
            return
        for pid_ in pids:
            try:
                pid_ = int(pid_)
                if pid_ == os.getpid():
                    continue
                info = subprocess.run(["ps", "-o", "ppid=,comm=", "-p", str(pid_)],
                                      capture_output=True, text=True, timeout=3).stdout.strip().split(None, 1)
                if len(info) == 2 and info[0] == "1" and info[1].endswith("/Blender") and "/.koi/blender/" in info[1]:
                    print(f"[scene3d] phone port {port} held by an orphaned stage Blender ({pid_}): ended", flush=True)
                    os.kill(pid_, 9)
                    time.sleep(0.4)
            except Exception:
                pass

    def _device(op, conn):
        try:
            info = _virtucamera(op)
        except Exception as e:
            info = {"name": "VirtuCamera", "error": str(e)[:300]}
        _rec_rig()  # the camera to pick on the phone exists before it connects
        _send_json({"type": "device", "available": info is not None, "rig": "Braxil REC camera", **(info or {})},
                   only=conn)

    # Blender's own window (normally invisible): shown so the user can work
    # an add-on's panel (connect a phone camera, its QR code), hidden again.
    def _blender_window(show):
        if sys.platform != "darwin":
            return
        try:
            import ctypes
            import ctypes.util
            objc = ctypes.cdll.LoadLibrary(ctypes.util.find_library("objc"))
            objc.objc_getClass.restype = ctypes.c_void_p
            objc.sel_registerName.restype = ctypes.c_void_p
            sel = objc.sel_registerName
            fn = lambda res, *a: ctypes.CFUNCTYPE(res, ctypes.c_void_p, ctypes.c_void_p, *a)(
                ctypes.cast(objc.objc_msgSend, ctypes.c_void_p).value)

            class _Rect(ctypes.Structure):
                _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double), ("w", ctypes.c_double), ("h", ctypes.c_double)]
            app = fn(ctypes.c_void_p)(objc.objc_getClass(b"NSApplication"), sel(b"sharedApplication"))
            windows = fn(ctypes.c_void_p)(app, sel(b"windows"))
            for i in range(fn(ctypes.c_ulong)(windows, sel(b"count"))):
                w = fn(ctypes.c_void_p, ctypes.c_ulong)(windows, sel(b"objectAtIndex:"), i)
                if show:
                    fn(None, ctypes.c_long)(w, sel(b"setLevel:"), 3)  # floating, above Braxil
                    fn(None, _Rect, ctypes.c_bool)(w, sel(b"setFrame:display:"), _Rect(120, 120, 1180, 760), True)
                    fn(None, ctypes.c_double)(w, sel(b"setAlphaValue:"), 1.0)
                    fn(None, ctypes.c_bool)(w, sel(b"setIgnoresMouseEvents:"), False)
                    fn(None, ctypes.c_void_p)(w, sel(b"makeKeyAndOrderFront:"), None)
                else:
                    fn(None, ctypes.c_double)(w, sel(b"setAlphaValue:"), 0.0)
                    fn(None, ctypes.c_bool)(w, sel(b"setIgnoresMouseEvents:"), True)
                    fn(None, ctypes.c_long)(w, sel(b"setLevel:"), -2147483623)
            if show:
                fn(None, ctypes.c_bool)(app, sel(b"activateIgnoringOtherApps:"), True)
                for win in bpy.context.window_manager.windows:
                    for area in win.screen.areas:
                        if area.type == "VIEW_3D":
                            area.spaces.active.show_region_ui = True  # the add-ons' sidebar (N)
        except Exception as e:
            print(f"[scene3d] blender window: {e}", flush=True)

    # Camera settings the stage edits besides the keyframes (saved with them).
    CAM_FIELDS = ("dof", "fstop", "focusDistance", "focusOn", "focus", "focusKeys", "lensKeys", "lensKit")

    def _cam_edit(c, conn):
        sid = c.get("shot")
        if sid not in _by_id or not LIVE["stage_view"]:
            return False
        sh = _by_id[sid]
        op = c.get("op")
        if op == "focus" and c.get("key"):
            op = "focus_key"  # the focus distance keyed at the playhead
        if op == "focus" and c.get("unkey"):
            op = "focus_unkey"  # that focus key removed
        if op == "lens":
            op, c = "lane", {**c, "lane": "lens", "act": "key", "value": c.get("lens")}
        elif op in ("focus_key", "focus_unkey"):
            op, c = "lane", {**c, "lane": "focus", "act": "key" if op == "focus_key" else "unkey",
                             "value": c.get("distance")}
        if op == "lane":
            # Zoom and focus keys live apart from the camera's pose keys, each
            # on its lane: keyed at the playhead, slid in time, removed —
            # nothing else moves.
            lane = c.get("lane")
            fld = {"lens": ("lensKeys", "mm"), "focus": ("focusKeys", "d")}.get(lane)
            if not fld:
                return False
            lk, vk = fld
            cam_c = dict(sh.get("camera") or {})
            s0, dur0 = int(sh.get("startMs") or 0), int(sh.get("durationMs") or 3000)
            half_ = 500.0 / FPS
            relof = lambda ms_: int(round(max(0.0, min(float(dur0), float(ms_) - s0))))
            ks = _lane_fit(cam_c.get(lk), vk, dur0)
            if not ks:
                # First touch: keep what the shot had (the zoom on its pose keys;
                # a rack focus from the script, a character it follows) as keys,
                # or the edit would replace it wholesale.
                ks = _lane_bake(sid, lane)
            act = c.get("act")
            rel = relof(c.get("ms", c.get("t", s0)))
            if act == "key":
                v = float(c.get("value") or 0)
                if lane == "lens":
                    kit = cam_c.get("lensKit") if isinstance(cam_c.get("lensKit"), dict) else None
                    lo, hi = (float(kit.get("min") or 8), float(kit.get("max") or 300)) if kit else (8.0, 300.0)
                    v = round(max(lo, min(hi, v or 35.0)), 2)
                else:
                    v = round(max(0.1, min(500.0, v or 3.0)), 3)
                    cam_c["dof"] = True
                    cam_c.setdefault("fstop", 2.8)
                    for f_ in ("focusDistance", "focusOn", "focus"):
                        cam_c.pop(f_, None)
                ks = [x for x in ks if abs(int(x.get("t") or 0) - rel) > half_] + [{"t": rel, vk: v}]
            elif act == "unkey":
                near = [x for x in ks if abs(int(x.get("t") or 0) - rel) <= half_ + 1]
                if not near or (lane == "lens" and len(ks) <= 1):
                    return False
                ks.sort(key=lambda x: int(x.get("t") or 0))
                first = ks[0] is near[0]
                ks.remove(near[0])
                if first and ks:  # the next key becomes the lane's first: it starts the shot
                    ks[0]["t"] = 0
            elif act == "retime":
                to = relof(c.get("to", s0))
                near = [x for x in ks if abs(int(x.get("t") or 0) - rel) <= half_ + 1]
                if not near or any(x is not near[0] and abs(int(x.get("t") or 0) - to) <= half_ for x in ks):
                    return False
                near[0]["t"] = to
            else:
                return False
            ks.sort(key=lambda x: int(x.get("t") or 0))
            if ks:
                cam_c[lk] = ks
            else:
                cam_c.pop(lk, None)
            sh["camera"] = cam_c
            _rebuild_cam(sid)
            _send_json({"type": "cam_edited", "shot": sid, "op": "focus", "keyframes": sh.get("keyframes"),
                        "camera": {f_: cam_c.get(f_) for f_ in CAM_FIELDS}}, only=conn)
            return True
        if op == "focus":  # depth of field: aperture / focus distance, whole shot
            cam_c = dict(sh.get("camera") or {})
            if c.get("off"):
                for f_ in ("dof", "fstop", "focusDistance", "focusOn", "focus", "focusKeys"):
                    cam_c.pop(f_, None)
            else:
                cam_c["dof"] = True
                if c.get("fstop") is not None:
                    cam_c["fstop"] = round(max(0.7, min(32.0, float(c["fstop"]))), 2)
                if c.get("distance") is not None:
                    cam_c["focusDistance"] = round(max(0.1, min(500.0, float(c["distance"]))), 3)
                    cam_c.pop("focusOn", None)
                    cam_c.pop("focus", None)
            sh["camera"] = cam_c
            _rebuild_cam(sid)
            _send_json({"type": "cam_edited", "shot": sid, "op": "focus", "keyframes": sh.get("keyframes"),
                        "camera": {f_: cam_c.get(f_) for f_ in CAM_FIELDS}},
                       only=conn)
            return True
        s_ms = int(sh.get("startMs") or 0)
        dur = int(sh.get("durationMs") or 3000)
        keys = _shot_keys(sid)
        half = 500.0 / FPS
        cam_c = dict(sh.get("camera") or {})
        kit = cam_c.get("lensKit") if isinstance(cam_c.get("lensKit"), dict) else None
        def fit(mm):  # a focal length the shot's lens can reach
            lo, hi = (float(kit.get("min") or 8), float(kit.get("max") or 300)) if kit else (8.0, 300.0)
            return max(lo, min(hi, float(mm)))
        if op == "kit":
            # The lens on the camera (objetivo) is one for the whole shot: a
            # prime fixes the focal length, a zoom bounds it.
            k_ = c.get("kit")
            if isinstance(k_, dict) and k_.get("min"):
                kit = {"name": str(k_.get("name") or ""), "min": float(k_["min"]), "max": float(k_.get("max") or k_["min"])}
                cam_c["lensKit"] = kit
            else:
                kit = None
                cam_c.pop("lensKit", None)
            for k_ in keys:
                k_["lens"] = round(fit(k_["lens"]), 2)
            if isinstance(cam_c.get("lensKeys"), list):
                cam_c["lensKeys"] = [{**x, "mm": round(fit(x.get("mm") or 35), 2)} for x in cam_c["lensKeys"]
                                     if isinstance(x, dict)]
            i = None
        elif op in ("move", "aim", "pose", "rotate"):
            rel = max(0.0, min(float(dur), float(c.get("ms", s_ms)) - s_ms))
            i = next((j for j, k in enumerate(keys) if abs(k["t"] - rel) <= half), None)
            if i is None:
                p, a, ln = _cam_pose_at(sid, ms_to_frame(s_ms + rel))
                keys.append({"t": int(round(rel)), "position": list(p), "target": list(a), "lens": ln})
                keys.sort(key=lambda k: k["t"])
                i = next(j for j, k in enumerate(keys) if k["t"] == int(round(rel)))
        else:
            i = int(c.get("index", -1))
            if not 0 <= i < len(keys):
                return False
        if op == "retime":  # a keyframe slid along the shot
            t_ = int(round(max(0.0, min(float(dur), float(c.get("t") or 0)))))
            if any(j != i and abs(k_["t"] - t_) <= half for j, k_ in enumerate(keys)):
                return False
            keys[i]["t"] = t_
            keys.sort(key=lambda k_: k_["t"])
            i = None
        k = keys[i] if i is not None else None
        P, A = (Vector(k["position"]), Vector(k["target"])) if k else (None, None)
        def motion(pt):
            if c.get("delta") is not None:  # along a gizmo axis, world metres
                return Vector([float(v) for v in c["delta"]][:3])
            return _drag_delta(pt, c.get("drag") or [0, 0, 0, 0], bool(c.get("vertical")))
        if op in ("move", "key"):
            dv = motion(P)
            P = P + dv
            if c.get("truck"):  # the aim travels with the camera
                A = A + dv
            P.z = max(0.05, P.z)
        elif op in ("aim", "akey"):
            A = A + motion(A)
        elif op in ("rotate", "krotate"):
            # Turn the camera about an axis through it: its aim swings round.
            ax = Vector([float(v) for v in (c.get("axis") or [0, 0, 1])][:3])
            if ax.length > 1e-6:
                A = P + Matrix.Rotation(float(c.get("angle") or 0.0), 3, ax.normalized()) @ (A - P)
        elif op == "pose":  # the stage's own view becomes the camera here
            f = LIVE["stage_view"]
            P, A = f["pos"].copy(), f["tgt"].copy()
            k["lens"] = fit(c.get("lens") or f["lens"])
        elif op == "delete_key":
            if len(keys) > 1:
                keys.pop(i)
                if i == 0:  # the next key becomes the shot's first: it starts it
                    keys[0]["t"] = 0
        if k is not None and op != "delete_key":
            k["position"] = [round(v, 4) for v in P]
            k["target"] = [round(v, 4) for v in A]
        sh["keyframes"] = keys
        sh.pop("move", None)
        cam_c.pop("frame", None)  # baked aims are already composed
        cam_c.pop("keyframes", None)
        cam_c.pop("move", None)
        sh["camera"] = cam_c
        _rebuild_cam(sid)
        _send_json({"type": "cam_edited", "shot": sid, "keyframes": keys,
                    "camera": {f_: cam_c.get(f_) for f_ in CAM_FIELDS}}, only=conn)
        return True

    def _lane_bake(sid, lane):
        """The zoom / focus a shot has now, as keys of its lane [{t, mm|d}]."""
        sh = _by_id[sid]
        s0 = int(sh.get("startMs") or 0)
        if lane == "lens":
            return _runs([{"t": k["t"], "mm": round(float(k["lens"]), 2)} for k in _shot_keys(sid)], "mm")
        fc_ = _focus_curve(sid)
        times = [m_ - s0 for m_ in fc_["keys"]] or (
            [p_[0] - s0 for p_ in fc_["pts"]] if CAMS[sid].data.dof.focus_object is not None else [])
        out = []
        for t_ in times:
            d_ = _focus_at(sid, s0 + t_)
            if d_ is not None:
                out.append({"t": int(t_), "d": round(d_, 3)})
        return _runs(out, "d")

    def _runs(ks, vk):
        """Keys without repeats: a held value keeps only where it starts and,
        when it changes after, where it ends (the hold before a change)."""
        out = []
        for j, k_ in enumerate(ks):
            prev = ks[j - 1][vk] if j else None
            nxt = ks[j + 1][vk] if j + 1 < len(ks) else None
            same = lambda a_, b_: a_ is not None and b_ is not None and abs(a_ - b_) < 1e-3
            if j == 0 or not same(prev, k_[vk]) or (nxt is not None and not same(nxt, k_[vk])):
                out.append(k_)
        return out

    def _focus_at(sid, ms):
        """Focus distance of the shot camera at scene time MS (None: no DOF)."""
        cam = CAMS[sid]
        cd = cam.data
        if not cd.dof.use_dof:
            return None
        keep = scn.frame_current
        scn.frame_set(ms_to_frame(ms))
        fo = cd.dof.focus_object
        if fo is not None:
            fwd = -(cam.matrix_world.to_3x3() @ Vector((0, 0, 1)))
            d = (fo.matrix_world.translation - cam.matrix_world.translation).dot(fwd)
        else:
            d = float(cd.dof.focus_distance)
        scn.frame_set(keep)
        return max(0.1, d)

    def _focus_curve(sid):
        """The focus distance over the shot, for the stage's lane: points
        [ms, metres] and the moments it is keyed (rack focus from the script
        or pulled by hand). Cached until the camera is rebuilt."""
        cache = LIVE.setdefault("fcurves", {})
        if sid in cache:
            return cache[sid]
        # Mid-drag the lane keeps the curve it had (sampling it again is up
        # to 13 frame_sets inside the draw, on every step of the drag); the
        # draw after the hand lets go brings the real one.
        prev_ = LIVE.get("fcurves_prev", {}).get(sid)
        if prev_ is not None and time.time() - LIVE.get("cam_edit_at", 0.0) < 0.3:
            return prev_
        cam = CAMS[sid]
        cd = cam.data
        sh = _by_id[sid]
        s_ms = int(sh.get("startMs") or 0)
        dur = int(sh.get("durationMs") or 3000)
        out = {"pts": [], "keys": []}
        if cd.dof.use_dof:
            fr_of = lambda ms: 1 + ms * FPS / 1000.0
            fc = next((f for f in _anim_curves(cd) if f.data_path == "dof.focus_distance"), None)
            if fc is not None:
                for i in range(25):
                    ms = s_ms + dur * i / 24.0
                    out["pts"].append([int(ms), round(max(0.1, fc.evaluate(fr_of(ms))), 3)])
                for kp in fc.keyframe_points:
                    ms = _frame_ms(kp.co[0])
                    if s_ms - 1 <= ms <= s_ms + dur + 1:
                        out["keys"].append(int(round(ms)))
            elif cd.dof.focus_object is not None:
                # On a character / prop: the distance changes as they move.
                keep = scn.frame_current
                fo = cd.dof.focus_object
                for i in range(13):
                    ms = s_ms + dur * i / 12.0
                    scn.frame_set(ms_to_frame(ms))
                    fwd = -(cam.matrix_world.to_3x3() @ Vector((0, 0, 1)))
                    d = (fo.matrix_world.translation - cam.matrix_world.translation).dot(fwd)
                    out["pts"].append([int(ms), round(max(0.1, d), 3)])
                scn.frame_set(keep)
            else:
                d = round(float(cd.dof.focus_distance), 3)
                out["pts"] = [[s_ms, d], [s_ms + dur, d]]
        cache[sid] = out
        return out

    def _cam_handles(sid, m):
        """What the stage needs to draw and drag the selected camera: its
        keyframes (camera point + aim point), where it is and looks now, and
        the view-projection to put world points on screen."""
        out = {"vp": [round(v, 6) for row in m for v in row], "keys": [], "cam": None, "aim": None, "lens": None,
               "fstop": None, "focus": None, "kit": None, "s0": None, "dur": None}
        if sid not in _by_id:
            return out
        sh = _by_id[sid]
        s_ms = int(sh.get("startMs") or 0)
        # The same keys the edits index (_shot_keys), worked out outside the
        # draw callback (frame_set) — see the stage tick.
        for i, k in enumerate(LIVE.get("skeys", {}).get(sid) or []):
            if isinstance(k.get("position"), (list, tuple)) and isinstance(k.get("target"), (list, tuple)):
                out["keys"].append({"i": i, "ms": s_ms + max(0, min(int(sh.get("durationMs") or 3000), int(k.get("t") or 0))),
                                    "p": [float(v) for v in k["position"]][:3], "t": [float(v) for v in k["target"]][:3],
                                    "lens": float(k.get("lens") or 35),
                                    "focus": float(k["focus"]) if isinstance(k.get("focus"), (int, float)) else None})
        out["s0"], out["dur"] = s_ms, int(sh.get("durationMs") or 3000)
        kit = (sh.get("camera") or {}).get("lensKit")
        out["kit"] = kit if isinstance(kit, dict) else None
        out["fcurve"] = _focus_curve(sid)
        # The keys of each lane, as the stage draws them (scene ms).
        cc = sh.get("camera") or {}
        lk = _lane_fit(cc.get("lensKeys"), "mm", out["dur"])
        out["lensKeys"] = ([[s_ms + int(x.get("t") or 0), float(x.get("mm") or 35)] for x in lk] if lk else
                           [[x["t"], x["mm"]] for x in _runs([{"t": k_["ms"], "mm": k_["lens"]} for k_ in out["keys"]], "mm")])
        fk = _lane_fit(cc.get("focusKeys"), "d", out["dur"])
        out["focusKeys"] = ([s_ms + int(x.get("t") or 0) for x in fk] if fk else list(out["fcurve"]["keys"]))
        if not out["focusKeys"] and CAMS[sid].data.dof.use_dof:
            out["focusKeys"] = [s_ms]  # one focus for the whole shot: its key at the start, like zoom
        cam = CAMS[sid]
        drv = _cam_for(sid)  # the phone's rig while it drives this shot
        out["lens"] = round(float(drv.data.lens), 1)
        cd = cam.data
        if cd.dof.use_dof:  # aperture + focus distance now (rack focus included)
            out["fstop"] = round(float(cd.dof.aperture_fstop), 2)
            fo = cd.dof.focus_object
            if fo is not None:
                fwd = -(cam.matrix_world.to_3x3() @ Vector((0, 0, 1)))
                out["focus"] = round(max(0.1, (fo.matrix_world.translation - cam.matrix_world.translation).dot(fwd)), 2)
            else:
                out["focus"] = round(float(cd.dof.focus_distance), 2)
        out["cam"] = [round(v, 4) for v in drv.matrix_world.translation]
        tob = bpy.data.objects.get(f"cam_target_{sid}")
        if drv is not cam:
            fwd_ = -(drv.matrix_world.to_3x3() @ Vector((0, 0, 1)))
            out["aim"] = [round(v, 4) for v in drv.matrix_world.translation + fwd_ * LIVE.get("rig_dist", 3.0)]
        elif tob is not None:
            out["aim"] = [round(v, 4) for v in tob.matrix_world.translation]
        return out

    def _cmd(c, conn=None):
        k = c.get("cmd")
        if k == "surface":  # frames through shared memory instead of the socket
            if _SURF is None:
                _send_json({"type": "surface", "error": "unavailable"}, only=conn)
            elif c.get("on", True):
                LIVE["surf"].setdefault(conn, {"s": None, "size": None})
            else:
                sf = LIVE["surf"].pop(conn, None)
                if sf and sf["s"]:
                    _SURF.bls_release(sf["s"])
        elif k == "follow":  # timeline preview: this shot's camera at scene ms
            pw, ph = LIVE.setdefault("early_size", {}).pop(conn, (960, 540))
            fresh = conn not in LIVE["views"]
            v = LIVE["views"].setdefault(conn, {"shot": ORDER[0], "ms": 0.0, "w": pw, "h": ph})
            before = (v["shot"], ms_to_frame(v["ms"]), ms_to_frame(LIVE["clock"] or 0))
            new_ms = max(0.0, min(float(c.get("ms") or 0), float(DUR_MS)))
            # A paused player re-composes with a ±1/600 s nudge that comes
            # back here as a "new" time; on a frame boundary it flipped the
            # frame forever (endless redraws, never the still-frame quality).
            if (not fresh and c.get("shot", v["shot"]) == v["shot"] and abs(new_ms - v["ms"]) < 4.0
                    and abs(new_ms - (LIVE["clock"] or 0)) < 4.0):
                return False
            if c.get("shot") in _by_id:
                v["shot"] = c.get("shot")
            # Parked: its clip is not under the playhead (the preview shows
            # a rendered take there). It never decides the place or light.
            v["park"] = bool(c.get("park"))
            v["ms"] = max(0.0, min(float(c.get("ms") or 0), float(DUR_MS)))
            # A PARKED preview (its clip is not under the playhead: it waits
            # on that clip's first frame) never takes the clock from the
            # stage, which follows the real playhead. It did: leaving a live
            # clip for a rendered one, the park froze the stage for 0.5 s.
            if c.get("park") and LIVE["stage"] and any(c_ not in LIVE["views"] and c_ not in LIVE.get("ctl", set()) for c_ in LIVE["clients"]):
                # The clock goes back to the stage NOW: the preview's last
                # live follow would otherwise keep it for 0.5 s more, and the
                # stage stood still that long right after the cut.
                LIVE["follow_at"] = 0.0
                LIVE["clock"] = LIVE["stage_ms"]
                LIVE["time_at"] = time.time()
            else:
                LIVE["clock"] = v["ms"]
                if not c.get("park"):
                    LIVE["follow_at"] = time.time()
                LIVE["time_at"] = time.time()
            if not fresh and before == (v["shot"], ms_to_frame(v["ms"]), ms_to_frame(v["ms"])):
                return False
        elif k == "size" and conn in LIVE["views"]:
            LIVE["views"][conn]["w"] = max(64, int(c.get("w") or 960))
            LIVE["views"][conn]["h"] = max(64, int(c.get("h") or 540))
        elif k == "shot":
            LIVE["shot"] = c.get("id") or LIVE["shot"]
            LIVE["ms"] = 0.0
            LIVE["free"] = None
            LIVE["seq"] = False
        elif k == "sequence":  # scene mode: every shot in order, cut to cut
            LIVE["seq"] = True
            LIVE["free"] = None
            sid = c.get("from")
            LIVE["ms"] = 0.0
            if sid in ORDER:
                LIVE["ms"] = float(sum(int(_by_id[x].get("durationMs") or 3000) for x in ORDER[:ORDER.index(sid)]))
        elif k == "stage":
            LIVE["stage"] = bool(c.get("on", True))
            if c.get("ms") is not None:  # the home view frames the cast around now
                LIVE["stage_ms"] = max(0.0, min(float(c["ms"]), float(DUR_MS)))
            if LIVE["stage"]:
                LIVE["playing"] = False
                if c.get("shot") in _by_id:
                    LIVE["stage_shot"] = c.get("shot")
                pos, tgt, ln = _stage_home()
                if not LIVE["stage_view"] or c.get("home"):
                    LIVE["stage_view"] = {"pos": pos, "tgt": tgt, "lens": ln}
                    LIVE["track_off"] = None
                    LIVE["track_recentre"] = True  # tracking from home: on the cast, no offset
                LIVE["cut_dirty"] = True
                LIVE["stage_stale"] = True
            else:
                _stage_cutaway(False)
                v = LIVE["stage_view"]
                _send_json({"type": "stage_home", "pos": list(v["pos"]), "target": list(v["tgt"]), "lens": v["lens"],
                            "shots": [{"id": sid, "startMs": int(_by_id[sid].get("startMs") or 0),
                                       "durationMs": int(_by_id[sid].get("durationMs") or 3000)} for sid in ORDER],
                            "durationMs": DUR_MS})
        elif k == "warm_stage":
            # A preloaded scene (the next one on the timeline) draws its stage
            # once, unseen, at the stage's size: the first real stage frame
            # then takes ~100 ms instead of ~450 (layer, batches, buffers).
            ctl_ = LIVE.get("ctl", set())
            if not any(c_ not in LIVE["views"] and c_ not in ctl_ for c_ in LIVE["clients"]):
                LIVE["warm_req"] = (max(64, int(c.get("w") or 1280)), max(64, int(c.get("h") or 720)))
                LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_follow":  # the stage view rides behind the active camera
            LIVE["stage_follow"] = bool(c.get("on"))
            LIVE["follow_key"] = None
            LIVE["track_off"] = None
        elif k == "stage_track":  # the overview slides with the active camera's subject
            LIVE["stage_track"] = bool(c.get("on"))
            LIVE["track_off"] = None
            # Switched on: centre the cast whatever the view looked at. A
            # reconnect ("keep") resumes from the view it sent instead.
            LIVE["track_recentre"] = not c.get("keep") or LIVE.get("track_recentre", False)
        elif k == "stage_pov":  # the stage looks through the active camera, live
            LIVE["stage_pov"] = bool(c.get("on"))
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_dim":  # how dark outside the viewfinder (a card's photo: much darker)
            LIVE["stage_dim"] = max(0.0, min(1.0, float(c.get("value") or 0.3)))
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_frame_hover":  # the pointer is on the frame's edge
            LIVE["frame_hover"] = bool(c.get("on"))
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_noshot":  # the playhead is off every 3D clip: no camera drawn
            LIVE["stage_noshot"] = bool(c.get("on"))
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_label":  # what the frame's corner says about the take
            LIVE["stage_label"] = c.get("text")
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_sel":  # the active camera is selected: draw its path
            LIVE["stage_sel"] = bool(c.get("on"))
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
        elif k == "stage_view":
            LIVE["stage_view"] = {"pos": Vector(c["pos"]), "tgt": Vector(c["target"]), "lens": float(c.get("lens") or 24),
                                  "ortho": bool(c.get("ortho"))}
            LIVE["track_off"] = None  # steered by hand: keep tracking from this angle
            LIVE["view_seq"] = c.get("seq")  # echoed in follow: the GUI skips older views
            if time.time() - LIVE.get("time_at", 0.0) >= 0.4:  # the clock is still: only it clears the view
                LIVE["occl_hide"], LIVE["occl_clip"] = set(), None
                # Once the view settles, what stands in front of the action
                # from HERE goes again (a set's walls the dollhouse cut misses).
                LIVE["occl_once"] = True
            LIVE["cut_dirty"] = True
            # Orbiting draws fast (1 sample, like playback); the full-quality
            # frame lands a beat after it stops.
            LIVE["moved_at"] = LIVE["view_moved_at"] = time.time()
            return "stage"  # only the stage moved: the timeline preview keeps its frame
        elif k == "rec":  # REC on the stage: record the shot camera live (see _rec_start)
            if c.get("on"):
                _rec_stop(False)
                if c.get("shot") in _by_id:
                    _rec_start(c["shot"])
            else:
                _rec_stop(not c.get("discard"))
            return True
        elif k == "device":  # the phone camera panel: start / status / stop
            _device(c.get("op") or "status", conn)
            return False
        elif k == "blender_window":
            _blender_window(bool(c.get("on")))
            return False
        elif k == "stage_time" and LIVE.get("rec"):
            return False  # recording: the take runs the clock
        elif k == "stage_time":  # scene clock (ms), + the shot the editor is on
            before = (ms_to_frame(LIVE["stage_ms"]), ms_to_frame(LIVE["clock"] or 0), LIVE["stage_shot"])
            new_ms = max(0.0, min(float(c.get("ms") or 0), float(DUR_MS)))
            if (c.get("shot", LIVE["stage_shot"]) == LIVE["stage_shot"] and abs(new_ms - LIVE["stage_ms"]) < 4.0
                    and abs(new_ms - (LIVE["clock"] or 0)) < 4.0):
                return False  # sub-frame jitter (see follow)
            LIVE["stage_ms"] = new_ms
            LIVE["time_at"] = time.time()
            # ONE owner for the clock: while the timeline preview is being
            # fed, it alone sets the time. The stage sends the same playhead
            # later (throttled), so the two interleaved and the clock went
            # back and forth — frames out of order, the preview stuttered
            # only when both viewers were open.
            if not (LIVE["views"] and time.time() - LIVE.get("follow_at", 0.0) < 0.5):
                LIVE["clock"] = LIVE["stage_ms"]
            if c.get("shot") in _by_id:
                LIVE["stage_shot"] = c.get("shot")
            if before == (ms_to_frame(LIVE["stage_ms"]), ms_to_frame(LIVE["clock"] or 0), LIVE["stage_shot"]):
                return False
        elif k == "free_off":
            LIVE["free"] = None
        elif k == "camstate":
            pos, tgt, ln = _cam_now()
            _send_json({"type": "cam", "pos": list(pos), "target": list(tgt), "lens": ln})
        elif k == "pick":
            pos, tgt, ln = _cam_now()
            fwd = (tgt - pos).normalized()
            right = fwd.cross(Vector((0, 0, 1))).normalized()
            up = right.cross(fwd).normalized()
            half_w = 18.0 / ln  # sensor 36 mm wide → tan(hfov/2)
            half_h = half_w * LIVE["h"] / LIVE["w"]
            x = float(c.get("x", 0.5)) * 2 - 1
            y = 1 - float(c.get("y", 0.5)) * 2
            d = (fwd + right * (x * half_w) + up * (y * half_h)).normalized()
            ortho = LIVE["stage"] and LIVE["stage_view"] and LIVE["stage_view"].get("ortho")
            o_ = pos
            if ortho:
                o_, d, _hh = _screen_ray(float(c.get("x", 0.5)), float(c.get("y", 0.5)))
            # Through the camera, the stage shows the shot camera (framed to
            # fit), not the free view: the ray and the outline go through the
            # very matrix it was drawn with.
            pov_m = LIVE.get("stage_m") if LIVE["stage"] and LIVE.get("stage_pov") else None
            if pov_m is not None:
                inv_ = pov_m.inverted()
                n_ = inv_ @ Vector((x, y, -1.0, 1.0))
                f_ = inv_ @ Vector((x, y, 1.0, 1.0))
                o_ = n_.xyz / n_.w
                d = (f_.xyz / f_.w - o_).normalized()
            if LIVE["stage"]:
                # Against what the stage SHOWS: its own layer, walls cut away
                # there only. The main layer's walls stood invisibly in the
                # way — no hover or click on anyone behind one (most sets).
                with bpy.context.temp_override(view_layer=_stage_layer()):
                    dg_ = bpy.context.evaluated_depsgraph_get()
            else:
                dg_ = bpy.context.evaluated_depsgraph_get()
            hit, _loc, _n, _i, ob, _m = scn.ray_cast(dg_, o_, d)
            found = None
            if hit and ob:
                for cid in CHARS:
                    if ob.name.startswith(f"{cid}_"):
                        found = cid
                        break
            if not c.get("hover"):
                _send_json({"type": "pick", "character": found}, only=conn)
                return False
            # Hover: where the character sits on screen (0..1 box), so the
            # stage can mark it and float its mini card over it.
            # ...and its silhouette: every body part's outline on screen (the
            # 2D hull of its vertices), which the stage unites into the
            # figure's shape as it stands now.
            box = None
            parts = []
            if found:
                xs, ys = [], []
                for o2 in scn.objects:
                    if o2.type != "MESH" or not o2.name.startswith(f"{found}_") or not o2.visible_get():
                        continue
                    mw = o2.matrix_world
                    pts2 = []
                    for vx in o2.data.vertices:
                        if pov_m is not None:
                            q_ = pov_m @ (mw @ vx.co).to_4d()
                            if q_.w > 0.05:
                                pts2.append(((q_.x / q_.w + 1) / 2, (1 - q_.y / q_.w) / 2))
                            continue
                        v = mw @ vx.co - pos
                        z = v.dot(fwd)
                        if z <= 0.05:
                            continue
                        if ortho:
                            z = (tgt - pos).length
                        pts2.append(((v.dot(right) / z / half_w + 1) / 2, (1 - v.dot(up) / z / half_h) / 2))
                    if len(pts2) < 3:
                        continue
                    hull = _hull2d(pts2)
                    parts.append([round(q, 4) for pt in hull for q in pt])
                    xs += [pt[0] for pt in hull]
                    ys += [pt[1] for pt in hull]
                if xs:
                    box = [min(xs), min(ys), max(xs), max(ys)]
            _send_json({"type": "pick", "hover": True, "character": found, "box": box, "parts": parts}, only=conn)
            return False
        elif k == "cam_edit":
            LIVE["cam_edit_at"] = time.time()
            LIVE["edit_settled"] = False
            # Dragging the shot camera (orbiting framed through it) is motion
            # too: 1 sample while it moves, the full-quality frame after. It
            # was drawn at full quality every frame (user: "framed, it is slow
            # to rotate"; the free stage view was smooth).
            LIVE["moved_at"] = time.time()
            return _cam_edit(c, conn)
        elif k == "cam_begin":  # one undo step per gesture (drag, slider, delete…)
            sid = c.get("shot")
            if sid in _by_id:
                h = LIVE.setdefault("cam_undo", [])
                h.append(_cam_state(sid))
                del h[:-100]
                LIVE["cam_redo"] = []
            return False
        elif k in ("cam_undo", "cam_redo"):
            src = LIVE.setdefault(k, [])
            dst = LIVE.setdefault("cam_redo" if k == "cam_undo" else "cam_undo", [])
            if not src:
                _send_json({"type": "cam_history_empty", "which": k}, only=conn)
                return False
            st = src.pop()
            sid = st["shot"]
            dst.append(_cam_state(sid))
            sh = _by_id[sid]
            for f in ("keyframes", "move", "camera"):
                if st[f] is None:
                    sh.pop(f, None)
                else:
                    sh[f] = json.loads(json.dumps(st[f]))
            _rebuild_cam(sid)
            _send_json({"type": "cam_restored", "shot": sid, "keyframes": st["keyframes"], "move": st["move"],
                        "camera": st["camera"]}, only=conn)
            return True
        elif k == "cam_keys":
            sid = c.get("shot")
            if sid in _by_id:
                _send_json({"type": "cam_keys", "shot": sid, "keyframes": _shot_keys(sid)}, only=conn)
            return False
        elif k == "seek":
            LIVE["ms"] = float(c.get("ms") or 0)
        elif k == "play":
            LIVE["playing"] = bool(c.get("on", True))
        elif k == "size":
            LIVE["w"] = max(64, int(c.get("w") or 960))
            LIVE["h"] = max(64, int(c.get("h") or 540))
            LIVE["px"] = max(1.0, min(3.0, float(c.get("px") or 1.0)))  # image pixels per screen point
            # A timeline preview may send its size before its first follow:
            # keep it for the view that follow creates.
            LIVE.setdefault("early_size", {})[conn] = (LIVE["w"], LIVE["h"])
        elif k == "view":  # free camera, Blender coords
            LIVE["free"] = {"pos": Vector(c["pos"]), "tgt": Vector(c["target"]), "lens": float(c.get("lens") or 35)}
        elif k == "load":  # pooled Blender: drop this scene, build another in this process
            LIVE["reload"] = {"scene": c.get("scene"), "script": c.get("script")}
            return False
        elif k == "exec":  # Python in this open Blender (the agent's direct hand), output back
            import io as io_
            import contextlib as cl_
            buf_ = io_.StringIO()
            err_ = None
            try:
                with cl_.redirect_stdout(buf_):
                    exec(compile(c.get("code") or "", "blender-live", "exec"), _layer_ns())
            except Exception as e_:
                import traceback as tb_
                fr_ = [f_ for f_ in tb_.extract_tb(e_.__traceback__) if f_.filename == "blender-live"]
                ln_ = fr_[-1].lineno if fr_ else None
                src_ = (c.get("code") or "").splitlines()
                err_ = f"{type(e_).__name__}: {e_}" + (f" (line {ln_}: {src_[ln_ - 1].strip()})" if ln_ and ln_ <= len(src_) else "")
            for k_ in ("home_bvh", "boxes", "occl_boxes", "on_wall", "slabs", "walls_box", "cut_want"):
                LIVE.pop(k_, None)
            LIVE["paths"] = {}
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 2)
            _send_json({"type": "exec_result", "rid": c.get("rid"), "out": buf_.getvalue()[-20000:], "error": err_}, only=conn)
            return False
        elif k == "anim":  # actions / timing changed: re-animate this world, no rebuild
            try:
                took_ = _hot_anim(c.get("scene"))
                _send_json({"type": "anim_done", "rid": c.get("rid"), "ok": True, "s": took_}, only=conn)
            except Exception as e_:
                import traceback as tb_
                print("[scene3d] hot re-animation failed:", tb_.format_exc(), flush=True)
                _send_json({"type": "anim_done", "rid": c.get("rid"), "ok": False, "error": repr(e_)}, only=conn)
            return False
        elif k == "hot_shots":  # shots whose camera changed: rebuild THOSE cameras only
            done_ = []
            for sh_ in c.get("shots") or []:
                sid_ = sh_.get("id")
                if not sid_:
                    continue
                for nm_ in (f"cam_{sid_}", f"cam_target_{sid_}"):
                    ob_ = bpy.data.objects.get(nm_)
                    if ob_ is not None:
                        bpy.data.objects.remove(ob_, do_unlink=True)
                _by_id[sid_] = sh_
                try:
                    CAMS[sid_] = build_camera(sh_)
                    pk_ = _place_of_shot(sh_)
                    if pk_ is not None:
                        SHOT_PLACE[sid_] = pk_
                    if sid_ not in ORDER:
                        ORDER.append(sid_)
                    done_.append(sid_)
                except Exception as e_:
                    print(f"[scene3d] hot camera {sid_} failed: {e_!r}", flush=True)
            ORDER.sort(key=lambda x_: int(_by_id[x_].get("startMs") or 0))
            LIVE["paths"] = {}
            LIVE.get("aim_paths", {}).clear()
            LIVE["lit_for"] = None
            _PLACE_SHOWN[0] = None
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 2)
            print(f"[scene3d] hot cameras: {done_}", flush=True)
            _send_json({"type": "hot_done", "shots": done_}, only=conn)
            return False
        elif k == "look":  # frames of a shot for the agent (same path as filmstrips)
            sid_ = c.get("shot")
            if sid_ in CAMS:
                LIVE.setdefault("strip_q", []).insert(0, {"conn": conn, "shot": sid_, "out": c["out"], "i": 0,
                                                          "times": [float(t_) for t_ in c.get("times") or []],
                                                          "w": int(c.get("w") or 640), "h": int(c.get("h") or 360)})
            else:
                _send_json({"type": "strip_done", "shot": sid_, "out": c.get("out"), "skipped": True}, only=conn)
            return False
        elif k == "exec_layers":  # Blender layers run in place (no rebuild)
            errs = {}
            try:
                with open(c.get("errfile") or "", "r") as f_:
                    errs = json.load(f_).get("errors") or {}
            except Exception:
                pass
            for ly in c.get("layers") or []:
                lid = str(ly.get("id") or "layer")
                errs.pop(lid, None)
                try:
                    exec(compile(ly.get("code") or "", f"blender-layer:{lid}", "exec"), _layer_ns(ly.get("anchor")))
                    print(f"[scene3d] blender layer {lid}: ok (in place)", flush=True)
                except Exception as e_:
                    errs[lid] = f"{type(e_).__name__}: {e_}"
                    print(f"[scene3d] blender layer {lid} FAILED: {errs[lid]}", flush=True)
            try:
                _purge_cut_keys()
                _rebake_thru_holds()
            except Exception as e_:
                print(f"[scene3d] hold rebake failed: {e_}", flush=True)
            try:
                with open(c.get("errfile"), "w") as f_:
                    json.dump({"errors": errs}, f_)
            except Exception:
                pass
            # What the stage worked out from the geometry is stale now.
            for k_ in ("home_bvh", "boxes", "occl_boxes", "on_wall", "slabs", "walls_box", "cut_want"):
                LIVE.pop(k_, None)
            LIVE["paths"] = {}
            LIVE["cut_dirty"] = True
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 2)
            _send_json({"type": "exec_done", "errors": errs}, only=conn)
            return False
        elif k == "ping":  # the engine's health check: this loop is alive
            _send_json({"type": "pong"}, only=conn)
            return False
        elif k == "ctl":  # the engine's control link: never a view, never the stage
            LIVE.setdefault("ctl", set()).add(conn)
            return False
        elif k == "strip":  # timeline filmstrip: small frames of a shot, drawn when idle
            sid_ = c.get("shot")
            if sid_ in CAMS:
                # Only when this session shows the shot as saved (a stale one
                # is about to restart and will be asked again).
                exp_ = c.get("expect")
                if exp_ is not None and not _same_json(exp_, {"keyframes": _by_id[sid_].get("keyframes"),
                                                             "camera": _by_id[sid_].get("camera")}):
                    _send_json({"type": "strip_done", "shot": sid_, "out": c.get("out"), "skipped": True}, only=conn)
                    return False
                try:
                    os.remove(c["out"])
                except Exception:
                    pass
                LIVE.setdefault("strip_q", []).append({"conn": conn, "shot": sid_, "out": c["out"], "i": 0,
                                                       "times": [float(t_) for t_ in c.get("times") or []],
                                                       "w": int(c.get("w") or 320), "h": int(c.get("h") or 180)})
            return False
        elif k == "stage_diag":  # diagnostics: what the stage view hides, cuts and where it stands
            sv_ = LIVE.get("stage_view") or {}
            vl_ = _stage_layer()
            hid_ = sorted(o_.name for o_ in scn.objects if o_.type == "MESH" and o_.hide_get(view_layer=vl_))
            near_ = None
            if LIVE.get("occl_clip") is not None and sv_:
                near_ = (LIVE["occl_clip"] - sv_["pos"]).dot((sv_["tgt"] - sv_["pos"]).normalized())
            _diag = {
                "pos": list(sv_.get("pos") or []), "tgt": list(sv_.get("tgt") or []), "lens": sv_.get("lens"),
                "ortho": sv_.get("ortho"), "pov": LIVE.get("stage_pov"), "follow": LIVE.get("stage_follow"),
                "track": LIVE.get("stage_track"), "set": [set_kind, W, D, H],
                "inside": bool(sv_) and _view_inside(sv_["pos"]), "cut": sorted(LIVE.get("cut") or []),
                "occl_hide": sorted(LIVE.get("occl_hide") or []), "near": near_, "hidden_on_layer": hid_,
                "slabs": [ob_.name for ob_, _c, _n in _slabs()], "lit_for": LIVE.get("lit_for"),
                "engine": scn.render.engine, "stage_dim": LIVE.get("stage_dim")}
            _send_json({"type": "stage_diag", "data": json.loads(json.dumps(_diag, default=str))}, only=conn)
            return False
        elif k == "diag":  # diagnostics: heaviest objects (evaluated triangles)
            dg_ = bpy.context.evaluated_depsgraph_get()
            rows = []
            for ob_ in scn.objects:
                if ob_.type == "MESH":
                    ev = ob_.evaluated_get(dg_)
                    rows.append((sum(max(1, len(p_.vertices) - 2) for p_ in ev.data.polygons), ob_.name, ob_.visible_shadow,
                                 bool(ob_.animation_data or (ob_.parent and ob_.parent.animation_data))))
            from collections import Counter
            print("[scene3d] diag types=%s instancers=%s" % (dict(Counter(o_.type for o_ in scn.objects)),
                  [o_.name for o_ in scn.objects if o_.instance_type != "NONE" or any(m_.type == "NODES" for m_ in getattr(o_, "modifiers", []))][:10]), flush=True)
            print("[scene3d] diag instances=%d" % sum(1 for _ in dg_.object_instances), flush=True)
            print("[scene3d] diag eevee=%s" % {p_.identifier: getattr(scn.eevee, p_.identifier) for p_ in scn.eevee.bl_rna.properties if p_.type in ("BOOLEAN", "INT", "FLOAT", "ENUM") and not p_.is_readonly}, flush=True)
            print("[scene3d] diag world=%s" % ([n_.bl_idname for n_ in scn.world.node_tree.nodes] if scn.world and scn.world.use_nodes else None), flush=True)
            rows.sort(reverse=True)
            print("[scene3d] diag tris=%d objs=%d top=%s" % (sum(r[0] for r in rows), len(rows), rows[:12]), flush=True)
        elif k == "light_set":  # diagnostics / tuning: { attr: value } on every light
            for ob_ in scn.objects:
                if ob_.type == "LIGHT" and c.get("only", ob_.data.type) == ob_.data.type:
                    print(f"[scene3d] light {ob_.name} {ob_.data.type} shadow={getattr(ob_.data, 'use_shadow', None)} hide={ob_.hide_render}", flush=True)
                    for attr, val in (c.get("values") or {}).items():
                        try:
                            setattr(ob_.data, attr, val)
                        except Exception as e:
                            print(f"[scene3d] light_set {attr}: {e}", flush=True)
        elif k == "eevee_set":  # diagnostics / tuning: { attr: value } on scene.eevee
            for attr, val in (c.get("values") or {}).items():
                try:
                    setattr(scn.eevee, attr, val)
                except Exception as e:
                    print(f"[scene3d] eevee_set {attr}: {e}", flush=True)
        elif k == "lights_off":  # diagnostics: hide every light but the world
            for ob in bpy.data.objects:
                if ob.type == "LIGHT":
                    ob.hide_viewport = bool(c.get("on", True))
        elif k == "engine":  # "workbench" (clay, fastest) | "eevee" (lit, real light)
            if c.get("name") == "eevee":
                # Every view sends this on connect. Re-applying the settings
                # when nothing changed turned shadows back on — a recompile of
                # every material (seconds without frames: a frozen stage on
                # each scene change). Only a real switch sets them up.
                # Once per run, though: a pooled Blender keeps the previous
                # scene's engine (EEVEE) and grade, so "already EEVEE" skipped
                # the lit look for the new scene: full-strength world, the
                # clay grade's exposure, a bright flat set (user, 21/12/2026:
                # "la iluminación la veo cambiada" after a scene change).
                if not scn.render.engine.startswith("BLENDER_EEVEE") or not LIVE.get("eevee_look"):
                    set_engine("EEVEE")
                    eevee_clean(live=True)
                    LIVE["eevee_look"] = True
                _live_look()
            else:
                workbench_studio()
        elif k == "shading":
            sp, _r = _view3d()
            if sp:
                try:
                    sp.shading.type = c.get("type") or "RENDERED"
                except Exception:
                    pass

    def _merge_cam_drags(cmds):
        """One drag of a camera handle in place of the run of them waiting.
        Each costs a camera rebuild (~60 ms on a full set); the GUI sends one
        every 33 ms, so taken one by one they piled up and every tick ran
        them all (user: dragging an arrow froze the stage for seconds).
        The steps of one drag add up: screen drags chain from-to, axis
        moves and turns about the same axis sum."""
        out = []
        for c in cmds:
            p = out[-1] if out else None
            if (p is not None and c.get("cmd") == "cam_edit" and p.get("cmd") == "cam_edit"
                    and c.get("op") in ("move", "aim", "key", "akey", "rotate", "krotate")
                    and all(c.get(f_) == p.get(f_) for f_ in ("shot", "op", "index", "ms", "truck", "vertical", "axis"))
                    and all((c.get(f_) is None) == (p.get(f_) is None) for f_ in ("drag", "delta", "angle"))):
                m = dict(p)
                if c.get("drag") is not None:
                    m["drag"] = [p["drag"][0], p["drag"][1], c["drag"][2], c["drag"][3]]
                if c.get("delta") is not None:
                    m["delta"] = [float(a_) + float(b_) for a_, b_ in zip(p["delta"], c["delta"])]
                if c.get("angle") is not None:
                    m["angle"] = float(p["angle"]) + float(c["angle"])
                out[-1] = m
            else:
                out.append(c)
        return out

    def _tick_body():
        now = time.time()
        dt = now - LIVE["last"]
        LIVE["last"] = now
        if LIVE.get("reload"):
            _reload(LIVE.pop("reload"))
            return None  # this run's timer ends; the new run registers its own
        try:
            while True:
                conn, _a = srv.accept()
                conn.setblocking(False)
                LIVE["clients"].append(conn)
                LIVE["dirty"] = 2
                LIVE["views_due"] = True
        except BlockingIOError:
            pass
        for conn in list(LIVE["clients"]):
            try:
                data = conn.recv(65536)
                if not data:
                    raise ConnectionError()
                b = LIVE["buf"].get(conn, b"") + data
                lines_ = []
                while b"\n" in b:
                    line, b = b.split(b"\n", 1)
                    if line.strip():
                        lines_.append(json.loads(line))
                for cmd_ in _merge_cam_drags(lines_):
                    # A command that changes nothing on screen (the
                    # same frame / shot again) must not redraw: paused,
                    # every redraw makes the player re-seek by a hair,
                    # which re-sends the time — a loop that never ends.
                    t0_ = time.perf_counter()
                    res_ = _cmd(cmd_, conn)
                    _perf("cmd_" + str(cmd_.get("cmd")), t0_)
                    if res_ is not False:
                        LIVE["dirty"] = 2
                        LIVE["cmd_at"] = now
                        if res_ != "stage":
                            LIVE["views_due"] = True
                LIVE["buf"][conn] = b
            except BlockingIOError:
                pass
            except Exception:
                LIVE["clients"].remove(conn)
                continue
        for conn in [c_ for c_ in LIVE["views"] if c_ not in LIVE["clients"]]:
            del LIVE["views"][conn]
        for conn in [c_ for c_ in LIVE["surf"] if c_ not in LIVE["clients"]]:
            sf = LIVE["surf"].pop(conn)
            if sf["s"]:
                _SURF.bls_release(sf["s"])
        ctl = LIVE.get("ctl", set())
        for conn in [c_ for c_ in ctl if c_ not in LIVE["clients"]]:
            ctl.discard(conn)
        if _strip_step(now):
            return 1.0 / 60.0
        if not [c_ for c_ in LIVE["clients"] if c_ not in ctl]:
            return 0.05
        follows = list(LIVE["views"].values())
        stage_on = LIVE["stage"] and any(c_ not in LIVE["views"] and c_ not in ctl for c_ in LIVE["clients"])
        if stage_on or follows:
            # Stage and timeline preview share ONE world and ONE clock; the
            # stage's dollhouse cut lives on its own view layer.
            if stage_on:
                # A shot's drawn camera path and its keys are sampled frame by
                # frame (frame_set over the whole shot: up to ~1 s on a full
                # set). Done the moment the playhead crossed into a shot, the
                # stage froze at every cut while scrubbing or playing. Only
                # while the clock rests: the shot under it first, then the
                # rest of the scene's shots, one per tick, so a later cut
                # finds its path ready. Both are overlays: drawn when there.
                # Nor while a camera is being dragged: every step rebuilds
                # it, and re-sampling its whole path each tick (a frame_set
                # per frame of the shot) stalled the drag. Its path comes
                # back the moment the hand lets go.
                if (time.time() - LIVE.get("time_at", 0.0) > 0.35
                        and time.time() - LIVE.get("cam_edit_at", 0.0) > 0.3):
                    skeys = LIVE.setdefault("skeys", {})
                    sid_ = LIVE["stage_shot"] if LIVE["stage_shot"] in _by_id else None
                    todo = [sid_] if sid_ and (sid_ not in LIVE["paths"] or sid_ not in skeys) else \
                        [x for x in ORDER if x in CAMS and (x not in LIVE["paths"] or x not in skeys)][:1]
                    for x in todo:
                        if x not in LIVE["paths"]:
                            _cam_path(x)  # frame_set: never inside the draw callback
                        elif x not in skeys:
                            skeys[x] = _shot_keys(x)
                # The drag just ended: one more stage frame with what was
                # held back while it ran (the path, the focus lane).
                if LIVE.get("cam_edit_at") and now - LIVE["cam_edit_at"] > 0.3 and not LIVE.get("edit_settled"):
                    LIVE["edit_settled"] = True
                    LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
                _stage_cutaway(True)
            # The scene's light rig is built on first use (it moves the
            # frame, so it runs here, before the clock frame is set).
            # A preview parked on another clip (the playhead is on a rendered
            # take) is not looked at: the stage's shot decides the place, or
            # the stage lit another clip's place (the kitchen went dark).
            seen_ = [v_ for v_ in follows if not v_.get("park")]
            if seen_ or (follows and not stage_on):
                lit = (seen_ or follows)[-1]["shot"]
            else:
                hits = _shot_at(LIVE["stage_ms"])
                lit = LIVE["stage_shot"] if LIVE["stage_shot"] in _by_id else (hits[0] if hits else ORDER[0])
            if LIVE.get("lit_for") != lit:
                LIVE["lit_for"] = lit
                apply_shot_light(_by_id[lit])
            _show_place(lit)  # only the place this shot is filmed in
            LIVE["place_lent"] = False
            # A place shown for the first time compiles its shaders in the
            # background: EEVEE draws it black meanwhile, and nothing drew it
            # again once they were ready, so the stage stayed dark (user,
            # 23/12/2026). Redraw while they compile and once more after.
            try:
                busy_ = bpy.app.is_job_running("SHADER_COMPILATION")
            except Exception:
                busy_ = False
            if busy_:
                LIVE["shaders_at"] = now
            if busy_ or now - LIVE.get("shaders_at", 0.0) < 0.6 or now - LIVE.get("place_at", 0.0) < 0.6:
                LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            if LIVE.get("rec"):
                _rec_step(now)
            elif stage_on:
                if VC["patched"]:
                    _rig_anchor()
                _rig_watch()
            if VC["patched"] and now - VC.get("watched", 0.0) > 1.0:
                VC["watched"] = now
                _vc_watch()
            if VC["want"] and now - VC["at"] < 1.0:  # the phone is watching: keep drawing it
                LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            ms = LIVE["clock"] if LIVE["clock"] is not None else LIVE["stage_ms"]
            fr = ms_to_frame(ms)
            if LIVE.pop("stage_stale", False):
                LIVE["stage_fr"] = None
                LIVE["main_fr"] = None
            if scn.frame_current != fr or LIVE.get("main_fr") != fr:
                t0_ = time.perf_counter()
                scn.frame_set(fr)
                _perf("frame_set", t0_)
                if LIVE.get("main_fr") is not None:
                    LIVE["time_at"] = now  # the clock itself moved, not a camera edit
                else:
                    # First frame of the scene (or of the stage): the walls in
                    # front of the action go now, not only once the clock runs.
                    LIVE["occl_once"] = True
                LIVE["main_fr"] = fr
                LIVE["clock_at"] = now
                LIVE["views_due"] = True
                # Playing: one draw per frame (two only for a lone change).
                LIVE["dirty"] = 1 if now - LIVE.get("moved_at", 0.0) < 0.25 else 2
                LIVE["moved_at"] = now
            # The stage draws every frame too, on its own view layer (its own
            # depsgraph, evaluated here for the frames it draws). It used to
            # be throttled to ~5/s because each stage draw cost ~20 ms — that
            # was its free camera's 100 m far clip (see live_cam), not the
            # stage itself. KOI_STAGE_FPS caps it again if ever needed.
            cap_ = float(os.environ.get("KOI_STAGE_FPS") or 0)
            stage_due = stage_on and (not follows or not LIVE.get("moving") or cap_ <= 0
                                      or now - LIVE.get("stage_drawn", 0.0) >= 1.0 / cap_)
            if stage_due and LIVE.get("stage_fr") != fr:
                # The stage layer has its own depsgraph: evaluate it at the
                # same frame.
                t0_ = time.perf_counter()
                with bpy.context.temp_override(view_layer=_stage_layer()):
                    scn.frame_set(fr)
                _perf("frame_set_stage", t0_)
                LIVE["stage_fr"] = fr
            LIVE["stage_due"] = stage_due
            if LIVE.get("warm_req") and not stage_on:
                # Its depsgraph first (drawing a never-evaluated layer
                # crashes Blender), then the unseen draw (warm_stage).
                with bpy.context.temp_override(view_layer=_stage_layer()):
                    scn.frame_set(fr)
                LIVE["stage_fr"] = fr
                LIVE["warm_stage"] = LIVE.pop("warm_req")
                LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            if stage_on and LIVE.get("stage_follow"):
                _follow_active_cam()
            elif stage_on and LIVE.get("stage_track") and not LIVE.get("stage_pov"):
                _track_overview()
            if stage_on and not LIVE.get("stage_pov") and ((LIVE.get("occl_once") and now - LIVE.get("moved_at", 0.0) >= 0.3) or (
                    now - LIVE.get("time_at", 0.0) < 0.4 and now - LIVE.get("occl_at", 0.0) >= 0.1)):
                LIVE["occl_at"] = now
                LIVE.pop("occl_once", None)
                t0_ = time.perf_counter()
                _stage_occluders()
                _perf("stage_occluders", t0_)
            # Playback renders 1 EEVEE sample per frame (the offscreen draw
            # renders ALL taa_samples every time: 8 cost ~8x and broke real
            # time); a beat after it stops, one full-quality redraw.
            moving = now - LIVE.get("moved_at", 0.0) < 0.25
            want = 1 if moving else 8
            if scn.eevee.taa_samples != want:
                scn.eevee.taa_samples = want
                LIVE["moving"] = moving
                if not moving:
                    LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
                    LIVE["views_due"] = True  # the full-quality preview after an orbit
            # Redraw only when something changed: an idle scene costs
            # nothing, and a paused timeline sees a new frame (surface seed)
            # only when there is one. Shaders still compiling keep it going
            # so the first frames never freeze half-shaded.
            try:
                if bpy.app.is_job_running("SHADER_COMPILATION"):
                    LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            except Exception:
                pass
            _perf_dump()
            flush = not LIVE.get("dirty", 0) and bool(LIVE.get("pend"))
            if LIVE.get("dirty", 0) > 0 or flush:
                if flush:
                    LIVE["draw_req"] = LIVE.get("draw_req") or "flush"
                else:
                    LIVE["dirty"] -= 1
                    LIVE["draw_req"] = True
                for win in bpy.context.window_manager.windows:
                    for area in win.screen.areas:
                        if area.type == "VIEW_3D":
                            area.tag_redraw()
            return 1.0 / 60.0
        total = _seq_total() if LIVE["seq"] else float(int((_by_id.get(LIVE["shot"]) or {}).get("durationMs") or 3000))
        if LIVE["playing"]:
            LIVE["ms"] += dt * 1000.0
            if LIVE["ms"] >= total:
                LIVE["ms"] = 0.0 if not LIVE["seq"] else total
                if LIVE["seq"]:
                    LIVE["playing"] = False
        sid, local = _active()
        sh = _by_id[sid]
        fr = ms_to_frame(int(sh.get("startMs") or 0) + local)
        if scn.frame_current != fr:
            scn.frame_set(fr)
        if now - LIVE["state_at"] > 0.1:
            LIVE["state_at"] = now
            _send_json({"type": "state", "shot": sid, "ms": LIVE["ms"], "total": total,
                        "playing": LIVE["playing"], "seq": LIVE["seq"]})
        # The offscreen draw needs Blender's GPU context, which only exists
        # inside its draw loop: ask the viewport to redraw; _draw does the rest.
        LIVE["draw_req"] = True
        for win in bpy.context.window_manager.windows:
            for area in win.screen.areas:
                if area.type == "VIEW_3D":
                    area.tag_redraw()
        return 1.0 / 60.0

    # ── Depth of field for the live views ──────────────────────────────
    # draw_view3d with a camera's matrices is never "looking through the
    # camera", so EEVEE skips the lens blur the final render has. Redo it
    # here from the depth buffer and the camera's real optics (lens, f-stop,
    # focus distance AT THIS FRAME — rack focus included).
    _DOF = {}

    def _dof_shader():
        if "shader" in _DOF:
            return _DOF["shader"], _DOF["batch"]
        info = gpu.types.GPUShaderCreateInfo()
        info.push_constant("FLOAT", "focus")
        info.push_constant("FLOAT", "kpx")
        info.push_constant("FLOAT", "maxr")
        info.push_constant("FLOAT", "rsk")
        info.push_constant("VEC2", "texel")
        info.sampler(0, "FLOAT_2D", "color")
        info.sampler(1, "FLOAT_2D", "depth")
        iface = gpu.types.GPUStageInterfaceInfo("brx_dof_iface")
        iface.smooth("VEC2", "uv")
        info.vertex_in(0, "VEC2", "pos")
        info.vertex_out(iface)
        info.fragment_out(0, "VEC4", "fragColor")
        info.vertex_source("void main() { uv = pos * 0.5 + 0.5; gl_Position = vec4(pos, 0.0, 1.0); }")
        info.fragment_source("""
// Scatter-as-gather lens blur (a dense golden-angle spiral). A nearer
// sample spreads its full circle of confusion over what lies behind it
// (out-of-focus foreground veils the subject, like a real lens); a farther
// one only reaches as far as this pixel's own blur, so a sharp subject never
// smears into the background. Averaged in linear light: highlights bloom
// into bokeh instead of greying out.
float coc(float D) { return min(maxr, kpx * abs(D - focus) / max(D, 1e-3)); }
vec3 lin3(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
void main() {
    float d0 = texture(depth, uv).r;
    float c0 = coc(d0);
    vec3 acc = lin3(texture(color, uv).rgb);
    float tot = 1.0;
    const float GA = 2.39996323;
    float rs = max(1.0, maxr * maxr / 400.0) * rsk;  // ~200 taps (fewer while playing)
    float rad = rs;
    float ang = 0.0;
    for (int i = 0; i < 512; i++) {
        if (rad >= maxr) break;
        vec2 q = uv + vec2(cos(ang), sin(ang)) * rad * texel;
        float dq = texture(depth, q).r;
        float cq = coc(dq);
        if (dq > d0) cq = min(cq, c0 * 2.0);
        float m = smoothstep(rad - 0.5 * rs, rad + 0.5 * rs, cq);
        acc += mix(acc / tot, lin3(texture(color, q).rgb), m);
        tot += 1.0;
        ang += GA;
        rad += rs / rad;
    }
    fragColor = vec4(pow(acc / tot, vec3(1.0 / 2.2)), 1.0);
}
""")
        sh = gpu.shader.create_from_info(info)
        _DOF["shader"] = sh
        _DOF["batch"] = batch_for_shader(sh, "TRI_FAN", {"pos": [(-1, -1), (1, -1), (1, 1), (-1, 1)]})
        return _DOF["shader"], _DOF["batch"]

    def _zshader():
        if "z" in _DOF:
            return _DOF["z"]
        info = gpu.types.GPUShaderCreateInfo()
        info.push_constant("MAT4", "mv")
        info.push_constant("MAT4", "proj")
        iface = gpu.types.GPUStageInterfaceInfo("brx_z_iface")
        iface.smooth("FLOAT", "vd")
        info.vertex_in(0, "VEC3", "pos")
        info.vertex_out(iface)
        info.fragment_out(0, "VEC4", "fragColor")
        info.vertex_source("void main() { vec4 v = mv * vec4(pos, 1.0); vd = -v.z; gl_Position = proj * v; }")
        info.fragment_source("void main() { fragColor = vec4(vd, 0.0, 0.0, 1.0); }")
        _DOF["z"] = gpu.shader.create_from_info(info)
        return _DOF["z"]

    def _mesh_batch(ob, sh):
        """Triangles of a mesh object, cached per mesh datablock (the set is
        built from a few shared unit meshes)."""
        me = ob.data
        b = _DOF.setdefault("batches", {}).get(me.name)
        if b is None:
            me.calc_loop_triangles()
            co = [v.co[:] for v in me.vertices]
            idx = [t.vertices[:] for t in me.loop_triangles]
            b = batch_for_shader(sh, "TRIS", {"pos": co}, indices=idx) if idx else False
            _DOF["batches"][me.name] = b
        return b

    def _linear_depth(cam, w, h, dg, used, proj=None):
        """Distance to the camera per pixel (metres) in an RGBA32F offscreen;
        through [proj] when the image was drawn with one of its own."""
        zs = _zshader()
        key = ("z", w, h)
        oz = offscreen.get(key)
        if oz is None:
            oz = offscreen[key] = gpu.types.GPUOffScreen(w, h, format="RGBA32F")
        used.add(key)
        view = cam.matrix_world.inverted()
        if proj is None:
            proj = cam.calc_matrix_camera(dg, x=w, y=h)
        with oz.bind():
            fb = gpu.state.active_framebuffer_get()
            fb.clear(color=(1.0e5, 0.0, 0.0, 1.0), depth=1.0)
            gpu.state.depth_test_set("LESS_EQUAL")
            gpu.state.depth_mask_set(True)
            gpu.state.blend_set("NONE")
            zs.bind()
            zs.uniform_float("proj", proj)
            for ob in scn.objects:
                if ob.type != "MESH" or not ob.visible_get():
                    continue
                b = _mesh_batch(ob, zs)
                if not b:
                    continue
                zs.uniform_float("mv", view @ ob.evaluated_get(dg).matrix_world)
                b.draw(zs)
            gpu.state.depth_test_set("NONE")
            gpu.state.depth_mask_set(False)
        return oz

    def _dof_pass(o, cam, w, h, used, tag="", proj=None):
        """Lens blur over offscreen o when the shot camera has DOF on;
        returns the offscreen to ship (o itself when there is none). [proj]:
        the projection o was drawn with, when not the camera's own (the stage
        through the camera, framed to fit): depth and blur size follow it."""
        cd = cam.data
        if not cd.dof.use_dof:
            return o
        try:
            fo = cd.dof.focus_object
            if fo is not None:
                fwd = -(cam.matrix_world.to_3x3() @ Vector((0, 0, 1)))
                focus = max(0.1, (fo.matrix_world.translation - cam.matrix_world.translation).dot(fwd))
            else:
                focus = max(0.1, float(cd.dof.focus_distance))
            f_mm, n_stop, sensor = float(cd.lens), max(0.5, float(cd.dof.aperture_fstop)), float(cd.sensor_width or 36.0)
            S = focus * 1000.0
            # Circle of confusion: (f^2 / (N (S - f))) * |D - S| / D, in mm on
            # the sensor -> pixels; the shader multiplies by |D - S| / D.
            kpx = (f_mm * f_mm / (n_stop * max(S - f_mm, 1.0))) / sensor * w * 0.5
            if proj is not None:  # pixels per sensor mm as this image shows it
                kpx = (f_mm * f_mm / (n_stop * max(S - f_mm, 1.0))) * abs(proj[0][0]) * w / (2.0 * f_mm) * 0.5
            dtex = _linear_depth(cam, w, h, bpy.context.evaluated_depsgraph_get(), used, proj).texture_color
            sh, batch = _dof_shader()
            o2 = _offscreen_k(("dof", tag, w, h), w, h, used)
            with o2.bind():
                gpu.state.depth_test_set("NONE")
                gpu.state.blend_set("NONE")
                sh.bind()
                sh.uniform_float("focus", focus)
                sh.uniform_float("kpx", kpx)
                sh.uniform_float("maxr", max(4.0, w * 0.025))
                sh.uniform_float("rsk", 2.0 if LIVE.get("moving") else 1.0)
                sh.uniform_float("texel", (1.0 / w, 1.0 / h))
                sh.uniform_sampler("color", o.texture_color)
                sh.uniform_sampler("depth", dtex)
                batch.draw(sh)
            return o2
        except Exception as e:
            if not _DOF.get("warned"):
                _DOF["warned"] = True
                print(f"[scene3d] live DOF off: {e}", flush=True)
            return o

    def _offscreen_k(key, w, h, used):
        o = offscreen.get(key)
        if o is None:
            o = offscreen[key] = gpu.types.GPUOffScreen(w, h)
        used.add(key)
        return o

    def _offscreen(w, h, used):
        o = offscreen.get((w, h))
        if o is None:
            o = offscreen[(w, h)] = gpu.types.GPUOffScreen(w, h)
        used.add((w, h))
        return o

    def _ship(o, w, h, conns):
        px = o.texture_color.read()
        px.dimensions = w * h * 4
        # Shared-memory clients: the frame goes into their IOSurface, the GUI
        # shows it as a native texture — no pixels on the socket.
        rest = []
        for conn in conns:
            sf = LIVE["surf"].get(conn)
            if sf is None:
                rest.append(conn)
                continue
            if sf["size"] != (w, h):
                if sf["s"]:
                    _SURF.bls_release(sf["s"])
                sf["s"] = _SURF.bls_create(w, h)
                sf["size"] = (w, h)
                _send_json({"type": "surface", "id": int(_SURF.bls_id(sf["s"])), "w": w, "h": h}, only=conn)
            if sf["s"]:
                _SURF.bls_write_rgba(sf["s"], (ctypes.c_ubyte * (w * h * 4)).from_buffer(px), w, h)
        if not rest:
            return
        payload = bytes(memoryview(px).cast("B")) if memoryview(px).format != "B" else bytes(memoryview(px))
        head = struct.pack("<4sIII", b"BRXF", w, h, len(payload))
        for conn in rest:
            try:
                conn.setblocking(True)
                conn.sendall(head + payload)
                conn.setblocking(False)
            except Exception:
                if conn in LIVE["clients"]:
                    LIVE["clients"].remove(conn)

    def _draw():
        # Only the redraws the tick asked for: EEVEE also redraws on its own
        # (progressive samples), and with two views (stage + preview) its
        # accumulation restarts every draw — it never converges, so it would
        # rewrite every surface forever and the paused player would re-seek
        # non-stop (black preview, play swallowed).
        req = LIVE.pop("draw_req", False)
        if not req or not LIVE["clients"]:
            return
        # Pipelined like a game engine: each view first ships the frame it
        # drew LAST time (the GPU has finished it by now, so the read does
        # not stall), then queues the next one. Reading right after drawing
        # waited ~17 ms per frame for the GPU, serialising everything.
        pend = LIVE.setdefault("pend", {})
        for key, (po, pw, ph, pconns) in list(pend.items()):
            # A client that became a view after this stage frame was queued must
            # not get it: at the stage's size, it replaced the view's own surface
            # and a paused player, never redrawn, kept the wrong aspect.
            is_view_frame = isinstance(key, tuple) and key[0] == "v"
            pconns = [c_ for c_ in pconns if c_ in LIVE["clients"] and (is_view_frame or c_ not in LIVE["views"])]
            if pconns:
                t0_ = time.perf_counter()
                _ship(po, pw, ph, pconns)
                _perf("ship_" + str(key[0] if isinstance(key, tuple) else key), t0_)
        pend.clear()
        if req == "flush":  # nothing new to draw: the last frame went out
            return
        ctx = bpy.context
        sp, reg = ctx.space_data, ctx.region
        dg = ctx.evaluated_depsgraph_get()
        used = set()
        if req == "strip":  # only the filmstrip frame: the views keep their last one
            _strip_draw(ctx, sp, reg, dg, used)
            return
        if LIVE.get("place_lent"):
            # A filmstrip borrowed the world for another place: stage and
            # preview keep their last frame until the tick gives it back.
            used.update(offscreen.keys())
            LIVE["dirty"] = max(LIVE.get("dirty", 0), 1)
            return
        ctl = LIVE.get("ctl", set())
        legacy = [c_ for c_ in LIVE["clients"] if c_ not in LIVE["views"] and c_ not in ctl]
        # Orbiting the stage by hand changes nothing the timeline preview
        # shows: redrawing it on every move (plus its DOF pass and its ship,
        # and the player re-composing the timeline around it) halved the
        # stage's frame rate. Anything else (time, a camera, a size, a new
        # client) and the end of the orbit draw it again.
        orbit_only = (LIVE["stage"] and not LIVE.get("views_due")
                      and time.time() - LIVE.get("view_moved_at", 0.0) < 0.25)
        if orbit_only:
            used.update(offscreen.keys())  # the preview's buffers stay for when it draws again
        else:
            LIVE["views_due"] = False
        if LIVE["views"]:
            for conn, v in list(LIVE["views"].items()):
                cam = CAMS.get(v["shot"])
                if cam is None or conn not in LIVE["clients"]:
                    continue
                w, h = v["w"], v["h"]
                tag = id(conn)
                if orbit_only:
                    continue
                t0_ = time.perf_counter()
                o = _offscreen_k(("v", tag, w, h), w, h, used)
                o.draw_view3d(scn, ctx.view_layer, sp, reg, cam.matrix_world.inverted(),
                              cam.calc_matrix_camera(dg, x=w, y=h), do_color_management=True)
                pend[("v", tag)] = (_dof_pass(o, cam, w, h, used, tag), w, h, [conn])
                _perf("draw_preview", t0_)
        _vc_draw(ctx, sp, reg, dg, used)
        if LIVE.get("warm_stage") and not legacy:
            ww_, wh_ = LIVE.pop("warm_stage")
            keep_ = (LIVE["stage"], LIVE["w"], LIVE["h"])
            LIVE["stage"], LIVE["w"], LIVE["h"] = True, ww_, wh_
            try:
                if not LIVE["stage_view"]:
                    pos_, tgt_, ln_ = _stage_home()
                    LIVE["stage_view"] = {"pos": pos_, "tgt": tgt_, "lens": ln_}
                _draw_legacy(ctx, sp, reg, dg, used, [])
            except Exception as e:
                print("[scene3d] warm stage failed:", repr(e), flush=True)
            finally:
                LIVE["stage"], LIVE["w"], LIVE["h"] = keep_
                LIVE.get("pend", {}).pop("st", None)
        if legacy:
            # While playing, the stage (a second full render competing for
            # the GPU) refreshes ~5x/s, on the frames the tick evaluated its
            # layer for (stage_due); the preview keeps every frame.
            if not LIVE["stage"] or not LIVE["views"] or LIVE.get("stage_due"):
                LIVE["stage_drawn"] = time.time()
                LIVE["stage_due"] = False
                t0_ = time.perf_counter()
                _draw_legacy(ctx, sp, reg, dg, used, legacy)
                _perf("draw_stage", t0_)
            else:
                used.update(k for k in offscreen if k[0] == "st")
        for k in [k for k in offscreen if k not in used]:
            offscreen.pop(k).free()
        LIVE["frames"] += 1

    def _draw_legacy(ctx, sp, reg, dg, used, conns):
        """The stage (free orbit + every camera) or the single-shot viewer."""
        if LIVE["stage"]:
            hits = _shot_at(LIVE["stage_ms"])
            sid = LIVE["stage_shot"] if LIVE["stage_shot"] in _by_id else (hits[0] if hits else ORDER[0])
            sh = _by_id[sid]
        else:
            sh = _by_id[_active()[0]]
            if LIVE.get("lit_for") != sh["id"]:
                LIVE["lit_for"] = sh["id"]
                apply_shot_light(sh)
        w, h = LIVE["w"], LIVE["h"]
        cam = _cam_for(sh["id"]) if sh["id"] in CAMS and LIVE["stage"] else CAMS.get(sh["id"])
        f = LIVE["stage_view"] if LIVE["stage"] else LIVE["free"]
        if LIVE["stage"] and LIVE.get("stage_pov"):
            f = None  # through the shot camera itself: its move, zoom and cuts, live
        if f:
            cam_d_live = bpy.data.cameras.get("live_cam") or bpy.data.cameras.new("live_cam")
            live = bpy.data.objects.get("live_cam") or bpy.data.objects.new("live_cam", cam_d_live)
            # Write the free camera ONLY when it changed: every RNA write tags
            # the depsgraph, and EEVEE then re-synced the whole scene on every
            # stage draw (~20 ms, the stage's whole cost while playing).
            near_ = 0.05
            if LIVE.get("occl_clip") is not None and LIVE["stage"]:
                near_ = max(near_, (LIVE["occl_clip"] - f["pos"]).dot((f["tgt"] - f["pos"]).normalized()))
            key = (tuple(f["pos"]), tuple(f["tgt"]), float(f["lens"]), bool(f.get("ortho")), near_)
            if LIVE.get("live_cam_key") != key or live.data is not cam_d_live:
                LIVE["live_cam_key"] = key
                cam_d_live.sensor_fit = "HORIZONTAL"
                cam_d_live.sensor_width = 36.0
                cam_d_live.lens = f["lens"]
                # Orthographic stage view (Blender's numpad-5): same framing width.
                cam_d_live.type = "ORTHO" if f.get("ortho") else "PERSP"
                cam_d_live.ortho_scale = max(0.1, 2.0 * (f["tgt"] - f["pos"]).length * 18.0 / f["lens"])
                cam_d_live.clip_start = near_
                # Same far clip as the shot cameras. Blender's default 100 m
                # made EEVEE's every stage draw ~10x slower (24 ms vs 2.4 ms,
                # measured), whatever the view showed.
                cam_d_live.clip_end = 500.0
                live.location = f["pos"]
                live.rotation_euler = (f["tgt"] - f["pos"]).to_track_quat("-Z", "Y").to_euler()
                live.matrix_world = live.matrix_basis
            cam = live
        view = cam.matrix_world.inverted()
        proj = cam.calc_matrix_camera(dg, x=w, y=h)
        pov_ = LIVE["stage"] and not f and LIVE.get("stage_pov")
        if pov_:
            proj = _fit_frame(sh["id"], view, proj, w, h)
        o = _offscreen_k(("st", w, h), w, h, used)
        t0_ = time.perf_counter()
        o.draw_view3d(scn, _stage_layer() if LIVE["stage"] else ctx.view_layer, sp, reg, view, proj,
                      do_color_management=True)
        _perf("stage_view3d", t0_)
        # Through the camera: its focus, as the player's preview shows it,
        # on every frame (playing and scrubbing too: skipped while moving,
        # the blur popped in only once the mouse let go). The pass thins its
        # taps while moving (rsk) to keep real time.
        if pov_:
            o = _dof_pass(o, cam, w, h, used, "st", proj)
        if LIVE["stage"]:
            t0_ = time.perf_counter()
            with o.bind():
                _draw_cams(view, proj, w, h)
                fsid = sh["id"] if pov_ else LIVE["stage_shot"]
                LIVE["frame_at"] = None
                LIVE["stage_m"] = (proj @ view).copy() if pov_ else None
                if (pov_ or LIVE.get("stage_follow")) and fsid in CAMS and not LIVE.get("stage_noshot"):
                    _draw_frame(fsid, view, proj, w, h)
            _perf("stage_cams", t0_)
            now = time.time()
            # Throttled only while playing (frames keep coming). Paused, a
            # skipped message was never resent: after switching view the app
            # kept the previous mode's camera and frame (a stray number, no
            # hover on the frame).
            if now - LIVE["proj_at"] > 0.08 or not LIVE.get("playing"):
                LIVE["proj_at"] = now
                msg = {"type": "stage", "ms": LIVE["stage_ms"], "cams": _stage_proj(view, proj),
                       "active": LIVE["stage_shot"], **_cam_handles(LIVE["stage_shot"], proj @ view)}
                if LIVE.get("frame_at"):
                    msg["frame"] = LIVE["frame_at"]  # the frame stands for the camera (behind / through it)
                if (LIVE.get("stage_follow") or LIVE.get("stage_track")) and LIVE["stage_view"]:
                    sv = LIVE["stage_view"]
                    msg["follow"] = {"pos": list(sv["pos"]), "target": list(sv["tgt"]), "lens": sv["lens"],
                                     "seq": LIVE.get("view_seq")}
                for conn in conns:
                    _send_json(msg, only=conn)
        LIVE.setdefault("pend", {})["st"] = (o, w, h, list(conns))

    LIVE["draw_h"] = bpy.types.SpaceView3D.draw_handler_add(_draw, (), "WINDOW", "POST_PIXEL")
    def _stealth():
        """Keep the UI session invisible: no splash, no Dock icon, app hidden
        (like Cmd-H) — through the Objective-C runtime, no permissions."""
        try:
            bpy.context.preferences.view.show_splash = False
        except Exception:
            pass
        for win in bpy.context.window_manager.windows:  # close the splash if it is up
            try:
                with bpy.context.temp_override(window=win):
                    bpy.ops.wm.splash_close()
            except Exception:
                pass
        if sys.platform != "darwin":
            return None
        try:
            import ctypes
            import ctypes.util
            objc = ctypes.cdll.LoadLibrary(ctypes.util.find_library("objc"))
            objc.objc_getClass.restype = ctypes.c_void_p
            objc.sel_registerName.restype = ctypes.c_void_p
            send = objc.objc_msgSend
            send.restype = ctypes.c_void_p
            send.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
            app = send(objc.objc_getClass(b"NSApplication"), objc.sel_registerName(b"sharedApplication"))
            set_policy = ctypes.CFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long)(
                ctypes.cast(objc.objc_msgSend, ctypes.c_void_p).value)
            set_policy(app, objc.sel_registerName(b"setActivationPolicy:"), 1)  # accessory: no Dock icon
            # Hiding the app (Cmd-H) stops macOS from drawing it — and the
            # viewport with it. Instead the window stays "on screen" for the
            # system but fully transparent, click-through, behind everything.
            fn = lambda res, *args: ctypes.CFUNCTYPE(res, ctypes.c_void_p, ctypes.c_void_p, *args)(
                ctypes.cast(objc.objc_msgSend, ctypes.c_void_p).value)
            sel = objc.sel_registerName
            windows = fn(ctypes.c_void_p)(app, sel(b"windows"))
            count = fn(ctypes.c_ulong)(windows, sel(b"count"))
            for i in range(count):
                w = fn(ctypes.c_void_p, ctypes.c_ulong)(windows, sel(b"objectAtIndex:"), i)
                fn(None, ctypes.c_double)(w, sel(b"setAlphaValue:"), 0.0)
                fn(None, ctypes.c_bool)(w, sel(b"setIgnoresMouseEvents:"), True)
                fn(None, ctypes.c_long)(w, sel(b"setLevel:"), -2147483623)  # desktop level
            # An invisible background app is what App Nap throttles (timers
            # coalesced, lower CPU / GPU priority): opt out, latency critical.
            info = fn(ctypes.c_void_p)(objc.objc_getClass(b"NSProcessInfo"), sel(b"processInfo"))
            why = fn(ctypes.c_void_p, ctypes.c_char_p)(objc.objc_getClass(b"NSString"), sel(b"stringWithUTF8String:"),
                                                      b"Braxil live 3D previz")
            tok = fn(ctypes.c_void_p, ctypes.c_uint64, ctypes.c_void_p)(
                info, sel(b"beginActivityWithOptions:reason:"), 0x00FFFFFF | 0xFF00000000, why)
            LIVE["activity"] = fn(ctypes.c_void_p)(tok, sel(b"retain")) if tok else None
        except Exception as e:
            print(f"[scene3d] live stealth: {e}", flush=True)
        return None

    bpy.app.timers.register(_stealth, first_interval=0.05)
    def _tick():
        # An exception would unregister the timer for good: the process stays
        # up but deaf (no frames, no commands — a pooled one never loads).
        # Report each distinct error once and keep ticking.
        t0_ = time.perf_counter()
        gap_ = LIVE.get("tick_end")
        if gap_ is not None:
            _PERF.setdefault("tick_gap", [0, 0.0, 0.0])
            a_ = _PERF["tick_gap"]
            d_ = (t0_ - gap_) * 1000.0
            a_[0] += 1
            a_[1] += d_
            a_[2] = max(a_[2], d_)
        try:
            return _tick_body()
        except Exception as e:
            seen = LIVE.setdefault("tick_errs", set())
            if repr(e) not in seen:
                seen.add(repr(e))
                import traceback
                print("[scene3d] tick error:", traceback.format_exc(), flush=True)
            return 0.05
        finally:
            _perf("tick", t0_)
            LIVE["tick_end"] = time.perf_counter()

    bpy.app.timers.register(_tick, first_interval=0.2, persistent=True)
    # Viewport look = the scene's own render engine (Workbench clay/sketch or
    # EEVEE when lit), drawn live; no overlays / gizmos.
    _sp, _r = _view3d()
    if _sp:
        try:
            _sp.shading.type = "RENDERED"
            _sp.overlay.show_overlays = False
            _sp.show_gizmo = False
        except Exception as e:
            print(f"[scene3d] live shading: {e}", flush=True)
    # Never outlive the app: a live Blender whose engine died (crash, quit,
    # restart) was left running for hours, holding a slot of the machine's
    # Blender cap, until no model build could start (19/11/2026).
    _PARENT0 = os.getppid()

    def _parent_watch():
        if os.getppid() != _PARENT0:
            print("[scene3d] parent gone: live Blender exits", flush=True)
            os._exit(0)
        return 2.0

    bpy.app.timers.register(_parent_watch, first_interval=2.0, persistent=True)
    # The user's Blender add-ons (Settings > 3D, _blender-addons.js): this
    # Blender starts clean, so the enabled ones are turned on here; a reload
    # of a pooled Blender finds them on already.
    try:
        _ad = json.loads(os.environ.get("KOI_BLENDER_ADDONS") or "{}")
        if _ad.get("dir"):
            import addon_utils
            if _ad["dir"] not in sys.path:
                sys.path.insert(0, _ad["dir"])
            for _m in _ad.get("modules") or []:
                if not addon_utils.check(_m)[1]:
                    addon_utils.enable(_m, default_set=True,
                                       handle_error=lambda e, m=_m: print(f"[scene3d] add-on {m} failed: {e}", flush=True))
                    print(f"[scene3d] add-on {_m} enabled", flush=True)
    except Exception as e:
        print(f"[scene3d] add-ons: {e}", flush=True)
    print(f"[scene3d] live on 127.0.0.1:{args.live}", flush=True)

    # Dies with the engine that started it: an app restart left live
    # Blenders orphaned, still holding their ports (a phone camera add-on's
    # among them: the phone connected to the dead stage and hung).
    _PARENT = os.getppid()

    def _orphan_watch():
        if os.getppid() != _PARENT:
            print("[scene3d] engine gone: live Blender exits", flush=True)
            try:
                st_ = getattr(bpy.context.scene, "virtucamera", None)
                if st_ is not None and st_.server.is_serving:
                    st_.server.stop_serving()
            except Exception:
                pass
            os._exit(0)
        return 2.0
    bpy.app.timers.register(_orphan_watch, first_interval=2.0, persistent=True)

    # The timer above only runs while Blender's loop turns: a stage Blender
    # stuck in a call outlived its engine and kept the phone port (seen
    # 19/12/2026). A thread checks too, whatever the loop is doing.
    def _orphan_thread():
        while True:
            time.sleep(3.0)
            if os.getppid() != _PARENT:
                print("[scene3d] engine gone (thread): live Blender exits", flush=True)
                os._exit(0)
    threading.Thread(target=_orphan_thread, daemon=True).start()

elif args.export_glb:
    # Live viewer: the SAME world (set, props, mannequins + their whole
    # animation) as glTF, plus every shot's camera sampled over its window.
    # glTF is +Y up: Blender (x, y, z) → glTF (x, z, -y).
    def gl(v):
        return [round(v.x, 4), round(v.z, 4), round(-v.y, 4)]

    meta = {"fps": FPS, "durationMs": DUR_MS, "aspect": RW / RH, "sensorWidth": 36.0,
            "characters": [], "props": [], "shots": []}
    for c in S.get("characters") or []:
        cid = c.get("id")
        if cid in CHARS:
            meta["characters"].append({"id": cid, "name": c.get("name") or cid,
                                       "characterId": c.get("characterId"), "node": f"char_{cid}"})
    for p_ in SETD.get("props") or []:
        meta["props"].append({"id": p_.get("id"), "shape": p_.get("shape"), "node": f"prop_{p_.get('id')}"})
    step = max(1, FPS // 12)
    for j in JOBS:
        sh = _by_id[j["shot"]]
        cam = CAMS[j["shot"]]
        tgt_ob = bpy.data.objects.get(f"cam_target_{sh['id']}")
        s0 = int(sh.get("startMs") or 0)
        s1 = s0 + int(sh.get("durationMs") or 3000)
        samples = []
        fr = ms_to_frame(s0)
        while True:
            scn.frame_set(fr)
            ms = int(round((fr - 1) * 1000.0 / FPS))
            samples.append([max(0, ms - s0)] + gl(cam.matrix_world.translation)
                           + gl(tgt_ob.matrix_world.translation) + [round(cam.data.lens, 2)])
            if ms >= s1:
                break
            fr = min(fr + step, ms_to_frame(s1))
        meta["shots"].append({"id": sh["id"], "name": sh.get("name"), "storyboardShotId": sh.get("storyboardShotId"),
                              "startMs": s0, "durationMs": s1 - s0, "camera": samples})
    for ob in bpy.data.objects:
        ob.select_set(ob.type in ("MESH", "EMPTY") and not ob.name.startswith("cam") and ob.name not in ("sun", "fill"))
    scn.frame_set(1)
    bpy.ops.export_scene.gltf(
        filepath=args.export_glb, export_format="GLB", use_selection=True,
        export_cameras=False, export_lights=False, export_yup=True, export_apply=True,
        export_animations=True, export_animation_mode="SCENE", export_force_sampling=True,
        export_frame_range=True, export_optimize_animation_size=True)
    with open(args.export_glb + ".json", "w", encoding="utf-8") as f:
        json.dump(meta, f)
    print(f"[scene3d] exported {args.export_glb}")
    sys.exit(0)

# Stills render below, once the per-shot lights exist.
_STILL_PENDING = args.still >= 0 and not args.live

im = r.image_settings
if hasattr(im, "media_type"):  # Blender 5.x
    im.media_type = "VIDEO"
im.file_format = "FFMPEG"
r.ffmpeg.format = "MPEG4"
r.ffmpeg.codec = "H264"
# The video reference goes to a video model as camera and placement only:
# high quality is plenty. Lossless + the slowest preset cost ~1 s a frame.
r.ffmpeg.constant_rate_factor = "HIGH" if args.max_quality else "MEDIUM"
r.ffmpeg.ffmpeg_preset = "REALTIME"
r.ffmpeg.gopsize = max(1, FPS // 2)  # short GOP → snappy scrubbing
r.ffmpeg.audio_codec = "NONE"
r.use_file_extension = False

full_start, full_end = scn.frame_start, scn.frame_end
_shot_lights = {}


def _light_spec(sh):
    spec = sh.get("light") or sh.get("lighting")
    return spec if isinstance(spec, dict) else None


_scene_key = {}  # place -> (toward, hard, spec, back) once worked out


def _place_of(sid):
    return SHOT_PLACE.get(sid) or "set"


def _scene_key_light(pk="set"):
    """The scene's KEY light, fixed in the WORLD: the sun / window does not
    move when the film cuts to another camera. Worked out once, from the
    first shot (in story order) whose light says where it comes from — its
    direction is read against THAT shot's frame. None = no shot has a light."""
    # Per PLACE: each place has its own light, worked out from its own shots.
    if pk in _scene_key:
        return _scene_key[pk]
    _scene_key[pk] = None
    mine = [sh for sh in sorted(_by_id.values(), key=lambda x: int(x.get("startMs") or 0))
            if not PLACES or _place_of(sh["id"]) == pk]
    # A place none of whose shots says where its light comes from still gets
    # its own key (it no longer borrows another place's): soft, frame left of
    # its first shot.
    dflt = None if not PLACES or any(_light_spec(sh) is not None for sh in mine) else {"key": "screen_left", "quality": "soft"}
    for sh in mine:
        spec = _light_spec(sh) or dflt
        cam = CAMS.get(sh["id"])
        if spec is None or cam is None:
            continue
        scn.frame_set(ms_to_frame(int(sh.get("startMs") or 0)))
        m = cam.matrix_world.to_3x3()
        _scene_key[pk] = (_key_dir(spec, m.col[0].normalized(), m.col[2].normalized()),
                         str(spec.get("quality") or "soft").lower() == "hard", spec,
                         m.col[2].normalized())
        break
    return _scene_key[pk]


def _key_dir(spec, right, back):
    up = Vector((0, 0, 1))
    k = spec.get("key", "screen_left")
    if isinstance(k, (int, float)):
        a = math.radians(float(k))  # 0 = from camera, 90 = frame right, 180 = behind subject
        toward = back * math.cos(a) + right * math.sin(a)
    else:
        toward = {
            "screen_left": -right + back * 0.35, "left": -right + back * 0.35,
            "screen_right": right + back * 0.35, "right": right + back * 0.35,
            "back": -back, "backlight": -back, "contraluz": -back,
            "front": back, "top": Vector((0, 0, 0)),
        }.get(str(k).lower(), -right + back * 0.35)
    elev = float(spec.get("elevation") or (75 if str(k).lower() == "top" else 30))
    toward = Vector((toward.x, toward.y, 0))
    if toward.length < 1e-4:
        return Vector((0, 0, 1))
    return toward.normalized() * math.cos(math.radians(elev)) + up * math.sin(math.radians(elev))


def _scene_subject(pk="set"):
    """Centre and spread of everything the place's shots look at (each at its start)."""
    pts = []
    for s_ in _by_id.values():
        if PLACES and _place_of(s_["id"]) != pk:
            continue
        t_ = bpy.data.objects.get(f"cam_target_{s_['id']}")
        if t_ is None:
            continue
        scn.frame_set(ms_to_frame(int(s_.get("startMs") or 0)))
        pts.append(t_.matrix_world.translation.copy())
    if not pts:
        return Vector((0, 0, 1.4)), 0.0
    c_ = sum(pts, Vector((0, 0, 0))) / len(pts)
    return c_, max((p_ - c_).length for p_ in pts)


_scene_rig = set()  # places whose rig is built


def apply_shot_light(sh):
    """shot.light = { key: "screen_left"|"screen_right"|"back"|"front"|"top"|"left"|"right"|deg,
    quality: "soft"|"hard", intensity?, color?, rim?: bool }. The lighting is
    the SCENE's, built ONCE and fixed in the world (see _scene_key_light):
    cutting to another camera never moves, relights or switches anything.
    SH is only the shot about to be seen; the rig ignores it.
    Workbench gets the shadow direction, EEVEE a key (+ rim) rig."""
    # One rig per PLACE, made of that place's lights only (user: no place
    # shares any light with another); the place switch shows / hides it.
    pk = _place_of(sh["id"])
    key = _scene_key_light(pk)
    if key is not None:
        try:
            scn.display.light_direction = key[0]
            scn.display.shadow_focus = 0.05 if key[1] else 0.6
        except Exception:
            pass
    if pk in _scene_rig:
        return
    _scene_rig.add(pk)
    if key is None:
        return
    toward, hard, spec, kback = key
    up = Vector((0, 0, 1))
    pl = PLACE_LIGHT.get(pk) or {}
    p_sun = pl.get("sun") or sun
    p_fill = pl.get("fill") if pl else bpy.data.objects.get("fill")
    p_preset = pl.get("preset") or preset
    p_coll = PLACES[pk][0] if pk in PLACES else None
    # Lights live INSIDE the set (a sun would be blocked by the room's walls /
    # ceiling), aimed at the centre of all the action with a cone wide
    # enough to cover every shot's subject: soft = big area, hard = spot.
    subj, spread = _scene_subject(pk)
    dist = float(spec.get("distance") or 3.0)
    cone = min(math.radians(160), max(math.radians(70), 2 * math.atan((spread + 1.0) / dist)))
    if p_preset in DAYLIGHT:
        # Daylight: the SUN is the key — the shot only says where it comes
        # from (window on frame-left, backlight…). Never a studio spot.
        p_sun.hide_render = False
        p_sun.hide_viewport = False
        p_sun.rotation_euler = toward.to_track_quat("Z", "Y").to_euler()
        # A small sun disc (a wide one samples its penumbra = grain); softness
        # comes from shadow FILTERING instead.
        p_sun.data.angle = math.radians(0.5 if hard else 1.2)
        try:
            p_sun.data.shadow_filter_radius = 1.5 if hard else 5.0
            p_sun.data.use_shadow_jitter = False
        except Exception:
            pass
        rig = []
    else:
        # Off for good (the place switch only toggles collections).
        p_sun.data.energy = 0.0
        if p_fill:
            p_fill.data.energy = 35
        rig = [("key", toward, 450.0)]
    if spec.get("rim"):
        rig.append(("rim", (-kback * 0.9 + up * 0.6).normalized(), 300.0))
    if spec.get("fill", True) and p_preset not in DAYLIGHT:
        rig.append(("fillside", (-Vector((toward.x, toward.y, 0)) + kback * 0.6 + up * 0.3).normalized(), 70.0))
    for name, vec, energy in rig:
        lid = f"scenelight_{name}" if pk == "set" else f"scenelight_{name}_{pk}"
        ob = _shot_lights.get(lid)
        if ob is None:
            # ONE shadow-casting light (the key, a spot — a big soft AREA's
            # shadow is sampled stochastically = grain); fill / rim only shape.
            ld = bpy.data.lights.new(lid, "SPOT" if name == "key" else "AREA")
            ob = bpy.data.objects.new(lid, ld)
            if p_coll is not None:
                p_coll.objects.link(ob)
            else:
                link(ob)
            _shot_lights[lid] = ob
        ob.location = subj + vec * dist
        ob.rotation_euler = (subj - ob.location).to_track_quat("-Z", "Y").to_euler()
        ob.data.energy = energy * float(spec.get("intensity") or 1.0) * (dist / 3.0) ** 2
        ob.data.color = hex_rgba(spec.get("color") or ("#e6edff" if name == "key" else "#ffffff"))[:3]
        if ob.data.type == "AREA":
            ob.data.size = 2.2 if name != "rim" else 1.2
            ob.data.use_shadow = False
        else:
            ob.data.spot_size = cone
            ob.data.spot_blend = 0.6
            ob.data.shadow_soft_size = 0.01 if hard else 0.05
            ob.data.use_shadow = True
            try:
                ob.data.shadow_filter_radius = 2.0 if hard else 6.0
                ob.data.use_shadow_jitter = False
            except Exception:
                pass
        ob.hide_render = False
        ob.hide_viewport = False


if _STILL_PENDING:
    apply_shot_light(_by_id[JOBS[0]["shot"]])
    _show_place(JOBS[0]["shot"])
    scn.camera = CAMS[JOBS[0]["shot"]]
    scn.frame_set(ms_to_frame(args.still))
    if hasattr(r.image_settings, "media_type"):  # Blender 5.x
        r.image_settings.media_type = "IMAGE"
    r.image_settings.file_format = "PNG"
    r.filepath = JOBS[0]["out"]
    bpy.ops.render.render(write_still=True)
    print(f"[scene3d] still → {JOBS[0]['out']}")
    sys.exit(0)

def body_snaps(f0, f1):
    """Frames where a body's trunk jumps faster than any body can turn (60
    degrees in one frame at 24 fps is 4 turns a second), read from the keys."""
    limit = math.radians(60) * 24.0 / FPS

    def at(ob, fr):
        vals = list(ob.rotation_euler)
        for fc in fcurves_of(ob):
            if fc.data_path == "rotation_euler":
                vals[fc.array_index] = fc.evaluate(fr)
        return Euler(vals, "XYZ").to_quaternion()

    out = []
    for cid, parts in CHARS.items():
        prev = None
        for fr in range(f0, f1 + 1):
            q = at(parts["root"], fr) @ at(parts["hips"], fr)
            if prev is not None:
                ang = prev.rotation_difference(q).angle
                ang = min(ang, 2 * math.pi - ang)
                if ang > limit:
                    out.append({"character": cid, "ms": int(round((fr - 1) * 1000.0 / FPS)), "degrees": round(math.degrees(ang))})
            prev = q
        # A body swinging round on itself: quicker than a sharp turn on the
        # feet, spread over several frames so no single one shows it.
        win = max(1, int(round(0.2 * FPS)))
        limit_yaw = math.radians(75)
        yaw = [at(parts["root"], fr).to_euler("XYZ").z for fr in range(f0, f1 + 1)]
        peak, peak_fr = 0.0, None
        for i in range(win, len(yaw) + 1):
            turn = 0.0
            if i < len(yaw):
                turn = abs((yaw[i] - yaw[i - win] + math.pi) % (2 * math.pi) - math.pi)
            if turn > limit_yaw and turn > peak:
                peak, peak_fr = turn, f0 + i
            elif turn <= limit_yaw and peak_fr is not None:
                out.append({"character": cid, "ms": int(round((peak_fr - 1) * 1000.0 / FPS)), "degrees": round(math.degrees(peak)), "over": "0.2 s"})
                peak, peak_fr = 0.0, None
    return out


def motion(f0, f1):
    """How each body really moves over [f0, f1], read off the 3D: stretches
    of 'moving' (m/s), 'tumbling' (the trunk turning over fast) or 'still',
    measured against what it stands on (a body lying on a moving train is
    still). The take's action is timed to these, never to the script's pace."""
    def _frame(ms):
        return int(round(float(ms) * FPS / 1000.0)) + 1
    carriers = {}
    for a_ in S.get("actions") or []:
        cid = a_.get("character")
        pid = a_.get("aboard") or (a_.get("prop") if (a_.get("type") or "").lower() == "ride" else None)
        if cid and pid and a_.get("startMs") is not None and a_.get("endMs") is not None:
            carriers.setdefault(cid, []).append((_frame(a_["startMs"]), _frame(a_["endMs"]), pid))
    step = max(1, int(round(0.2 * FPS)))
    dt = step / float(FPS)
    prev, seqs = {}, {cid: [] for cid in CHARS}
    for fr in range(f0, f1 + 1, step):
        scn.frame_set(fr)
        for cid, parts in CHARS.items():
            sup = next((pid for fs, fe, pid in carriers.get(cid, ()) if fs <= fr <= fe), None)
            ob = bpy.data.objects.get(f"prop_{sup}") if sup else None
            m = parts["hips"].matrix_world.copy()
            if ob:
                m = ob.matrix_world.inverted() @ m
            p_ = prev.get(cid)
            if p_ is not None:
                if p_[0] != sup and seqs[cid]:  # climbed aboard: frames differ, keep the last state
                    seqs[cid].append((p_[2], fr, seqs[cid][-1][2], seqs[cid][-1][3], 0.0))
                else:
                    spd = (m.translation - p_[1].translation).length / dt
                    # The trunk turning over: any fast turn while the body is
                    # not upright (a log-roll spins round the spine), or its
                    # up axis tipping; a pivot on the feet is no tumble.
                    u0 = (p_[1].to_3x3() @ Vector((0.0, 0.0, 1.0))).normalized()
                    u1 = (m.to_3x3() @ Vector((0.0, 0.0, 1.0))).normalized()
                    ang = p_[1].to_quaternion().rotation_difference(m.to_quaternion()).angle
                    ang = min(ang, 2 * math.pi - ang)
                    upright = min(u0.z, u1.z) > 0.8
                    turn = math.degrees(u0.angle(u1, 0.0) if upright else ang) / dt
                    state = "still" if spd < 0.3 and turn < 20 else ("tumbling" if turn >= 150 else "moving")
                    seqs[cid].append((p_[2], fr, state, spd, turn * dt))
            prev[cid] = (sup, m, fr)
    out = []
    for cid, seq in seqs.items():
        segs = []
        for a, b, st, spd, deg in seq:
            if segs and segs[-1]["state"] == st:
                segs[-1]["b"] = b
                segs[-1]["v"].append(spd)
                segs[-1]["deg"] += deg
            else:
                segs.append({"a": a, "b": b, "state": st, "v": [spd], "deg": deg})
        # A blip shorter than 0.4 s is noise: it joins the stretch before it.
        merged = []
        for g in segs:
            if merged and ((g["b"] - g["a"]) / float(FPS) < 0.4 or merged[-1]["state"] == g["state"]):
                merged[-1]["b"] = g["b"]
                merged[-1]["v"] += g["v"]
                merged[-1]["deg"] += g["deg"]
            else:
                merged.append(g)
        for g in merged:
            out.append({"character": cid, "fromMs": int(round((g["a"] - 1) * 1000.0 / FPS)),
                        "toMs": int(round((g["b"] - 1) * 1000.0 / FPS)), "state": g["state"],
                        **({"speed": round(sum(g["v"]) / len(g["v"]), 1)} if g["state"] == "moving" else {}),
                        **({"turns": round(g["deg"] / 360.0, 1)} if g["state"] == "tumbling" else {})})
    return out


def in_frame(cam, f0, f1):
    """Who and what this camera actually SEES over [f0, f1] — the per-shot
    continuity (which references a generation needs), derived from the 3D
    instead of kept by hand. A character counts when part of the body is
    in frame; share = rough fraction of the frame height it fills."""
    from bpy_extras.object_utils import world_to_camera_view
    frames = sorted({f0, (f0 + f1) // 2, f1})
    chars, props = {}, {}

    def _shown(o_):
        try:
            return o_.visible_get() and not o_.hide_render
        except Exception:
            return False

    def _unblocked(ob, pts):
        # Really SEEN, not only inside the frame: a ray from the lens reaches
        # one of its points first. Another place (hidden), a plate behind the
        # counter, a dock 40 m away behind the kitchen wall: not in the take,
        # so their pictures never go to the video model.
        own = {ob.name, *(c_.name for c_ in ob.children_recursive)}
        dg_ = bpy.context.evaluated_depsgraph_get()
        eye = cam.matrix_world.translation
        for v in pts:
            d = v - eye
            L_ = d.length
            if L_ < 1e-4:
                return True
            hit, loc, _n, _i, hob, _m = scn.ray_cast(dg_, eye, d / L_, distance=L_ + 0.05)
            if not hit or hob is None or hob.name in own or (hob.original and hob.original.name in own):
                return True
            if (loc - eye).length >= L_ - 0.03:
                return True
        return False

    def _prop_in_view(ob):
        # Any part of its volume, not its origin: a long train whose origin
        # sits off-screen still fills the frame with its boxcars. Only what
        # is shown (its place) and not hidden behind something else.
        pts = []
        for o_ in [ob, *ob.children_recursive]:
            if o_.type == "MESH" and _shown(o_):
                mw = o_.matrix_world
                bb = [mw @ Vector(c) for c in o_.bound_box]
                pts += bb + [sum(bb, Vector()) / 8.0]
        if not pts:
            if not _shown(ob):
                return False
            pts = [ob.matrix_world.translation]
        cv = [(v, world_to_camera_view(scn, cam, v)) for v in pts]
        qs = [q for _v, q in cv if q.z > 0]
        if not qs:
            return False
        xs, ys = [q.x for q in qs], [q.y for q in qs]
        if not (max(xs) >= 0 and min(xs) <= 1 and max(ys) >= 0 and min(ys) <= 1):
            return False
        # Points inside the frame, pulled a hair towards its middle so a ray
        # aimed at a corner does not graze past it.
        mid = sum(pts, Vector()) / len(pts)
        inside = [v.lerp(mid, 0.08) for v, q in cv if q.z > 0 and 0 <= q.x <= 1 and 0 <= q.y <= 1]
        return _unblocked(ob, inside or [mid])

    def _char_shown(parts):
        r_ = parts["root"]
        return any(_shown(o_) for o_ in [r_, *r_.children_recursive] if o_.type == "MESH")
    for fr in frames:
        scn.frame_set(fr)
        for cid, parts in CHARS.items():
            if not _char_shown(parts):
                continue  # in another place (hidden): not in this take
            root = parts["root"].matrix_world.translation
            hgt = float(parts.get("height") or 1.75)
            pts = [world_to_camera_view(scn, cam, root + Vector((0, 0, hgt * t))) for t in (0.05, 0.5, 0.95)]
            vis = [q for q in pts if q.z > 0 and -0.02 <= q.x <= 1.02 and -0.02 <= q.y <= 1.02]
            if vis:
                ys = [min(max(q.y, 0.0), 1.0) for q in pts if q.z > 0]
                share = (max(ys) - min(ys)) if ys else 0.0
                c = chars.setdefault(cid, {"frames": 0, "share": 0.0, "xs": [], "zs": []})
                c["zs"].append(sum(q.z for q in vis) / len(vis))
                c["frames"] += 1
                c["share"] = max(c["share"], round(share, 2))
                c["xs"].append(min(1.0, max(0.0, sum(q.x for q in vis) / len(vis))))
    # Props over five moments: something passing through (a train below the
    # deck) can miss the start, middle and end alone.
    for fr in sorted({f0 + (f1 - f0) * k // 4 for k in range(5)}):
        scn.frame_set(fr)
        for p_ in SETD.get("props") or []:
            ob = bpy.data.objects.get(f"prop_{p_.get('id')}")
            if ob and p_.get("id") not in props and _prop_in_view(ob):
                props[p_.get("id")] = True
    names = {c.get("id"): c for c in (S.get("characters") or [])}
    # Second by second (cap 40 samples): who and which moving vehicle is in
    # frame, where (x 0 left .. 1 right) and how far (m) — a long take changes
    # what it shows many times; three samples said nothing about it.
    riders = {a_.get("character"): a_.get("prop") for a_ in (S.get("actions") or [])
              if (a_.get("type") or "").lower() == "ride"}
    # Vehicles only (a driven prop that is a vehicle shape, or carries someone):
    # small parts driven along with them (a steering wheel) are noise.
    _veh = {"car", "racecar", "van", "truck", "bus", "motorbike", "bicycle"}
    _shape = {p_.get("id"): (p_.get("shape") or p_.get("kind") or "") for p_ in (SETD.get("props") or [])}
    movers = sorted({a_.get("prop") for a_ in (S.get("actions") or [])
                     if (a_.get("type") or "").lower() == "drive" and a_.get("prop")
                     and (_shape.get(a_.get("prop")) in _veh or a_.get("prop") in riders.values())})
    step = max(1, int(FPS), (f1 - f0) // 40)
    timeline = []

    def _faces(ob, wpt):
        """Which way something faces as the shot sees it: 'camera' (we see
        its front), 'away' (its back), 'left' / 'right' (profile, facing that
        side of the frame). Characters and vehicles both face local +y."""
        fwd = (ob.matrix_world.to_3x3() @ Vector((0.0, 1.0, 0.0)))
        # A body lying down faces the sky: seen from above its face is its
        # front, so the view is judged in 3D, not on the ground plane.
        flat = abs(fwd.normalized().z) < 0.7 if fwd.length > 1e-6 else True
        if flat:
            fwd.z = 0.0
        if fwd.length < 1e-6:
            return None
        fwd.normalize()
        to_cam = cam.matrix_world.translation - wpt
        if flat:
            to_cam.z = 0.0
        if to_cam.length < 1e-6:
            return None
        to_cam.normalize()
        # The angle between where it faces and where the camera is, and which
        # of ITS sides the camera is on: the way an operator names the view.
        ang = math.degrees(math.acos(max(-1.0, min(1.0, fwd.dot(to_cam)))))
        side_ = "left" if (fwd.x * to_cam.y - fwd.y * to_cam.x) > 0 else "right"
        if ang < 25:
            return "front"
        if ang < 65:
            return f"front-{side_}"
        if ang < 115:
            return f"side-{side_}"
        if ang < 155:
            return f"back-{side_}"
        return "back"

    def _off(qs, wpt):
        """Where something NOT in frame is, from the camera: 'left' / 'right' /
        'above' / 'below' / 'behind', and how far (m) — only when near (< 25 m)."""
        d = (wpt - cam.matrix_world.translation).length
        if d > 25.0:
            return None
        zq = [q for q in qs if q.z > 0]
        if not zq:
            return ("behind", round(d, 1))
        cx = sum(q.x for q in zq) / len(zq)
        cy = sum(q.y for q in zq) / len(zq)
        side_ = "left" if cx < 0 else "right" if cx > 1 else ("below" if cy < 0 else "above")
        return (side_, round(d, 1))
    for fr in range(f0, f1 + 1, step):
        scn.frame_set(fr)
        seen = []
        for cid, parts in CHARS.items():
            if not _char_shown(parts):
                continue  # in another place (hidden): not in this take
            root = parts["root"].matrix_world.translation
            hgt = float(parts.get("height") or 1.75)
            qs = [world_to_camera_view(scn, cam, root + Vector((0, 0, hgt * t))) for t in (0.05, 0.5, 0.95)]
            # The head where it really is (seated, in a cockpit, a close-up).
            nk = parts.get("neck")
            if nk is not None:
                qs.append(world_to_camera_view(scn, cam, nk.matrix_world.translation + Vector((0, 0, 0.12 * hgt / 1.75))))
            vis = [q for q in qs if q.z > 0 and -0.02 <= q.x <= 1.02 and -0.02 <= q.y <= 1.02]
            if not vis:
                o_ = _off(qs, root)
                if o_:
                    seen.append({"id": cid, "kind": "character", "off": o_[0], "dist": o_[1],
                                 **({"in": riders[cid]} if cid in riders else {})})
            if vis:
                seen.append({"id": cid, "kind": "character", "x": round(sum(q.x for q in vis) / len(vis), 2),
                             "dist": round(sum(q.z for q in vis) / len(vis), 1),
                             "faces": _faces(parts["hips"], parts["hips"].matrix_world.translation),
                             **({"in": riders[cid]} if cid in riders else {})})
        for pid_ in movers:
            ob = bpy.data.objects.get(f"prop_{pid_}")
            if not ob:
                continue
            # The vehicle's footprint corners + centre: in frame if any is.
            mw = ob.matrix_world
            corners = ([mw @ Vector((dx, dy, 0.4)) for dx in (-0.9, 0.9) for dy in (-2.5, 2.5)]
                       + [mw @ Vector((0.0, dy, 0.55)) for dy in (-1.5, 0.0, 1.5)] + [mw.translation])
            qs = [world_to_camera_view(scn, cam, v) for v in corners]
            vis = [q for q in qs if q.z > 0 and -0.02 <= q.x <= 1.02 and -0.05 <= q.y <= 1.05]
            if not vis:
                o_ = _off(qs, mw.translation)
                if o_:
                    seen.append({"id": pid_, "kind": "vehicle", "off": o_[0], "dist": o_[1]})
            if vis:
                seen.append({"id": pid_, "kind": "vehicle", "x": round(sum(q.x for q in vis) / len(vis), 2),
                             "dist": round(sum(q.z for q in vis) / len(vis), 1),
                             "faces": _faces(ob, mw.translation)})
        timeline.append({"ms": int(round((fr - 1) * 1000.0 / FPS)), "seen": seen})
    return {
        "timeline": timeline,
        "bodySnaps": body_snaps(f0, f1),
        "motion": motion(f0, f1),
        "characters": [{"id": cid, "name": (names.get(cid) or {}).get("name") or cid,
                        "characterId": (names.get(cid) or {}).get("characterId"),
                        "share": v["share"], "x": round(sum(v["xs"]) / len(v["xs"]), 2),
                        "xs": [round(x_, 2) for x_ in v["xs"]], "dist": round(sum(v["zs"]) / len(v["zs"]), 2),
                        "frames": v["frames"], "of": len(frames)}
                       for cid, v in chars.items()],
        "props": sorted(props),
    }


for j in ([] if args.live else JOBS):  # live: Blender stays open, timers drive it
    apply_shot_light(_by_id[j["shot"]])
    _show_place(j["shot"])
    scn.camera = CAMS[j["shot"]]
    scn.frame_start = ms_to_frame(j["fromMs"]) if j.get("fromMs") is not None else full_start
    scn.frame_end = (max(scn.frame_start, ms_to_frame(j["toMs"]))
                     if j.get("toMs") is not None else full_end)
    if args.render_pass == "beauty":
        try:
            with open(j["out"].replace(".part.mp4", "").replace(".stills", "") + ".inframe.json", "w", encoding="utf-8") as fh:
                inf_ = in_frame(CAMS[j["shot"]], scn.frame_start, scn.frame_end)
                # The place this take is filmed in, and its location card: the
                # take's set pictures are that card's, never another place's.
                pk_ = SHOT_PLACE.get(j["shot"])
                if pk_:
                    inf_["place"] = pk_
                    if pk_ == "set":
                        lid_ = SETD.get("locationId")
                    else:
                        lid_ = next((p_.get("locationId") for p_ in (SETD.get("props") or [])
                                     if "prop_" + str(p_.get("id")) == pk_), None)
                    if lid_:
                        inf_["locationId"] = lid_
                json.dump(inf_, fh)
        except Exception as e:
            print(f"[scene3d] inframe {j['shot']}: {e}", file=sys.stderr)
    if j.get("stills"):
        # Stills only (card poster + review sheet): a few frames, no video.
        if hasattr(im, "media_type"):  # Blender 5.x
            im.media_type = "IMAGE"
        im.file_format = "PNG"
        full_pct, full_smp = r.resolution_percentage, getattr(scn.eevee, "taa_render_samples", 0)
        for i, ms in enumerate(j["stills"]):
            if j.get("smallFrom") is not None and i == int(j["smallFrom"]):
                # Filmstrip thumbnails: a quarter size, few samples — seconds
                # instead of a minute for a whole shot.
                r.resolution_percentage = max(10, full_pct // 4)
                try:
                    scn.eevee.taa_render_samples = 4
                except Exception:
                    pass
            scn.frame_set(ms_to_frame(ms))
            r.filepath = f"{j['out']}-{i}.png"
            bpy.ops.render.render(write_still=True)
        r.resolution_percentage = full_pct
        try:
            scn.eevee.taa_render_samples = full_smp
        except Exception:
            pass
        print(f"[scene3d] done {j['shot']} {len(j['stills'])} stills → {j['out']}", flush=True)
        continue
    hidden_ = []
    if j.get("noCast"):
        # Camera-only reference (user, 22/12/2026: the video models copied the
        # toy figures' motion whatever the prompt said): one still of the
        # opening blocking WITH the figures, then the take with no figures at
        # all, so there is no body motion left to copy.
        try:
            if hasattr(im, "media_type"):  # Blender 5.x
                im.media_type = "IMAGE"
            im.file_format = "PNG"
            scn.frame_set(scn.frame_start)
            r.filepath = j["out"].replace(".part.mp4", "") + ".blocking.png"
            bpy.ops.render.render(write_still=True)
        except Exception as e:
            print(f"[scene3d] blocking still {j['shot']}: {e}", file=sys.stderr)
        for parts_ in CHARS.values():
            r_ = parts_["root"]
            for o_ in [r_, *r_.children_recursive]:
                if not o_.hide_render:
                    o_.hide_render = True
                    hidden_.append(o_)
    if hasattr(im, "media_type"):  # Blender 5.x
        im.media_type = "VIDEO"
    im.file_format = "FFMPEG"
    r.filepath = j["out"]
    bpy.ops.render.render(animation=True)
    for o_ in hidden_:
        o_.hide_render = False
    # One line per finished job: the engine picks each file up as it lands.
    print(f"[scene3d] done {j['shot']} {scn.frame_end - scn.frame_start + 1} frames → {j['out']}", flush=True)
`;
