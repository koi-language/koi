/**
 * Blender-side 3D modeler, embedded as a string like the scene builder.
 * Runs a modeling script written by the agent, normalises and exports the
 * result as .glb, and renders the review the agent checks it with:
 * a turnaround sheet; per reference photo, the model seen from that
 * photo's camera next to the photo, blended over it and where they differ
 * (with a match score); orbit views round it; and a close-up
 * [photo | model] of each checklist item.
 *
 * NOTE: plain Python inside String.raw — never use backticks or ${ in it.
 */
import { MODEL_KIT_PY } from './_model-kit-py.js';
import { MODEL_TEXTURES_PY } from './_model-textures-py.js';

export const BUILD_MODEL_PY = String.raw`
"""
Braxil 3D modeler — Blender side.

  blender -b --factory-startup -P build_model.py -- \
      --script build.py --out <dir> [--kind object|set] [--refs refs.json]

Conventions (metres): x right, y forward (an object's FRONT faces +y,
vehicles' nose at +y), z up. An object is centred on x/y with its bottom
at z = 0 (re-centred here). A set is authored in scene coordinates.
"""

import bpy
import json
import math
import os
import sys
import argparse
import time as _time
_T0 = _time.time()
_TIMES = {}


def _mark(k):
    _TIMES[k] = round(_time.time() - _T0, 2)


from mathutils import Vector, Matrix

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
ap = argparse.ArgumentParser()
ap.add_argument("--script", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--kind", default="object")
ap.add_argument("--refs", default=None)
ap.add_argument("--size", type=int, default=640)
ap.add_argument("--checklist", default=None)
ap.add_argument("--models-dir", default=None)
ap.add_argument("--no-dress", action="store_true")
ap.add_argument("--clay", action="store_true")
# SIMPLE (the 9/11/2026 method): the agent's script and camera as written,
# flat pbr colours; no auto fitting, settling, camera solving or textures.
ap.add_argument("--simple", action="store_true")
ap.add_argument("--fixes", default=None)
ap.add_argument("--autofit", action="store_true")
ap.add_argument("--autolook", action="store_true")
ap.add_argument("--ai", default=None)
ap.add_argument("--autoroom", default="")
ap.add_argument("--roomplanes", default="")
ap.add_argument("--rooms", default="")
ap.add_argument("--wallparts", default="")
ap.add_argument("--serve", action="store_true")
args = ap.parse_args(argv)

KIND = "set" if args.kind == "set" else "object"
OUT = args.out
os.makedirs(os.path.join(OUT, "review"), exist_ok=True)
scn = bpy.context.scene

for ob in list(bpy.data.objects):
    bpy.data.objects.remove(ob, do_unlink=True)
scn.unit_settings.system = "METRIC"


def hex_rgba(c, a=1.0):
    if isinstance(c, (list, tuple)):
        v = list(c) + [a]
        return tuple(float(x) for x in v[:4])
    s = str(c or "#888888").lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    srgb = [int(s[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    lin = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in srgb]
    return (lin[0], lin[1], lin[2], a)


def _set_input(bsdf, names, value):
    for n in names:
        if n in bsdf.inputs:
            bsdf.inputs[n].default_value = value
            return


def pbr(name, color="#888888", rough=0.5, metal=0.0, coat=0.0, transmission=0.0, ior=1.45,
        emission=None, emission_strength=3.0, alpha=1.0, texture=None):
    """Principled material with only scalar inputs, so it survives the glTF
    export exactly (clearcoat, transmission and emission included).
    texture: the kind of surface it is, LOOKED UP ON THE PHOTO ("wood",
    "planks", "brick", "tiles", "plaster", "stone", "cobble", "metal",
    "fabric", "earth", "grass", "leaves", "roof_tiles"): on the materials
    pass it gets that pattern generated in 'color' (measure it with
    photo_color), repeated at its real size. Never the photo's pixels."""
    m = bpy.data.materials.new(name)
    if texture:
        m["tex_kind"] = str(texture)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    col = hex_rgba(color)
    b.inputs["Base Color"].default_value = col
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    _set_input(b, ("Coat Weight", "Clearcoat"), coat)
    _set_input(b, ("Transmission Weight", "Transmission"), transmission)
    _set_input(b, ("IOR",), ior)
    if emission is not None:
        _set_input(b, ("Emission Color", "Emission"), hex_rgba(emission))
        _set_input(b, ("Emission Strength",), emission_strength)
    if alpha < 1.0:
        b.inputs["Alpha"].default_value = alpha
        try:
            m.surface_render_method = "BLENDED"
        except Exception:
            m.blend_method = "BLEND"
    m.diffuse_color = col
    m.roughness = rough
    m.metallic = metal
    return m


_PHOTOS = {}


def photo_material(name, photo, corners, size=512):
    """A material that shows a piece of a reference photo — for flat printed
    things (a poster, a framed picture, a screen, a rug's pattern, a book
    cover). corners: the thing's four corners in the photo, 0..1 with y
    DOWN, in order top-left, top-right, bottom-right, bottom-left: the crop
    is un-warped to a straight rectangle, so a poster seen at an angle comes
    out flat. Put it on a plane (primitive_plane_add: UVs 0..1) sized and
    turned like the real thing. The image travels inside the model.
    Only for a surface the photo sees well (facing it): a crop of a floor,
    road or roof seen almost edge-on un-warps into streaks and blocks from
    every other point of view (the build lists them as stretchedTextures).
    For those, cut a clean patch and REPEAT it at its real size."""
    import numpy as np
    if photo not in _PHOTOS:
        src = bpy.data.images.load(photo, check_existing=True)
        w_, h_ = src.size
        px = np.array(src.pixels[:], dtype=np.float32).reshape(h_, w_, 4)[::-1]  # rows top-down
        _PHOTOS[photo] = px
    px = _PHOTOS[photo]
    H_, W_ = px.shape[:2]
    pts = [(float(x) * (W_ - 1), float(y) * (H_ - 1)) for x, y in corners]
    # Homography from the unit square to the four photo points.
    A, bv = [], []
    for (u, v), (x, y) in zip([(0, 0), (1, 0), (1, 1), (0, 1)], pts):
        A.append([u, v, 1, 0, 0, 0, -u * x, -v * x]); bv.append(x)
        A.append([0, 0, 0, u, v, 1, -u * y, -v * y]); bv.append(y)
    h = np.linalg.solve(np.array(A, dtype=np.float64), np.array(bv, dtype=np.float64))
    Hm = np.array([[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1.0]])
    # Output keeps the crop's own proportions.
    top = math.dist(pts[0], pts[1]); side = math.dist(pts[0], pts[3])
    ow = max(8, int(size if top >= side else size * top / max(side, 1e-6)))
    oh = max(8, int(size if side >= top else size * side / max(top, 1e-6)))
    uu, vv = np.meshgrid((np.arange(ow) + 0.5) / ow, (np.arange(oh) + 0.5) / oh)
    q = Hm @ np.stack([uu.ravel(), vv.ravel(), np.ones(uu.size)])
    xs = np.clip(q[0] / q[2], 0, W_ - 1).astype(np.int32)
    ys = np.clip(q[1] / q[2], 0, H_ - 1).astype(np.int32)
    out = px[ys, xs].reshape(oh, ow, 4)[::-1].copy()  # back to Blender's bottom-up rows
    out[..., 3] = 1.0
    img = bpy.data.images.new(f"{name}_img", ow, oh, alpha=False)
    img.pixels.foreach_set(out.ravel())
    img.pack()
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes.get("Principled BSDF")
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    nt.links.new(tex.outputs["Color"], b.inputs["Base Color"])
    b.inputs["Roughness"].default_value = 1.0
    mean = out[..., :3].reshape(-1, 3).mean(axis=0)
    m.diffuse_color = (float(mean[0]), float(mean[1]), float(mean[2]), 1.0)
    return m


def _photo_px(photo):
    import numpy as np
    if photo not in _PHOTOS:
        src = bpy.data.images.load(photo, check_existing=True)
        w_, h_ = src.size
        _PHOTOS[photo] = np.array(src.pixels[:], dtype=np.float32).reshape(h_, w_, 4)[::-1]
    return _PHOTOS[photo]


def photo_color(photo, points, radius=0.012):
    """The colour of ONE surface as the photo shows it, as "#hex" for pbr():
    the median of small patches around each point (x, y in 0..1, y DOWN)
    picked ON that surface (several points spread over it, avoiding edges,
    highlights and objects in front). Measure every surface, never guess:
    two neighbouring surfaces (a brick arch and the floor) get their own."""
    import numpy as np
    px = _photo_px(photo)
    H_, W_ = px.shape[:2]
    if points and isinstance(points[0], (int, float)):
        points = [points]
    r = max(1, int(radius * max(W_, H_)))
    samples = []
    for x, y in points:
        cx, cy = int(float(x) * (W_ - 1)), int(float(y) * (H_ - 1))
        patch = px[max(0, cy - r):cy + r + 1, max(0, cx - r):cx + r + 1, :3]
        samples.append(patch.reshape(-1, 3))
    med = np.median(np.concatenate(samples), axis=0)
    return "#%02x%02x%02x" % tuple(int(max(0, min(1, v)) * 255 + 0.5) for v in med)


_PROJ_MATS = {}


def _subdivide_world(ob, max_len):
    """Split ob's faces until no edge is longer than max_len metres (world),
    so the photo projection follows the perspective (UVs are interpolated
    linearly inside a face) and occlusion is judged per small piece."""
    me = ob.data
    bm = bmesh.new()
    bm.from_mesh(me)
    mw = ob.matrix_world
    for _ in range(8):
        long_ = [e for e in bm.edges if ((mw @ e.verts[0].co) - (mw @ e.verts[1].co)).length > max_len]
        if not long_ or len(bm.faces) > 60000:
            break
        bmesh.ops.subdivide_edges(bm, edges=long_, cuts=1, use_grid_fill=True)
    bm.to_mesh(me)
    bm.free()


def _unwarp(px, corners, ow, oh):
    """The photo quad 'corners' (x, y in 0..1, y DOWN; order: the output's
    top-left, top-right, bottom-right, bottom-left) un-warped to an ow x oh
    straight image, rows bottom-up (Blender order)."""
    import numpy as np
    H_, W_ = px.shape[:2]
    pts = [(float(x) * (W_ - 1), float(y) * (H_ - 1)) for x, y in corners]
    A, bv = [], []
    for (u, v), (x, y) in zip([(0, 0), (1, 0), (1, 1), (0, 1)], pts):
        A.append([u, v, 1, 0, 0, 0, -u * x, -v * x]); bv.append(x)
        A.append([0, 0, 0, u, v, 1, -u * y, -v * y]); bv.append(y)
    h = np.linalg.solve(np.array(A, dtype=np.float64), np.array(bv, dtype=np.float64))
    Hm = np.array([[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1.0]])
    uu, vv = np.meshgrid((np.arange(ow) + 0.5) / ow, (np.arange(oh) + 0.5) / oh)
    q = Hm @ np.stack([uu.ravel(), vv.ravel(), np.ones(uu.size)])
    xs = np.clip(q[0] / q[2], 0, W_ - 1).astype(np.int32)
    ys = np.clip(q[1] / q[2], 0, H_ - 1).astype(np.int32)
    out = px[ys, xs].reshape(oh, ow, 4)[::-1].copy()
    out[..., 3] = 1.0
    return out


def _box_axes(n):
    """Two world axes a face is mapped on, by its dominant normal axis."""
    ax = (abs(n.x), abs(n.y), abs(n.z))
    if ax[2] >= ax[0] and ax[2] >= ax[1]:
        return Vector((1, 0, 0)), Vector((0, 1, 0))
    if ax[0] >= ax[1]:
        return Vector((0, 1, 0)), Vector((0, 0, 1))
    return Vector((1, 0, 0)), Vector((0, 0, 1))


def photo_project(objs, ref=0, fallback=None, **_ignored):
    """RETIRED (19/11/2026): the photo's pixels on 3D surfaces carried
    whatever stood in front of them in the photo (the chair painted on the
    table, smears on the floor). Now it only gives the objects 'fallback'
    (a pbr() with texture= and the colour measured by photo_color), which
    the materials pass textures. Give materials with pbr(texture=...)."""
    for ob in (objs if isinstance(objs, (list, tuple)) else [objs]):
        if ob is not None and ob.type == "MESH" and fallback is not None:
            ob.data.materials.clear()
            ob.data.materials.append(fallback)
    return fallback


def _photo_project_pixels(objs, ref=0, fallback=None, max_px=2048, piece=0.25, max_angle=60, min_px=60, shiny=False,
                  patch_only=False, _camera_pass=False):
    """Paint objects with the reference photo itself, projected from the
    camera it was taken from (REF_CAMS[ref]). A face takes the photo's own
    pixels only where the photo shows it WELL: facing the camera (within
    max_angle, at most 60), wholly visible (nothing in front of any corner)
    and inside the frame. Seen from elsewhere those pixels would stretch
    (a table top or a stair tread the photo saw edge-on smears when seen
    from above) or carry what stood in front (a table leg on the floor).
    Every other face of the object gets the object's OWN texture: a piece of
    it the photo shows well, cut out straight and repeated at its real size
    (the floor's tiles, the wall's plaster, the table's planks), so the set
    holds up from every side. Only an object the photo never shows well
    keeps 'fallback' (a pbr() material, e.g. with photo_color). Call it at
    the END of the script, once every object exists, on every surface the
    photo shows: walls, arch, floor, ceiling and beams, stairs, doors,
    furniture. Get that reference's camera right first.
    Only BIG flat surfaces take the photo's pixels: a flat region of the
    object narrower than min_px photo pixels (a stair's tread or riser, a
    beam's side, a table leg, a baluster) holds a sliver of the photo with
    its neighbours' edges and shadows in it, which falls apart up close. Such
    a region gets the object's own repeated texture instead (its material,
    not its picture), like the faces the photo does not see.
    shiny=True for a surface with a highlight in the photo (a polished table
    top, a wet road, glazed tiles): the photo's pixels carry that highlight
    painted in, and it would stay put as the camera moves (a stain, not a
    shine). Then every face takes the repeated patch, and the shine comes
    from the material (lower roughness) as a real highlight that moves.
    Cut the patch where the photo shows no highlight."""
    from bpy_extras.object_utils import world_to_camera_view
    import numpy as np
    if not REF_CAMS:
        return
    max_angle = min(float(max_angle), 88.0 if _camera_pass else 60.0)
    rc = REF_CAMS[ref]
    cam = rc["obj"]
    if ref not in _PROJ_MATS:
        src = rc["image"]
        w_, h_ = src.size
        img = src
        if max(w_, h_) > max_px:
            img = src.copy()
            k = max_px / max(w_, h_)
            img.scale(max(8, int(w_ * k)), max(8, int(h_ * k)))
        img.pack()
        m = bpy.data.materials.new(f"photo_proj_{ref}")
        m.use_nodes = True
        nt = m.node_tree
        bsdf = nt.nodes.get("Principled BSDF")
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = img
        tex.extension = "EXTEND"
        uvn = nt.nodes.new("ShaderNodeUVMap")
        uvn.uv_map = "proj"
        nt.links.new(uvn.outputs["UV"], tex.inputs["Vector"])
        nt.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
        bsdf.inputs["Roughness"].default_value = 0.85
        px = np.array(src.pixels[:], dtype=np.float32).reshape(-1, 4)[:, :3].mean(axis=0)
        m.diffuse_color = (float(px[0]), float(px[1]), float(px[2]), 1.0)
        _PROJ_MATS[ref] = m
    pm = _PROJ_MATS[ref]
    photo = _photo_px(rc["path"])
    # world_to_camera_view frames by the render size: use the photo's own.
    r_ = scn.render
    old_res = (r_.resolution_x, r_.resolution_y, r_.pixel_aspect_x, r_.pixel_aspect_y)
    r_.resolution_x, r_.resolution_y = int(rc["w"]), int(rc["h"])
    r_.pixel_aspect_x = r_.pixel_aspect_y = 1.0
    bpy.context.view_layer.update()
    dg = bpy.context.evaluated_depsgraph_get()
    cpos = cam.matrix_world.translation
    cos_max = math.cos(math.radians(max_angle))

    def in_frame(q, m_=0.002):
        return q.z > 0 and -m_ <= q.x <= 1 + m_ and -m_ <= q.y <= 1 + m_

    def sees(ob, p, tol=0.03):
        """The photo camera sees point p of ob (nothing in front)."""
        d = p - cpos
        dist = d.length
        if dist < 1e-4:
            return False
        hit, loc, _n, _i, hob, _m = scn.ray_cast(dg, cpos, d.normalized(), distance=dist + 0.05)
        if not hit:
            return True
        if hob is not None and hob.original == ob:
            return (loc - cpos).length >= dist - tol
        return (loc - cpos).length >= dist - tol

    def patch_material(ob, polys, mw, nmat):
        """A straight piece of ob's own surface out of the photo, as a
        repeating material, and its size in metres; None if the photo shows
        no piece of it well."""
        cands = []
        for poly in polys:
            c = mw @ poly.center
            n = (nmat @ poly.normal).normalized()
            to_cam = (cpos - c)
            facing = n.dot(to_cam.normalized())
            if facing < 0.12:
                continue
            q = world_to_camera_view(scn, cam, c)
            if not in_frame(q, -0.02):
                continue
            cands.append((facing / max(to_cam.length, 0.2), c, n))
        # Where the photo really sees the object: rays through a grid of the
        # photo (a huge ground or a roof has few faces, their centres often
        # hidden under a house or off the frame).
        try:
            fr = [cam.matrix_world @ v_ for v_ in cam.data.view_frame(scene=scn)]
            # view_frame: top-right, bottom-right, bottom-left, top-left
            tr, br, bl, tl = fr
            for gy in range(18):
                for gx in range(28):
                    u, v = (gx + 0.5) / 28, (gy + 0.5) / 18
                    top = tl.lerp(tr, u)
                    bot = bl.lerp(br, u)
                    pt = top.lerp(bot, v)
                    dv = (pt - cpos).normalized()
                    hit, loc, hn, _i, hob, _m = scn.ray_cast(dg, cpos, dv, distance=5000)
                    if not hit or hob is None or hob.original != ob:
                        continue
                    hn = hn.normalized()
                    to_cam = cpos - loc
                    facing = hn.dot(to_cam.normalized())
                    if facing < 0.12:
                        continue
                    cands.append((facing / max(to_cam.length, 0.2), loc - hn * 0.002, hn))
        except Exception as e:
            print("[model3d] patch probe grid:", e, file=sys.stderr)
        cands.sort(key=lambda t: -t[0])
        for L in (0.9, 0.6, 0.4, 0.25):
            for _score, c, n in cands[:60]:
                a1, a2 = _box_axes(n)
                t1 = (a1 - n * a1.dot(n))
                if t1.length < 1e-3:
                    continue
                t1.normalize()
                t2 = n.cross(t1).normalized()
                c_ = c + n * 0.002
                quad = [c_ - t1 * L / 2 + t2 * L / 2, c_ + t1 * L / 2 + t2 * L / 2,
                        c_ + t1 * L / 2 - t2 * L / 2, c_ - t1 * L / 2 - t2 * L / 2]
                probe = quad + [c_ + t1 * L / 2, c_ - t1 * L / 2, c_ + t2 * L / 2, c_ - t2 * L / 2]
                ok_ = True
                for pt in probe:
                    # on the surface: a short ray back along the normal meets ob
                    hit, loc, hn, _i, hob, _m = scn.ray_cast(dg, pt + n * 0.05, -n, distance=0.12)
                    # on THE SAME flat surface: a patch over a step's edge
                    # would repeat that edge all over the object
                    if (not hit or hob is None or hob.original != ob
                            or abs((loc - c_).dot(n)) > 0.006 or hn.dot(n) < 0.995):
                        ok_ = False
                        break
                    q = world_to_camera_view(scn, cam, pt)
                    if not in_frame(q, -0.005) or not sees(ob, pt, 0.05):
                        ok_ = False
                        break
                if not ok_:
                    continue
                corners = []
                for pt in quad:
                    q = world_to_camera_view(scn, cam, pt)
                    corners.append((q.x, 1.0 - q.y))
                size = 384
                out = _unwarp(photo, corners, size, size)
                img = bpy.data.images.new(f"{ob.name}_patch", size, size, alpha=False)
                img.pixels.foreach_set(out.ravel())
                img.pack()
                m = bpy.data.materials.new(f"{ob.name}_patch")
                m.use_nodes = True
                nt = m.node_tree
                b = nt.nodes.get("Principled BSDF")
                tex = nt.nodes.new("ShaderNodeTexImage")
                tex.image = img
                tex.extension = "MIRROR"
                uvn = nt.nodes.new("ShaderNodeUVMap")
                uvn.uv_map = "proj"
                nt.links.new(uvn.outputs["UV"], tex.inputs["Vector"])
                nt.links.new(tex.outputs["Color"], b.inputs["Base Color"])
                b.inputs["Roughness"].default_value = 0.85
                mean = out[..., :3].reshape(-1, 3).mean(axis=0)
                m.diffuse_color = (float(mean[0]), float(mean[1]), float(mean[2]), 1.0)
                return m, L
        return None

    for ob in (objs if isinstance(objs, (list, tuple)) else [objs]):
        if ob is None or ob.type != "MESH":
            continue
        if not patch_only:
            _subdivide_world(ob, piece)
        me = ob.data
        for uv in list(me.uv_layers):
            me.uv_layers.remove(uv)
        uvl = me.uv_layers.new(name="proj")
        mats = [mm for mm in me.materials if mm is not None]
        fb = fallback or (mats[0] if mats else pbr(f"{ob.name}_fb", "#808080"))
        mw = ob.matrix_world
        nmat = mw.to_3x3().inverted().transposed()
        patch = patch_material(ob, me.polygons, mw, nmat)
        # Surfaces (connected faces with no sharp edge between them) too
        # narrow in the photo never take its pixels.
        PW, PH = float(rc["w"]), float(rc["h"])
        nrm = [(nmat @ p_.normal).normalized() for p_ in me.polygons]
        by_edge = {}
        for p_ in me.polygons:
            for ek in p_.edge_keys:
                by_edge.setdefault(ek, []).append(p_.index)
        # One SURFACE = faces joined across a gentle bend (a barrel's staves,
        # a turned leg; never across a step's 90 deg edge) OR lying on the
        # same plane (a facade cut into strips by its doors and windows is
        # still one big wall, not a row of narrow slivers).
        par = list(range(len(me.polygons)))

        def find(i):
            while par[i] != i:
                par[i] = par[par[i]]
                i = par[i]
            return i

        for p_ in me.polygons:
            for ek in p_.edge_keys:
                for j in by_edge.get(ek, ()):
                    if j != p_.index and nrm[j].dot(nrm[p_.index]) > 0.9:
                        par[find(j)] = find(p_.index)
        planes = {}
        for p_ in me.polygons:
            n_ = nrm[p_.index]
            key = (round(n_.x, 2), round(n_.y, 2), round(n_.z, 2), round(n_.dot(mw @ p_.center) / 0.02))
            if key in planes:
                par[find(p_.index)] = find(planes[key])
            else:
                planes[key] = p_.index
        groups = {}
        for p_ in me.polygons:
            groups.setdefault(find(p_.index), []).append(p_.index)
        narrow = set()
        for members in groups.values():
            pts2, area2 = [], 0.0
            for k in members:
                qq = [world_to_camera_view(scn, cam, mw @ me.vertices[v].co) for v in me.polygons[k].vertices]
                if any(q_.z <= 0 for q_ in qq):
                    continue
                xy = [(q_.x * PW, q_.y * PH) for q_ in qq]
                pts2 += xy
                area2 += abs(sum(xy[i][0] * xy[i - 1][1] - xy[i - 1][0] * xy[i][1] for i in range(len(xy)))) / 2
            if len(pts2) < 3:
                continue
            # Width = area / length, the length being the longest span in the photo.
            span2 = 0.0
            hull = pts2 if len(pts2) < 400 else pts2[::max(1, len(pts2) // 400)]
            for i_ in range(len(hull)):
                for j_ in range(i_ + 1, len(hull)):
                    d_ = (hull[i_][0] - hull[j_][0]) ** 2 + (hull[i_][1] - hull[j_][1]) ** 2
                    if d_ > span2:
                        span2 = d_
            if span2 <= 0 or area2 / math.sqrt(span2) < float(min_px):
                narrow.update(members)
        me.materials.clear()
        me.materials.append(pm)
        me.materials.append(patch[0] if patch else fb)
        L = patch[1] if patch else 1.0
        for poly in me.polygons:
            c = mw @ poly.center
            n = (nmat @ poly.normal).normalized()
            uvs = None
            if not shiny and not patch_only and poly.index not in narrow and n.dot((cpos - c).normalized()) > cos_max:
                pts = [c] + [mw @ me.vertices[me.loops[li].vertex_index].co for li in poly.loop_indices]
                qs = [world_to_camera_view(scn, cam, p_) for p_ in pts]
                if all(in_frame(q_) for q_ in qs) and all(sees(ob, p_) for p_ in pts):
                    uvs = [(q_.x, q_.y) for q_ in qs[1:]]
            if uvs:
                for li, uv in zip(poly.loop_indices, uvs):
                    uvl.data[li].uv = uv
                poly.material_index = 0
            else:
                # the object's own texture, at its real size
                a1, a2 = _box_axes(n)
                for li in poly.loop_indices:
                    w = mw @ me.vertices[me.loops[li].vertex_index].co
                    uvl.data[li].uv = (w.dot(a1) / L, w.dot(a2) / L)
                poly.material_index = 1
        # Camera pass: an object with no clean piece of itself to repeat takes
        # the mean colour the photo gives it (never the script's guess, grey).
        if _camera_pass and not patch:
            PH_, PW_ = photo.shape[0], photo.shape[1]
            acc, n_ = [0.0, 0.0, 0.0], 0
            for poly in me.polygons:
                if poly.material_index != 0:
                    continue
                for li in poly.loop_indices:
                    u_, v_ = uvl.data[li].uv
                    xi = int(max(0, min(PW_ - 1, u_ * (PW_ - 1))))
                    yi = int(max(0, min(PH_ - 1, (1.0 - v_) * (PH_ - 1))))
                    c_ = photo[yi, xi]
                    acc[0] += float(c_[0]); acc[1] += float(c_[1]); acc[2] += float(c_[2]); n_ += 1
            if n_:
                col = "#%02x%02x%02x" % tuple(int(max(0, min(1, v / n_)) * 255 + 0.5) for v in acc)
                me.materials[1] = pbr(f"{ob.name}_photo_mean", col, rough=0.9)
    r_.resolution_x, r_.resolution_y, r_.pixel_aspect_x, r_.pixel_aspect_y = old_res
    return pm


def assign(obj, mat):
    """Give a mesh object exactly one material."""
    obj.data.materials.clear()
    obj.data.materials.append(mat)
    return obj


def photo_sky(ref=0, clear=0.35, radius=None):
    """A SKY like the photo's round the whole set (user, 08/12/2026: "a
    similar sky, not the image": the mirrored photo showed its trees and
    buildings upside down). Measures two colours on the photo, the top of
    the sky and the sky just above the horizon (above clear, the photo's
    lowest line that is clean sky across the whole width, 0..1, y DOWN), and
    paints a smooth generated gradient between them on a big dome lit by
    itself. No photo pixels. Only for a photo that shows sky (an exterior);
    never inside a room. Call it once."""
    import numpy as np
    if not REF_CAMS:
        return None
    rc = REF_CAMS[ref]
    cam = rc["obj"]
    src = rc["image"]
    w_, h_ = int(src.size[0]), int(src.size[1])
    px = np.array(src.pixels[:], dtype=np.float32).reshape(h_, w_, 4)[:, :, :3]

    def band(y0, y1, x0=0.3, x1=0.7):
        # y DOWN fractions -> Blender rows (bottom-up); the middle of the
        # width, where the sky is (the sides are mostly facades and trees).
        r0 = int((1.0 - max(y0, y1)) * h_)
        r1 = max(r0 + 1, int((1.0 - min(y0, y1)) * h_))
        c0, c1 = int(x0 * w_), max(int(x0 * w_) + 1, int(x1 * w_))
        return np.median(px[max(0, r0):min(h_, r1), c0:c1].reshape(-1, 3), axis=0)

    c_ = max(0.06, min(0.95, float(clear)))
    zenith = band(0.0, min(0.06, c_ * 0.5))
    # The horizon: the same sky, lighter and hazier (as real skies are).
    lum = float(zenith @ np.array([0.2126, 0.7152, 0.0722], dtype=np.float32))
    haze = np.array([lum, lum, lum * 1.03], dtype=np.float32) * 1.6 + 0.04
    horizon = np.clip(zenith * 0.6 + haze * 0.4, 0.0, 1.0)
    print("[model3d] sky colours zenith", [round(float(x), 3) for x in zenith], "horizon", [round(float(x), 3) for x in horizon])
    R = float(radius or 300.0)
    # The gradient, generated: horizon colour at the horizon (and below),
    # easing into the zenith colour overhead.
    gh = 256
    grad = bpy.data.images.new("sky_gradient", width=2, height=gh, alpha=False)
    buf = np.zeros((gh, 2, 4), dtype=np.float32)
    for i in range(gh):
        t = (i / (gh - 1)) ** 0.6
        buf[i, :, :3] = horizon * (1 - t) + zenith * t
        buf[i, :, 3] = 1.0
    grad.pixels[:] = buf.reshape(-1).tolist()
    grad.pack()
    img = grad
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=64, v_segments=32, radius=R)
    bmesh.ops.reverse_faces(bm, faces=bm.faces[:])  # seen from inside
    uvl = bm.loops.layers.uv.new("UVMap")
    for f in bm.faces:
        for l in f.loops:
            d = l.vert.co.normalized()
            e = math.asin(max(-1.0, min(1.0, d.z)))
            l[uvl].uv = (0.5, max(0.0, min(1.0, e / (math.pi / 2))))
    me = bpy.data.meshes.new("sky_dome")
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new("sky_dome", me)
    scn.collection.objects.link(ob)
    ob.location = cam.matrix_world.translation.copy()
    ob["sky"] = True
    m = bpy.data.materials.new("sky_dome")
    m.use_nodes = True
    nt = m.node_tree
    b = nt.nodes.get("Principled BSDF")
    tex = nt.nodes.new("ShaderNodeTexImage")
    tex.image = img
    tex.extension = "EXTEND"
    b.inputs["Base Color"].default_value = (0, 0, 0, 1)
    b.inputs["Roughness"].default_value = 1.0
    for k in ("Specular IOR Level", "Specular"):
        if k in b.inputs:
            b.inputs[k].default_value = 0.0
    em = b.inputs.get("Emission Color") or b.inputs.get("Emission")
    nt.links.new(tex.outputs["Color"], em)
    if "Emission Strength" in b.inputs:
        b.inputs["Emission Strength"].default_value = 1.0
    px = (zenith + horizon) / 2
    m.diffuse_color = (float(px[0]), float(px[1]), float(px[2]), 1.0)
    me.materials.append(m)
    try:
        ob.visible_shadow = False
    except Exception:
        pass
    return ob


${MODEL_TEXTURES_PY}

${MODEL_KIT_PY}

# Reference photos with the camera each one was taken from (estimated by
# the agent). The review renders the model from these cameras.
REFS = []
if args.refs and os.path.exists(args.refs):
    with open(args.refs, "r", encoding="utf-8") as f:
        REFS = json.load(f) or []

REF_CAMS = []
for i, r in enumerate(REFS):
    try:
        img = bpy.data.images.load(r["image"], check_existing=True)
        w, h = img.size
    except Exception as e:
        print(f"[model3d] reference {i} unreadable: {e}", file=sys.stderr)
        continue
    c = r.get("camera") or {}
    cd = bpy.data.cameras.new(f"ref_cam_{i}")
    cd.lens = float(c.get("lens") or 35)
    cd.sensor_fit = "HORIZONTAL" if w >= h else "VERTICAL"
    cd.sensor_width = cd.sensor_height = float(c.get("sensor") or 36)
    cd.clip_end = 2000
    ob = bpy.data.objects.new(f"ref_cam_{i}", cd)
    scn.collection.objects.link(ob)
    pos = Vector(c.get("position") or (0, 8, 1.6))
    tgt = Vector(c.get("target") or (0, 0, 0.8))
    ob.location = pos
    ob.rotation_euler = (tgt - pos).to_track_quat("-Z", "Y").to_euler()
    if c.get("roll"):
        ob.rotation_euler.rotate_axis("Z", math.radians(float(c["roll"])))
    REF_CAMS.append({"obj": ob, "image": img, "path": r["image"], "w": w, "h": h})

_wrapper_objs = set(bpy.data.objects)

# ─────────────────────────────────────────────── the agent's script ──

with open(args.script, "r", encoding="utf-8") as f:
    _src = f.read()
_ns = {
    "__name__": "__braxil_model__", "bpy": bpy, "math": math, "Vector": Vector, "Matrix": Matrix,
    "pbr": pbr, "assign": assign, "hex_rgba": hex_rgba, "KIND": KIND, "REF_CAMS": REF_CAMS,
    "photo_material": photo_material, "photo_color": photo_color, "photo_project": photo_project,
    "photo_sky": photo_sky,
}
_ns.update(KIT)
import bmesh  # noqa: E402
_ns["bmesh"] = bmesh
exec(compile(_src, args.script, "exec"), _ns)
_mark("script")
bpy.context.view_layer.update()

# Flat prints hung on a wall (posters, framed pictures, signs) are RECTANGLES.
# A script that places their four corners where the photo shows them gets a
# trapezoid: the photo's perspective copied into the 3D (08/12/2026, the
# posters of a bedroom). Every single-quad near-vertical mesh is squared to
# the rectangle that best fits it, in its own plane, before anything else.
def _square_prints():
    n_ = 0
    for o in list(bpy.data.objects):
        if o.type != "MESH" or len(o.data.vertices) != 4 or len(o.data.polygons) != 1:
            continue
        mw = o.matrix_world
        P = [mw @ v.co for v in o.data.vertices]
        nrm = (P[1] - P[0]).cross(P[2] - P[0])
        if nrm.length < 1e-9 or abs(nrm.normalized().z) > 0.35:  # rugs, papers on the floor, roofs: not prints
            continue
        nrm.normalize()
        ax = Vector((0, 0, 1)).cross(nrm)
        if ax.length < 1e-6:
            continue
        ax.normalize()
        up = nrm.cross(ax).normalized()
        c = sum(P, Vector()) / 4.0
        us = [(p - c).dot(ax) for p in P]
        vs = [(p - c).dot(up) for p in P]
        # Half-size from the corners' mean spread (robust to one skewed corner).
        hw = sum(abs(u) for u in us) / 4.0
        hh = sum(abs(v) for v in vs) / 4.0
        if hw < 0.02 or hh < 0.02:
            continue
        inv = mw.inverted()
        for v_, u, w in zip(o.data.vertices, us, vs):
            su = 1.0 if u >= 0 else -1.0
            sv = 1.0 if w >= 0 else -1.0
            v_.co = inv @ (c + ax * (su * hw) + up * (sv * hh))
        o.data.update()
        n_ += 1
    if n_:
        print(f"[model3d] squared {n_} wall print(s) to rectangles")


try:
    _square_prints()
except Exception as e:
    print("[model3d] squaring prints skipped:", e, file=sys.stderr)
bpy.context.view_layer.update()

# An open-air set always gets the photo's sky, even when the script forgot
# photo_sky: straight up from the first photo's camera nothing is in the way.
if KIND == "set" and REF_CAMS and not any(o.get("sky") for o in bpy.data.objects):
    _dg = bpy.context.evaluated_depsgraph_get()
    _P = REF_CAMS[0]["obj"].matrix_world.translation.copy()
    _open = all(not scn.ray_cast(_dg, _P, Vector(d).normalized(), distance=500)[0]
                for d in ((0, 0, 1), (0.3, 0, 1), (-0.3, 0, 1), (0, 0.3, 1), (0, -0.3, 1)))
    if _open:
        try:
            photo_sky(ref=0)
            print("[model3d] open-air set: photo_sky added")
        except Exception as e:
            print("[model3d] photo_sky skipped:", e, file=sys.stderr)
        bpy.context.view_layer.update()
OPEN_AIR = any(o.get("sky") for o in bpy.data.objects)

# CAMERA PROJECTION (19/11/2026: a set built by hand never looked like its
# photo, and the stage re-lit the photo's own light into dark orange). At the
# end, EVERY surface of a set the photo camera sees takes the photo's own
# pixel, whatever its angle, pieces included: from the photo's point of view
# the set IS the photo, and near it it holds. What the camera does not see
# takes a clean piece of that object repeated at real size. Then the photo
# materials are UNLIT (they show the photo's light as it is; the stage's
# lights never darken or tint them). The video references never carry these
# textures (flat_surfaces), so only the user's 3D view is concerned.
def _is_emitter(o):
    for m in o.data.materials:
        if m is None or not m.use_nodes:
            continue
        b = m.node_tree.nodes.get("Principled BSDF")
        if b is None:
            continue
        es = b.inputs.get("Emission Strength")
        ec = b.inputs.get("Emission Color") or b.inputs.get("Emission")
        if es is not None and float(es.default_value) > 0.5 and ec is not None and not ec.is_linked and max(ec.default_value[:3]) > 0.05:
            return True
    return False


def _unlit(m):
    if m is None or not m.use_nodes:
        return
    texs = [n for n in m.node_tree.nodes if n.type == "TEX_IMAGE"]
    b = m.node_tree.nodes.get("Principled BSDF")
    if not texs or b is None:
        return
    em = b.inputs.get("Emission Color") or b.inputs.get("Emission")
    if em is None:
        return
    m.node_tree.links.new(texs[0].outputs["Color"], em)
    if "Emission Strength" in b.inputs:
        b.inputs["Emission Strength"].default_value = 1.0
    b.inputs["Base Color"].default_value = (0, 0, 0, 1)
    b.inputs["Roughness"].default_value = 1.0
    for k in ("Specular IOR Level", "Specular"):
        if k in b.inputs:
            b.inputs[k].default_value = 0.0


# PART FIT (24/11/2026: "proporciones más parecidas, y que tarde mucho
# menos"): each inventory item names its model parts ("parts": object name
# prefixes). Those parts are projected through the photo camera and their
# rectangle compared with the item's box on the photo, the box's sides first
# snapped to the photo's strongest edge nearby. Returns the exact correction:
# sx / sy = model size / photo size (1.08 = 8 % too big), dx / dy = how far
# the model's centre sits from the photo's (fraction of the photo, + = right
# / down). Exact on the model side: no image matching.
from bpy_extras.object_utils import world_to_camera_view as _w2c  # noqa: E402
import numpy as np  # noqa: E402

_PHOTO_EDGES = {}


def _box_blur2(a, r):
    if r < 1:
        return a
    H_, W_ = a.shape
    c = np.pad(a, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
    ys0 = np.clip(np.arange(H_) - r, 0, H_); ys1 = np.clip(np.arange(H_) + r + 1, 0, H_)
    xs0 = np.clip(np.arange(W_) - r, 0, W_); xs1 = np.clip(np.arange(W_) + r + 1, 0, W_)
    s_ = c[ys1][:, xs1] - c[ys0][:, xs1] - c[ys1][:, xs0] + c[ys0][:, xs0]
    return s_ / ((ys1 - ys0)[:, None] * (xs1 - xs0)[None, :])


def _photo_rgb(ri, width=960):
    """Photo ri as an H x W x 3 array, rows TOP-DOWN, about [width] wide."""
    key = ("rgb", ri, width)
    if key not in _PHOTO_EDGES:
        rc = REF_CAMS[ri]
        img = bpy.data.images.load(rc["path"], check_existing=False)
        w0, h0 = img.size
        w = int(width); h = max(2, int(round(width * h0 / max(w0, 1))))
        img.scale(w, h)
        a = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(a)
        bpy.data.images.remove(img)
        _PHOTO_EDGES[key] = a.reshape(h, w, 4)[::-1, :, :3].copy()
    return _PHOTO_EDGES[key]


def _photo_edge_map(ri):
    if ri not in _PHOTO_EDGES:
        g = _box_blur2(_photo_rgb(ri).mean(axis=2), 1)
        gx = np.zeros_like(g); gy = np.zeros_like(g)
        gx[:, 1:-1] = np.abs(g[:, 2:] - g[:, :-2])
        gy[1:-1] = np.abs(g[2:] - g[:-2])
        _PHOTO_EDGES[ri] = (gx, gy)
    return _PHOTO_EDGES[ri]


def _snap_box(ri, bx):
    """The item's box with each side moved (within 6 % of its size) to the
    photo's strongest edge line there: a loosely drawn box hugs the part."""
    gx, gy = _photo_edge_map(ri)
    H_, W_ = gx.shape
    x0, y0, x1, y1 = bx[0] * W_, bx[1] * H_, bx[2] * W_, bx[3] * H_
    w, h = max(2.0, x1 - x0), max(2.0, y1 - y0)
    ya, yb = int(max(0, y0)), int(min(H_, y1))
    xa, xb = int(max(0, x0)), int(min(W_, x1))

    def snap_x(x):
        r = max(2, int(w * 0.06))
        lo, hi = int(max(1, x - r)), int(min(W_ - 2, x + r))
        if hi <= lo or yb <= ya:
            return x
        col = gx[ya:yb, lo:hi + 1].sum(axis=0)
        return float(lo + int(np.argmax(col))) if col.max() > col.mean() * 1.6 else x

    def snap_y(y):
        r = max(2, int(h * 0.06))
        lo, hi = int(max(1, y - r)), int(min(H_ - 2, y + r))
        if hi <= lo or xb <= xa:
            return y
        row = gy[lo:hi + 1, xa:xb].sum(axis=1)
        return float(lo + int(np.argmax(row))) if row.max() > row.mean() * 1.6 else y

    nx0 = x0 if x0 <= 1 else snap_x(x0)
    nx1 = x1 if x1 >= W_ - 1 else snap_x(x1)
    ny0 = y0 if y0 <= 1 else snap_y(y0)
    ny1 = y1 if y1 >= H_ - 1 else snap_y(y1)
    if nx1 - nx0 < w * 0.7 or ny1 - ny0 < h * 0.7:
        return list(bx)
    return [nx0 / W_, ny0 / H_, nx1 / W_, ny1 / H_]


def _parts_box(ri, prefixes):
    """The rectangle (0..1, y down) the named parts cover through photo ri's
    camera, clamped to the frame; None when none is in view."""
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    scn.render.resolution_percentage = 100
    pre = [str(p_).lower() for p_ in prefixes if str(p_).strip()]
    dg = bpy.context.evaluated_depsgraph_get()
    xs, ys = [], []
    for o in bpy.data.objects:
        if o.type != "MESH" or o in _wrapper_objs or o.get("sky"):
            continue
        nm = o.name.lower()
        if not any(nm.startswith(p_) for p_ in pre):
            continue
        ev = o.evaluated_get(dg)
        try:
            me = ev.to_mesh()
        except Exception:
            continue
        mw = ev.matrix_world
        vs = me.vertices
        step = max(1, len(vs) // 4000)
        for k in range(0, len(vs), step):
            co = _w2c(scn, rc["obj"], mw @ vs[k].co)
            if co.z <= 0:
                continue
            xs.append(min(1.0, max(0.0, co.x)))
            ys.append(min(1.0, max(0.0, 1.0 - co.y)))
        ev.to_mesh_clear()
    if len(xs) < 2:
        return None
    return [min(xs), min(ys), max(xs), max(ys)]


PHOTO_AI = {}
try:
    if args.ai and os.path.exists(args.ai):
        with open(args.ai, "r", encoding="utf-8") as _f:
            PHOTO_AI = json.load(_f) or {}
except Exception:
    PHOTO_AI = {}
_MASK_BOX = {}
_MASK_ARR = {}


def _load_gray(path_, w, h):
    img = bpy.data.images.load(path_, check_existing=False)
    img.scale(int(w), int(h))
    a = np.empty(int(w) * int(h) * 4, dtype=np.float32)
    img.pixels.foreach_get(a)
    bpy.data.images.remove(img)
    return a.reshape(int(h), int(w), 4)[::-1, :, :3].mean(axis=2)


def _mask_box(ri, bx, item):
    """The part's EXACT box from its SAM 3 mask (the candidate that overlaps
    the drawn box best), or None."""
    key = (ri, item, tuple(bx))
    if key in _MASK_BOX:
        return _MASK_BOX[key]
    out = None
    paths_ = (PHOTO_AI.get("masks") or {}).get(item) or [] if ri == 0 else []
    if paths_:
        H_, W_ = _photo_rgb(ri).shape[:2]
        best = 0.3
        for mp in paths_:
            try:
                m = _load_gray(mp, W_, H_) > 0.5
            except Exception:
                continue
            ys, xs = np.nonzero(m)
            if len(xs) < 20:
                continue
            mb = [xs.min() / W_, ys.min() / H_, (xs.max() + 1) / W_, (ys.max() + 1) / H_]
            ix = max(0.0, min(mb[2], bx[2]) - max(mb[0], bx[0])) * max(0.0, min(mb[3], bx[3]) - max(mb[1], bx[1]))
            u = (mb[2] - mb[0]) * (mb[3] - mb[1]) + (bx[2] - bx[0]) * (bx[3] - bx[1]) - ix
            iou = ix / u if u > 0 else 0
            if iou > best:
                best, out = iou, [float(v) for v in mb]
                _MASK_ARR[key] = m
    _MASK_BOX[key] = out
    return out


def _part_fit(ri, bx, prefixes, item=None):
    if not prefixes or ri >= len(REF_CAMS):
        return None
    mb = _parts_box(ri, prefixes)
    if mb is None:
        return {"error": "no part of the model with those names is in view"}
    pb = (_mask_box(ri, bx, item) if item else None) or _snap_box(ri, bx)

    def axis(lo_i, hi_i):
        # A part the frame cuts on the SAME side in the photo and the model:
        # that side says nothing, the free side alone gives the place (its
        # visible size is not its size).
        cut_lo = mb[lo_i] <= 0.003 and pb[lo_i] <= 0.01
        cut_hi = mb[hi_i] >= 0.997 and pb[hi_i] >= 0.99
        if cut_lo and cut_hi:
            return 1.0, 0.0
        if cut_lo:
            return 1.0, mb[hi_i] - pb[hi_i]
        if cut_hi:
            return 1.0, mb[lo_i] - pb[lo_i]
        size_p = max(1e-4, pb[hi_i] - pb[lo_i])
        return (mb[hi_i] - mb[lo_i]) / size_p, (mb[lo_i] + mb[hi_i]) / 2 - (pb[lo_i] + pb[hi_i]) / 2
    sx_, dx_ = axis(0, 2)
    sy_, dy_ = axis(1, 3)
    # A flat horizontal part (a floor, a ceiling, beams across it) is seen too
    # foreshortened for its rectangle to say its size: reported, never judged.
    flat = False
    try:
        ms_ = _fit_meshes(_fit_roots(prefixes))
        if ms_:
            lo_, hi_ = _fit_bbox(ms_)
            e_ = hi_ - lo_
            flat = e_.z < 0.15 * max(e_.x, e_.y, 1e-3)
    except Exception:
        pass
    # VISIBLE? A part behind a wall still "fits" by its rectangle: rays from
    # the photo camera through its box must mostly reach IT.
    hidden_by = None
    try:
        ms_v = _fit_meshes(_fit_roots(prefixes))
        own = set(o.name for o in ms_v)
        dg_v = bpy.context.evaluated_depsgraph_get()
        hits, mine, others = 0, 0, {}
        for gy in range(5):
            for gx in range(5):
                u = mb[0] + (mb[2] - mb[0]) * (gx + 0.5) / 5
                v = mb[1] + (mb[3] - mb[1]) * (gy + 0.5) / 5
                P_, d_ = _ray(ri, u, v)
                h_, _l, _n, _i, ob_, _m = scn.ray_cast(dg_v, P_, d_, distance=1000)
                if not h_ or ob_ is None:
                    continue
                hits += 1
                nm_ = (ob_.original if hasattr(ob_, "original") else ob_).name
                if nm_ in own:
                    mine += 1
                else:
                    others[nm_] = others.get(nm_, 0) + 1
        if hits >= 8 and mine < 0.25 * hits and others:
            hidden_by = max(others, key=others.get)
    except Exception:
        pass
    # OUTLINE: the part's silhouette through the photo camera against its
    # exact outline in the photo (the SAM 3 mask): a stair climbing the wrong
    # way, a squashed window, a slab instead of a double door all fill the
    # right RECTANGLE but not the right shape.
    outline = None
    shape_grid = None
    shape_words = ""
    try:
        mk = _MASK_ARR.get((ri, item, tuple(bx))) if item else None
        if mk is not None and not hidden_by:
            Hm, Wm = mk.shape
            ux0, uy0 = min(mb[0], pb[0]), min(mb[1], pb[1])
            ux1, uy1 = max(mb[2], pb[2]), max(mb[3], pb[3])
            ms_o = _fit_meshes(_fit_roots(prefixes))
            own_o = set(o.name for o in ms_o)
            dg_o = bpy.context.evaluated_depsgraph_get()
            both = either = 0
            N_ = 28
            grid_ = [[0] * N_ for _ in range(N_)]   # 0 none, 1 both, 2 photo only (MISSING), 3 model only (EXTRA)
            for gy in range(N_):
                for gx in range(N_):
                    u = ux0 + (ux1 - ux0) * (gx + 0.5) / N_
                    v = uy0 + (uy1 - uy0) * (gy + 0.5) / N_
                    in_photo = bool(mk[min(Hm - 1, int(v * Hm)), min(Wm - 1, int(u * Wm))])
                    P_, d_ = _ray(ri, u, v)
                    h_, _l, _n, _i, ob_, _m = scn.ray_cast(dg_o, P_, d_, distance=1000)
                    in_model = bool(h_ and ob_ is not None and (ob_.original if hasattr(ob_, "original") else ob_).name in own_o)
                    if in_photo and in_model:
                        both += 1
                    if in_photo or in_model:
                        either += 1
                    grid_[gy][gx] = 1 if (in_photo and in_model) else 2 if in_photo else 3 if in_model else 0
            if either >= 20:
                outline = round(both / either, 3)
                shape_grid = {"grid": grid_, "box": [ux0, uy0, ux1, uy1]}
                # WHERE the shape differs, in words: 3 x 3 zones of the part.
                zn = (("top", "middle", "bottom"), ("left", "centre", "right"))
                miss, extra = [], []
                tot_ = max(1, either)
                for zy in range(3):
                    for zx in range(3):
                        m_ = e_ = 0
                        for gy in range(zy * N_ // 3, (zy + 1) * N_ // 3):
                            for gx in range(zx * N_ // 3, (zx + 1) * N_ // 3):
                                m_ += grid_[gy][gx] == 2
                                e_ += grid_[gy][gx] == 3
                        name_ = zn[0][zy] + "-" + zn[1][zx]
                        if m_ / tot_ > 0.03:
                            miss.append((m_, name_))
                        if e_ / tot_ > 0.03:
                            extra.append((e_, name_))
                miss.sort(reverse=True); extra.sort(reverse=True)
                shape_words = "; ".join(x for x in (
                    ("the PHOTO has it, the model not (missing / too thin) at: " + ", ".join(n for _, n in miss[:4])) if miss else "",
                    ("the MODEL has it, the photo not (extra / too fat) at: " + ", ".join(n for _, n in extra[:4])) if extra else "") if x)
    except Exception:
        pass
    return {
        "sx": round(sx_, 3), "sy": round(sy_, 3), "dx": round(dx_, 3), "dy": round(dy_, 3),
        **({"flat": True} if flat else {}),
        **({"hiddenBy": hidden_by} if hidden_by else {}),
        **({"outline": outline} if outline is not None else {}),
        **({"shapeDiff": shape_words} if shape_words else {}),
        **({"_shape": shape_grid} if shape_grid else {}),
        "photoBox": [round(v, 3) for v in pb], "modelBox": [round(v, 3) for v in mb],
    }



# ───────────────────────────────────────────── automatic fit / look ──
# The tool does the precise work itself (24/11/2026: "que modele muy rápido y
# aplique colores y luz como en la imagen"): AUTO-FIT moves / scales each
# inventory part so it covers its box on the photo (corrections persist
# between builds in model.json "autoFits"); AUTO-LOOK (materials pass) gives
# each visible surface the photo's own colour there and puts lights where the
# photo glows, their strength matched to the photo's brightness.

CHECK = []
if args.checklist and os.path.exists(args.checklist):
    with open(args.checklist, "r", encoding="utf-8") as f:
        CHECK = json.load(f) or []
FIXES_IN = {}
if args.fixes and os.path.exists(args.fixes):
    with open(args.fixes, "r", encoding="utf-8") as f:
        FIXES_IN = json.load(f) or {}
FIXES_OUT = {}
_FOCUS = None          # focus session: only these inventory items are fitted


def _focus_ok(it):
    return _FOCUS is None or str(it.get("item") or "") in _FOCUS


AUTO_FIT = []          # what this build changed, for the agent
ROOM_GEOM = {}         # room id -> its fitted floor corners + height
_FIT_PREBOXES = []     # where moved parts were before (anchors there stay valid)


def _fit_roots(prefixes):
    # A room's own pieces (its floor, a wall: "hall_floor") move only with
    # the room: never fitted, turned or placed on their own (a floor fitted
    # as a loose part ended up turned 98 deg, half outside its walls).
    rooms_ = [x.strip().lower() for x in (args.rooms or "").split(",") if x.strip()]
    pre = [str(p_).lower() for p_ in prefixes if str(p_).strip()]
    pre = [p_ for p_ in pre if not any(p_.startswith(r_ + "_") for r_ in rooms_)]
    objs = [o for o in bpy.data.objects if o not in _wrapper_objs and o.type in ("MESH", "EMPTY", "CURVE", "LIGHT")
            and any(o.name.lower().startswith(p_) for p_ in pre)]
    sset = set(objs)
    return [o for o in objs if not (o.parent and o.parent in sset)]


def _fit_meshes(roots):
    out = []
    for o in roots:
        for x in [o] + list(o.children_recursive):
            if x.type == "MESH" and x not in out:
                out.append(x)
    return out


def _fit_bbox(ms):
    dg = bpy.context.evaluated_depsgraph_get()
    lo = Vector((1e9, 1e9, 1e9)); hi = Vector((-1e9, -1e9, -1e9))
    for o in ms:
        ev = o.evaluated_get(dg)
        for c in ev.bound_box:
            w = ev.matrix_world @ Vector(c)
            lo = Vector((min(lo.x, w.x), min(lo.y, w.y), min(lo.z, w.z)))
            hi = Vector((max(hi.x, w.x), max(hi.y, w.y), max(hi.z, w.z)))
    return lo, hi


def _fit_apply(roots, sc, mv):
    lo, hi = _fit_bbox(_fit_meshes(roots))
    piv = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
    M = Matrix.Translation(Vector(mv)) @ Matrix.Translation(piv) @ Matrix.Diagonal((sc[0], sc[1], sc[2], 1.0)) @ Matrix.Translation(-piv)
    for o in roots:
        o.matrix_world = M @ o.matrix_world
    bpy.context.view_layer.update()


def _clamp(v, a, b):
    return max(a, min(b, v))


_DEPTH_CAL = []   # (relative depth value, metric distance) pairs from floor hits


def _ray(ri, u, v):
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    cam = rc["obj"]
    fr = cam.data.view_frame(scene=scn)
    xs_ = [q.x for q in fr]; ys_ = [q.y for q in fr]; zf = fr[0].z
    d = Vector((min(xs_) + u * (max(xs_) - min(xs_)), max(ys_) - v * (max(ys_) - min(ys_)), zf))
    return cam.matrix_world.translation.copy(), (cam.matrix_world.to_3x3() @ d).normalized()


def _depth_value(ri, box):
    """Median relative depth (brighter = nearer) in the box's central part."""
    dp = (PHOTO_AI.get("depth") or {}).get(str(ri)) or (PHOTO_AI.get("depth") or {}).get(ri)
    if not dp or not os.path.exists(dp):
        return None
    H_, W_ = _photo_rgb(ri, 480).shape[:2]
    key = ("depth", ri)
    if key not in _PHOTO_EDGES:
        _PHOTO_EDGES[key] = _load_gray(dp, W_, H_)
    g = _PHOTO_EDGES[key]
    x0, y0, x1, y1 = box
    cx0, cx1 = x0 + (x1 - x0) * 0.3, x1 - (x1 - x0) * 0.3
    cy0, cy1 = y0 + (y1 - y0) * 0.3, y1 - (y1 - y0) * 0.3
    a = g[int(cy0 * H_):max(int(cy1 * H_), int(cy0 * H_) + 1), int(cx0 * W_):max(int(cx1 * W_), int(cx0 * W_) + 1)]
    return float(np.median(a)) if a.size else None


def _metric_depth(v):
    """Relative depth -> distance, from the floor hits (inverse depth ~ a*v + b)."""
    pts = [(dv, D) for dv, D in _DEPTH_CAL if dv is not None and D > 0.1]
    if not pts or v is None:
        return None
    if len(pts) == 1:
        a = 1.0 / (pts[0][0] * pts[0][1]) if pts[0][0] > 1e-4 else None
        return 1.0 / (a * v) if a and v > 1e-4 else None
    X = np.array([[dv, 1.0] for dv, _ in pts]); Y = np.array([1.0 / D for _, D in pts])
    a, b = np.linalg.lstsq(X, Y, rcond=None)[0]
    inv = a * v + b
    return 1.0 / inv if inv > 1e-4 else None


def _auto_place(ri, box, ms, on_floor):
    """The move that puts the group where its photo box says (None if it cannot)."""
    lo, hi = _fit_bbox(ms)
    x0, y0, x1, y1 = box
    if on_floor:
        if y1 >= 0.985 and y0 < 0.95:
            # The frame cuts its foot (a chair in the foreground): the box's
            # bottom is the FRAME's edge, whose floor point is at the camera's
            # feet (a chair placed there filled the whole view). Place it by
            # its TOP instead: where the ray through its top edge is at its
            # own height above the floor.
            hz = (hi - lo).z
            P, d = _ray(ri, (x0 + x1) / 2, y0)
            if abs(d.z) > 1e-3:
                t = (hz - P.z) / d.z
                if 0.3 < t < 40:
                    top = P + d * t
                    # Its top edge in the photo is its FAR top edge (a table's
                    # back side): its centre is half its depth nearer.
                    fh = Vector((d.x, d.y, 0.0))
                    if fh.length > 1e-6:
                        fh.normalize()
                        ext = hi - lo
                        top = top - fh * (0.5 * (abs(fh.x) * ext.x + abs(fh.y) * ext.y))
                    piv = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
                    return Vector((top.x - piv.x, top.y - piv.y, 0.0))
            return None
        P, d = _ray(ri, (x0 + x1) / 2, y1)
        if d.z >= -1e-4:
            return None
        t = -P.z / d.z
        hit = P + d * t
        _DEPTH_CAL.append((_depth_value(ri, [x0, max(y0, y1 - 0.04), x1, y1]), t))
        piv = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, lo.z))
        return Vector((hit.x - piv.x, hit.y - piv.y, 0.0))
    D = _metric_depth(_depth_value(ri, box))
    P, d = _ray(ri, (x0 + x1) / 2, (y0 + y1) / 2)
    if D is None:
        # No depth: what it hangs on — the first surface of the set (a room
        # wall, the ceiling) the ray through its box meets, never its own
        # pieces; it stands just in front of it. Else left where it is.
        own = set(o.name for o in ms)
        dg = bpy.context.evaluated_depsgraph_get()
        o_ = P.copy()
        for _k in range(8):
            hit, loc, nrm, _fi, ob, _m = scn.ray_cast(dg, o_, d, distance=60)
            if not hit:
                return None
            if ob is not None and ob.original.name not in own and not ob.get("sky"):
                half = min((hi - lo).x, (hi - lo).y) / 2 + 0.02
                c = loc - d * half
                return c - (lo + hi) / 2
            o_ = loc + d * 0.002
        return None
    c = P + d * D
    return c - (lo + hi) / 2


def _proj_box(ri, ms, cap=400):
    """The meshes' projected box through photo camera ri, NOT clipped to the
    frame (0..1, y down; past the frame it goes below 0 / above 1). Points
    behind the camera are left out. None if nothing is in front."""
    from bpy_extras.object_utils import world_to_camera_view
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    cam = rc["obj"]
    dg = bpy.context.evaluated_depsgraph_get()
    us, vs = [], []
    for o in ms:
        ev = o.evaluated_get(dg)
        try:
            me = ev.to_mesh()
        except Exception:
            continue
        n = len(me.vertices)
        step = max(1, n // cap)
        M = ev.matrix_world
        for i in range(0, n, step):
            q = world_to_camera_view(scn, cam, M @ me.vertices[i].co)
            if q.z > 0.05:
                us.append(q.x)
                vs.append(1.0 - q.y)
        ev.to_mesh_clear()
    if not us:
        return None
    return [min(us), min(vs), max(us), max(vs)]


def _camera_from_verticals(ri=0):
    """THE CAMERA'S TILT FROM THE PHOTO ITSELF (25/11/2026): its vertical
    vanishing point. The photo's near-vertical edges (door frames, corners,
    balusters, legs) are the images of world verticals: the pitch and roll
    with which they converge as in the photo — or stay parallel: a level
    camera — are the camera's. Its heading, height and lens are kept (the
    height comes from the objects, _camera_refit). Returns what it set."""
    if ri >= len(REF_CAMS):
        return None
    rgb = _photo_rgb(ri, 640)
    g = rgb.mean(axis=2)
    H_, W_ = g.shape
    gx = np.zeros_like(g); gy = np.zeros_like(g)
    gx[1:-1, 1:-1] = (g[1:-1, 2:] - g[1:-1, :-2]) * 2 + (g[:-2, 2:] - g[:-2, :-2]) + (g[2:, 2:] - g[2:, :-2])
    gy[1:-1, 1:-1] = (g[2:, 1:-1] - g[:-2, 1:-1]) * 2 + (g[2:, :-2] - g[:-2, :-2]) + (g[2:, 2:] - g[:-2, 2:])
    mag = np.hypot(gx, gy)
    thr = np.percentile(mag, 88)
    # Near-vertical edges: the gradient mostly horizontal (within ~25 deg).
    sel = (mag > thr) & (np.abs(gx) > 2.1 * np.abs(gy))
    ys, xs = np.nonzero(sel)
    if len(xs) < 300:
        return {"skipped": "too few vertical edges in the photo"}
    if len(xs) > 6000:
        pick = np.random.default_rng(1).choice(len(xs), 6000, replace=False)
        ys, xs = ys[pick], xs[pick]
    # Edge direction (along the edge) per pixel, unit.
    dx_ = -gy[ys, xs]; dy_ = gx[ys, xs]
    nrm = np.hypot(dx_, dy_) + 1e-9
    dx_, dy_ = dx_ / nrm, dy_ / nrm
    wgt = mag[ys, xs]
    rc = REF_CAMS[ri]
    cam = rc["obj"]
    lens = cam.data.lens
    fx = (lens / 36.0) * W_ if W_ >= H_ else (lens / 36.0) * H_
    cx, cy = W_ / 2.0, H_ / 2.0

    def score(th, ph):
        # World up in a camera pitched th (up +) and rolled ph (heading kept).
        F = np.array([0.0, math.cos(th), math.sin(th)])
        U = np.array([0.0, -math.sin(th), math.cos(th)])
        R = np.array([1.0, 0.0, 0.0])
        R2 = R * math.cos(ph) + U * math.sin(ph)
        U2 = -R * math.sin(ph) + U * math.cos(ph)
        D = np.array([0.0, 0.0, 1.0])
        xc, yc, zc = D @ R2, D @ U2, D @ F
        vx, vy, vz = fx * xc + cx * zc, -fx * yc + cy * zc, zc   # homogeneous VP (pixels, y down)
        wx = vx - xs * vz
        wy = vy - ys * vz
        wn = np.hypot(wx, wy) + 1e-9
        sin_ = np.abs(dx_ * wy - dy_ * wx) / wn
        return float((wgt * np.minimum(sin_, 0.2)).sum() / wgt.sum())
    best = None
    for th in np.arange(-30, 30.01, 1.0):
        for ph in np.arange(-6, 6.01, 1.0):
            sc_ = score(math.radians(th), math.radians(ph))
            if best is None or sc_ < best[0]:
                best = (sc_, th, ph)
    _s, th0, ph0 = best
    for th in np.arange(th0 - 1, th0 + 1.01, 0.1):
        for ph in np.arange(ph0 - 1, ph0 + 1.01, 0.1):
            sc_ = score(math.radians(th), math.radians(ph))
            if sc_ < best[0]:
                best = (sc_, th, ph)
    sc0, th, ph = best
    # Set it: the current heading, pitch th, roll ph.
    M = cam.matrix_world.to_3x3()
    f_now = M @ Vector((0, 0, -1))
    yaw = math.atan2(f_now.y, f_now.x)
    F = Vector((math.cos(yaw) * math.cos(math.radians(th)), math.sin(yaw) * math.cos(math.radians(th)), math.sin(math.radians(th))))
    upw = Vector((0, 0, 1))
    R = F.cross(upw).normalized()
    U = R.cross(F).normalized()
    a = math.radians(ph)
    R2 = R * math.cos(a) + U * math.sin(a)
    U2 = -R * math.sin(a) + U * math.cos(a)
    rotm = Matrix((R2, U2, -F)).transposed()
    old_pitch = math.degrees(math.asin(max(-1.0, min(1.0, f_now.z))))
    cam.rotation_euler = rotm.to_euler()
    bpy.context.view_layer.update()
    return {"pitch": round(float(th), 2), "roll": round(float(ph), 2), "was": round(old_pitch, 2), "edges": int(len(xs)), "err": round(sc0, 4)}


CAMERA_VERTICALS = None
CAMERA_SHIFT = None
PHOTO_CAMERA = None


def _camera_shift_to_vp(vp, ri=0):
    """An AI image's camera: verticals parallel, the back floor line level, the
    vanishing point OFF the centre — a level camera with its lens SHIFTED
    (architectural), not a turned one. Shift it so its straight-ahead
    vanishing point is the photo's [vp] (0..1, y down)."""
    from bpy_extras.object_utils import world_to_camera_view
    cam_ = REF_CAMS[ri]["obj"]
    w_, h_ = float(REF_CAMS[ri]["w"]), float(REF_CAMS[ri]["h"])
    m_ = max(w_, h_)
    scn.render.resolution_x, scn.render.resolution_y = int(w_), int(h_)
    fwd_ = cam_.matrix_world.to_3x3() @ Vector((0, 0, -1))
    fwd_h = Vector((fwd_.x, fwd_.y, 0.0)).normalized()
    q0 = world_to_camera_view(scn, cam_, cam_.matrix_world.translation + fwd_h * 1000.0)
    sx = (float(vp[0]) - q0.x) * (w_ / m_)
    sy = ((1.0 - float(vp[1])) - q0.y) * (h_ / m_)
    cam_.data.shift_x += sx
    cam_.data.shift_y += sy
    bpy.context.view_layer.update()
    return {"shiftX": round(cam_.data.shift_x, 4), "shiftY": round(cam_.data.shift_y, 4)}


def _solve_camera_from_boxes(ri=0):
    """THE MODEL STAYS, THE CAMERA MOVES (26/11/2026, user: a general
    correction). The modeler builds the set in 3D by eye; the tool never moves
    its pieces to copy the photo. It finds the ONE camera (position, heading,
    tilt, roll, lens) from which that set looks most like the photo: every
    inventory part's projected box against its box on the photo, all at once,
    robustly (a misplaced part does not drag the camera), the tilt kept near
    the photo's verticals. What still disagrees with that best camera is the
    SET's error, reported per part. Returns what it did."""
    if ri >= len(REF_CAMS):
        return None
    rc = REF_CAMS[ri]
    cam = rc["obj"]
    W_, H_ = float(rc["w"]), float(rc["h"])
    asp = W_ / H_
    hfit = W_ >= H_
    dg = bpy.context.evaluated_depsgraph_get()
    items = []
    for it in CHECK:
        kinds_ = set(it.get("kinds") or [])
        bx = it.get("box") or []
        if kinds_ & {"room", "light", "lamp"} or len(bx) != 4 or int(it.get("ref") or 0) != ri:
            continue
        ms_ = _fit_meshes(_fit_roots(it.get("parts") or []))
        pts = []
        for o in ms_:
            ev = o.evaluated_get(dg)
            try:
                me = ev.to_mesh()
            except Exception:
                continue
            n = len(me.vertices)
            step = max(1, n // 250)
            M = ev.matrix_world
            for i in range(0, n, step):
                w = M @ me.vertices[i].co
                pts.append((w.x, w.y, w.z))
            ev.to_mesh_clear()
        if len(pts) < 4:
            continue
        # The STRUCTURE (walls, arch, doors, windows, stairs, beams) sets the
        # camera first; furniture is then judged against it.
        wgt_ = 2.0 if kinds_ & {"wall", "arch_ring", "door", "window", "stairs", "beam"} else 1.0
        items.append((str(it.get("item")), np.array(pts), [float(v) for v in bx], wgt_))
    if len(items) < 4:
        return {"skipped": "fewer than 4 inventory parts to measure the camera with"}

    Mw = cam.matrix_world
    C0 = Mw.translation.copy()
    F0 = (Mw.to_3x3() @ Vector((0, 0, -1))).normalized()
    R0v = (Mw.to_3x3() @ Vector((1, 0, 0))).normalized()
    yaw0 = math.atan2(F0.y, F0.x)
    pit0 = math.asin(max(-1.0, min(1.0, F0.z)))
    base = F0.cross(Vector((0, 0, 1)))
    base = base.normalized() if base.length > 1e-6 else R0v
    upb = base.cross(F0)
    rol0 = math.atan2(R0v.dot(upb), R0v.dot(base))
    lens0 = float(cam.data.lens)
    vert = CAMERA_VERTICALS if isinstance(CAMERA_VERTICALS, dict) and "pitch" in CAMERA_VERTICALS else None
    pv = math.radians(vert["pitch"]) if vert else pit0
    rv = math.radians(vert["roll"]) if vert else rol0

    def frame(p):
        x, y, z, yaw, pit, rol, lens = p
        F = np.array([math.cos(pit) * math.cos(yaw), math.cos(pit) * math.sin(yaw), math.sin(pit)])
        Rr = np.cross(F, [0.0, 0.0, 1.0]); Rr = Rr / (np.linalg.norm(Rr) + 1e-12)
        U = np.cross(Rr, F)
        R2 = Rr * math.cos(rol) + U * math.sin(rol)
        U2 = -Rr * math.sin(rol) + U * math.cos(rol)
        return np.array([x, y, z]), F, R2, U2, lens

    def residuals(p):
        C, F, R2, U2, lens = frame(p)
        k = lens / 36.0
        out = []
        for _nm, P, bx, wgt_ in items:
            d = P - C
            zc = d @ F
            ok = zc > 0.05
            if ok.sum() < 3:
                out += [0.5 * wgt_] * 4
                continue
            xc, yc = (d @ R2)[ok], (d @ U2)[ok]
            zc = zc[ok]
            if hfit:
                u = 0.5 + k * xc / zc
                v = 0.5 - k * asp * yc / zc
            else:
                u = 0.5 + k / asp * xc / zc
                v = 0.5 - k * yc / zc
            mb = [u.min(), v.min(), u.max(), v.max()]
            for e in range(4):
                pe, me_ = bx[e], mb[e]
                at_border = (pe <= 0.004 and e < 2) or (pe >= 0.996 and e >= 2)
                if at_border and ((e < 2 and me_ <= pe) or (e >= 2 and me_ >= pe)):
                    out.append(0.0)   # the frame cuts it in the photo and in the model too
                else:
                    out.append((me_ - pe) * wgt_)
        r = np.array(out)
        # Robust: big errors (a misplaced part) count less than squared.
        a = np.abs(r); c = 0.04
        r = np.where(a <= c, r, np.sign(r) * np.sqrt(2 * c * a - c * c))
        prior = [(p[4] - pv) * 1.5, (p[5] - rv) * 1.5, math.log(max(p[6], 1.0) / lens0) * 0.15]
        # The camera stands INSIDE the room, between its side walls and under
        # its ceiling (its unseen front wall follows it, see below).
        if room_ is not None:
            lf_, n2_, wL, wR, Hr = room_
            sc_ = (p[0] - lf_[0]) * n2_[0] + (p[1] - lf_[1]) * n2_[1]
            prior.append(5.0 * max(0.0, (wL + 0.25) - sc_) + 5.0 * max(0.0, sc_ - (wR - 0.25)))
            prior.append(5.0 * max(0.0, p[2] - (Hr - 0.15)))
        return np.concatenate([r, prior])

    room_ = None
    g_ = next(iter(ROOM_GEOM.values()), None)
    if g_ and len(g_["cs"]) == 4:
        lf_, lb_, rb_, rf_ = [np.array(c[:2], dtype=float) for c in g_["cs"]]
        n2_ = (rf_ - lf_) / (np.linalg.norm(rf_ - lf_) + 1e-9)
        room_ = (lf_, n2_, 0.0, float((rf_ - lf_) @ n2_), float(g_["H"]))
    p = np.array([C0.x, C0.y, C0.z, yaw0, pit0, rol0, lens0], dtype=float)
    r0 = residuals(p)
    cost0 = float((r0 ** 2).sum())
    lam = 1e-2
    steps = np.array([1e-3, 1e-3, 1e-3, 1e-4, 1e-4, 1e-4, 1e-2])
    cost = cost0
    for _it in range(60):
        r = residuals(p)
        J = np.zeros((len(r), 7))
        for j in range(7):
            q = p.copy(); q[j] += steps[j]
            J[:, j] = (residuals(q) - r) / steps[j]
        JtJ = J.T @ J; g = J.T @ r
        improved = False
        for _t in range(8):
            A = JtJ + lam * np.diag(np.diag(JtJ) + 1e-9)
            try:
                dp = -np.linalg.solve(A, g)
            except Exception:
                lam *= 10; continue
            q = p + dp
            q[6] = min(200.0, max(8.0, q[6]))
            q[2] = max(0.2, q[2])
            cq = float((residuals(q) ** 2).sum())
            if cq < cost:
                p, cost = q, cq
                lam = max(1e-6, lam / 3); improved = True
                break
            lam *= 4
        if not improved or np.abs(dp).max() < 1e-6:
            break
    if cost >= cost0 * 0.995:
        return {"unchanged": True, "items": len(items)}
    C, F, R2, U2, lens = frame(p)
    rotm = Matrix(((R2[0], U2[0], -F[0]), (R2[1], U2[1], -F[1]), (R2[2], U2[2], -F[2])))
    cam.matrix_world = Matrix.Translation(Vector(C.tolist())) @ rotm.to_4x4()
    cam.data.lens = float(lens)
    bpy.context.view_layer.update()
    # The front wall is never in the photo: it stands behind the camera.
    for rid_, g2 in list(ROOM_GEOM.items()):
        try:
            cs2 = [np.array(c[:2], dtype=float) for c in g2["cs"]]
            lf2, lb2, rb2, rf2 = cs2
            ax_ = (lb2 - lf2) / (np.linalg.norm(lb2 - lf2) + 1e-9)
            tc = float((np.array([C[0], C[1]]) - lf2) @ ax_)
            if tc < 0.4:
                sh = tc - 0.8
                lf2, rf2 = lf2 + ax_ * sh, rf2 + ax_ * sh
                pl_ = {"corners": [lf2.tolist(), lb2.tolist(), rb2.tolist(), rf2.tolist()], "height": float(g2["H"])}
                _room_planes(rid_, pl_)
                AUTO_FIT.append({"item": "room walls " + rid_, "frontWallBehindCamera": round(-sh, 2)})
        except Exception as e_:
            print(f"[model3d] front wall: {e_}", file=sys.stderr)
    return {"items": len(items), "before": round(math.sqrt(cost0 / max(1, len(r0))), 4),
            "after": round(math.sqrt(cost / max(1, len(r0))), 4),
            "moved": [round(C[0] - C0.x, 2), round(C[1] - C0.y, 2), round(C[2] - C0.z, 2)],
            "lens": round(float(lens), 1), "pitch": round(math.degrees(p[4]), 1), "yaw": round(math.degrees(p[3] - yaw0), 1)}


CAMERA_SOLVE = None


def _photo_camera_dict(ri=0):
    """The photo camera as it now is, in the refs' terms (position, target, lens, roll)."""
    cam_ = REF_CAMS[ri]["obj"]
    Mw = cam_.matrix_world
    P_ = Mw.translation.copy()
    F_ = (Mw.to_3x3() @ Vector((0, 0, -1))).normalized()
    T_ = P_ + F_ * 5.0
    base = F_.to_track_quat("-Z", "Y").to_matrix()
    x0_ = base @ Vector((1, 0, 0))
    x1_ = (Mw.to_3x3() @ Vector((1, 0, 0))).normalized()
    roll_ = math.degrees(math.atan2(x0_.cross(x1_).dot(-F_), x0_.dot(x1_)))
    return {"position": [round(v, 4) for v in P_], "target": [round(v, 4) for v in T_],
            "lens": round(cam_.data.lens, 3), "roll": round(roll_, 3)}


def _camera_refit(ri=0):
    """THE GRID CORRECTED BY THE OBJECTS (25/11/2026, user: "al corregir la
    cuadrícula debe corregirse en consecuencia todo"). Every object standing
    on the floor whose height the modeler gave (its photo box shows its foot
    and its top) measures the photo camera: with its foot and top rays, the
    camera height it implies is h / (1 + k). They must all agree: the pitch
    that makes them agree best (3+ objects) and their median height are the
    camera's. Only PROPORTIONS matter: the heights given set the scale.
    Applied BEFORE anything is placed, so the room, the grid and every part
    follow it. Returns what it changed, or None."""
    if ri >= len(REF_CAMS):
        return None
    obs = []
    for it in CHECK:
        h = it.get("height")
        bx = it.get("box") or []
        if not h or it.get("floor") is False or len(bx) != 4:
            continue
        kinds_ = set(it.get("kinds") or [])
        if kinds_ & {"room", "wall", "door", "window", "arch_ring", "beam", "light", "lamp"}:
            continue
        x0, y0, x1, y1 = [float(v) for v in bx]
        if y1 >= 0.985 or y0 <= 0.01 or y1 - y0 < 0.02:
            continue   # its foot or its top out of the frame: no measure
        obs.append((float(h), (x0 + x1) / 2, y0, y1, str(it.get("item"))))
    if len(obs) < 2:
        return None
    cam = REF_CAMS[ri]["obj"]
    rot0 = cam.rotation_euler.copy()
    z0 = cam.location.z

    def heights(dp):
        cam.rotation_euler = rot0.copy()
        if dp:
            cam.rotation_euler.rotate_axis("X", math.radians(dp))
        bpy.context.view_layer.update()
        out = []
        for h, u, ya, yb, nm in obs:
            _P, df = _ray(ri, u, yb)
            _P, dt = _ray(ri, u, ya)
            if df.z >= -1e-4:
                continue
            dfh, dth = math.hypot(df.x, df.y), math.hypot(dt.x, dt.y)
            if dth < 1e-6:
                continue
            k = (dt.z / dth) * (dfh / -df.z)
            if 1 + k > 0.05:
                out.append(h / (1 + k))
        return out
    best = None
    # Height only: the PITCH is the photo's verticals' (its vertical vanishing
    # point), not the objects' — fitting it here tilted the walls' verticals
    # where the photo's door frames stand straight (25/11/2026).
    steps = [0.0]
    for dp in steps:
        hs = heights(dp)
        if len(hs) < 2:
            continue
        m = float(np.median(hs))
        if m <= 0.2:
            continue
        spread = float(np.std(hs)) / m
        score = spread + 0.004 * abs(dp)
        if best is None or score < best[0]:
            best = (score, dp, m, spread, len(hs))
    cam.rotation_euler = rot0.copy()
    bpy.context.view_layer.update()
    if best is None:
        return None
    _s, dp, Hm, spread, n = best
    if not (0.3 < Hm < 8.0) or spread > 0.35:
        return {"skipped": "the objects disagree (%d%% spread): check their heights and boxes" % round(spread * 100), "n": n}
    if abs(Hm - z0) < 0.02 and abs(dp) < 0.25:
        return {"unchanged": True, "height": round(z0, 3), "n": n, "spread": round(spread, 3)}
    if dp:
        cam.rotation_euler.rotate_axis("X", math.radians(dp))
    cam.location.z = Hm
    bpy.context.view_layer.update()
    return {"dz": round(Hm - z0, 3), "dpitch": dp, "height": round(Hm, 3), "n": n, "spread": round(spread, 3)}


CAMERA_REFIT = None


def _auto_fit():
    # Floor parts first: their floor hits calibrate the depth map for the rest.
    for it in sorted(CHECK, key=lambda c: c.get("floor") is False):
        if not _focus_ok(it):
            continue
        parts = it.get("parts") or []
        bx = it.get("box") or []
        ri = int(it.get("ref") or 0)
        name = str(it.get("item") or "")
        if not parts or len(bx) != 4 or ri >= len(REF_CAMS) or not name:
            continue
        # PLACED ONCE (user, 26/11/2026): the tool places and fits a part from
        # its box only while it is at "auto" (its first build, or a box the
        # modeler redrew). After that the part is the modeler's: never moved
        # or resized again (re-fitting every build undid each correction made
        # by eye — 10 builds, no convergence). Its fit is still reported.
        if not it.get("autoPlace"):
            continue
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        if not ms:
            continue
        prev = FIXES_IN.get(name) if isinstance(FIXES_IN.get(name), dict) else None
        # The pivot of the WHOLE correction: the group's bottom centre as the
        # script built it (the tool folds the fix into the parts' values).
        lo0, hi0 = _fit_bbox(ms)
        pivot0 = [round((lo0.x + hi0.x) / 2, 4), round((lo0.y + hi0.y) / 2, 4), round(lo0.z, 4)]
        tot_s = [1.0, 1.0, 1.0]; tot_m = [0.0, 0.0, 0.0]
        if prev and prev.get("parts") == list(parts):
            _fit_apply(roots, prev.get("scale") or [1, 1, 1], prev.get("move") or [0, 0, 0])
            tot_s = list(prev.get("scale") or [1, 1, 1]); tot_m = list(prev.get("move") or [0, 0, 0])
        elif it.get("autoPlace"):
            # The tool PLACES it from its box on the photo: a part on the
            # floor where the ray through its foot meets the floor; one off
            # the floor ("floor": false) at the photo's calibrated depth.
            try:
                mv0 = _auto_place(ri, (_mask_box(ri, bx, name) or bx), ms, it.get("floor") is not False)
            except Exception as e_:
                print(f"[model3d] auto-place {name}: {e_}", file=sys.stderr)
                mv0 = None
            if mv0 is not None:
                _fit_apply(roots, [1.0, 1.0, 1.0], mv0)
                tot_m = [mv0.x, mv0.y, mv0.z]
                AUTO_FIT.append({"item": name, "placed": [round(mv0.x, 2), round(mv0.y, 2), round(mv0.z, 2)]})
        if True:   # placed, never resized to its box (26/11/2026: the camera adapts, not the set)
            if tot_s != [1.0, 1.0, 1.0] or any(tot_m):
                FIXES_OUT[name] = {"parts": list(parts), "scale": tot_s, "move": tot_m, "pivot": (prev or {}).get("pivot") or pivot0}
            continue
        lo, hi = _fit_bbox(ms)
        ext = hi - lo
        # Flat horizontal parts (a floor, a ceiling, a rug) are seen too
        # foreshortened to fit by their rectangle: left to the modeler.
        if ext.z < 0.15 * max(ext.x, ext.y, 1e-3):
            if tot_s != [1.0, 1.0, 1.0] or any(abs(v) > 1e-4 for v in tot_m):
                FIXES_OUT[name] = {"parts": list(parts), "scale": tot_s, "move": tot_m, "pivot": (prev or {}).get("pivot") or pivot0}
            continue
        pre_box = (lo.copy(), hi.copy())
        changed = False
        cam = REF_CAMS[ri]["obj"]
        for _k in range(4):
            f = _part_fit(ri, bx, parts, name)
            if not f or f.get("error"):
                break
            mb, pb = f["modelBox"], f["photoBox"]
            # A part cut by the frame: no size from that axis, but its free
            # side can still be lined up with the photo's.
            UB = None
            if mb[0] <= 0.003 or mb[2] >= 0.997 or mb[1] <= 0.003 or mb[3] >= 0.997:
                # The model runs out of the frame: its WHOLE projected box
                # (past the frame's edges), judged on the edges the photo shows.
                UB = _proj_box(ri, ms)

            def _axis(lo_i, hi_i, s_k, d_k):
                cl_lo, cl_hi = mb[lo_i] <= 0.003, mb[hi_i] >= 0.997
                if not cl_lo and not cl_hi:
                    return _clamp(1.0 / max(f[s_k], 1e-3), 0.75, 1.33), f[d_k], False
                if UB is None:
                    if cl_lo and not cl_hi:
                        return 1.0, mb[hi_i] - pb[hi_i], True
                    if cl_hi and not cl_lo:
                        return 1.0, mb[lo_i] - pb[lo_i], True
                    return 1.0, 0.0, True
                u0, u1 = UB[lo_i], UB[hi_i]
                p_lo, p_hi = pb[lo_i] > 0.003, pb[hi_i] < 0.997   # the photo SHOWS that edge
                span = max(u1 - u0, 1e-3)
                if p_lo and p_hi:
                    # The photo shows the whole part: size and place from both edges.
                    return _clamp((pb[hi_i] - pb[lo_i]) / span, 0.6, 1.6), ((u0 + u1) - (pb[lo_i] + pb[hi_i])) / 2, False
                if p_hi:
                    # Only its far end shows (the frame cuts the other): that end
                    # where the photo has it; the other must still reach the frame.
                    k_ = 1.0 if u0 <= 0.0 else _clamp((pb[hi_i] - 0.0) / span, 1.0, 1.6)
                    return k_, u1 - pb[hi_i], True
                if p_lo:
                    k_ = 1.0 if u1 >= 1.0 else _clamp((1.0 - pb[lo_i]) / span, 1.0, 1.6)
                    return k_, u0 - pb[lo_i], True
                # The photo shows neither end: the model must at least span the frame.
                if u0 > 0.0 or u1 < 1.0:
                    return _clamp(1.0 / span, 1.0, 1.6), ((u0 + u1) - 1.0) / 2, True
                return 1.0, 0.0, True
            kx, dxe, edge_x = _axis(0, 2, "sx", "dx")
            kz, dye, edge_y = _axis(1, 3, "sy", "dy")
            if pb[3] >= 0.99:
                kz = 1.0  # its foot out of frame: its height cannot be read, keep the one given
            R = cam.matrix_world.to_3x3() @ Vector((1, 0, 0))
            Rh = Vector((R.x, R.y, 0.0))
            if Rh.length < 1e-6:
                break
            Rh.normalize()
            if abs(kx - 1) < 0.01:
                kx = 1.0
            if abs(kz - 1) < 0.01:
                kz = 1.0
            # Width is scaled along the part's OWN width axis, only when the
            # photo sees that axis face-on (a door on a side wall, seen edge-on,
            # was stretched x11.9 through its thickness); a light / flame is
            # placed, never resized (a lamp became a glowing egg).
            emitter = any(o.type == "LIGHT" for o in roots) or any(_is_emitter(o) for o in ms if o.type == "MESH")
            if emitter:
                kx, kz = 1.0, 1.0
            ax = (roots[0].matrix_world.to_3x3() @ Vector((1, 0, 0))) if roots else Vector((1, 0, 0))
            ax = Vector((ax.x, ax.y, 0.0))
            ax = ax.normalized() if ax.length > 1e-6 else Vector((1, 0, 0))
            # A ROUND piece (turned post, barrel, column) is as wide every way:
            # its width scales on both floor axes together, whatever it faces
            # (a newel scaled x1.9 on one axis became a fat oval bowling pin).
            pk_ = [k_ for k_ in (it.get("partKinds") or {}).values()]
            round_ = bool(pk_) and all(k_ in ("lathe", "barrel", "cylinder") for k_ in pk_)
            if abs(ax.dot(Rh)) < 0.7 and not round_:
                kx = 1.0
            # The whole correction stays within 0.6..1.6 of the modeler's size.
            wa = 0 if abs(ax.x) >= abs(ax.y) else 1
            kx = _clamp(kx, 0.6 / tot_s[wa], 1.6 / tot_s[wa])
            kz = _clamp(kz, 0.6 / tot_s[2], 1.6 / tot_s[2])
            sc = [1.0, 1.0, kz]
            sc[wa] = kx
            if round_:
                sc[1 - wa] = kx
            # A library asset is a finished model: scaled UNIFORMLY, never stretched.
            if bool(pk_) and all(k_ == "asset" for k_ in pk_):
                ku = (sc[wa] * sc[2]) ** 0.5 if sc[wa] != 1.0 else sc[2]
                sc = [ku, ku, ku]
            lo, hi = _fit_bbox(ms)
            c = (lo + hi) / 2
            P = cam.matrix_world.translation
            fwd = (cam.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized()
            d = max(0.3, (c - P).dot(fwd))
            fr = cam.data.view_frame(scene=scn)
            zf = abs(fr[0].z) or 1.0
            wpd = (max(v.x for v in fr) - min(v.x for v in fr)) / zf
            hpd = (max(v.y for v in fr) - min(v.y for v in fr)) / zf
            mv = Vector((0.0, 0.0, 0.0))
            if abs(dxe) > 0.004:
                mv += Rh * (-dxe * wpd * d)
            grounded = lo.z < 0.05
            if not grounded and abs(dye) > 0.004:
                mv.z += dye * hpd * d
            elif grounded:
                # A part ON THE FLOOR: where it touches the floor in the photo
                # (its box's bottom edge) depends on its distance only, not on
                # its size — so its DEPTH is fitted on that edge first (slide
                # it along the floor toward / away from the camera, by how
                # much a small probe move shifts the edge), its size after.
                # A part whose foot the frame cuts falls back to its centre.
                foot_free = mb[3] < 0.997 and pb[3] < 0.99
                # Foot cut by the frame: its TOP edge (its height is known),
                # never its centre (both boxes are clipped at the bottom).
                top_free = pb[1] > 0.003 and mb[1] > 0.003
                edge_ = 3 if foot_free else (1 if top_free else None)
                err = (mb[edge_] - pb[edge_]) if edge_ is not None else dye
                Fh = Vector((fwd.x, fwd.y, 0.0))
                if abs(err) > 0.004 and Fh.length > 1e-6:
                    Fh.normalize()
                    probe = max(0.05, 0.05 * d)
                    _fit_apply(roots, [1.0, 1.0, 1.0], Fh * probe)
                    f2 = _part_fit(ri, bx, parts, name)
                    _fit_apply(roots, [1.0, 1.0, 1.0], Fh * -probe)
                    if f2 and not f2.get("error"):
                        err2 = (f2["modelBox"][edge_] - f2["photoBox"][edge_]) if edge_ is not None else f2["dy"]
                        slope = (err2 - err) / probe
                        if abs(slope) > 1e-4:
                            mv += Fh * _clamp(-err / slope, -0.3 * d, 0.3 * d)
                            # Depth first: its size is judged again once it
                            # stands where the photo has it.
                            sc = [1.0, 1.0, 1.0]
            if sc == [1.0, 1.0, 1.0] and mv.length < 0.005:
                break
            _fit_apply(roots, sc, mv)
            tot_s = [a_ * b_ for a_, b_ in zip(tot_s, sc)]
            tot_m = [a_ + b_ for a_, b_ in zip(tot_m, mv)]
            changed = True
        if changed:
            _FIT_PREBOXES.append(pre_box)
            AUTO_FIT.append({"item": name, "scale": [round(v, 3) for v in tot_s], "move": [round(v, 3) for v in tot_m]})
        if tot_s != [1.0, 1.0, 1.0] or any(abs(v) > 1e-4 for v in tot_m):
            FIXES_OUT[name] = {"parts": list(parts), "scale": [round(v, 4) for v in tot_s], "move": [round(v, 4) for v in tot_m],
                               "pivot": (prev.get("pivot") if prev else None) or pivot0}


_GUESS_KIND = (("plaster", ("wall", "muro", "pared", "cal")), ("tiles", ("floor", "suelo", "tile", "baldosa")),
               ("brick", ("arch", "arco", "brick", "ladrillo", "pier", "machon")), ("planks", ("door", "puerta", "barrel", "tonel")),
               ("wood", ("beam", "viga", "joist", "table", "mesa", "chair", "silla", "stair", "escalera", "bench", "newel", "rail", "window", "ventana", "frame", "shutter")),
               ("roof_tiles", ("roof", "tejado")), ("stone", ("stone", "piedra")), ("earth", ("ground", "terreno")), ("cobble", ("road", "street", "calle")))


def _guess_kind(name):
    n = name.lower()
    for kind, keys in _GUESS_KIND:
        if any(k in n for k in keys):
            return kind
    return None


def _auto_colours(ri=0):
    """Each visible surface (object x material slot) takes the photo's own
    colour where the photo camera sees it: the median of the pixels its rays
    hit, highlights left out. Its texture kind stays (or is guessed by name)."""
    if ri >= len(REF_CAMS):
        return 0
    rgb = _photo_rgb(ri, 480)
    H_, W_ = rgb.shape[:2]
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    cam = rc["obj"]
    fr = cam.data.view_frame(scene=scn)
    xs_ = [v.x for v in fr]; ys_ = [v.y for v in fr]; zf = fr[0].z
    P = cam.matrix_world.translation
    rot = cam.matrix_world.to_3x3()
    dg = bpy.context.evaluated_depsgraph_get()
    samples = {}
    NX, NY = 120, max(2, int(120 * H_ / W_))
    for j in range(NY):
        v = (j + 0.5) / NY
        for i in range(NX):
            u = (i + 0.5) / NX
            dloc = Vector((min(xs_) + u * (max(xs_) - min(xs_)), max(ys_) - v * (max(ys_) - min(ys_)), zf))
            hit, loc, nrm, fi, ob, _m = scn.ray_cast(dg, P, (rot @ dloc).normalized(), distance=1000)
            if not hit or ob is None or ob.get("sky") or ob.type != "MESH":
                continue
            orig = ob.original if hasattr(ob, "original") else ob
            try:
                mi = orig.data.polygons[fi].material_index
            except Exception:
                mi = 0
            px = rgb[min(H_ - 1, int(v * H_)), min(W_ - 1, int(u * W_))]
            samples.setdefault((orig.name, mi), []).append(px)
    done = 0
    for (oname, mi), arr in samples.items():
        if len(arr) < 6:
            continue
        ob = bpy.data.objects.get(oname)
        if ob is None or mi >= len(ob.material_slots):
            continue
        if ob.get("piece"):  # a placed piece / library asset keeps its own textures
            continue
        m = ob.material_slots[mi].material
        if m is None or not m.use_nodes or m.get("photo"):
            continue
        b = m.node_tree.nodes.get("Principled BSDF")
        if b is None:
            continue
        es = b.inputs.get("Emission Strength")
        tr = b.inputs.get("Transmission Weight") or b.inputs.get("Transmission")
        if (es is not None and es.default_value > 0.5) or (tr is not None and tr.default_value > 0.3):
            continue
        a = np.array(arr, dtype=np.float32)
        lum = a.mean(axis=1)
        keep = a[lum <= np.quantile(lum, 0.9)] if len(a) >= 10 else a
        med = np.median(keep, axis=0)
        hexc = "#%02x%02x%02x" % tuple(int(_clamp(float(x), 0, 1) * 255 + 0.5) for x in med)
        m2 = m.copy()
        m2.name = "auto_%s_%d" % (oname, mi)
        kind = m.get("tex_kind") or _guess_kind(oname)
        if kind:
            m2["tex_kind"] = kind
        b2 = m2.node_tree.nodes.get("Principled BSDF")
        col = hex_rgba(hexc)
        b2.inputs["Base Color"].default_value = col
        m2.diffuse_color = col
        ob.material_slots[mi].material = m2
        done += 1
    return done


AUTO_LIGHTS = []


def _auto_lights(ri=0):
    """Lights where the photo glows (a flame, a lamp, a window): its bright
    spots traced from the photo camera into the model; a point light just in
    front of where each lands, in the spot's colour. Kept off where the
    modeler already put a light."""
    if ri >= len(REF_CAMS):
        return
    rgb = _photo_rgb(ri, 160)
    H_, W_ = rgb.shape[:2]
    # A flame saturates its own channel without being white: brightness =
    # the brightest channel, against the rest of the photo.
    lum = rgb.max(axis=2)
    thr = max(0.8, float(np.quantile(lum, 0.997)), float(lum.mean()) * 2.5)
    mask = lum >= thr
    seen = np.zeros_like(mask)
    comps = []
    for y in range(H_):
        for x in range(W_):
            if not mask[y, x] or seen[y, x]:
                continue
            stack = [(y, x)]; seen[y, x] = True; pts = []
            while stack:
                cy, cx = stack.pop(); pts.append((cy, cx))
                for ny, nx in ((cy + 1, cx), (cy - 1, cx), (cy, cx + 1), (cy, cx - 1)):
                    if 0 <= ny < H_ and 0 <= nx < W_ and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True; stack.append((ny, nx))
            if len(pts) >= 2:
                comps.append(pts)
    comps.sort(key=len, reverse=True)
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    cam = rc["obj"]
    fr = cam.data.view_frame(scene=scn)
    xs_ = [v.x for v in fr]; ys_ = [v.y for v in fr]; zf = fr[0].z
    P = cam.matrix_world.translation
    rot = cam.matrix_world.to_3x3()
    dg = bpy.context.evaluated_depsgraph_get()
    existing = [o.matrix_world.translation.copy() for o in bpy.data.objects if o.type == "LIGHT" and o not in _wrapper_objs]
    for pts in comps[:6]:
        cy = sum(p_[0] for p_ in pts) / len(pts); cx = sum(p_[1] for p_ in pts) / len(pts)
        u, v = (cx + 0.5) / W_, (cy + 0.5) / H_
        dloc = Vector((min(xs_) + u * (max(xs_) - min(xs_)), max(ys_) - v * (max(ys_) - min(ys_)), zf))
        dirw = (rot @ dloc).normalized()
        hit, loc, nrm, fi, ob, _m = scn.ray_cast(dg, P, dirw, distance=1000)
        if not hit:
            continue
        # A little off the surface it lands on, toward the camera: a soft pool
        # on the wall, not a burnt spot.
        at = loc - dirw * 0.35
        if any((at - e).length < 0.6 for e in existing):
            continue
        col = np.array([rgb[p_[0], p_[1]] for p_ in pts]).mean(axis=0)
        col = col / max(float(col.max()), 1e-3)
        cool = col[2] > col[0] * 1.05
        area = len(pts) / float(H_ * W_)
        power = (250.0 if cool else 35.0) * max(1.0, (area / 0.002) ** 0.5)
        hexc = "#%02x%02x%02x" % tuple(int(_clamp(float(x), 0, 1) * 255) for x in col)
        lo_ = light((at.x, at.y, at.z), "point", hexc, power, radius=0.5 if cool else 0.18, name="auto_light_%d" % len(AUTO_LIGHTS))
        lo_["auto"] = True
        existing.append(at)
        AUTO_LIGHTS.append({"at": [round(at.x, 2), round(at.y, 2), round(at.z, 2)], "color": hexc, "power": round(power, 1)})


def _add_fill_light(ri=0):
    """THE ROOM'S FILL IS PART OF THE SET (26/11/2026: a wall far from the
    lamp came out black in Braxil's 3D view — the brightness had been matched
    with the review's world ambient, which the model does not carry). A soft
    shadowless light in the room's middle, in the photo's average colour; the
    exposure then matches the photo with the set's OWN lights."""
    g = next(iter(ROOM_GEOM.values()), None)
    if not g or len(g.get("cs") or []) != 4:
        return None
    if bpy.data.objects.get("set_fill"):
        return None
    cs = [Vector((float(c[0]), float(c[1]), 0.0)) for c in g["cs"]]
    H = float(g["H"])
    cen = sum(cs, Vector((0, 0, 0))) / 4
    area = abs((cs[1] - cs[0]).length * (cs[3] - cs[0]).length) or 20.0
    amb = _photo_rgb(ri, 64).reshape(-1, 3).mean(axis=0)
    m = float(max(amb.max(), 1e-3))
    # Several soft fills spread over the room (one central one burnt a ringed
    # hot spot on the floor and the ceiling).
    a_, b_ = cs[3] - cs[0], cs[1] - cs[0]          # across, deep
    na, nb = max(1, int(round(a_.length / 3.0))), max(1, int(round(b_.length / 3.0)))
    first = None
    for i in range(na):
        for j in range(nb):
            ld = bpy.data.lights.new("set_fill", "POINT")
            ld.energy = 12.0 * area / (na * nb)
            ld.shadow_soft_size = 1.2
            try:
                ld.use_shadow = False
            except Exception:
                pass
            ld.color = (float(amb[0]) / m, float(amb[1]) / m, float(amb[2]) / m)
            ob = bpy.data.objects.new("set_fill" if first is None else "set_fill_%d_%d" % (i, j), ld)
            scn.collection.objects.link(ob)
            p_ = cs[0] + a_ * ((i + 0.5) / na) + b_ * ((j + 0.5) / nb)
            ob.location = Vector((p_.x, p_.y, H * 0.55))
            first = first or ob
    bpy.context.view_layer.update()
    return first


def _light_exposure(ri=0):
    """Match the model's lights to the photo's brightness: a quick render
    from the photo camera, its mean brightness against the photo's, every
    light scaled by the ratio (twice)."""
    lights = [o for o in bpy.data.objects if o.type == "LIGHT" and o not in _wrapper_objs]
    if not lights or ri >= len(REF_CAMS):
        return None
    rc = REF_CAMS[ri]
    target = float(_photo_rgb(ri, 160).mean())
    r_ = scn.render
    for n_ in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            r_.engine = n_
            break
        except TypeError:
            continue
    try:
        scn.eevee.taa_render_samples = 4
    except Exception:
        pass
    wld = scn.world or bpy.data.worlds.new("review")
    scn.world = wld
    wld.use_nodes = True
    bg_ = wld.node_tree.nodes.get("Background")
    amb = _photo_rgb(ri, 64).reshape(-1, 3).mean(axis=0)
    bg_.inputs["Color"].default_value = (float(amb[0]), float(amb[1]), float(amb[2]), 1)
    bg_.inputs["Strength"].default_value = 0.08 if bpy.data.objects.get("set_fill") else 0.35
    scn.camera = rc["obj"]
    k = 320.0 / max(rc["w"], rc["h"])
    r_.resolution_x, r_.resolution_y = max(2, int(rc["w"] * k)), max(2, int(rc["h"] * k))
    r_.resolution_percentage = 100
    if hasattr(r_.image_settings, "media_type"):  # Blender 5.x
        r_.image_settings.media_type = "IMAGE"
    r_.image_settings.file_format = "PNG"
    total = 1.0
    for _k in range(3 if bpy.data.objects.get("set_fill") else 2):
        r_.filepath = os.path.join(OUT, "exposure.png")
        bpy.ops.render.render(write_still=True)
        im = bpy.data.images.load(r_.filepath, check_existing=False)
        a = np.empty(im.size[0] * im.size[1] * 4, dtype=np.float32)
        im.pixels.foreach_get(a)
        bpy.data.images.remove(im)
        got = float(a.reshape(-1, 4)[:, :3].mean())
        if got < 1e-4:
            ratio = 4.0
        else:
            ratio = _clamp((target / got) ** 1.6, 0.25, 4.0)
        if abs(ratio - 1) < 0.08:
            break
        # Brightness comes from the ambient first (a dim photo is evenly dim;
        # scaling the point lights x5.8 burnt orange hot spots on the walls):
        # the ambient takes up to 4x, the lights the rest, at most 2x overall.
        global AMBIENT_STRENGTH
        if bpy.data.objects.get("set_fill"):
            # The set carries its own fill: the brightness is matched with the
            # set's lights, the world ambient stays low (it is not exported).
            bg_.inputs["Strength"].default_value = 0.08
            AMBIENT_STRENGTH = 0.08
            light_k = _clamp(ratio, 0.25, 6.0)
            if total * light_k > 12.0:
                light_k = max(0.25, 12.0 / total)
        else:
            amb_k = _clamp(ratio, 0.5, 4.0)
            bg_.inputs["Strength"].default_value = _clamp(bg_.inputs["Strength"].default_value * amb_k, 0.05, 2.0)
            AMBIENT_STRENGTH = bg_.inputs["Strength"].default_value
            light_k = _clamp(ratio / amb_k, 0.5, 2.0)
            if total * light_k > 2.0:
                light_k = max(0.5, 2.0 / total)
        for o in lights:
            o.data.energy *= light_k
        total *= light_k
    return round(total, 3)


def _auto_room(pid):
    """Size a room part (at "auto") from the photo's depth: every pixel of
    the photo placed in 3D at its calibrated distance; the room spans what
    the photo sees (side walls, back wall, ceiling), the camera inside it."""
    if not REF_CAMS or not _DEPTH_CAL:
        return None
    dp = (PHOTO_AI.get("depth") or {}).get("0")
    if not dp:
        return None
    pre = [pid.lower()]
    objs = [o for o in bpy.data.objects if o not in _wrapper_objs and o.name.lower().startswith(pid.lower())]
    ms = [o for o in objs if o.type == "MESH"]
    if not ms:
        return None
    H_, W_ = _photo_rgb(0, 480).shape[:2]
    key = ("depth", 0)
    if key not in _PHOTO_EDGES:
        _PHOTO_EDGES[key] = _load_gray(dp, W_, H_)
    g = _PHOTO_EDGES[key]
    pts = []
    for j in range(27):
        v = (j + 0.5) / 27
        for i in range(48):
            u = (i + 0.5) / 48
            D = _metric_depth(float(g[min(H_ - 1, int(v * H_)), min(W_ - 1, int(u * W_))]))
            if D is None or D <= 0.2 or D > 60:
                continue
            P_, d_ = _ray(0, u, v)
            pts.append(P_ + d_ * D)
    if len(pts) < 50:
        return None
    a = np.array([[q.x, q.y, q.z] for q in pts])
    cam = REF_CAMS[0]["obj"].matrix_world.translation
    x0, x1 = np.percentile(a[:, 0], 3), np.percentile(a[:, 0], 97)
    y0, y1 = np.percentile(a[:, 1], 3), np.percentile(a[:, 1], 97)
    z1 = max(2.2, float(np.percentile(a[:, 2], 97)))
    # The camera inside the room, half a metre from any wall.
    x0, x1 = min(x0, cam.x - 0.5), max(x1, cam.x + 0.5)
    y0, y1 = min(y0, cam.y - 0.5), max(y1, cam.y + 0.5)
    # And every part the photo shows inside it (the depth map reads a back
    # wall right behind a barrel standing against it): 30 cm of margin.
    room_objs = set(objs)
    for o in bpy.data.objects:
        if o.type != "MESH" or o in _wrapper_objs or o in room_objs or o.get("sky"):
            continue
        plo, phi = _fit_bbox([o])
        if phi.z < 0.05 or plo.z > z1:
            continue
        if plo.x < x0 - 3 or phi.x > x1 + 3 or plo.y < y0 - 3 or phi.y > y1 + 3:
            continue  # far outside: something seen through a door, not in this room
        x0, x1 = min(x0, plo.x - 0.3), max(x1, phi.x + 0.3)
        y0, y1 = min(y0, plo.y - 0.3), max(y1, phi.y + 0.3)
    lo, hi = _fit_bbox(ms)
    ext = hi - lo
    if min(ext.x, ext.y, ext.z) < 0.1:
        return None
    # [x0..x1] x [y0..y1] is the room's INSIDE; its box is the OUTSIDE, the
    # walls' thickness further (a camera "half a metre from the wall" stood
    # inside the back wall when the margin counted from its outer face, and
    # every part read as hidden behind it). The walls are its thinnest pieces.
    t = 0.25
    try:
        th = [min(e_.x, e_.y) for e_ in (_fit_bbox([o])[1] - _fit_bbox([o])[0] for o in ms)
              if max(e_.x, e_.y) > 1.0 and e_.z > 1.5]
        if th:
            t = max(0.05, min(1.0, float(np.median(th))))
    except Exception:
        pass
    sx_i = max(0.5, ext.x - 2 * t)
    sy_i = max(0.5, ext.y - 2 * t)
    kx, ky = (x1 - x0) / sx_i, (y1 - y0) / sy_i
    x0, x1 = x0 - t * kx, x1 + t * kx
    y0, y1 = y0 - t * ky, y1 + t * ky
    sc = [(x1 - x0) / ext.x, (y1 - y0) / ext.y, z1 / max(ext.z, 0.1)]
    # Scaled about floor level (z 0): the floor stays where the parts stand.
    piv = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, 0.0))
    mv = Vector(((x0 + x1) / 2 - piv.x, (y0 + y1) / 2 - piv.y, 0.0))
    roots = [o for o in objs if not (o.parent and o.parent in set(objs))]
    _fit_apply(roots, sc, mv)
    FIXES_OUT["room:" + pid] = {"parts": [pid], "scale": [round(v, 4) for v in sc], "move": [round(mv.x, 4), round(mv.y, 4), 0.0],
                                "pivot": [round(piv.x, 4), round(piv.y, 4), round(piv.z, 4)]}
    AUTO_FIT.append({"item": "room " + pid, "sized": [round(x1 - x0, 2), round(y1 - y0, 2), round(z1, 2)]})
    return True


def _room_cloud():
    """The photo's pixels in 3D at their calibrated depth (None if no depth)."""
    dp = (PHOTO_AI.get("depth") or {}).get("0")
    if not dp or not _DEPTH_CAL or not REF_CAMS:
        return None
    H_, W_ = _photo_rgb(0, 480).shape[:2]
    key = ("depth", 0)
    if key not in _PHOTO_EDGES:
        _PHOTO_EDGES[key] = _load_gray(dp, W_, H_)
    g = _PHOTO_EDGES[key]
    out = []
    for j in range(45):
        v = (j + 0.5) / 45
        for i in range(80):
            u = (i + 0.5) / 80
            D = _metric_depth(float(g[min(H_ - 1, int(v * H_)), min(W_ - 1, int(u * W_))]))
            if D is None or D <= 0.2 or D > 60:
                continue
            P_, d_ = _ray(0, u, v)
            q = P_ + d_ * D
            out.append((u, v, q.x, q.y, q.z))
    return np.array(out) if len(out) > 80 else None


def _fit_line(xy, iters=300, tol=0.12):
    """RANSAC line through 2D points: (point, unit direction, inliers) or None."""
    n = len(xy)
    if n < 30:
        return None
    rng = np.random.default_rng(7)
    best = None
    for _ in range(iters):
        i, j = rng.choice(n, 2, replace=False)
        d = xy[j] - xy[i]
        L = np.hypot(*d)
        if L < 0.3:
            continue
        nrm = np.array([-d[1], d[0]]) / L
        inl = np.abs((xy - xy[i]) @ nrm) < tol
        if best is None or inl.sum() > best.sum():
            best = inl
    if best is None or best.sum() < 30:
        return None
    pts = xy[best]
    c = pts.mean(axis=0)
    u_, s_, vt = np.linalg.svd(pts - c)
    return c, vt[0], int(best.sum())


def _intersect(l1, l2):
    (c1, d1), (c2, d2) = l1[:2], l2[:2]
    A = np.array([d1, -d2]).T
    if abs(np.linalg.det(A)) < 1e-6:
        return None
    t = np.linalg.solve(A, c2 - c1)
    return c1 + d1 * t[0]


def _item_yaw(it, roots, parts):
    """The item's yaw as built: its first part's rot (+ the tool's turns so far)."""
    f = FIXES_OUT.get(str(it.get("item") or "")) or {}
    return math.radians(float(it.get("rot0") or 0.0) + float(f.get("rot", 0.0)))


def _group_yaw(roots, parts=None):
    """The part's yaw: from the FIRST object its kit piece built (the one that
    carries its "rot"; a door's leaf or a stair's rail is turned on its own)."""
    po = _ns.get("_PART_OBJS") or {}
    ob = None
    for pid in parts or []:
        objs = [o for o in (po.get(pid) or []) if o.name in bpy.data.objects]
        if objs:
            ob = objs[0]
            break
    ob = ob or roots[0]
    ax = ob.matrix_world.to_3x3() @ Vector((1, 0, 0))
    return math.atan2(ax.y, ax.x)


def _turn_group(roots, ms, ang):
    """Turn a group about the vertical through its bottom centre."""
    lo, hi = _fit_bbox(ms)
    piv = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, 0.0))
    M = Matrix.Translation(piv) @ Matrix.Rotation(ang, 4, "Z") @ Matrix.Translation(-piv)
    for o in roots:
        o.matrix_world = M @ o.matrix_world
    bpy.context.view_layer.update()


def _record_turn(it, parts, ang, ms):
    name = str(it.get("item") or "")
    f = FIXES_OUT.get(name)
    deg = math.degrees(ang)
    if f:
        f["rot"] = round(f.get("rot", 0.0) + deg, 2)
    else:
        lo, hi = _fit_bbox(ms)
        FIXES_OUT[name] = {"parts": list(parts), "scale": [1.0, 1.0, 1.0], "move": [0.0, 0.0, 0.0], "rot": round(deg, 2),
                           "pivot": [round((lo.x + hi.x) / 2, 4), round((lo.y + hi.y) / 2, 4), round(lo.z, 4)]}


def _square_to_room(cs):
    """Every free-standing part square to the room (a real room's furniture,
    stairs, doors run along its walls): its yaw snapped to the room's axes."""
    room_ang = math.atan2((cs[1] - cs[0]).y, (cs[1] - cs[0]).x)
    for it in CHECK:
        if not _focus_ok(it):
            continue
        kinds = set(it.get("kinds") or [])
        if kinds & {"door", "window"} or it.get("floor") is False or not it.get("autoPlace"):
            continue
        parts = it.get("parts") or []
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        if not roots or not ms:
            continue
        yaw = _item_yaw(it, roots, parts)
        rel = yaw - room_ang
        k = round(rel / (math.pi / 2))
        delta = (room_ang + k * math.pi / 2) - yaw
        delta = (delta + math.pi) % (2 * math.pi) - math.pi
        if abs(delta) < math.radians(1):
            continue
        _turn_group(roots, ms, delta)
        _record_turn(it, parts, delta, ms)
        AUTO_FIT.append({"item": str(it.get("item")), "squared": round(math.degrees(delta), 1)})


def _snap_to_walls(cs):
    """Doors and windows go IN the wall nearest them, lamps / sconces (and any
    part off the floor) ON its inner face: placed from the photo before the
    walls were fitted, they ended up behind the left wall, hidden."""
    cen = sum(cs, Vector((0, 0, 0))) / 4
    segs = [(cs[k], cs[(k + 1) % 4]) for k in range(4)]
    for it in CHECK:
        if not _focus_ok(it):
            continue
        kinds = set(it.get("kinds") or [])
        in_wall = bool(kinds & {"door", "window"})
        if it.get("inWall"):
            continue   # its place in the wall is the author's (its hole is cut there)
        on_wall = (it.get("floor") is False) and not in_wall
        if not (in_wall or on_wall):
            continue
        # A hung thing is put against its wall only when the tool places it
        # (its first build): after that its place is the modeler's (a stair
        # flight marked off-the-floor was turned round on every build).
        if on_wall and not it.get("autoPlace"):
            continue
        parts = it.get("parts") or []
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        if not ms:
            continue
        lo, hi = _fit_bbox(ms)
        c = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, 0.0))
        best = None
        for a, b in segs:
            d_ = (b - a)
            L_ = d_.length
            if L_ < 0.2:
                continue
            dn = d_ / L_
            t_ = max(0.0, min(L_, (c - a).dot(dn)))
            foot = a + dn * t_
            dist = (c - foot).length
            if best is None or dist < best[0]:
                # The wall's NORMAL toward the room (the vector to the room's
                # centre is diagonal in a long room: a door turned -125 deg).
                nrm_ = Vector((-dn.y, dn.x, 0.0))
                if nrm_.dot(cen - foot) < 0:
                    nrm_ = -nrm_
                best = (dist, foot, nrm_)
        # A door / window always goes IN its nearest wall; a hung thing only when near one.
        if best is None or (best[0] > 2.5 and not in_wall):
            continue
        _, foot, inward = best
        # Turned to the wall (its front, +y, into the room) only when it is a
        # door / window or a FLAT hung thing (lamp, sconce, shelf, picture):
        # never a bulky piece (a stair flight) that merely does not touch the floor.
        lo_t, hi_t = _fit_bbox(ms)
        flat_ = min(hi_t.x - lo_t.x, hi_t.y - lo_t.y) < 0.5
        if inward.length > 0 and (in_wall or flat_):
            want = math.atan2(inward.y, inward.x) - math.pi / 2
            delta = (want - _item_yaw(it, roots, parts) + math.pi) % (2 * math.pi) - math.pi
            if abs(delta) > math.radians(1):
                _turn_group(roots, ms, delta)
                _record_turn(it, parts, delta, ms)
                lo, hi = _fit_bbox(ms)
                c = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, 0.0))
        depth_half = 0.5 * min(hi.x - lo.x, hi.y - lo.y)
        target = foot + inward * (0.02 if in_wall else depth_half + 0.02)
        mv = Vector((target.x - c.x, target.y - c.y, 0.0))
        if mv.length < 0.01:
            continue
        _fit_apply(roots, [1.0, 1.0, 1.0], mv)
        name = str(it.get("item") or "")
        f = FIXES_OUT.get(name)
        if f:
            f["move"] = [round(f["move"][0] + mv.x, 4), round(f["move"][1] + mv.y, 4), f["move"][2]]
        else:
            FIXES_OUT[name] = {"parts": list(parts), "scale": [1.0, 1.0, 1.0], "move": [round(mv.x, 4), round(mv.y, 4), 0.0],
                               "pivot": [round(c.x - 0.0, 4), round(c.y, 4), round(lo.z, 4)]}
        AUTO_FIT.append({"item": name, "onWall": [round(mv.x, 2), round(mv.y, 2)]})


def _cut_openings(pid, t):
    """A door or a window in a room wall is a HOLE in it: without one the
    wall stands solid behind the glass (no view through, the glass on the
    wall's plane flickers). Each is cut out of its nearest wall, 2 cm inside
    its own outline (its frame covers the cut)."""
    walls = [o for o in bpy.data.objects if o.type == "MESH" and o.name.lower().startswith(pid.lower() + "_")
             and o.name.lower().endswith("_wall")]
    if not walls:
        return
    dg = bpy.context.evaluated_depsgraph_get()
    for it in CHECK:
        recess = bool(it.get("inWall")) and not (set(it.get("kinds") or []) & {"door", "window"})
        if not (set(it.get("kinds") or []) & {"door", "window"}) and not recess:
            continue
        ms = _fit_meshes(_fit_roots(it.get("parts") or []))
        if not ms:
            continue
        pts = []
        for o in ms:
            eo = o.evaluated_get(dg)
            me = eo.to_mesh()
            pts += [eo.matrix_world @ v.co for v in me.vertices]
            eo.to_mesh_clear()
        if len(pts) < 4:
            continue
        cen = sum(pts, Vector((0, 0, 0))) / len(pts)
        best = None
        for w in walls:
            M3 = w.matrix_world.to_3x3()
            u = (M3 @ Vector((1, 0, 0))).normalized()
            n = (M3 @ Vector((0, 1, 0))).normalized()
            d_ = abs((cen - w.matrix_world.translation).dot(n))
            half = (M3 @ Vector((1, 0, 0))).length / 2
            if abs((cen - w.matrix_world.translation).dot(u)) > half + 0.1:
                continue
            if best is None or d_ < best[0]:
                best = (d_, w, u, n)
        if best is None or best[0] > t + 0.4:
            continue
        _, w, u, n = best
        org = w.matrix_world.translation
        us = [(p - org).dot(u) for p in pts]
        zs = [p.z for p in pts]
        u0, u1 = min(us) + 0.02, max(us) - 0.02
        z0, z1 = min(zs) + 0.02, max(zs) - 0.02
        if z0 < 0.1:
            z0 = -0.2
        if u1 - u0 < 0.15 or z1 - z0 < 0.15:
            continue
        c_ = org + u * ((u0 + u1) / 2)
        thick_ = t * 4 + 0.2
        if recess:
            # A recess: only as deep as the piece goes into the wall (a
            # niche, not a hole through to the street).
            ns_ = [(p - org).dot(n) for p in pts]
            n0, n1 = min(ns_), max(ns_)
            c_ = c_ + n * ((n0 + n1) / 2)
            thick_ = max(0.02, n1 - n0 - 0.01)
        cut = bpy.data.objects.new("_cut", bpy.data.meshes.new("_cut"))
        bm = _bm.new()
        _bm.ops.create_cube(bm, size=1.0)
        bm.to_mesh(cut.data)
        bm.free()
        bpy.context.scene.collection.objects.link(cut)
        cut.matrix_world = (Matrix.Translation(Vector((c_.x, c_.y, (z0 + z1) / 2)))
                            @ Matrix.Rotation(math.atan2(u.y, u.x), 4, "Z")
                            @ Matrix.Diagonal((u1 - u0, thick_, z1 - z0, 1.0)))
        mod = w.modifiers.new("opening", "BOOLEAN")
        mod.operation = "DIFFERENCE"
        mod.object = cut
        try:
            mod.solver = "EXACT"
        except Exception:
            pass
        bpy.context.view_layer.update()
        with bpy.context.temp_override(object=w, active_object=w, selected_objects=[w]):
            bpy.ops.object.modifier_apply(modifier=mod.name)
        bpy.data.objects.remove(cut, do_unlink=True)
        AUTO_FIT.append({"item": str(it.get("item")), "opening": w.name})


def _room_from_back(pid, back, ri=0, vp=None):
    """THE ROOM FROM THE PHOTO'S OWN CORNERS (25/11/2026, "Tour Into the
    Picture"): the modeler marks where the BACK wall meets the floor (left,
    right) and the ceiling (left, right) on the photo. Through the photo
    camera: the floor corners are where those rays meet the floor, the back
    wall stands on them, the ceiling is where the top corners' rays meet that
    wall, and the side walls run square to it toward (and behind) the camera.
    The grid then lies on the photo's real crossings by construction."""
    try:
        fl, fr, cl, cr = [(float(p[0]), float(p[1])) for p in back[:4]]
    except Exception:
        return None
    def floor_hit(u, v):
        P_, d_ = _ray(ri, u, v)
        if d_.z >= -1e-4:
            return None
        return P_ + d_ * (-P_.z / d_.z)
    A, B = floor_hit(*fl), floor_hit(*fr)
    if A is None or B is None or (B - A).length < 0.5:
        return None
    P0 = REF_CAMS[ri]["obj"].matrix_world.translation
    if vp is not None:
        pass  # the lens is already shifted to it (_camera_shift_to_vp, before anything is placed)
    A.z = 0.0; B.z = 0.0
    if vp is not None:
        # The room runs TOWARD the photo's vanishing point (where the floor
        # joints, the wall bases and the beams meet): its depth axis is that
        # ray, the back wall square to it through the marked corners.
        _P, dv = _ray(ri, float(vp[0]), float(vp[1]))   # straight ahead now
        axis = Vector((dv.x, dv.y, 0.0))
        if axis.length > 1e-6:
            axis.normalize()
            inward = -axis
            along = Vector((-inward.y, inward.x, 0.0))
            mid = (A + B) / 2
            half = abs((B - A).dot(along)) / 2
            sgn = 1 if (B - A).dot(along) > 0 else -1
            A, B = mid - along * half * sgn, mid + along * half * sgn
        else:
            vp = None
    if vp is None:
        along = (B - A).normalized()
        inward = Vector((-along.y, along.x, 0.0))
    if inward.dot(Vector((P0.x - A.x, P0.y - A.y, 0.0))) < 0:
        inward = -inward   # from the back wall toward the camera
    def ceil_h(u, v, base):
        P_, d_ = _ray(ri, u, v)
        # where the ray meets the back wall's plane (through A, normal inward)
        den = d_.dot(inward)
        if abs(den) < 1e-6:
            return None
        t_ = (base - P_).dot(inward) / den
        return (P_ + d_ * t_).z if t_ > 0 else None
    hs = [h for h in (ceil_h(*cl, A), ceil_h(*cr, A)) if h and h > 0.5]
    H = float(sum(hs) / len(hs)) if hs else 3.0
    # Front: behind the camera.
    depth = (Vector((P0.x - A.x, P0.y - A.y, 0.0))).dot(inward) + 0.8
    lf, lb, rb, rf = A + inward * depth, A, B, B + inward * depth
    return {"corners": [[lf.x, lf.y], [lb.x, lb.y], [rb.x, rb.y], [rf.x, rf.y]], "height": round(H, 3)}


def _room_from_args(pid):
    """THE ROOM AT THE MODELER'S SIZE (26/11/2026): its width, depth and height
    as the room line gives them (the kit room built from them), fixed in the
    world — front wall 0.8 m behind the origin, running toward +y, centred on
    x 0 — so the camera, not the room, adapts to the photo."""
    objs = [o for o in bpy.data.objects if o not in _wrapper_objs and o.type == "MESH" and o.name.lower().startswith(pid.lower())]
    if not objs:
        return None
    lo, hi = _fit_bbox(objs)
    fl = [o for o in objs if o.name.lower().endswith("_floor")]
    if fl:
        flo, fhi = _fit_bbox(fl)
        w, d = fhi.x - flo.x, fhi.y - flo.y
    else:
        w, d = hi.x - lo.x, hi.y - lo.y
    H = hi.z - max(0.0, lo.z)
    if w < 0.5 or d < 0.5 or H < 1.0:
        return None
    y0 = -0.8
    return {"corners": [[-w / 2, y0], [-w / 2, y0 + d], [w / 2, y0 + d], [w / 2, y0]], "height": round(H, 3)}


def _room_planes(pid, planes=None):
    """The room's WALLS on the photo's real planes: the left, right and back
    walls fitted (RANSAC) to the photo's 3D points at their real angle and
    distance, a front wall behind the camera; the kit box's walls removed,
    its floor / ceiling / beams kept. [planes]: walls already fitted (kept
    between builds), else fitted now. Returns the planes, or None."""
    objs = [o for o in bpy.data.objects if o not in _wrapper_objs and o.name.lower().startswith(pid.lower())]
    walls_kit = [o for o in objs if o.type == "MESH" and any(("_%s" % w) in o.name.lower() for w in ("front", "back", "left", "right"))]
    if not walls_kit:
        return None
    if planes is None:
        cl = _room_cloud()
        if cl is None:
            return None
        cam = REF_CAMS[0]["obj"].matrix_world
        C = cam.translation
        R3 = cam.to_3x3()
        Rh = Vector((R3[0][0], R3[1][0], 0.0)).normalized()
        Fh = Vector((-R3[0][2], -R3[1][2], 0.0)).normalized()
        z_top = max(2.2, float(np.percentile(cl[:, 4], 97)))
        mid = (cl[:, 4] > 0.35) & (cl[:, 4] < z_top - 0.35)
        rel = cl[:, 2:4] - np.array([C.x, C.y])
        side = rel @ np.array([Rh.x, Rh.y])
        ahead = rel @ np.array([Fh.x, Fh.y])
        far = ahead > np.percentile(ahead[mid], 70) if mid.any() else ahead > 0
        L = _fit_line(cl[mid & (cl[:, 0] < 0.4) & (side < 0), 2:4])
        Rr = _fit_line(cl[mid & (cl[:, 0] > 0.6) & (side > 0), 2:4])
        if not L or not Rr:
            return None
        # A RECTANGULAR room (nearly every interior): the side walls share one
        # direction (both fits together, well seen in the photo), the back
        # wall square to them at the far points' distance — a free back line
        # caught the arch and the stairwell and came out diagonal.
        dL = L[1] if L[1] @ np.array([Fh.x, Fh.y]) > 0 else -L[1]
        dR = Rr[1] if Rr[1] @ np.array([Fh.x, Fh.y]) > 0 else -Rr[1]
        ax2 = dL * L[2] + dR * Rr[2]
        ax2 = ax2 / max(np.linalg.norm(ax2), 1e-9)
        n2 = np.array([-ax2[1], ax2[0]])
        if n2 @ np.array([Rh.x, Rh.y]) < 0:
            n2 = -n2  # n2 points to the camera's right
        c0 = np.array([C.x, C.y])
        sL, sR = float((L[0] - c0) @ n2), float((Rr[0] - c0) @ n2)
        if not (sL < 0 < sR):
            return None
        tt = (cl[:, 2:4] - c0) @ ax2
        centre = mid & (cl[:, 0] > 0.3) & (cl[:, 0] < 0.7)
        t_back = float(np.percentile(tt[centre], 92)) if centre.any() else float(np.percentile(tt, 92))
        # The back wall stands BEHIND everything on the floor the photo shows:
        # a wall across the room (an arch's) filled the centre of the photo
        # and the back wall came out at the arch, the stair and the barrel
        # behind it left outside the room (25/11/2026, seen on the grid).
        t_items = None
        for it in CHECK:
            kinds_ = set(it.get("kinds") or [])
            if it.get("floor") is False or kinds_ & {"room", "wall", "door", "window", "arch_ring", "light", "lamp"}:
                continue
            ms_ = _fit_meshes(_fit_roots(it.get("parts") or []))
            if not ms_:
                continue
            lo_i, hi_i = _fit_bbox(ms_)
            for x_ in (lo_i.x, hi_i.x):
                for y_ in (lo_i.y, hi_i.y):
                    tv = float((np.array([x_, y_]) - c0) @ ax2)
                    t_items = tv if t_items is None else max(t_items, tv)
        if t_items is not None and t_items + 0.25 > t_back:
            AUTO_FIT.append({"item": "room walls " + pid, "backWallPushed": round(t_items + 0.25 - t_back, 2)})
            t_back = t_items + 0.25
        t_front = -0.8
        # THE ROOM MEASURED ON THE PHOTO ITSELF (25/11/2026: the grid stopped
        # short of the floor in front and of the back wall at the far end —
        # the depth map is unreliable at both ends of an AI image). SAM marks
        # the photo's FLOOR and WALLS; the side walls and the back wall are
        # moved so the room's floor covers every floor pixel the photo shows
        # without reaching into its walls.
        try:
            rm_ = PHOTO_AI.get("roomMasks") or {}
            fl_p = [p_ for p_ in (rm_.get("floor") or []) if os.path.exists(p_)]
            wl_p = [p_ for p_ in (rm_.get("wall") or []) if os.path.exists(p_)]
            if fl_p:
                Wm, Hm = 96, 54
                rc0 = REF_CAMS[0]
                Hm = max(8, int(round(Wm * rc0["h"] / rc0["w"])))
                fl = np.zeros((Hm, Wm), dtype=bool)
                for p_ in fl_p:
                    fl |= _load_gray(p_, Wm, Hm) > 0.5
                wl = np.zeros((Hm, Wm), dtype=bool)
                for p_ in wl_p:
                    wl |= _load_gray(p_, Wm, Hm) > 0.5
                wl &= ~fl
                ts_f, ss_f, ts_w, ss_w = [], [], [], []
                for j in range(Hm):
                    for i in range(Wm):
                        if not (fl[j, i] or wl[j, i]):
                            continue
                        P_, d_ = _ray(0, (i + 0.5) / Wm, (j + 0.5) / Hm)
                        if d_.z >= -1e-4:
                            continue
                        q_ = P_ + d_ * (-P_.z / d_.z)
                        rel_ = np.array([q_.x, q_.y]) - c0
                        tq, sq = float(rel_ @ ax2), float(rel_ @ n2)
                        if fl[j, i]:
                            ts_f.append(tq); ss_f.append(sq)
                        else:
                            ts_w.append(tq); ss_w.append(sq)
                if len(ts_f) > 40:
                    tf, sf = np.array(ts_f), np.array(ss_f)
                    tw, sw = (np.array(ts_w), np.array(ss_w)) if ts_w else (np.zeros(0), np.zeros(0))
                    best_ = None
                    for sL_ in np.arange(sL - 1.5, sL + 1.01, 0.1):
                        inL_f = sf > sL_
                        inL_w = sw > sL_
                        for sR_ in np.arange(sR - 1.0, sR + 1.51, 0.1):
                            if sR_ - sL_ < 1.2:
                                continue
                            in_f = inL_f & (sf < sR_)
                            in_w = inL_w & (sw < sR_)
                            for tb_ in np.arange(t_back - 2.0, t_back + 4.01, 0.2):
                                cov = float((in_f & (tf < tb_)).sum()) / len(tf)
                                bad = float((in_w & (tw < tb_)).sum()) / max(1, len(tf))
                                # Smallest room that covers the floor: a tie goes to the tighter walls.
                                sc_ = cov - 1.0 * bad - 0.002 * ((sR_ - sL_) + tb_)
                                if best_ is None or sc_ > best_[0]:
                                    best_ = (sc_, sL_, sR_, tb_, cov, bad)
                    if best_ is not None:
                        _, sL, sR, tb2, cov_, bad_ = best_
                        AUTO_FIT.append({"item": "room walls " + pid, "fromPhotoFloor": {"covers": round(cov_, 3), "intoWalls": round(bad_, 3),
                                                                                        "back": round(tb2 - t_back, 2)}})
                        t_back = max(tb2, t_items + 0.25) if t_items is not None else tb2
        except Exception as e_:
            print(f"[model3d] room from the photo's floor: {e_}", file=sys.stderr)
        corner = lambda t, s_: (c0 + ax2 * t + n2 * s_)
        lf, lb, rb, rf = corner(t_front, sL), corner(t_back, sL), corner(t_back, sR), corner(t_front, sR)
        planes = {"corners": [[float(v) for v in p_] for p_ in (lf, lb, rb, rf)], "height": round(z_top, 3)}
    # The kit walls' material and thickness carry over.
    mat = walls_kit[0].data.materials[0] if walls_kit[0].data.materials else None
    lo_, hi_ = _fit_bbox([walls_kit[0]])
    t = max(0.12, min(0.6, min(hi_.x - lo_.x, hi_.y - lo_.y)))
    # Floor, ceiling and beams of the kit box go too: rebuilt on the corners.
    floors = [o for o in objs if o.type == "MESH" and o.name.lower().endswith("_floor")]
    ceils = [o for o in objs if o.type == "MESH" and o.name.lower().endswith("_ceiling")]
    beams = [o for o in objs if o.type == "MESH" and "_beam" in o.name.lower()]
    fmat = floors[0].data.materials[0] if floors and floors[0].data.materials else None
    cmat = ceils[0].data.materials[0] if ceils and ceils[0].data.materials else None
    bmat = beams[0].data.materials[0] if beams and beams[0].data.materials else None
    bsz = None
    if beams:
        blo, bhi = _fit_bbox([beams[0]])
        bsz = (min(bhi.x - blo.x, bhi.y - blo.y), bhi.z - blo.z)
    nbeams = len(beams)
    for o in walls_kit + floors + ceils + beams:
        bpy.data.objects.remove(o, do_unlink=True)
    cs = [Vector((c[0], c[1], 0.0)) for c in planes["corners"]]
    H = float(planes["height"])

    def slab(name, z0, z1, mat_, grow):
        cen_ = sum(cs, Vector((0, 0, 0))) / 4
        pts_ = [cen_ + (c - cen_) * 1.0 + (c - cen_).normalized() * grow for c in cs]
        verts = [(q.x, q.y, z0) for q in pts_] + [(q.x, q.y, z1) for q in pts_]
        faces = [(3, 2, 1, 0), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]
        me_ = bpy.data.meshes.new(name)
        me_.from_pydata(verts, [], faces)
        me_.validate()
        # Faces OUTWARD whatever the corners' order (clockwise corners left
        # the floor's top facing down: unlit, and on the plane of every
        # part's base).
        bm_n = _bm.new()
        bm_n.from_mesh(me_)
        _bm.ops.recalc_face_normals(bm_n, faces=bm_n.faces[:])
        bm_n.to_mesh(me_)
        bm_n.free()
        ob_ = bpy.data.objects.new(name, me_)
        bpy.context.scene.collection.objects.link(ob_)
        if mat_ is not None:
            me_.materials.append(mat_)
        return ob_

    if floors:
        slab("%s_floor" % pid, -0.1, 0.0, fmat, t)
    if ceils:
        slab("%s_ceiling" % pid, H, H + 0.12, cmat, t)
    if nbeams and bsz:
        # Beams across the room's width, along its depth (as the kit lays them).
        lf_, lb_, rb_, rf_ = cs
        for k in range(nbeams):
            f_ = (k + 0.5) / nbeams
            a_ = lf_ + (rf_ - lf_) * f_
            b_ = lb_ + (rb_ - lb_) * f_
            seg_ = b_ - a_
            me_ = bpy.data.meshes.new("%s_beam%d" % (pid, k))
            bm_ = _bm.new()
            _bm.ops.create_cube(bm_, size=1.0)
            bm_.to_mesh(me_)
            bm_.free()
            ob_ = bpy.data.objects.new("%s_beam%d" % (pid, k), me_)
            bpy.context.scene.collection.objects.link(ob_)
            if bmat is not None:
                me_.materials.append(bmat)
            mid_b = (a_ + b_) / 2
            ob_.matrix_world = (Matrix.Translation(Vector((mid_b.x, mid_b.y, H - bsz[1] / 2)))
                                @ Matrix.Rotation(math.atan2(seg_.y, seg_.x), 4, "Z")
                                @ Matrix.Diagonal((seg_.length, bsz[0], bsz[1], 1.0)))
    names = ("left", "back", "right", "front")
    for k in range(4):
        a, b = cs[k], cs[(k + 1) % 4]
        seg = b - a
        Lg = seg.length
        if Lg < 0.2:
            continue
        dirv = seg.normalized()
        # Outward = away from the room's centre.
        cen = sum(cs, Vector((0, 0, 0))) / 4
        nrm = Vector((-dirv.y, dirv.x, 0.0))
        if nrm.dot(((a + b) / 2) - cen) < 0:
            nrm = -nrm
        mid_ = (a + b) / 2 + nrm * (t / 2)
        bm = _bm.new()
        _bm.ops.create_cube(bm, size=1.0)
        me = bpy.data.meshes.new("%s_%s_wall" % (pid, names[k]))
        bm.to_mesh(me)
        bm.free()
        ob = bpy.data.objects.new("%s_%s_wall" % (pid, names[k]), me)
        bpy.context.scene.collection.objects.link(ob)
        if mat is not None:
            me.materials.append(mat)
        ang = math.atan2(dirv.y, dirv.x)
        # 3 mm short of the floor and the ceiling, and 5 mm short of the
        # neighbour wall's outer face at each corner: never a face on another
        # one's plane (it flickers, and the final refuses it).
        # Front / back walls 3 mm shorter again than the sides: where they
        # cross at a corner their tops and bottoms are not on one plane.
        sh_ = 0.01 if k % 2 == 0 else 0.03   # tops 1 cm apart: the flicker check buckets by 3 mm
        ob.matrix_world = (Matrix.Translation(Vector((mid_.x, mid_.y, H / 2))) @ Matrix.Rotation(ang, 4, "Z")
                           @ Matrix.Diagonal((Lg + 2 * t - 0.01, t, H - sh_, 1.0)))
    bpy.context.view_layer.update()
    try:
        _square_to_room(cs)
    except Exception as e_:
        print(f"[model3d] square to room: {e_}", file=sys.stderr)
    try:
        _snap_to_walls(cs)
    except Exception as e_:
        print(f"[model3d] snap to walls: {e_}", file=sys.stderr)
    try:
        _cut_openings(pid, t)
    except Exception as e_:
        print(f"[model3d] cut openings: {e_}", file=sys.stderr)
    FIXES_OUT["planes:" + pid] = planes
    ROOM_GEOM[pid] = {"cs": [(c.x, c.y) for c in cs], "H": float(H)}
    AUTO_FIT.append({"item": "room walls " + pid, "planes": planes})
    return planes


def _trace_arches():
    """An arch as the PHOTO draws it, not a textbook semicircle: the inner edge
    of its ring (the intrados) read off its SAM 3 mask column by column,
    projected through the photo camera onto the arch's own plane, becomes the
    arch_ring's "intrados" (folded into its args: it builds that curve)."""
    po = _ns.get("_PART_OBJS") or {}
    for it in CHECK:
        if "arch_ring" not in set(it.get("kinds") or []):
            continue
        ri = int(it.get("ref") or 0)
        bx = it.get("box") or []
        mk = _MASK_ARR.get((ri, it.get("item"), tuple(bx)))
        if mk is None or ri != 0:
            continue
        # The ARCH part itself (never the wall around it: its origin, plane
        # and args are not the arch's).
        pk_ = it.get("partKinds") or {}
        pid = next((p_ for p_, k_ in pk_.items() if k_ == "arch_ring" and po.get(p_)), None)
        if not pid:
            continue
        ob = [o for o in po[pid] if o.name in bpy.data.objects]
        if not ob:
            continue
        M = ob[0].matrix_world
        org = M.translation.copy()
        lx = (M.to_3x3() @ Vector((1, 0, 0))).normalized()
        ny = (M.to_3x3() @ Vector((0, 1, 0))).normalized()
        H_, W_ = mk.shape
        ys, xs = np.nonzero(mk)
        if len(xs) < 50:
            continue
        x0, x1, y0, y1 = xs.min(), xs.max(), ys.min(), ys.max()
        pts = []
        hh = (y1 - y0)
        for c in range(x0, x1 + 1, max(1, (x1 - x0) // 80)):
            col = np.nonzero(mk[:, c])[0]
            if len(col) == 0:
                continue
            # The ring's band in this column, small gaps (mortar, mask noise)
            # bridged; an OPENING is a gap of 25 % of the arch's height or
            # more below it (a pier runs on down: not an opening).
            end = col[0]
            for r_ in col[1:]:
                if r_ - end > 0.04 * hh:
                    break
                end = r_
            below = col[col > end]
            if len(below) and below[0] - end < 0.25 * hh:
                continue
            if end > y1 - 0.12 * hh:
                continue
            u, v = (c + 0.5) / W_, (end + 1.0) / H_
            P_, d_ = _ray(ri, u, v)
            den = d_.dot(ny)
            if abs(den) < 1e-6:
                continue
            t_ = (org - P_).dot(ny) / den
            if t_ <= 0:
                continue
            q = P_ + d_ * t_
            pts.append(((q - org).dot(lx), q.z - org.z))
        if len(pts) < 8:
            continue
        pts.sort()
        # An arch is symmetric: both halves folded together (|x| from its
        # centre), ordered outward and smoothed with a running median: every
        # point kept, so the steep stretch down to the springing survives
        # (a binned average flattens it).
        xc = (pts[0][0] + pts[-1][0]) / 2
        fold = sorted((abs(x - xc), z) for x, z in pts)
        zs = [z for _, z in fold]
        k_ = 3
        med = [float(np.median(zs[max(0, i - k_):i + k_ + 1])) for i in range(len(zs))]
        # Heights only fall outward (no bumps from mortar or mask noise).
        for i in range(1, len(med)):
            med[i] = min(med[i], med[i - 1])
        half = fold[-1][0]
        spring = min(zs[-3:])
        prof = []
        step = max(1, len(fold) // 12)
        for i in range(0, len(fold), step):
            prof.append((fold[i][0], med[i]))
        prof.append((half, min(spring, prof[-1][1])))
        if prof[0][0] > 1e-3:
            prof.insert(0, (0.0, prof[0][1]))
        left = [(-dx, z) for dx, z in reversed(prof)]
        cur = left + prof[1:]
        cur = [(x + xc, z) for x, z in cur]
        width = cur[-1][0] - cur[0][0]
        height = max(z for _, z in cur)
        if width < 0.3 or height < 0.5:
            continue
        # The RING's thickness as the photo shows it: its band at the crown,
        # from the intrados up to the band's top, on the arch's plane.
        ring = None
        try:
            c_px = int(np.clip(np.mean(xs), x0, x1))
            colc = np.nonzero(mk[:, c_px])[0]
            if len(colc):
                P_, d_ = _ray(ri, (c_px + 0.5) / W_, colc[0] / H_)
                den = d_.dot(ny)
                if abs(den) > 1e-6:
                    q = P_ + d_ * ((org - P_).dot(ny) / den)
                    ring = round(max(0.1, min(1.2, (q.z - org.z) - height)), 3)
        except Exception:
            ring = None
        FIXES_OUT["args:" + pid] = {"partId": pid, "partArgs": {
            "intrados": [[round(x, 3), round(z, 3)] for x, z in cur],
            "width": round(width, 3), "height": round(height, 3), **({"ring": ring} if ring else {})}}
        AUTO_FIT.append({"item": str(it.get("item")), "archTraced": len(cur)})


def _inside(pt, poly):
    x, y = pt
    c = False
    for k in range(len(poly)):
        x1, y1 = poly[k]; x2, y2 = poly[(k + 1) % len(poly)]
        if (y1 > y) != (y2 > y) and x < (x2 - x1) * (y - y1) / ((y2 - y1) or 1e-12) + x1:
            c = not c
    return c


def _wall_objs():
    """Every wall of the stage: the rooms' walls and the partition walls."""
    rooms = [x.strip().lower() for x in (args.rooms or "").split(",") if x.strip()]
    parts = [x.strip().lower() for x in (args.wallparts or "").split(",") if x.strip()]
    out = []
    for o in bpy.data.objects:
        if o.type != "MESH" or o in _wrapper_objs:
            continue
        n = o.name.lower()
        if any(n.startswith(r + "_") and "wall" in n for r in rooms) or any(n.startswith(p_) for p_ in parts):
            out.append(o)
    return out


def _verts_inside(ms, wall, margin=0.04, cap=600):
    """How many of the meshes' vertices sit INSIDE the wall by more than [margin]."""
    from mathutils.bvhtree import BVHTree
    dg = bpy.context.evaluated_depsgraph_get()
    ev = wall.evaluated_get(dg)
    tree = BVHTree.FromObject(ev, dg)
    Mi = ev.matrix_world.inverted()
    lo_w = Vector(ev.bound_box[0]); hi_w = Vector(ev.bound_box[6])
    n_in = 0
    for o in ms:
        eo = o.evaluated_get(dg)
        me = eo.to_mesh()
        try:
            vs = me.vertices
            step = max(1, len(vs) // cap)
            for k in range(0, len(vs), step):
                p = Mi @ (eo.matrix_world @ vs[k].co)
                if not all(lo_w[i] - 1e-4 <= p[i] <= hi_w[i] + 1e-4 for i in range(3)):
                    continue
                loc, nrm, _i, d = tree.find_nearest(p)
                if loc is not None and d > margin and (p - loc).dot(nrm) < 0:
                    n_in += 1
        finally:
            eo.to_mesh_clear()
    return n_in


def _apply_faces():
    """WHICH WAY IT FACES, as the modeler read it in the photo (26/11/2026: a
    chair sat back to front and nothing could tell — its rectangle is the
    same either way). faces: camera | away | left | right — its FRONT (+y,
    the kit's convention) turned that way as seen from the photo camera."""
    if not REF_CAMS:
        return
    cam = REF_CAMS[0]["obj"]
    f3 = cam.matrix_world.to_3x3() @ Vector((0, 0, -1))
    fwd = Vector((f3.x, f3.y, 0.0))
    if fwd.length < 1e-6:
        return
    fwd.normalize()
    right = Vector((fwd.y, -fwd.x, 0.0))
    for it in CHECK:
        if not _focus_ok(it):
            continue
        fc = it.get("faces")
        want = {"camera": -fwd, "away": fwd, "left": -right, "right": right}.get(fc)
        if want is None:
            continue
        parts = it.get("parts") or []
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        if not roots or not ms:
            continue
        yx = _group_yaw(roots, parts)            # direction of its local x
        front = yx + math.pi / 2                  # its local +y
        target = math.atan2(want.y, want.x)
        delta = (target - front + math.pi) % (2 * math.pi) - math.pi
        if abs(delta) < math.radians(2):
            continue
        _turn_group(roots, ms, delta)
        _record_turn(it, parts, delta, ms)
        AUTO_FIT.append({"item": str(it.get("item")), "faces": fc, "turned": round(math.degrees(delta), 1)})


def _settle():
    """What the 3D check would refuse, fixed here instead of costing the
    author a whole round: every free piece set ON the floor (not floating,
    not sunk), and pushed back INSIDE the room past each wall it crosses
    (by exactly how far it goes in). Not doors / windows (they go IN their
    wall), not pieces marked inWall (their hole is cut), not wall-hung ones
    (floor False) for the floor. Kept between builds like every auto-fit."""
    if not ROOM_GEOM:
        return
    rg = list(ROOM_GEOM.values())[0]
    cs = [Vector((x, y, 0.0)) for x, y in rg["cs"]]
    cen = sum(cs, Vector((0, 0, 0))) / len(cs)
    room_ids = set(k.lower() for k in ROOM_GEOM) | set(x.strip().lower() for x in (args.rooms or "").split(",") if x.strip())
    wall_parts = set(x.strip().lower() for x in (args.wallparts or "").split(",") if x.strip())
    skip_kinds = {"room", "door", "window", "beam", "light", "lamp", "arch_ring", "wall"}
    dg = bpy.context.evaluated_depsgraph_get()
    for it in CHECK:
        if not _focus_ok(it):
            continue
        kinds = set(it.get("kinds") or [])
        if kinds & skip_kinds or it.get("inWall"):
            continue
        parts = [p_ for p_ in (it.get("parts") or []) if str(p_).lower() not in room_ids and str(p_).lower() not in wall_parts]
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        if not ms:
            continue
        pts = []
        for o in ms:
            eo = o.evaluated_get(dg)
            me = eo.to_mesh()
            vs = me.vertices
            step = max(1, len(vs) // 400)
            pts += [eo.matrix_world @ vs[k].co for k in range(0, len(vs), step)]
            eo.to_mesh_clear()
        if not pts:
            continue
        mv = Vector((0.0, 0.0, 0.0))
        if it.get("floor") is not False:
            z0 = min(p.z for p in pts)
            if abs(z0) > 0.02:
                mv.z = -z0
        # Each wall's inner face is its corner line; push in along its normal.
        for k in range(len(cs)):
            a, b = cs[k], cs[(k + 1) % len(cs)]
            d_ = (b - a)
            if d_.length < 0.2:
                continue
            d_.normalize()
            n_in = Vector((-d_.y, d_.x, 0.0))
            if n_in.dot(cen - a) < 0:
                n_in = -n_in
            # How far past this face (on its outer side) the piece reaches.
            pen = max(-((Vector((p.x, p.y, 0.0)) + Vector((mv.x, mv.y, 0.0)) - a).dot(n_in)) for p in pts)
            if pen > 0.01:
                # The piece fits the room on this axis? (else leave it: the
                # check reports it, the author resizes it)
                span = max((Vector((p.x, p.y, 0.0)) - a).dot(n_in) for p in pts) - min((Vector((p.x, p.y, 0.0)) - a).dot(n_in) for p in pts)
                room_w = max((c - a).dot(n_in) for c in cs)
                if span > room_w - 0.04:
                    continue
                mv += n_in * (pen + 0.015)
        if mv.length < 0.01:
            continue
        lo, hi = _fit_bbox(ms)
        _fit_apply(roots, [1.0, 1.0, 1.0], mv)
        name = str(it.get("item") or "")
        f = FIXES_OUT.get(name)
        if f:
            f["move"] = [round(f["move"][0] + mv.x, 4), round(f["move"][1] + mv.y, 4), round(f["move"][2] + mv.z, 4)]
        else:
            FIXES_OUT[name] = {"parts": list(parts), "scale": [1.0, 1.0, 1.0], "move": [round(mv.x, 4), round(mv.y, 4), round(mv.z, 4)],
                               "pivot": [round((lo.x + hi.x) / 2, 4), round((lo.y + hi.y) / 2, 4), round(lo.z, 4)]}
        AUTO_FIT.append({"item": name, "settled": [round(mv.x, 2), round(mv.y, 2), round(mv.z, 2)]})


def _sanity():
    """Does the stage make sense from EVERY side, not just the photo's? The
    photo camera forgives a table floating 30 cm up (it slides along its own
    ray), a stair through the side wall, a door walled in behind another
    wall, two pieces inside each other. Checked in 3D, mesh against mesh:
    on the floor, inside the walls, under the ceiling, doors and windows
    opening into the room, nothing inside another piece."""
    out = []
    rooms = list(ROOM_GEOM.values())
    room_ids = set(k.lower() for k in ROOM_GEOM) | set(x.strip().lower() for x in (args.rooms or "").split(",") if x.strip())
    wall_parts = set(x.strip().lower() for x in (args.wallparts or "").split(",") if x.strip())
    walls = _wall_objs()
    skip_kinds = {"room", "door", "window", "beam", "light", "lamp"}
    cam_p = REF_CAMS[0]["obj"].matrix_world.translation.copy() if REF_CAMS else None
    dg = bpy.context.evaluated_depsgraph_get()
    boxes = []
    for it in CHECK:
        parts = [p_ for p_ in (it.get("parts") or []) if str(p_).lower() not in room_ids and str(p_).lower() not in wall_parts]
        if not parts:
            continue
        kinds = set(it.get("kinds") or [])
        ms = _fit_meshes(_fit_roots(parts))
        if not ms:
            continue
        lo, hi = _fit_bbox(ms)
        name = str(it.get("item"))
        free = not (kinds & skip_kinds) and it.get("floor") is not False
        if free and lo.z > 0.05:
            out.append({"item": name, "problem": "FLOATING %.2f m above the floor" % lo.z})
        if free and lo.z < -0.05:
            out.append({"item": name, "problem": "SUNK %.2f m into the floor" % -lo.z})
        for rg in rooms:
            cen = ((lo.x + hi.x) / 2, (lo.y + hi.y) / 2)
            if not _inside(cen, rg["cs"]) and not (kinds & {"door", "window"}) and not it.get("inWall"):
                out.append({"item": name, "problem": "OUTSIDE the room (beyond its walls)"})
            if hi.z > rg["H"] + 0.03 and not (kinds & {"beam"}):
                out.append({"item": name, "problem": "goes THROUGH the ceiling (top %.2f m, ceiling %.2f m)" % (hi.z, rg["H"])})
        own = set(o.name for o in ms)
        if not (kinds & {"door", "window"}) and not it.get("inWall"):
            # THROUGH a wall: its own vertices inside the wall's solid.
            for w in walls:
                if w.name in own:
                    continue
                wl, wh = _fit_bbox([w])
                if wh.x < lo.x or wl.x > hi.x or wh.y < lo.y or wl.y > hi.y or wh.z < lo.z or wl.z > hi.z:
                    continue
                n_in = _verts_inside(ms, w)
                if n_in >= 3:
                    out.append({"item": name, "problem": "goes THROUGH the wall %s" % w.name})
        elif cam_p is not None:
            # A door / window must OPEN INTO the room: from its face toward
            # the room (the photo camera stands in it) nothing but air for 1 m.
            c_ = (lo + hi) / 2
            # Out through its FACE (perpendicular to its wall), on the room's
            # side (where the photo camera stands).
            to_cam = Vector((cam_p.x - c_.x, cam_p.y - c_.y, 0.0))
            fy = ms[0].matrix_world.to_3x3() @ Vector((0, 1, 0))
            fx = ms[0].matrix_world.to_3x3() @ Vector((1, 0, 0))
            # the face normal = the thin horizontal axis of the part
            ext_ = hi - lo
            d_ = Vector((fy.x, fy.y, 0.0)) if abs(fy.x) * ext_.x + abs(fy.y) * ext_.y <= abs(fx.x) * ext_.x + abs(fx.y) * ext_.y else Vector((fx.x, fx.y, 0.0))
            if d_.dot(to_cam) < 0:
                d_ = -d_
            if d_.length > 1e-3:
                d_.normalize()
                o_ = c_ + d_ * 0.02
                wall_names = set(w.name for w in walls)
                for _k in range(16):
                    left_ = 1.2 - (o_ - c_).length
                    if left_ <= 0:
                        break
                    h_, l_, _n, _i, ob_, _m = scn.ray_cast(dg, o_, d_, distance=left_)
                    if not h_ or ob_ is None:
                        break
                    nm_ = (ob_.original if hasattr(ob_, "original") else ob_).name
                    if nm_ in wall_names and nm_ not in own:
                        out.append({"item": name, "problem": "WALLED IN: %s stands between it and the room (%.2f m in front of it)" % (nm_, (l_ - c_).length)})
                        break
                    o_ = l_ + d_ * 0.01   # its own leaf, a chair in front: look past it
        if not (kinds & ({"arch_ring"} | skip_kinds)):
            boxes.append((name, lo, hi, ms))
    for i in range(len(boxes)):
        for j in range(i + 1, len(boxes)):
            na, la, ha, msa = boxes[i]
            nb, lb, hb, msb = boxes[j]
            ix = min(ha.x, hb.x) - max(la.x, lb.x)
            iy = min(ha.y, hb.y) - max(la.y, lb.y)
            iz = min(ha.z, hb.z) - max(la.z, lb.z)
            if ix <= 0 or iy <= 0 or iz <= 0:
                continue
            va = max(1e-6, (ha - la).x * (ha - la).y * (ha - la).z)
            vb = max(1e-6, (hb - lb).x * (hb - lb).y * (hb - lb).z)
            if ix * iy * iz <= 0.3 * min(va, vb):
                continue
            # Boxes meet all the time where nothing touches (a barrel UNDER a
            # stair's flight, a chair under a table): only SOLID in solid
            # counts, read off the meshes themselves.
            # A share of a part's own vertices buried in the other (a newel
            # post through the first tread, a leg through a rug is joinery).
            def _nv(ms_):
                return max(1, sum(min(len(o.data.vertices), 600) for o in ms_ if o.type == "MESH"))
            try:
                fa = sum(_verts_inside(msa, w_, margin=0.04) for w_ in msb) / _nv(msa)
                fb = sum(_verts_inside(msb, w_, margin=0.04) for w_ in msa) / _nv(msb)
                deep = max(fa, fb)
            except Exception:
                deep = 1.0
            if deep >= 0.3:
                out.append({"item": na, "problem": "INSIDE %s (their volumes overlap %d %%)" % (nb, round(100 * ix * iy * iz / min(va, vb)))})
    return out


LIGHT_SCALE = None
AMBIENT_STRENGTH = 0.35
if (KIND == "set" and not args.simple) or args.autofit:
    if KIND == "set":
        try:
            CAMERA_VERTICALS = _camera_from_verticals(0)
        except Exception as e_:
            print(f"[model3d] camera from verticals: {e_}", file=sys.stderr)
        try:
            _vp0 = next(iter((PHOTO_AI.get("roomVp") or {}).values()), None)
            if _vp0:
                CAMERA_SHIFT = _camera_shift_to_vp(_vp0, 0)
        except Exception as e_:
            print(f"[model3d] lens shift: {e_}", file=sys.stderr)
        # (the camera's height is solved with the rest of it from all the parts: _solve_camera_from_boxes)

    try:
        _auto_fit()
    except Exception as e_:
        print(f"[model3d] auto-fit failed: {e_}", file=sys.stderr)
    for _rid in [x for x in (args.autoroom or "").split(",") if x.strip()]:
        if (PHOTO_AI.get("roomBack") or {}).get(_rid.strip()):
            continue   # sized by its back corners on the photo
        pass   # the room is the modeler's size (26/11/2026): never re-sized from the depth map
    try:
        _trace_arches()
    except Exception as e_:
        print(f"[model3d] trace arches: {e_}", file=sys.stderr)
    # The room's walls on the photo's real planes: fitted once, then kept.
    for _rid in [x for x in (args.roomplanes or "").split(",") if x.strip()]:
        try:
            _bk = (PHOTO_AI.get("roomBack") or {}).get(_rid.strip())
            _vp = (PHOTO_AI.get("roomVp") or {}).get(_rid.strip())
            _pl = _room_from_back(_rid.strip(), _bk, 0, _vp) if _bk else None
            if _pl:
                AUTO_FIT.append({"item": "room walls " + _rid.strip(), "fromBackCorners": _pl})
            else:
                _pl = _room_from_args(_rid.strip())
            _room_planes(_rid.strip(), _pl or FIXES_IN.get("planes:" + _rid.strip()))
        except Exception as e_:
            print(f"[model3d] room planes {_rid}: {e_}", file=sys.stderr)
try:
    _apply_faces()
except Exception as e_:
    print(f"[model3d] faces: {e_}", file=sys.stderr)
_mark("autofit")


def _persp_grid(ri=0, cell=0.5, only=None):
    """THE PHOTO'S PERSPECTIVE GRID (25/11/2026, user: "una cuadrícula en
    perspectiva … en el suelo, en las paredes, en el techo"): equal cells of
    [cell] m on the fitted room's floor, each wall and the ceiling, projected
    through the photo camera. Drawn over the photo, the same cell is the same
    size everywhere in the room, near or far: every part's size reads against
    the others by counting cells. Polylines in photo coords (0..1, y down)."""
    from bpy_extras.object_utils import world_to_camera_view
    if not ROOM_GEOM or ri >= len(REF_CAMS):
        return None
    rc = REF_CAMS[ri]
    scn.render.resolution_x, scn.render.resolution_y = int(rc["w"]), int(rc["h"])
    cam = rc["obj"]
    P0 = cam.matrix_world.translation
    out = []

    def poly(pts, kind, major, label=None):
        seg = []
        for p in pts:
            q = world_to_camera_view(scn, cam, p)
            if q.z > 0.05 and -0.5 < q.x < 1.5 and -0.5 < q.y < 1.5:
                seg.append([round(q.x, 4), round(1.0 - q.y, 4)])
            else:
                if len(seg) > 1:
                    out.append({"k": kind, "m": major, "p": seg, **({"l": label} if label else {})})
                seg = []
        if len(seg) > 1:
            out.append({"k": kind, "m": major, "p": seg, **({"l": label} if label else {})})

    def line(a, b, kind, major, label=None, n=24):
        poly([a + (b - a) * (i / n) for i in range(n + 1)], kind, major, label)

    for rid, g in ROOM_GEOM.items():
        cs = [Vector((float(c[0]), float(c[1]), 0.0)) for c in g["cs"]]
        H = float(g["H"])
        if len(cs) != 4:
            continue

        def bil(s_, t_, z):
            a = cs[0] + (cs[1] - cs[0]) * s_
            b = cs[3] + (cs[2] - cs[3]) * s_
            p = a + (b - a) * t_
            return Vector((p.x, p.y, z))
        ns = max(1, int(round(max((cs[1] - cs[0]).length, (cs[2] - cs[3]).length) / cell)))
        nt = max(1, int(round(max((cs[3] - cs[0]).length, (cs[2] - cs[1]).length) / cell)))
        fwd_ = cam.matrix_world.to_3x3() @ Vector((0, 0, -1))
        fwd_ = Vector((fwd_.x, fwd_.y, 0)).normalized()

        def fl_line(a, b, kind, major):
            # A floor line ACROSS the view carries its distance from the camera.
            dv = Vector((b.x - a.x, b.y - a.y, 0))
            across = dv.length > 1e-6 and abs(dv.normalized().dot(fwd_)) < 0.5
            lab = None
            if kind == "floor" and major and across:
                mid = (a + b) / 2
                lab = "%.1f m" % (Vector((mid.x - P0.x, mid.y - P0.y, 0)).dot(fwd_))
            line(a, b, kind, major, lab)
        for z, kind in ((0.0, "floor"), (H, "ceiling")):
            for i in range(ns + 1):
                fl_line(bil(i / ns, 0, z), bil(i / ns, 1, z), kind, i % 2 == 0)
            for j in range(nt + 1):
                fl_line(bil(0, j / nt, z), bil(1, j / nt, z), kind, j % 2 == 0)
        nh = max(1, int(round(H / cell)))
        for k in range(4):
            a0, b0 = cs[k], cs[(k + 1) % 4]
            nw = max(1, int(round((b0 - a0).length / cell)))
            for i in range(nw + 1):
                p = a0 + (b0 - a0) * (i / nw)
                line(Vector((p.x, p.y, 0)), Vector((p.x, p.y, H)), "wall", i % 2 == 0, n=8)
            for j in range(nh + 1):
                z = H * j / nh
                line(Vector((a0.x, a0.y, z)), Vector((b0.x, b0.y, z)), "wall", j % 2 == 0,
                     ("%.1f m" % z) if (j % 2 == 0 and k == 0) else None)
    # Each inventory part's 3D box, drawn on the same grid: its footprint on
    # the floor cells and its height against the walls, with its measures.
    items = []
    for it in CHECK:
        kinds_ = set(it.get("kinds") or [])
        if kinds_ & {"room"} or (only is not None and str(it.get("item") or "") not in only):
            continue
        ms_ = _fit_meshes(_fit_roots(it.get("parts") or []))
        if not ms_:
            continue
        # Its box in the ROOM's axes (a room turned off the world axes).
        cs0 = None
        for g_ in ROOM_GEOM.values():
            cs0 = [Vector((float(c[0]), float(c[1]), 0.0)) for c in g_["cs"]]
            break
        ax1 = (cs0[1] - cs0[0]).normalized() if cs0 else Vector((1, 0, 0))
        ax2 = Vector((-ax1.y, ax1.x, 0))
        dg_ = bpy.context.evaluated_depsgraph_get()
        us_, vs_, zs_ = [], [], []
        for o in ms_:
            ev = o.evaluated_get(dg_)
            for c in ev.bound_box:
                w = ev.matrix_world @ Vector(c)
                us_.append(w.dot(ax1)); vs_.append(w.dot(ax2)); zs_.append(w.z)
        u0, u1, v0, v1, z0, z1 = min(us_), max(us_), min(vs_), max(vs_), min(zs_), max(zs_)
        P = lambda u, v, z: ax1 * u + ax2 * v + Vector((0, 0, z))
        bot = [P(u0, v0, z0), P(u1, v0, z0), P(u1, v1, z0), P(u0, v1, z0)]
        top = [Vector((p.x, p.y, z1)) for p in bot]
        n0 = len(out)
        for k in range(4):
            line(bot[k], bot[(k + 1) % 4], "item", True, n=8)
            line(top[k], top[(k + 1) % 4], "item", True, n=8)
            line(bot[k], top[k], "item", True, n=4)
        if len(out) > n0:
            c_ = sum(bot, Vector((0, 0, 0))) / 4
            dist = Vector((c_.x - P0.x, c_.y - P0.y, 0)).length
            nm = str(it.get("item") or "")
            out[n0]["l"] = nm[:28]
            # The room's first edge runs INTO the view (front-left to back-left):
            # u = depth, v = across. Size as [width across, depth, height].
            items.append({"item": nm, "size": [round(v1 - v0, 2), round(u1 - u0, 2), round(z1 - z0, 2)],
                          "base": round(z0, 2), "dist": round(dist, 2)})
    return {"cell": cell, "lines": out, "items": items}


try:
    if not args.simple:
        _settle()
except Exception as e_:
    print(f"[model3d] settle: {e_}", file=sys.stderr)
if KIND == "set" and REF_CAMS and not args.simple:
    try:
        CAMERA_SOLVE = _solve_camera_from_boxes(0)
    except Exception as e_:
        print(f"[model3d] camera solve: {e_}", file=sys.stderr)
    try:
        PHOTO_CAMERA = _photo_camera_dict(0)
    except Exception as e_:
        print(f"[model3d] photo camera: {e_}", file=sys.stderr)
SANITY = []
try:
    SANITY = _sanity()
except Exception as e_:
    print(f"[model3d] sanity: {e_}", file=sys.stderr)
def _check_3d(ri=0):
    """IS EACH PART RIGHT IN 3D, not only through the photo camera?
    (25/11/2026: parts whose rectangle fitted the photo were a 3 m door 8 m
    deep, a stair flight floating, a door turned across the room — "todo
    mal" from the side.) Per inventory item: issues in words, and edgeOn
    when its width is seen edge-on from the photo (then its width cannot be
    judged from the photo and is not)."""
    out = {}
    if not REF_CAMS:
        return out
    cam = REF_CAMS[ri]["obj"]
    P0 = cam.matrix_world.translation
    g = next(iter(ROOM_GEOM.values()), None)
    cs = [Vector((float(c[0]), float(c[1]), 0.0)) for c in g["cs"]] if g else None
    Hroom = float(g["H"]) if g else None
    poly = [(c.x, c.y) for c in cs] if cs else None
    segs = [(cs[k], cs[(k + 1) % 4]) for k in range(4)] if cs else []
    boxes = {}
    for it in CHECK:
        ms_ = _fit_meshes(_fit_roots(it.get("parts") or []))
        if ms_:
            boxes[str(it.get("item") or "")] = _fit_bbox(ms_)
    LIM = {"door": ((0.55, 2.5), (1.5, 3.1)), "window": ((0.25, 2.6), (0.25, 2.6)), "stairs": ((0.5, 2.2), (0.3, 4.0)),
           "table": ((0.4, 4.0), (0.4, 1.2)), "chair": ((0.3, 0.9), (0.6, 1.4)), "barrel": ((0.3, 1.4), (0.4, 1.6))}
    for it in CHECK:
        name = str(it.get("item") or "")
        kinds = set(it.get("kinds") or [])
        if kinds & {"room", "light", "lamp"} or name not in boxes:
            continue
        parts = it.get("parts") or []
        roots = _fit_roots(parts)
        ms = _fit_meshes(roots)
        lo, hi = boxes[name]
        iss = []
        c = Vector(((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, 0.0))
        # Its own axes: width along its x, measured on its corners.
        yaw = _group_yaw(roots, parts) if roots else 0.0
        ax = Vector((math.cos(yaw), math.sin(yaw), 0.0))
        ay = Vector((-ax.y, ax.x, 0.0))
        us, vs = [], []
        dg = bpy.context.evaluated_depsgraph_get()
        for o in ms:
            ev = o.evaluated_get(dg)
            for q in ev.bound_box:
                w = ev.matrix_world @ Vector(q)
                us.append(w.dot(ax)); vs.append(w.dot(ay))
        width, depth, height = max(us) - min(us), max(vs) - min(vs), hi.z - lo.z
        main = next((k for k in ("door", "window", "stairs", "table", "chair", "barrel") if k in kinds), None)
        if main in LIM:
            (w0, w1), (h0, h1) = LIM[main]
            wv = min(width, depth) if main == "stairs" else width
            if not (w0 <= wv <= w1):
                iss.append("%.2f wide: not a %s's size (%.1f-%.1f) — its place or its turn is wrong, not its width" % (wv, main, w0, w1))
            if not (h0 <= height <= h1):
                iss.append("%.2f high: not a %s's height (%.1f-%.1f)" % (height, main, h0, h1))
        if Hroom and height > Hroom + 0.05 and main != "stairs":
            iss.append("taller than the room (%.2f > %.2f)" % (height, Hroom))
        if poly and not _inside((c.x, c.y), poly):
            iss.append("outside the room")
        # Doors / windows: IN a wall and along it.
        if kinds & {"door", "window"} and segs and not it.get("inWall"):
            best = None
            for a, b in segs:
                d_ = b - a
                if d_.length < 0.2:
                    continue
                dn = d_.normalized()
                t_ = max(0.0, min(d_.length, (c - a).dot(dn)))
                dist = (c - (a + dn * t_)).length
                if best is None or dist < best[0]:
                    best = (dist, dn)
            if best:
                if best[0] > 0.35:
                    iss.append("%.2f m off its wall (a %s stands IN a wall)" % (best[0], main or "door"))
                ang = math.degrees(math.acos(min(1.0, abs(ax.dot(best[1])))))
                if ang > 15:
                    iss.append("turned %d deg from its wall (it must lie along it)" % round(ang))
        # Floating: a floor item off the floor; an off-floor one touching nothing.
        if it.get("floor") is not False and lo.z > 0.08 and main != "window":
            iss.append("floating %.2f m above the floor" % lo.z)
        if it.get("floor") is False and segs:
            near_wall = min(((c - (a + (b - a).normalized() * max(0.0, min((b - a).length, (c - a).dot((b - a).normalized()))))).length
                             - 0.5 * min(hi.x - lo.x, hi.y - lo.y)) for a, b in segs)
            on_ceiling = Hroom is not None and abs(hi.z - Hroom) < 0.2
            on_part = any(k != name and abs(lo.z - bh.z) < 0.15 and bl.x - 0.1 < c.x < bh.x + 0.1 and bl.y - 0.1 < c.y < bh.y + 0.1
                          for k, (bl, bh) in boxes.items())
            if near_wall > 0.25 and not on_ceiling and not on_part and lo.z > 0.08:
                iss.append("hangs in the air: %.2f m from the nearest wall, not under the ceiling, on nothing" % near_wall)
        # Seen edge-on from the photo: its width is not judged.
        ray = (c + Vector((0, 0, (lo.z + hi.z) / 2)) - P0)
        ray = Vector((ray.x, ray.y, 0.0))
        edge_on = ray.length > 1e-6 and abs(ax.dot(ray.normalized())) > 0.85
        out[name] = {"issues": iss, "edgeOn": bool(edge_on and kinds & {"door", "window"}),
                     "size": [round(width, 2), round(depth, 2), round(height, 2)]}
    return out


CHECK3D = {}
try:
    CHECK3D = _check_3d(0)
except Exception as e_:
    print(f"[model3d] 3D check: {e_}", file=sys.stderr)
PERSP_GRID = None   # no perspective grid (user, 26/11/2026: modelled by eye)
AUTO_COLOURS = 0
if args.autolook and not args.clay and REF_CAMS:
    try:
        AUTO_COLOURS = _auto_colours(0)
    except Exception as e_:
        print(f"[model3d] auto-colours failed: {e_}", file=sys.stderr)
    if KIND == "set":
        try:
            _auto_lights(0)
        except Exception as e_:
            print(f"[model3d] auto-lights failed: {e_}", file=sys.stderr)
_mark("autolook")

# SHAPES FIRST, THEN MATERIALS (19/11/2026). The shapes passes (blocks,
# shapes, detail, assembly) build in plain clay: the review shows only the
# forms. The materials pass generates each material's texture in the colour
# measured on the photo; nothing is painted with the photo's own pixels.
_dressable = [o for o in bpy.data.objects if o not in _wrapper_objs and o.type == "MESH" and o.data.polygons]
try:
    if args.clay:
        _clay_pass(_dressable)
        print("[model3d] clay build: shapes only")
    elif args.simple:
        print("[model3d] simple build: flat colours as scripted")
    else:
        print("[model3d] materials textured:", _texture_pass(_dressable))
except Exception as e:
    print("[model3d] materials pass failed:", e, file=sys.stderr)
bpy.context.view_layer.update()
if args.autolook and not args.clay and KIND == "set" and REF_CAMS:
    try:
        _add_fill_light(0)
    except Exception as e_:
        print(f"[model3d] fill light: {e_}", file=sys.stderr)
    try:
        LIGHT_SCALE = _light_exposure(0)
    except Exception as e_:
        print(f"[model3d] light exposure failed: {e_}", file=sys.stderr)
_mark("textures")


def _focus_render(ri, bx, path, long_side=1400):
    """The model through photo camera ri, ONLY the item's box (+15 %): a
    quick solid render (Workbench, the part's own colours), no review."""
    rc = REF_CAMS[ri]
    w, h = int(rc["w"]), int(rc["h"])
    k = long_side / float(max(w, h))
    x0, y0, x1, y1 = [max(0.0, min(1.0, float(v))) for v in bx]
    mx_, my_ = (x1 - x0) * 0.15 + 0.01, (y1 - y0) * 0.15 + 0.01
    x0, x1 = max(0.0, x0 - mx_), min(1.0, x1 + mx_)
    y0, y1 = max(0.0, y0 - my_), min(1.0, y1 + my_)
    r = scn.render
    r.engine = "BLENDER_WORKBENCH"
    sh = scn.display.shading
    sh.light = "STUDIO"
    sh.color_type = "MATERIAL"
    sh.show_shadows = True
    sh.show_cavity = True
    try:
        scn.view_settings.view_transform = "Standard"
        scn.view_settings.exposure = 0.0
        scn.view_settings.gamma = 1.0
    except Exception:
        pass
    r.resolution_x, r.resolution_y = max(16, int(w * k)), max(16, int(h * k))
    r.resolution_percentage = 100
    r.use_border, r.use_crop_to_border = True, True
    r.border_min_x, r.border_max_x = x0, x1
    r.border_min_y, r.border_max_y = 1.0 - y1, 1.0 - y0
    if hasattr(r.image_settings, "media_type"):  # Blender 5.x
        r.image_settings.media_type = "IMAGE"
    r.image_settings.file_format = "PNG"
    r.filepath = path
    scn.camera = rc["obj"]
    os.makedirs(os.path.dirname(path), exist_ok=True)
    bpy.ops.render.render(write_still=True)
    r.use_border = False
    return {"path": path, "crop": [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]}


def _serve():
    """FOCUS SESSION: the scene stays built; each stdin line is one command
    { id, remove: [part ids], code: <python for the changed parts>, items:
    [inventory items to fit + render], checklist?: [...] }. Each answer is ONE
    stdout line '[focus] {json}'. 'quit' ends it."""
    global _FOCUS
    import traceback as _tb
    print("[focus] " + json.dumps({"ready": True}), flush=True)
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        try:
            cmd = json.loads(line)
        except Exception:
            continue
        if cmd.get("op") == "quit":
            break
        res = {"id": cmd.get("id")}
        t0_ = _time.time()
        try:
            if isinstance(cmd.get("checklist"), list):
                CHECK[:] = cmd["checklist"]
            po = _ns.setdefault("_PART_OBJS", {})
            for pid in cmd.get("remove") or []:
                for o in po.pop(pid, None) or []:
                    try:
                        bpy.data.objects.remove(o, do_unlink=True)
                    except Exception:
                        pass
            code = cmd.get("code") or ""
            if code.strip():
                b_ = set(bpy.data.objects)
                exec(compile(code, "focus-tweak", "exec"), _ns)
                bpy.context.view_layer.update()
                new_ = [o for o in bpy.data.objects if o not in b_ and o.type == "MESH" and o.data.polygons]
                if new_ and not args.clay:
                    try:
                        _texture_pass(new_)
                    except Exception as e_:
                        print(f"[focus] texture: {e_}", file=sys.stderr)
            items = [str(x) for x in (cmd.get("items") or [])]
            FIXES_OUT.clear()
            del AUTO_FIT[:]
            for nm in items:
                FIXES_IN.pop(nm, None)
            _FOCUS = set(items)
            try:
                if items and cmd.get("fit", True):
                    _auto_fit()
                    _apply_faces()
                    for rid_, g_ in list(ROOM_GEOM.items()):
                        cs_ = [Vector((float(c_[0]), float(c_[1]), 0.0)) for c_ in g_["cs"]]
                        _square_to_room(cs_)
                        _snap_to_walls(cs_)
                    _settle()
            finally:
                _FOCUS = None
            fits, renders = {}, {}
            for n_, it in enumerate(CHECK):
                nm = str(it.get("item") or "")
                if nm not in items:
                    continue
                ri = int(it.get("ref") or 0)
                bx = it.get("box") or []
                if ri >= len(REF_CAMS) or len(bx) != 4:
                    continue
                f_ = _part_fit(ri, bx, it.get("parts") or [], nm) or {}
                if isinstance(f_, dict):
                    f_.pop("_shape", None)
                    try:
                        c3_ = _check_3d(0).get(nm) or {}
                        if c3_.get("issues"):
                            f_["issues3d"] = c3_["issues"]
                        if c3_.get("edgeOn"):
                            f_["edgeOn"] = True
                    except Exception as e_:
                        print(f"[focus] 3D check: {e_}", file=sys.stderr)
                fits[nm] = f_
                renders[nm] = _focus_render(ri, bx, os.path.join(args.out, "focus", "%s-%d.png" % (cmd.get("id") or "t", n_)))
            san_ = []
            try:
                san_ = [x for x in _sanity() if str(x.get("item")) in items]
            except Exception:
                pass
            grid_ = None
            res.update({"ok": True, "fits": fits, "renders": renders, "fixes": FIXES_OUT, "autoFit": AUTO_FIT, "grid": grid_,
                        "sanity": san_, "secs": round(_time.time() - t0_, 2)})
        except Exception as e_:
            res.update({"ok": False, "error": "".join(_tb.format_exception(e_))[-1500:]})
        print("[focus] " + json.dumps(res, default=str), flush=True)


if args.serve:
    _serve()
    sys.exit(0)

# The set's own LIGHTS (light(), lamp(light_power=)) are part of the model:
# exported with it, they light it in the review and in every previz scene.
model = [o for o in bpy.data.objects if o not in _wrapper_objs and o.type in ("MESH", "CURVE", "EMPTY", "FONT", "SURFACE", "META", "LIGHT")]
meshes_all = [o for o in model if o.type not in ("EMPTY", "LIGHT")]
# The sky dome is background: never part of the model's size, framing or checks.
meshes = [o for o in meshes_all if not o.get("sky")]
del meshes_all
if not meshes:
    raise RuntimeError("the script built no geometry")
for o in bpy.data.objects:
    if o not in _wrapper_objs and o not in model:
        bpy.data.objects.remove(o, do_unlink=True)


def bbox(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for o in objs:
        ev = o.evaluated_get(dg)
        for c in ev.bound_box:
            w = ev.matrix_world @ Vector(c)
            mn = Vector((min(mn.x, w.x), min(mn.y, w.y), min(mn.z, w.z)))
            mx = Vector((max(mx.x, w.x), max(mx.y, w.y), max(mx.z, w.z)))
    return mn, mx


mn, mx = bbox(meshes)
offset = Vector((0, 0, 0))
if KIND == "object":
    # Centred on x/y, standing on z = 0: the scene places it by its footprint.
    offset = Vector((-(mn.x + mx.x) / 2, -(mn.y + mx.y) / 2, -mn.z))
    if offset.length > 1e-4:
        for o in model:
            if o.parent is None or o.parent not in model:
                o.location += offset
        for rc in REF_CAMS:
            rc["obj"].location += offset
        bpy.context.view_layer.update()
        mn, mx = mn + offset, mx + offset
dims = mx - mn

def _z_fighting(objs, tol=0.003, min_area=0.0004, cap=12):
    """Faces of DIFFERENT objects lying on the same plane, facing the same
    way and overlapping: the renderer cannot tell which is in front, so they
    flicker in stripes as the camera moves. Returns the worst overlaps."""
    dg_ = bpy.context.evaluated_depsgraph_get()
    buckets = {}
    for o in objs:
        if o.type != "MESH":
            continue
        ev = o.evaluated_get(dg_)
        me = ev.to_mesh()
        try:
            mw = ev.matrix_world
            nm = mw.to_3x3().inverted_safe().transposed()
            for poly in me.polygons:
                if poly.area < 1e-6:
                    continue
                n = (nm @ poly.normal).normalized()
                pts = [mw @ me.vertices[v].co for v in poly.vertices]
                d = n.dot(pts[0])
                key = (round(n.x, 2) + 0.0, round(n.y, 2) + 0.0, round(n.z, 2) + 0.0, round(d / tol))
                ax = max(range(3), key=lambda i: abs(n[i]))
                u_, v_ = [i for i in range(3) if i != ax]
                p2 = [(p[u_], p[v_]) for p in pts]
                if (p2[1][0] - p2[0][0]) * (p2[2][1] - p2[0][1]) - (p2[1][1] - p2[0][1]) * (p2[2][0] - p2[0][0]) < 0:
                    p2.reverse()
                xs, ys = [q[0] for q in p2], [q[1] for q in p2]
                buckets.setdefault(key, []).append((o.name, p2, (min(xs), min(ys), max(xs), max(ys)), n, d, ax))
        finally:
            ev.to_mesh_clear()

    def clip(subj, clipper):
        out = subj
        for i in range(len(clipper)):
            a, b = clipper[i], clipper[(i + 1) % len(clipper)]
            inp, out = out, []
            if not inp:
                break
            side = lambda p: (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
            for j in range(len(inp)):
                cur, prv = inp[j], inp[j - 1]
                sc, sp = side(cur), side(prv)
                if sc >= 0:
                    if sp < 0:
                        t = sp / (sp - sc)
                        out.append((prv[0] + t * (cur[0] - prv[0]), prv[1] + t * (cur[1] - prv[1])))
                    out.append(cur)
                elif sp >= 0:
                    t = sp / (sp - sc)
                    out.append((prv[0] + t * (cur[0] - prv[0]), prv[1] + t * (cur[1] - prv[1])))
        return out

    def area(poly):
        return abs(sum(poly[i][0] * poly[i - 1][1] - poly[i - 1][0] * poly[i][1] for i in range(len(poly)))) / 2

    found = {}
    keys = list(buckets.keys())
    for key in keys:
        # The neighbouring plane bucket too: two faces 1 mm apart straddle a boundary.
        near = buckets[key] + buckets.get(key[:3] + (key[3] + 1,), [])
        names = {f[0] for f in near}
        if len(names) < 2:
            continue
        near.sort(key=lambda f: f[2][0])
        for i, fa in enumerate(near):
            for fb in near[i + 1:]:
                if fb[2][0] >= fa[2][2]:
                    break
                if fa[0] == fb[0] or fa[5] != fb[5] or abs(fa[4] - fb[4]) > tol:
                    continue
                if fb[2][1] >= fa[2][3] or fa[2][1] >= fb[2][3]:
                    continue
                a_ = area(clip(fa[1], fb[1]))
                if a_ < 1e-6:
                    continue
                pair = tuple(sorted((fa[0], fb[0])))
                cx = sum(q[0] for q in fa[1]) / len(fa[1])
                cy = sum(q[1] for q in fa[1]) / len(fa[1])
                rec = found.setdefault((pair, key), {"area": 0.0, "at": None, "normal": fa[3], "key": key})
                rec["area"] += a_
                if rec["at"] is None:
                    ax = fa[5]
                    u_, v_ = [k for k in range(3) if k != ax]
                    p3 = [0.0, 0.0, 0.0]
                    p3[u_], p3[v_] = cx, cy
                    n = fa[3]
                    p3[ax] = (fa[4] - n[u_] * cx - n[v_] * cy) / n[ax]
                    rec["at"] = p3
    def covered(key, at, names):
        """A third object's face on the same plane, facing the other way and
        under [at] (a frame's foot on the floor): never seen, never flickers."""
        nk = (-key[0] + 0.0, -key[1] + 0.0, -key[2] + 0.0)
        for dk in (-1, 0, 1):
            for f in buckets.get(nk + (-key[3] + dk,), []):
                if f[0] in names:
                    continue
                u_, v_ = [k for k in range(3) if k != f[5]]
                q = (at[u_], at[v_])
                pg = f[1]
                if all((pg[i][0] - pg[i - 1][0]) * (q[1] - pg[i - 1][1]) - (pg[i][1] - pg[i - 1][1]) * (q[0] - pg[i - 1][0]) >= -1e-9
                       for i in range(len(pg))):
                    return True
        return False
    out = [{"a": k[0][0], "b": k[0][1], "areaM2": round(v["area"], 4), "at": [round(c, 3) for c in v["at"]],
            "facing": [round(c, 2) for c in v["normal"]]}
           for k, v in found.items() if v["area"] >= min_area and not covered(v["key"], v["at"], k[0])]
    out.sort(key=lambda r: -r["areaM2"])
    return out[:cap]


def _stretched_textures(objs, ratio=3.0, min_area=0.05, cap=12):
    """Faces whose image texture is stretched: one way it gets many times
    more image pixels per metre than the other (a photo laid on a floor or a
    roof the photo saw almost edge-on). From the photo's own point it looks
    right; from anywhere else it is streaks and blocks. Per object and
    material: the stretched area and the worst stretch."""
    import numpy as np
    dg_ = bpy.context.evaluated_depsgraph_get()

    def tex_of(mat):
        """(image, uv map name or None) feeding the material's colour."""
        if not mat or not mat.use_nodes or not mat.node_tree:
            return None
        # The set's camera projection lays the photo on surfaces seen at an
        # angle ON PURPOSE (from the photo's point of view the set is the
        # photo): not a defect to fix.
        if KIND == "set" and mat.name.startswith("photo_proj_") and not args.no_dress:
            return None
        for n_ in mat.node_tree.nodes:
            if n_.type == "TEX_IMAGE" and n_.image is not None and n_.image.size[0] > 1:
                uvn = None
                for l_ in n_.inputs["Vector"].links:
                    if l_.from_node.type == "UVMAP":
                        uvn = l_.from_node.uv_map or None
                return n_.image, uvn
        return None

    found = {}
    for o in objs:
        if o.type != "MESH":
            continue
        ev = o.evaluated_get(dg_)
        me = ev.to_mesh()
        try:
            if not me.uv_layers:
                continue
            me.calc_loop_triangles()
            mw = ev.matrix_world
            slots = [tex_of(sl.material) for sl in ev.material_slots] or [None]
            for tri in me.loop_triangles:
                t_ = slots[tri.material_index] if tri.material_index < len(slots) else None
                if not t_:
                    continue
                img, uvname = t_
                uvl = me.uv_layers.get(uvname) if uvname else me.uv_layers.active
                if uvl is None:
                    continue
                p = [mw @ me.vertices[v].co for v in tri.vertices]
                e1, e2 = p[1] - p[0], p[2] - p[0]
                n = e1.cross(e2)
                area = n.length / 2
                if area < 1e-5:
                    continue
                ax = e1.normalized()
                ay = n.normalized().cross(ax)
                A = np.array([[e1.dot(ax), e2.dot(ax)], [e1.dot(ay), e2.dot(ay)]])
                w_, h_ = img.size
                u = [uvl.data[li].uv for li in tri.loops]
                B = np.array([[(u[1].x - u[0].x) * w_, (u[2].x - u[0].x) * w_],
                              [(u[1].y - u[0].y) * h_, (u[2].y - u[0].y) * h_]])
                try:
                    J = B @ np.linalg.inv(A)  # image pixels per metre, in the face's plane
                except np.linalg.LinAlgError:
                    continue
                sv = np.linalg.svd(J, compute_uv=False)
                if sv[1] < 1e-9:
                    r_ = 1e9
                else:
                    r_ = float(sv[0] / sv[1])
                if r_ < ratio:
                    continue
                key = (o.name, (ev.material_slots[tri.material_index].material.name
                                if tri.material_index < len(ev.material_slots) and ev.material_slots[tri.material_index].material else ""))
                rec = found.setdefault(key, {"area": 0.0, "worst": 0.0})
                rec["area"] += area
                rec["worst"] = max(rec["worst"], min(r_, 99.0))
        finally:
            ev.to_mesh_clear()
    out = [{"object": k[0], "material": k[1], "areaM2": round(v["area"], 2), "stretch": round(v["worst"], 1)}
           for k, v in found.items() if v["area"] >= min_area]
    out.sort(key=lambda r: -r["areaM2"])
    return out[:cap]


try:
    STRETCHED = _stretched_textures(meshes)
except Exception as e_:
    print(f"[model3d] stretched-texture check failed: {e_}", file=sys.stderr)
    STRETCHED = []

try:
    Z_FIGHT = _z_fighting(meshes)
except Exception as e_:
    print(f"[model3d] z-fighting check failed: {e_}", file=sys.stderr)
    Z_FIGHT = []


# Anchors ON the model: each anchor's 3D point must lie on a surface of the
# model (a room corner, the arch's key, a table corner), never a number
# made up to fit the photo. Distance to the nearest surface, metres.
ANCHORS_OFF = []
try:
    _dg_a = bpy.context.evaluated_depsgraph_get()
    for _ri, _r in enumerate(REFS):
        for _a in (_r.get("anchors") or []):
            _w = _a.get("world")
            if not isinstance(_w, (list, tuple)) or len(_w) < 3:
                continue
            _p = Vector((float(_w[0]), float(_w[1]), float(_w[2]))) + offset  # the script's frame
            _best = 1e9
            for _o in meshes:
                if _o.type != "MESH":
                    continue
                _ev = _o.evaluated_get(_dg_a)
                _inv = _ev.matrix_world.inverted()
                _ok, _loc, _n, _fi = _ev.closest_point_on_mesh(_inv @ _p)
                if _ok:
                    _best = min(_best, ((_ev.matrix_world @ _loc) - _p).length)
            _moved = any(all(lo_[k] - 0.3 <= _p[k] <= hi_[k] + 0.3 for k in range(3)) for lo_, hi_ in _FIT_PREBOXES)
            if _best > 0.12 and not _moved:
                ANCHORS_OFF.append({"ref": _ri, "label": str(_a.get("label") or ""), "offModelM": round(_best, 2) if _best < 1e8 else None})
except Exception as e_:
    print(f"[model3d] anchor check failed: {e_}", file=sys.stderr)

# ─────────────────────────────────────────────── real scale (previz) ──
# The model is built in the PHOTO'S PROPORTIONS (the heights the modeler gave
# set its scale). The previz puts 1.75 m people in it: the exported set is
# scaled AS ONE (walls, pieces, the photo camera, the lights' power) so its
# doors stand ~2.05 m — or, with no door, the photo camera at eye height
# (1.6 m). Nothing changes as the photo camera sees it (25/11/2026).
EXPORT_SCALE = 1.0
# The simple method (9/11) builds at the sizes the agent measured: never
# rescaled (a photo taken from 1.15 m blew a 2.65 m room up x1.39 and every
# scene's blocking landed in the wrong places, 08/12/2026).
if KIND == "set" and REF_CAMS and not args.simple:
    try:
        dh = []
        for it in CHECK:
            if "door" in set(it.get("kinds") or []):
                ms_ = _fit_meshes(_fit_roots(it.get("parts") or []))
                if ms_:
                    lo_d, hi_d = _fit_bbox(ms_)
                    if hi_d.z - lo_d.z > 0.3:
                        dh.append(hi_d.z - lo_d.z)
        cz = REF_CAMS[0]["obj"].matrix_world.translation.z
        k_ = (2.05 / float(np.median(dh))) if dh else (1.6 / cz if cz > 0.3 else 1.0)
        k_ = max(0.5, min(2.5, k_))
        if abs(k_ - 1.0) >= 0.04:
            EXPORT_SCALE = round(k_, 4)
            S_ = Matrix.Scale(EXPORT_SCALE, 4)
            mset_ = set(model)
            for o in model:
                if o.parent is None or o.parent not in mset_:
                    o.matrix_world = S_ @ o.matrix_world
                if o.type == "LIGHT" and o.data.type != "SUN":
                    o.data.energy *= EXPORT_SCALE ** 2
            for rc in REF_CAMS:
                rc["obj"].location = rc["obj"].location * EXPORT_SCALE
            bpy.context.view_layer.update()
            mn, mx = mn * EXPORT_SCALE, mx * EXPORT_SCALE
            dims = mx - mn
            print(f"[model3d] scaled x{EXPORT_SCALE} to real size for the previz")
    except Exception as e_:
        print(f"[model3d] real scale: {e_}", file=sys.stderr)

# ───────────────────────────────────────────────────────────── export ──

for o in bpy.data.objects:
    o.select_set(o in model)
bpy.context.view_layer.objects.active = meshes[0]
glb = os.path.join(OUT, "model.glb")
bpy.ops.export_scene.gltf(filepath=glb, export_format="GLB", use_selection=True, export_apply=True,
                          export_cameras=False, export_lights=True, export_yup=True)

dg = bpy.context.evaluated_depsgraph_get()
tris = 0
mats = set()
for o in meshes:
    ev = o.evaluated_get(dg)
    try:
        me = ev.to_mesh()
        me.calc_loop_triangles()
        tris += len(me.loop_triangles)
        ev.to_mesh_clear()
    except Exception:
        pass
    for s in o.material_slots:
        if s.material:
            mats.add(s.material.name)

# ──────────────────────────────────────────────────────────── review ──
# Rendered from the EXPORTED file, re-imported: what the agent looks at is
# exactly what the scenes will get.

for o in list(bpy.data.objects):
    if o not in _wrapper_objs:
        bpy.data.objects.remove(o, do_unlink=True)
for m in list(bpy.data.materials):
    if m.users == 0:
        bpy.data.materials.remove(m)
_mark("export")
bpy.ops.import_scene.gltf(filepath=glb)
_mark("reimport")
# The glTF round trip drops custom properties: tag the photo sky again by its
# name, or the overview cameras (outside the dome) see only the dome.
for o in bpy.data.objects:
    if o.name.startswith("sky_dome"):
        o["sky"] = True
bpy.context.view_layer.update()
if args.clay:
    try:
        _clay_shade()
    except Exception as e:
        print("[model3d] clay shading:", e, file=sys.stderr)

r = scn.render
for n in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
    try:
        r.engine = n
        break
    except TypeError:
        continue
try:
    scn.eevee.taa_render_samples = 16  # review images: shapes and colours, not final quality
except Exception:
    pass
try:
    scn.view_settings.view_transform = "AgX"
except Exception:
    pass
if hasattr(r.image_settings, "media_type"):  # Blender 5.x
    r.image_settings.media_type = "IMAGE"
r.image_settings.file_format = "PNG"
r.film_transparent = False

world = bpy.data.worlds.new("review") if not scn.world else scn.world
scn.world = world
world.use_nodes = True
wn = world.node_tree
bgn = wn.nodes.get("Background")
bgn.inputs["Color"].default_value = (0.62, 0.66, 0.72, 1)
bgn.inputs["Strength"].default_value = 0.9
# THE PHOTO'S LIGHT: once the model has its own lights (the photo's candles,
# lamps, window daylight) and materials, it is reviewed lit ONLY by them plus
# a dim ambient in the photo's average colour, so the review shows whether it
# is lit like the photo. The clay passes keep the neutral studio light (they
# judge forms) with the model's lights off.
MODEL_LIGHTS = [o for o in bpy.data.objects if o.type == "LIGHT" and o not in _wrapper_objs]
PHOTO_LIGHT = bool(MODEL_LIGHTS) and not args.clay
if args.clay:
    for o in MODEL_LIGHTS:
        o.hide_render = True
if PHOTO_LIGHT:
    _amb = (0.5, 0.5, 0.5)
    try:
        _im = bpy.data.images.load(REF_CAMS[0]["path"], check_existing=False) if REF_CAMS else None
        if _im is not None:
            _im.scale(64, max(2, int(64 * _im.size[1] / max(_im.size[0], 1))))
            _a = [0.0] * (_im.size[0] * _im.size[1] * 4)
            _im.pixels.foreach_get(_a)
            _n = len(_a) // 4
            _amb = tuple(sum(_a[k::4]) / _n for k in range(3))
            bpy.data.images.remove(_im)
    except Exception:
        pass
    bgn.inputs["Color"].default_value = (_amb[0], _amb[1], _amb[2], 1)
    bgn.inputs["Strength"].default_value = AMBIENT_STRENGTH
else:
    sun_d = bpy.data.lights.new("review_sun", "SUN")
    sun_d.energy = 3.2
    sun_d.angle = math.radians(4)
    sun = bpy.data.objects.new("review_sun", sun_d)
    scn.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(50), 0, math.radians(35))

# Sets frame what stands on the ground, not the (huge) ground itself.
fmn, fmx = mn, mx
if KIND == "set":
    tall = []
    for o in bpy.data.objects:
        if o.type == "MESH" and o not in _wrapper_objs and not o.get("sky"):
            a, b = bbox([o])
            if b.z - a.z > 0.3:
                tall.append(o)
    if tall:
        fmn, fmx = bbox(tall)
fd = fmx - fmn
span = max(fd.x, fd.y, fd.z, 0.1)
if KIND == "object":
    g = bpy.data.meshes.new("review_ground")
    s_ = span * 6
    g.from_pydata([(-s_, -s_, 0), (s_, -s_, 0), (s_, s_, 0), (-s_, s_, 0)], [], [(0, 1, 2, 3)])
    go = bpy.data.objects.new("review_ground", g)
    go.data.materials.append(pbr("review_ground", "#8d8d8d", 0.9))
    scn.collection.objects.link(go)

center = (fmn + fmx) / 2


def look_cam(name, pos, tgt, lens=50):
    cd = bpy.data.cameras.new(name)
    cd.lens = lens
    cd.clip_end = 5000
    ob = bpy.data.objects.new(name, cd)
    scn.collection.objects.link(ob)
    ob.location = pos
    ob.rotation_euler = (Vector(tgt) - Vector(pos)).to_track_quat("-Z", "Y").to_euler()
    return ob


def render_to(cam, w, h, path):
    scn.camera = cam
    r.resolution_x, r.resolution_y = int(w), int(h)
    r.resolution_percentage = 100
    r.filepath = path
    bpy.ops.render.render(write_still=True)
    return path


def pixels(path, w=None, h=None):
    img = bpy.data.images.load(path, check_existing=False)
    if w and h and (img.size[0] != w or img.size[1] != h):
        img.scale(int(w), int(h))
    W, H = img.size
    px = list(img.pixels[:])
    bpy.data.images.remove(img)
    return W, H, px


def save_canvas(path, W, H, px):
    img = bpy.data.images.new("canvas", W, H, alpha=True)
    img.pixels[:] = px
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()
    bpy.data.images.remove(img)


def tile(parts, cols, cell_w, cell_h, gap=6):
    """parts: [(W, H, px)] each cell_w x cell_h (bottom-up rows, Blender order)."""
    rows = (len(parts) + cols - 1) // cols
    W = cols * cell_w + (cols - 1) * gap
    H = rows * cell_h + (rows - 1) * gap
    out = [0.08, 0.08, 0.08, 1.0] * (W * H)
    for k, (_w, _h, px) in enumerate(parts):
        cx = (k % cols) * (cell_w + gap)
        cy = (rows - 1 - k // cols) * (cell_h + gap)
        for y in range(cell_h):
            src = y * cell_w * 4
            dst = ((cy + y) * W + cx) * 4
            out[dst:dst + cell_w * 4] = px[src:src + cell_w * 4]
    return W, H, out


review = {"turnaround": None, "references": []}
# LIGHT REVIEW in the clay passes (blocks, shapes, detail, assembly): only the
# photo views and the part fits, which is what those passes are judged on. The
# turnaround, the orbit views and the close-up crops (dozens of renders, most
# of a build's ~30 s) only in the materials pass and the last builds.
LIGHT_REVIEW = bool(args.clay)
S = args.size
CW, CH = S, int(S * 0.75)
# A long lens keeps the review views close to orthographic: proportions
# read without perspective distortion.
LENS = 85
fov = 2 * math.atan(36 / (2 * LENS))
dist = (span * 0.62) / math.tan(fov / 2) + span * 0.5
if KIND == "object":
    h_ = center.z

    def fit(a, b):
        """Distance that frames extents a (across) x b (up) in a 4:3 cell."""
        need = max(a, b * 4 / 3, 0.1) * 0.62
        return need / math.tan(fov / 2) + max(dims.x, dims.y) * 0.5

    df, ds = fit(dims.x, dims.z), fit(dims.y, dims.z)
    views = [
        ("front", (0, df, h_ + dims.z * 0.15)),
        ("side", (ds, 0, h_ + dims.z * 0.15)),
        ("back", (0, -df, h_ + dims.z * 0.15)),
        ("three_quarter", (-dist * 0.72, dist * 0.72, h_ + dist * 0.45)),
    ]
else:
    up = max(fd.z, span * 0.35)
    views = [
        ("corner_a", (center.x - dist * 0.7, center.y - dist * 0.7, up + dist * 0.4)),
        ("corner_b", (center.x + dist * 0.7, center.y - dist * 0.7, up + dist * 0.4)),
        ("corner_c", (center.x + dist * 0.7, center.y + dist * 0.7, up + dist * 0.4)),
        ("top", (center.x, center.y - 0.01, up + dist * 1.1)),
    ]
cells = []
# The overview cameras stand outside the sky dome: hide it there.
_sky = [o for o in bpy.data.objects if o.type == "MESH" and o.get("sky")]
for o in _sky:
    o.hide_render = True
if not LIGHT_REVIEW:
    for name, pos in views:
        cam = look_cam(f"review_{name}", Vector(pos), center, LENS)
        p = render_to(cam, CW, CH, os.path.join(OUT, "review", f"view-{name}.png"))
        cells.append(pixels(p))
for o in _sky:
    o.hide_render = False
if cells:
    W_, H_, px_ = tile(cells, 2, CW, CH)
    review["turnaround"] = os.path.join(OUT, "review", "turnaround.png")
    save_canvas(review["turnaround"], W_, H_, px_)
_mark("turnaround")

import numpy as np  # noqa: E402


def load_np(path, w, h):
    """An image as float rows bottom-up (Blender order), w x h, RGBA."""
    img = bpy.data.images.load(path, check_existing=False)
    if img.size[0] != w or img.size[1] != h:
        img.scale(int(w), int(h))
    W, H = img.size
    a = np.empty(W * H * 4, dtype=np.float32)
    img.pixels.foreach_get(a)
    bpy.data.images.remove(img)
    return a.reshape(H, W, 4)


def save_np(path, a):
    H, W = a.shape[:2]
    a = a.copy()
    a[..., 3] = 1.0
    save_canvas(path, W, H, a.ravel())


def resize_np(a, w, h):
    """Bilinear resize of an H x W x 4 array."""
    H, W = a.shape[:2]
    ys = np.clip((np.arange(h) + 0.5) * H / h - 0.5, 0, H - 1)
    xs = np.clip((np.arange(w) + 0.5) * W / w - 0.5, 0, W - 1)
    y0 = np.floor(ys).astype(int); x0 = np.floor(xs).astype(int)
    y1 = np.minimum(y0 + 1, H - 1); x1 = np.minimum(x0 + 1, W - 1)
    fy = (ys - y0)[:, None, None]; fx = (xs - x0)[None, :, None]
    top = a[y0][:, x0] * (1 - fx) + a[y0][:, x1] * fx
    bot = a[y1][:, x0] * (1 - fx) + a[y1][:, x1] * fx
    return top * (1 - fy) + bot * fy


def hstack_np(parts, gap=6):
    H = max(p.shape[0] for p in parts)
    out = []
    for k, p in enumerate(parts):
        if p.shape[0] != H:
            p = np.concatenate([np.full((H - p.shape[0], p.shape[1], 4), 0.08, np.float32), p], axis=0)
        out.append(p)
        if k < len(parts) - 1:
            out.append(np.full((H, gap, 4), 0.08, np.float32))
    return np.concatenate(out, axis=1)


def blur_np(a, r):
    """Box blur of an H x W x C array (summed-area table)."""
    if r < 1:
        return a
    H, W = a.shape[:2]
    c = np.pad(a, ((1, 0), (1, 0), (0, 0))).cumsum(0).cumsum(1)
    ys0 = np.clip(np.arange(H) - r, 0, H); ys1 = np.clip(np.arange(H) + r + 1, 0, H)
    xs0 = np.clip(np.arange(W) - r, 0, W); xs1 = np.clip(np.arange(W) + r + 1, 0, W)
    s_ = c[ys1][:, xs1] - c[ys0][:, xs1] - c[ys1][:, xs0] + c[ys0][:, xs0]
    n = ((ys1 - ys0)[:, None] * (xs1 - xs0)[None, :])[..., None]
    return s_ / n


def edges_np(rgb, r=1, top=0.12):
    """The image's strongest edges (the top fraction of its gradient), after
    a light blur: outlines of parts, beams, balusters, frames, panels."""
    g = blur_np(rgb[..., :3].mean(axis=2, keepdims=True), r)[..., 0]
    gx = np.zeros_like(g); gy = np.zeros_like(g)
    gx[:, 1:-1] = g[:, 2:] - g[:, :-2]
    gy[1:-1] = g[2:] - g[:-2]
    m = np.hypot(gx, gy)
    t = float(np.quantile(m, 1 - top))
    return m > max(t, 1e-4)


def near_np(e, r):
    return blur_np(e.astype(np.float32)[..., None], r)[..., 0] > 0


def detail_np(pho, rnd):
    """DETAIL MATCH: the share of the photo's edges the model also has where
    the photo has them (recall), and of the model's edges the photo has
    (precision). A missing beam, baluster, door panel or chair rail lowers
    recall; a part that is not in the photo lowers precision. Returns
    (recall, precision, photo_edges, recall_map)."""
    H_, W_ = pho.shape[:2]
    ep, er = edges_np(pho), edges_np(rnd)
    tol = max(2, W_ // 120)
    hit = ep & near_np(er, tol)
    rec = float(hit.sum()) / max(float(ep.sum()), 1.0)
    pre = float((er & near_np(ep, tol)).sum()) / max(float(er.sum()), 1.0)
    return rec, pre, ep, hit


# Per photo: [photo | model from the photo camera | blend | where they differ]
# plus a match score: the photo must look the same in 3D, that is the goal.
GRID_C, GRID_R = 4, 3
ref_hi = {}
ref_det = {}
for i, rc in enumerate(REF_CAMS):
    w, h = rc["w"], rc["h"]
    k = max(S, 960) / max(w, h)
    cw, ch = max(2, int(w * k)), max(2, int(h * k))
    p = render_to(rc["obj"], cw, ch, os.path.join(OUT, "review", f"ref-{i}-render.png"))
    rnd = load_np(p, cw, ch)
    pho = load_np(rc["path"], cw, ch)
    ref_hi[i] = (rnd, pho)
    over = pho * 0.5 + rnd * 0.5
    rad = max(1, int(max(cw, ch) / 160))
    d = np.abs(blur_np(pho[..., :3], rad) - blur_np(rnd[..., :3], rad)).mean(axis=2)
    grey = pho[..., :3].mean(axis=2, keepdims=True) * 0.45
    heat = np.clip(d / 0.25, 0, 1)[..., None]
    diff = np.concatenate([grey * (1 - heat) + np.array([1.0, 0.1, 0.05]) * heat, np.ones((ch, cw, 1), np.float32)], axis=2)
    out = os.path.join(OUT, "review", f"ref-{i}.png")
    save_np(out, hstack_np([pho, rnd, over, diff.astype(np.float32)]))
    match = float(max(0.0, 1.0 - d.mean() / 0.25))
    cells = []
    for gy in range(GRID_R):
        for gx in range(GRID_C):
            # rows are bottom-up: grid row 0 = the TOP of the photo
            ya, yb = int(ch * (1 - (gy + 1) / GRID_R)), int(ch * (1 - gy / GRID_R))
            xa, xb = int(cw * gx / GRID_C), int(cw * (gx + 1) / GRID_C)
            v = float(max(0.0, 1.0 - d[ya:yb, xa:xb].mean() / 0.25))
            cells.append({"box": [round(gx / GRID_C, 3), round(gy / GRID_R, 3), round((gx + 1) / GRID_C, 3), round((gy + 1) / GRID_R, 3)], "match": round(v, 3)})
    cells.sort(key=lambda c_: c_["match"])
    # Detail: what the photo SHOWS that the model does not have yet, where.
    rec, pre, ep_, hit_ = detail_np(pho, rnd)
    # STRUCTURE: the big lines only (walls, arch, floor, furniture outlines).
    _sp, _sr = edges_np(pho, r=3, top=0.06), edges_np(rnd, r=3, top=0.06)
    _tol = max(2, cw // 80)
    _srec = float((_sp & near_np(_sr, _tol)).sum()) / max(float(_sp.sum()), 1.0)
    _spre = float((_sr & near_np(_sp, _tol)).sum()) / max(float(_sr.sum()), 1.0)
    structure = 2 * _srec * _spre / max(_srec + _spre, 1e-6)
    dcells = []
    for gy in range(GRID_R):
        for gx in range(GRID_C):
            ya, yb = int(ch * (1 - (gy + 1) / GRID_R)), int(ch * (1 - gy / GRID_R))
            xa, xb = int(cw * gx / GRID_C), int(cw * (gx + 1) / GRID_C)
            n_e = float(ep_[ya:yb, xa:xb].sum())
            if n_e < 0.01 * (yb - ya) * (xb - xa):
                continue  # a plain area: nothing to miss there
            dcells.append({"box": [round(gx / GRID_C, 3), round(gy / GRID_R, 3), round((gx + 1) / GRID_C, 3), round((gy + 1) / GRID_R, 3)],
                           "detail": round(float(hit_[ya:yb, xa:xb].sum()) / n_e, 3)})
    dcells.sort(key=lambda c_: c_["detail"])
    ref_det[i] = (ep_, hit_)
    # LIGHT, zone by zone (26/11/2026: a wall came out black in Braxil while
    # the photo shows it lit — and nothing said so): each ninth of the view,
    # the model's brightness against the photo's, with the things in it.
    light_zones = []
    if not args.clay:
        rn_ = ("top", "middle", "bottom"); cn_ = ("left", "centre", "right")
        for gy in range(3):
            for gx in range(3):
                ya, yb = int(ch * (1 - (gy + 1) / 3)), int(ch * (1 - gy / 3))
                xa, xb = int(cw * gx / 3), int(cw * (gx + 1) / 3)
                lp = float(pho[ya:yb, xa:xb, :3].mean()); lr = float(rnd[ya:yb, xa:xb, :3].mean())
                if lp < 0.03:
                    continue
                ratio = lr / lp
                if ratio < 0.55 or ratio > 1.9:
                    things = [str(it_.get("item")) for it_ in CHECK
                              if len(it_.get("box") or []) == 4 and gx / 3 <= (it_["box"][0] + it_["box"][2]) / 2 < (gx + 1) / 3
                              and gy / 3 <= (it_["box"][1] + it_["box"][3]) / 2 < (gy + 1) / 3]
                    light_zones.append({"zone": "%s %s" % (rn_[gy], cn_[gx]), "brightness": round(ratio, 2),
                                        "reads": "%.1fx %s than the photo" % (ratio if ratio > 1 else 1 / max(ratio, 1e-3), "BRIGHTER" if ratio > 1 else "DARKER"),
                                        "things": things[:4]})
    review["references"].append({"index": i, "image": rc["path"], "compare": out,
                                 "match": round(match, 3), "worstAreas": cells[:4],
                                 "detail": round(rec, 3), "detailPrecision": round(pre, 3),
                                 "structure": round(structure, 3),
                                 "missingDetail": dcells[:4], "lightZones": light_zones})

# Turning round what each photo looks at. From the photo's own point the
# projected photo hides depth errors (a wall too near, a flat chair, a
# floor at the wrong height all still "look right"); a few degrees away
# they show. [the photo | left 35 | left 15 / right 15 | right 35 | higher /
# from above | above left | above right].
_mark("photo_views")
review["orbit"] = []
for i, rc in enumerate([] if LIGHT_REVIEW else REF_CAMS[:3]):
    cam0 = rc["obj"]
    P = cam0.matrix_world.translation.copy()
    fwd = (cam0.matrix_world.to_3x3() @ Vector((0, 0, -1))).normalized()
    c_ = (REFS[i].get("camera") or {}) if i < len(REFS) else {}
    try:
        d0 = (Vector(c_.get("target")) - Vector(c_.get("position"))).length
    except Exception:
        d0 = 0
    if d0 < 0.3:
        d0 = max(1.0, span * 0.4)
    # Turn round what the photo really SEES: the first surface ahead when it
    # is nearer than the estimated target (inside a room the target often
    # lies behind a wall or inside the stair).
    dg_ = bpy.context.evaluated_depsgraph_get()
    hit, loc, _n, _i, _o, _m = scn.ray_cast(dg_, P, fwd, distance=d0)
    if hit:
        d0 = max(0.3, (loc - P).length)
    T = P + fwd * d0
    lens = cam0.data.lens
    cells_ = [pixels(rc["path"], CW, CH)]
    # Far round and from above too: a texture laid for the photo's point of
    # view (a floor, a roof, a road seen almost edge-on) smears into streaks
    # from anywhere else, above all from above.
    for name, yaw, pitch in (("l35", 35, 0), ("l15", 15, 0), ("r15", -15, 0), ("r35", -35, 0), ("up", 0, 25),
                             ("high", 0, 60), ("high_l", 60, 45), ("high_r", -60, 45)):
        v = P - T
        v = Matrix.Rotation(math.radians(yaw), 3, "Z") @ v
        if pitch:
            side = v.cross(Vector((0, 0, 1)))
            if side.length > 1e-6:
                v = Matrix.Rotation(math.radians(pitch), 3, side.normalized()) @ v
        # Always in free air: walk from the photo's own point (which is in the
        # open) towards the wanted point and stop 25 cm before anything in the
        # way. Never inside a wall, the stair or a piece of furniture.
        want = T + v
        step = want - P
        C = want
        if step.length > 1e-4:
            hit, loc, _n, _i, _o, _m = scn.ray_cast(dg_, P, step.normalized(), distance=step.length + 0.25)
            if hit:
                C = P + step.normalized() * max(0.0, (loc - P).length - 0.25)
        cam = look_cam(f"orbit_{i}_{name}", C, T, lens)
        cells_.append(pixels(render_to(cam, CW, CH, os.path.join(OUT, "review", f"orbit-{i}-{name}.png"))))
    W4, H4, px4 = tile(cells_, 3, CW, CH)
    out = os.path.join(OUT, "review", f"orbit-{i}.png")
    save_canvas(out, W4, H4, px4)
    review["orbit"].append(out)

_mark("orbit")

# The checklist: each thing the photo shows, close up, [photo | model] from
# the photo camera, so each one is judged on its own (shape, carving,
# texture, colour), not lost in the whole frame.
CHECK = []
if args.checklist and os.path.exists(args.checklist):
    with open(args.checklist, "r", encoding="utf-8") as f:
        CHECK = json.load(f) or []
review["checklist"] = []
for n_, it in enumerate(CHECK):
    ri = int(it.get("ref") or 0)
    bx = it.get("box") or []
    if ri not in ref_hi or len(bx) != 4:
        continue
    if LIGHT_REVIEW:
        # Clay pass: the part's fit only, no close-up renders.
        try:
            it_fit = _part_fit(ri, bx, it.get("parts") or [], it.get("item"))
        except Exception as e_:
            it_fit = {"error": str(e_)}
        if isinstance(it_fit, dict):
            it_fit.pop("_shape", None)
        if isinstance(it_fit, dict) and str(it.get("item")) in CHECK3D:
            c3_ = CHECK3D[str(it.get("item"))]
            if c3_.get("issues"):
                it_fit["issues3d"] = c3_["issues"]
            if c3_.get("edgeOn"):
                it_fit["edgeOn"] = True
        review["checklist"].append({"item": it.get("item"), "ref": ri, "box": bx, "compare": None,
                                    "detail": None, "match": None, "fit": it_fit})
        continue
    rnd, pho = ref_hi[ri]
    H, W = rnd.shape[:2]
    x0, y0, x1, y1 = [max(0.0, min(1.0, float(v))) for v in bx]
    if x1 - x0 < 0.01 or y1 - y0 < 0.01:
        continue
    # 10 % margin round the box; y is DOWN in the box, rows are bottom-up.
    mx_, my_ = (x1 - x0) * 0.1, (y1 - y0) * 0.1
    x0, x1 = max(0.0, x0 - mx_), min(1.0, x1 + mx_)
    y0, y1 = max(0.0, y0 - my_), min(1.0, y1 + my_)
    ra, rb = int(H * (1 - y1)), max(int(H * (1 - y0)), int(H * (1 - y1)) + 2)
    ca, cb = int(W * x0), max(int(W * x1), int(W * x0) + 2)
    cp, cr = pho[ra:rb, ca:cb], rnd[ra:rb, ca:cb]
    th = 420
    tw = max(8, int(th * cp.shape[1] / max(cp.shape[0], 1)))
    if tw > 700:
        tw, th = 700, max(8, int(700 * cp.shape[0] / max(cp.shape[1], 1)))
    parts_ = [resize_np(cp, tw, th), resize_np(cr, tw, th)]
    # The same item turned round: 25 degrees left and right of the photo's
    # view, about the item itself (where the box's centre ray meets it). A
    # stair whose treads sit under its stringer, a flat chair, a table too
    # thin: right from the photo's point, wrong from a step aside.
    cam0 = REF_CAMS[ri]["obj"]
    cd0 = cam0.data
    rw_, rh_ = REF_CAMS[ri]["w"], REF_CAMS[ri]["h"]
    if rw_ >= rh_:
        tanH = 18.0 / cd0.lens; tanV = tanH * rh_ / rw_
    else:
        tanV = 18.0 / cd0.lens; tanH = tanV * rw_ / rh_
    ox0, oy0, ox1, oy1 = [max(0.0, min(1.0, float(v))) for v in bx]
    u_, v_ = (ox0 + ox1) / 2, (oy0 + oy1) / 2
    rot_ = cam0.matrix_world.to_3x3()
    P0 = cam0.matrix_world.translation.copy()
    ray_ = (rot_ @ Vector(((u_ - 0.5) * 2 * tanH, (0.5 - v_) * 2 * tanV, -1.0))).normalized()
    dg_ = bpy.context.evaluated_depsgraph_get()
    hit, Hc, _n, _i, _o, _m = scn.ray_cast(dg_, P0, ray_, distance=500)
    if hit:
        half = max((ox1 - ox0) * tanH, (oy1 - oy0) * tanV * tw / max(th, 1)) * 0.75
        lens_ = max(10.0, min(300.0, 18.0 / max(half, 1e-3)))
        for yaw in (25, -25):
            v = Matrix.Rotation(math.radians(yaw), 3, "Z") @ (P0 - Hc)
            h2, l2, _n, _i, _o, _m = scn.ray_cast(dg_, Hc + v.normalized() * 0.05, v.normalized(), distance=v.length)
            if h2:
                v = v.normalized() * max(0.3, (l2 - Hc).length - 0.15)
            cam = look_cam(f"check_{n_}_{yaw}", Hc + v, Hc, lens_)
            pth = render_to(cam, tw, th, os.path.join(OUT, "review", f"check-{n_}-{'l' if yaw > 0 else 'r'}.png"))
            parts_.append(load_np(pth, tw, th))
    out = os.path.join(OUT, "review", f"check-{n_}.png")
    save_np(out, hstack_np(parts_))
    # How close THIS item is: its edges and its colour inside its box.
    it_detail, it_match = None, None
    try:
        ep_, hit_ = ref_det[ri]
        n_e = float(ep_[ra:rb, ca:cb].sum())
        if n_e > 0:
            it_detail = round(float(hit_[ra:rb, ca:cb].sum()) / n_e, 3)
        rad_ = max(1, int(max(W, H) / 160))
        d_ = np.abs(blur_np(cp[..., :3], rad_) - blur_np(cr[..., :3], rad_)).mean(axis=2)
        it_match = round(float(max(0.0, 1.0 - d_.mean() / 0.25)), 3)
    except Exception:
        pass
    try:
        it_fit = _part_fit(ri, bx, it.get("parts") or [], it.get("item"))
    except Exception as e_:
        it_fit = {"error": str(e_)}
    # The SHAPE map: the photo over the part, RED where the photo has the
    # part and the model not, BLUE where the model has it and the photo not.
    try:
        sg_ = (it_fit or {}).pop("_shape", None)
        if sg_:
            g_ = np.array(sg_["grid"])
            sx0, sy0, sx1, sy1 = sg_["box"]
            ra2, rb2 = int(H * (1 - sy1)), max(int(H * (1 - sy0)), int(H * (1 - sy1)) + 2)
            ca2, cb2 = int(W * sx0), max(int(W * sx1), int(W * sx0) + 2)
            base = resize_np(pho[ra2:rb2, ca2:cb2], tw, th)[..., :3] * 0.55
            N2 = g_.shape[0]
            yi = np.clip(((1 - (np.arange(th) + 0.5) / th) * N2).astype(int), 0, N2 - 1)  # rows bottom-up
            xi = np.clip(((np.arange(tw) + 0.5) / tw * N2).astype(int), 0, N2 - 1)
            G = g_[yi][:, xi]
            ov = base.copy()
            ov[G == 1] = ov[G == 1] * 0.6 + np.array([0.55, 0.55, 0.55]) * 0.4
            ov[G == 2] = ov[G == 2] * 0.3 + np.array([0.95, 0.15, 0.1]) * 0.7
            ov[G == 3] = ov[G == 3] * 0.3 + np.array([0.15, 0.35, 0.95]) * 0.7
            if base.shape[2] == 3 and parts_[0].shape[2] == 4:
                ov = np.concatenate([ov, np.ones((th, tw, 1), np.float32)], axis=2)
            parts_.append(ov.astype(np.float32))
            save_np(out, hstack_np(parts_))
    except Exception as e_:
        print(f"[model3d] shape map: {e_}", file=sys.stderr)
    if isinstance(it_fit, dict) and str(it.get("item")) in CHECK3D:
        c3_ = CHECK3D[str(it.get("item"))]
        if c3_.get("issues"):
            it_fit["issues3d"] = c3_["issues"]
        if c3_.get("edgeOn"):
            it_fit["edgeOn"] = True
    review["checklist"].append({"item": it.get("item"), "ref": ri, "box": bx, "compare": out,
                                "detail": it_detail, "match": it_match, "fit": it_fit})

_mark("checklist")
stats = {
    "timings": _TIMES,
    "lightReview": LIGHT_REVIEW,
    "kind": KIND,
    "dims": [round(dims.x, 3), round(dims.y, 3), round(dims.z, 3)],
    "bboxMin": [round(mn.x, 3), round(mn.y, 3), round(mn.z, 3)],
    "recentredBy": [round(offset.x, 3), round(offset.y, 3), round(offset.z, 3)],
    "objects": len(meshes),
    "materials": sorted(mats),
    "triangles": tris,
    "openAir": OPEN_AIR,
    "pieces": PIECES,
    "zFighting": Z_FIGHT,
    "anchorsOffModel": ANCHORS_OFF,
    "stretchedTextures": STRETCHED,
    "lights": len(MODEL_LIGHTS),
    "fixes": FIXES_OUT,
    "autoFit": AUTO_FIT,
    "sanity": SANITY,
    "perspGrid": PERSP_GRID,
    "cameraRefit": CAMERA_REFIT,
    "cameraVerticals": CAMERA_VERTICALS,
    "cameraShift": CAMERA_SHIFT,
    "photoCamera": PHOTO_CAMERA,
    "cameraSolve": CAMERA_SOLVE,
    "exportScale": EXPORT_SCALE,
    "kitWarnings": list(_ns.get("KIT_WARN") or globals().get("KIT_WARN") or []),
    "autoColours": AUTO_COLOURS,
    "autoLights": AUTO_LIGHTS,
    "lightScale": LIGHT_SCALE,
    "photoLight": PHOTO_LIGHT,
    "review": review,
}
with open(os.path.join(OUT, "stats.json"), "w", encoding="utf-8") as f:
    json.dump(stats, f)
print("[model3d] done", json.dumps({"dims": stats["dims"], "triangles": tris}))
`;
