# HINGE pilot arms v4 (v3 + cleaner sleeve: two deliberate folds, slimmer cuff): rebuild the CC0 Quaternius arm cut (tools/cut-arms.py output) into a
# high-poly tactical glove + flight-suit sleeve viewmodel asset, keeping the original 65-joint
# skeleton so src/render/rigArms.js can drive it.
#
# Run with Blender as a Python module (pip install bpy) or `blender -b -P`:
#   python -I tools/build-arms-v3.py -- <base-arms.glb> <out-dir> [preview.png] [--nobake]
# Writes <out-dir>/pilot-arms.glb (geometry + skin; materials by name only, no images) and
# <out-dir>/pilot-arms-ao.jpg (ambient occlusion baked on TEXCOORD_1).
#
# Everything is procedural (no hand sculpting):
#  glove   hand + gauntlet cut from the base, quads, Catmull-Clark x2, decimated; the glove shell
#          stands 1.2 mm proud of the skin and the thumb / index / middle are cut at the middle
#          phalanx with a 0.7 mm hem ramp down to bare fingertips (nails from the base normal map)
#  armour  moulded knuckle guard (4 lobes) + proximal finger / thumb pads: superellipse grids
#          ray-projected onto the back of the glove, domed, rigid-weighted to hand / finger_01
#  strap   wrist strap: rounded band tube fitted to the gauntlet, with a velcro tab
#  sleeve  flight-suit sleeve: a 56-segment tube fitted to the forearm/upper arm by raycasts,
#          inflated (sags underneath), compression folds, a rolled cuff and an inward hem
#  weights tubes and pads take skin weights from the base mesh (barycentric on the nearest face)
import bpy, bmesh, sys, math
from mathutils import Vector, Matrix
from mathutils.bvhtree import BVHTree
from mathutils.geometry import barycentric_transform

argv = sys.argv[sys.argv.index('--') + 1:]
SRC, OUT = argv[0], argv[1]
PREVIEW = next((a for a in argv[2:] if a.endswith('.png')), None)
BAKE = '--nobake' not in argv

bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SRC, merge_vertices=True)  # weld UV-seam splits so subdivision has no cracks
for o in list(bpy.data.objects):
    if o.type not in ('ARMATURE', 'MESH') or o.name == 'Icosphere':
        bpy.data.objects.remove(o)
ARM = [o for o in bpy.data.objects if o.type == 'ARMATURE'][0]
BASE = bpy.data.objects['Arms']
for m in list(BASE.modifiers): BASE.modifiers.remove(m)
BONES = ARM.data.bones
def head(n): return ARM.matrix_world @ BONES[n].head_local
def tail(n): return ARM.matrix_world @ BONES[n].tail_local

SIDES = ('l', 'r')
GAUNTLET = {'l': 0.155, 'r': 0.105}   # glove runs this far up the forearm (left carries the Hinge)
SLEEVE_AT = {'l': 0.13, 'r': 0.083}   # sleeve hem, metres up from the wrist joint
SLEEVE_END = 0.40                     # sleeve ends on the upper arm (off screen)
STRAP = (0.03, 0.052)                 # wrist strap band
GLOVE_T = 0.0012
CUT = {'thumb': ('thumb_03', 0.18), 'index': ('index_02', 0.45)}  # shooter's half-fingers
SLIM = 0.84                           # the superhero base forearm is ~20% too thick
SLOTS = ['Glove', 'Skin', 'Armour', 'Strap', 'Sleeve', 'SleeveIn']
SL = {n: i for i, n in enumerate(SLOTS)}
UPZ = Vector((0, 0, 1))  # back of the hand / forearm in the bind pose (palms face -Z)

def side_of(co): return 'l' if co.x > 0 else 'r'
def wrist(s): return head(f'hand_{s}')
def axis(s): return (wrist(s) - head(f'lowerarm_{s}')).normalized()  # elbow -> wrist
def up_d(s, co): return (wrist(s) - co).dot(axis(s))                 # metres up the forearm
def ss(e0, e1, x):
    t = min(1.0, max(0.0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t)

MATS = {}
for n in SLOTS:
    m = bpy.data.materials.new(n); m.use_nodes = True; MATS[n] = m

def new_obj(name):
    me = bpy.data.meshes.new(name); o = bpy.data.objects.new(name, me)
    bpy.context.collection.objects.link(o); return o

def dup(src, name):
    o = src.copy(); o.data = src.data.copy(); o.name = name
    bpy.context.collection.objects.link(o); return o

def set_slots(o):
    keep = [p.material_index for p in o.data.polygons]  # materials.clear() resets the indices
    o.data.materials.clear()
    for n in SLOTS: o.data.materials.append(MATS[n])
    for p, k in zip(o.data.polygons, keep): p.material_index = k

def apply_mod(o, mod):
    with bpy.context.temp_override(object=o, active_object=o, selected_objects=[o]):
        bpy.ops.object.modifier_apply(modifier=mod.name)

def bvh_of(o):
    bm = bmesh.new(); bm.from_mesh(o.data); bm.faces.ensure_lookup_table()
    return BVHTree.FromBMesh(bm), bm

BASE_BVH, BASE_BM = bvh_of(BASE)
BASE_DEF = BASE_BM.verts.layers.deform.active
BASE_GROUPS = [g.name for g in BASE.vertex_groups]

def weights_at(co):
    """Skin weights of the base mesh at the nearest surface point (barycentric over the face)."""
    loc, _, fi, _ = BASE_BVH.find_nearest(co)
    f = BASE_BM.faces[fi]
    vs = f.verts[:3]
    acc = {}
    # barycentric weights of loc in the triangle
    a, b, c = (v.co for v in vs)
    v0, v1, v2 = b - a, c - a, loc - a
    d00, d01, d11, d20, d21 = v0.dot(v0), v0.dot(v1), v1.dot(v1), v2.dot(v0), v2.dot(v1)
    den = d00 * d11 - d01 * d01 or 1e-12
    wv = (d11 * d20 - d01 * d21) / den; ww = (d00 * d21 - d01 * d20) / den
    bary = (max(0.0, 1 - wv - ww), max(0.0, wv), max(0.0, ww))
    for v, k in zip(vs, bary):
        for g, w in v[BASE_DEF].items(): acc[g] = acc.get(g, 0.0) + w * k
    top = sorted(acc.items(), key=lambda x: -x[1])[:4]
    tot = sum(w for _, w in top) or 1
    return [(BASE_GROUPS[g], w / tot) for g, w in top if w > 1e-4]

def skin_from_base(o, fixed=None):
    for n in BASE_GROUPS:
        if n not in o.vertex_groups: o.vertex_groups.new(name=n)
    for v in o.data.vertices:
        for n, w in ([(fixed, 1.0)] if fixed else weights_at(v.co)):
            o.vertex_groups[n].add([v.index], w, 'REPLACE')

def dominant(o):
    names = {g.index: g.name for g in o.vertex_groups}
    return [names[max(v.groups, key=lambda g: g.weight).group] if v.groups else '' for v in o.data.vertices]

def cut_region(o, keep):
    """keep(side) -> list of (plane_co, plane_no): keep the geometry on the -no side of each plane."""
    bm = bmesh.new(); bm.from_mesh(o.data)
    for s in SIDES:
        for co, no in keep(s):
            geom = [e for e in bm.verts[:] + bm.edges[:] + bm.faces[:] if side_of(
                e.co if isinstance(e, bmesh.types.BMVert) else (e.verts[0].co if isinstance(e, bmesh.types.BMEdge) else e.calc_center_median())) == s]
            bmesh.ops.bisect_plane(bm, geom=geom, dist=1e-6, plane_co=co, plane_no=no, clear_outer=True)
    bmesh.ops.join_triangles(bm, faces=bm.faces[:], angle_face_threshold=math.radians(40), angle_shape_threshold=math.radians(40))
    bm.to_mesh(o.data); bm.free()

def slim_k(s, d): return 1 - (1 - SLIM) * ss(0.015, 0.09, d)
def slim(o):
    """Scale the forearm radially toward the bone axis (none at the wrist, SLIM from 9 cm up)."""
    for v in o.data.vertices:
        s = side_of(v.co); d = up_d(s, v.co)
        if d <= 0.015: continue
        a = head(f'lowerarm_{s}') if d < 0.244 else head(f'upperarm_{s}'); ax = axis(s)
        c = a + ax * (v.co - a).dot(ax)
        v.co = c + (v.co - c) * slim_k(s, d)
slim(BASE)
BASE_BVH, BASE_BM = bvh_of(BASE)  # rebuild after slimming
BASE_DEF = BASE_BM.verts.layers.deform.active

# ================================================================ glove
glove = dup(BASE, 'Glove')
cut_region(glove, lambda s: [(wrist(s) - axis(s) * GAUNTLET[s], -axis(s))])
m = glove.modifiers.new('sub', 'SUBSURF'); m.levels = m.render_levels = 2; m.uv_smooth = 'PRESERVE_BOUNDARIES'
apply_mod(glove, m)
set_slots(glove)

def glove_details(o):
    dom = dominant(o)
    bm = bmesh.new(); bm.from_mesh(o.data)
    bm.verts.ensure_lookup_table()
    names = sorted(set(dom)); nid = {n: i for i, n in enumerate(names)}
    tag = bm.verts.layers.int.new('dom')
    for v in bm.verts: v[tag] = nid[dom[v.index]]
    for f in bm.faces: f.material_index = SL['Glove']
    bm.normal_update()
    vn = {v.index: v.normal.copy() for v in bm.verts}
    lift = {}  # vert -> glove offset factor (0 at the hem edge, 1 on the glove)
    for s in SIDES:
        for digit, (bn, at) in CUT.items():
            b = f'{bn}_{s}'
            no = (tail(b) - head(b)).normalized(); co = head(b).lerp(tail(b), at)
            chain = {nid[n] for n in names if n.startswith(f'{digit}_0') and n.endswith(f'_{s}')}
            for k, off in enumerate((0.0, -0.0007)):
                faces = [f for f in bm.faces if all(v[tag] in chain for v in f.verts)]
                geom = list({e for f in faces for e in f.edges} | {v for f in faces for v in f.verts}) + faces
                r = bmesh.ops.bisect_plane(bm, geom=geom, dist=1e-6, plane_co=co + no * off, plane_no=no)
                for e in r['geom_cut']:
                    if isinstance(e, bmesh.types.BMVert):
                        e[tag] = nid[f'{bn}_{s}'] if f'{bn}_{s}' in nid else next(iter(chain))
            for v in bm.verts:
                if v[tag] in chain:
                    t = (v.co - co).dot(no)
                    if t > 1e-6: lift[v] = 0.0                      # bare fingertip
                    elif t > -1e-6: lift[v] = 0.0                   # hem edge
                    else: lift[v] = min(lift.get(v, 1.0), 1.0 if t < -0.0006 else 0.6)
            for f in bm.faces:
                if all(v[tag] in chain for v in f.verts) and (f.calc_center_median() - co).dot(no) > 0:
                    f.material_index = SL['Skin']
    bm.normal_update()
    for v in bm.verts:
        k = lift.get(v, 1.0)
        if k > 0: v.co += v.normal * GLOVE_T * k
    bm.to_mesh(o.data); bm.free()
glove_details(glove)
for p in glove.data.polygons: p.use_smooth = True
# decimate: subdivision x2 is denser than the screen needs; collapse keeps the silhouette
m = glove.modifiers.new('dec', 'DECIMATE'); m.ratio = 0.5; m.use_collapse_triangulate = True
apply_mod(glove, m)
GLOVE_BVH, _gbm = bvh_of(glove)

# ================================================================ tube helper (sleeve, strap)
def frame_dir(s, th):
    ax = axis(s); e1 = (UPZ - ax * UPZ.dot(ax)).normalized(); e2 = ax.cross(e1)
    return e1 * math.cos(th) + e2 * math.sin(th)

def radius(bvh, s, d, th, fallback=0.04):
    c = wrist(s) - axis(s) * d
    dirv = frame_dir(s, th)
    hit = bvh.ray_cast(c + dirv * 0.12, -dirv, 0.12)  # from outside, inward: the outer surface
    return ((hit[0] - c).dot(dirv) if hit[0] is not None else fallback), c, dirv

def tube(name, s, profile, N, slot_of, bvh, uvscale=1.0):
    """profile: list of (d, offset_fn(d, th, r0) -> radius) rings, consecutive rings are bridged."""
    o = new_obj(name); bm = bmesh.new(); uvl = bm.loops.layers.uv.new('UVMap')
    rings = []
    vacc = 0.0; prev = None
    for k, (d, fn) in enumerate(profile):
        ring = []
        for i in range(N):
            th = 2 * math.pi * i / N + math.pi  # UV seam on the underside
            r0, c, dirv = radius(bvh, s, d, th)
            ring.append(bm.verts.new(c + dirv * fn(d, th, r0)))
        if prev is not None: vacc += sum((a.co - b.co).length for a, b in zip(ring, prev)) / N
        rings.append((ring, vacc)); prev = ring
    flip = s == 'r'
    for k in range(len(rings) - 1):
        (ra, va), (rb, vb) = rings[k], rings[k + 1]
        for i in range(N):
            j = (i + 1) % N
            q = (ra[i], ra[j], rb[j], rb[i])
            f = bm.faces.new(q[::-1] if flip else q)
            f.material_index = slot_of(k); f.smooth = True
            uv = {ra[i]: (i / N, va), ra[j]: ((i + 1) / N, va), rb[j]: ((i + 1) / N, vb), rb[i]: (i / N, vb)}
            for l in f.loops: l[uvl].uv = (uv[l.vert][0] * uvscale, uv[l.vert][1] * 4 * uvscale)
    bm.normal_update()
    # outward check: the first outer face should point away from the axis
    bm.to_mesh(o.data); bm.free()
    set_slots(o)
    return o

def fix_winding(o, s, want_out_slot):
    """Make faces of the given slot face away from the arm axis (flip the whole mesh if not)."""
    me = o.data; ax = axis(s); score = 0
    for p in me.polygons:
        if p.material_index != want_out_slot: continue
        c = p.center; w = wrist(s); r = (c - w) - ax * (c - w).dot(ax)
        score += 1 if p.normal.dot(r) > 0 else -1
    if score < 0:
        bm = bmesh.new(); bm.from_mesh(me); bmesh.ops.reverse_faces(bm, faces=bm.faces[:]); bm.to_mesh(me); bm.free()

# ================================================================ sleeve
def fold(d, th, under, s):
    # v4: fewer, deliberate folds. Two long diagonal compression folds that spiral gently round
    # the forearm, one soft bunch ring above the cuff and an elbow crease underneath; each fold
    # is a smooth crest (cosine power), never noise, so the silhouette stays clean.
    elbow = 0.244 - SLEEVE_AT[s]
    k = 0.0
    for a, period, twist, ph in ((1.0, 0.062, 1.0, 0.4), (0.7, 0.085, -1.0, 2.1)):
        x = (d / period + twist * th / (2 * math.pi) + ph) % 1.0
        k += a * math.cos(math.pi * (x - 0.5)) ** 6
    env = ss(0.035, 0.06, d) * (0.55 + 0.45 * under)
    ring = math.exp(-((d - 0.052) / 0.008) ** 2) * (0.6 + 0.4 * math.cos(th - 0.6))
    crease = math.exp(-((d - elbow) / 0.03) ** 2) * under
    return env * k * 0.0030 + ring * 0.0022 + crease * 0.0035

def sleeve_r(s, inner=0):
    S = SLEEVE_AT[s]
    def fn(D, th, r0):
        d = D - S
        under = 0.5 - 0.5 * math.cos(th)
        off = 0.0056 + 0.0035 * ss(0.05, 0.16, d) + 0.0045 * under * ss(0.02, 0.13, d)
        u = d / 0.026
        if 0 <= u <= 1: off += 0.0021 * math.sin(math.pi * min(1.0, u * 1.12)) ** 0.7  # rolled cuff (v4: slimmer)
        off -= 0.0012 * math.exp(-((d - 0.028) / 0.0032) ** 2)                            # cuff crease
        off += fold(d, th, under, s)
        if inner == 1: off = off - 0.0052          # hem lip folds in toward the glove
        if inner == 2: off = 0.0028                # inside of the cuff, just over the glove
        return r0 + off
    return fn

sleeves = []
for s in SIDES:
    S = SLEEVE_AT[s]
    prof = [(S + 0.02, sleeve_r(s, 2)), (S + 0.006, sleeve_r(s, 2)), (S + 0.0012, sleeve_r(s, 1)), (S, sleeve_r(s, 1))]
    d = S; step = 0.0022
    while d < SLEEVE_END:
        prof.append((d, sleeve_r(s)))
        step = 0.0022 if d - S < 0.04 else (0.0045 if d - S < 0.16 else 0.008)
        d += step
    o = tube(f'Sleeve_{s}', s, prof, 56, lambda k: SL['SleeveIn'] if k < 2 else SL['Sleeve'], BASE_BVH, uvscale=1.0)
    fix_winding(o, s, SL['Sleeve'])
    skin_from_base(o)
    sleeves.append(o)

# ================================================================ strap
straps = []
for s in SIDES:
    a, b = STRAP; t = 0.0026; rr = 0.0011
    prof = []
    def band(lift_):
        return lambda D, th, r0: r0 + lift_
    # rounded rectangle cross-section: up the near edge, across, down the far edge
    for k in range(5):
        ang = math.pi / 2 * k / 4
        prof.append((a + rr - rr * math.cos(ang), band(t - rr + rr * math.sin(ang) - 0.0003 * (k == 0))))
    for k in range(1, 8): prof.append((a + rr + (b - a - 2 * rr) * k / 8, band(t)))
    for k in range(5):
        ang = math.pi / 2 * k / 4
        prof.append((b - rr + rr * math.sin(ang), band(t - rr + rr * math.cos(ang))))
    prof = [(a - 0.0004, band(-0.0004))] + prof + [(b + 0.0004, band(-0.0004))]
    o = tube(f'Strap_{s}', s, prof, 64, lambda k: SL['Strap'], GLOVE_BVH)
    fix_winding(o, s, SL['Strap'])
    skin_from_base(o)
    straps.append(o)

# ================================================================ armour pads
def pad(name, centre, along, across, length, width, bone, target_bvh, shape=3.0, thick=0.0034, lobes=0, nu=22, nv=10, tuck=0.0005, slot='Armour'):
    """Superellipse grid ray-projected onto the target along -up, then domed outward."""
    up = along.cross(across).normalized()
    if up.dot(UPZ) < 0: up = -up
    o = new_obj(name); bm = bmesh.new()
    grid = {}
    for i in range(nu + 1):
        for j in range(nv + 1):
            u, v = i / nu * 2 - 1, j / nv * 2 - 1
            # square grid -> superellipse disc (keeps the outline smooth)
            m = max(abs(u), abs(v)); rr = (abs(u) ** shape + abs(v) ** shape) ** (1 / shape)
            k = m / rr if rr > 1e-9 else 0
            uu, vv = u * k, v * k
            p = centre + along * (vv * length / 2) + across * (uu * width / 2)
            hit = target_bvh.ray_cast(p + up * 0.05, -up, 0.1)
            if hit[0] is None: hit = target_bvh.find_nearest(p)
            e = max(0.0, 1 - m)  # 0 at the rim, 1 in the middle
            dome = (1 - (1 - min(1, e * 2.6)) ** 2)
            h = -tuck + (thick + tuck) * dome
            if lobes:
                h -= thick * 0.28 * max(0.0, math.cos(uu * math.pi * lobes / 2)) ** 10 * dome  # grooves between knuckles
            grid[i, j] = bm.verts.new(hit[0] + hit[1] * h)
    for i in range(nu):
        for j in range(nv):
            f = bm.faces.new((grid[i, j], grid[i + 1, j], grid[i + 1, j + 1], grid[i, j + 1]))
            f.smooth = True
    bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=1e-6)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.normal_update()
    # face away from the hand
    if sum(f.normal.dot(up) for f in bm.faces) < 0: bmesh.ops.reverse_faces(bm, faces=bm.faces[:])
    for f in bm.faces: f.material_index = SL[slot]
    uvl = bm.loops.layers.uv.new('UVMap')
    for f in bm.faces:
        for l in f.loops:
            q = l.vert.co - centre; l[uvl].uv = (q.dot(across) / width + 0.5, q.dot(along) / length + 0.5)
    bm.to_mesh(o.data); bm.free()
    set_slots(o)
    skin_from_base(o, fixed=bone)
    return o

armour = []
for s in SIDES:
    knuck = [head(f'{d}_01_{s}') for d in ('index', 'middle', 'ring', 'pinky')]
    fwd = (head(f'middle_01_{s}') - head(f'hand_{s}')).normalized()
    across = (knuck[0] - knuck[3]).normalized(); across = (across - fwd * across.dot(fwd)).normalized()
    c = sum(knuck, Vector()) / 4 - fwd * 0.011
    armour.append(pad(f'Knuckle_{s}', c, fwd, across, 0.03, 0.088, f'hand_{s}', GLOVE_BVH, shape=3.2, thick=0.0042, lobes=4, nu=40, nv=12))
    for d in ('index', 'middle', 'ring', 'pinky'):
        b = f'{d}_01_{s}'
        dirb = (tail(b) - head(b)).normalized(); ac = (across - dirb * across.dot(dirb)).normalized()
        armour.append(pad(f'Pad_{d}_{s}', head(b).lerp(tail(b), 0.56), dirb, ac, (tail(b) - head(b)).length * 0.6, 0.0135, b, GLOVE_BVH, shape=2.4, thick=0.0022, nu=10, nv=10))
    b = f'thumb_02_{s}'
    dirb = (tail(b) - head(b)).normalized()
    side_ax = dirb.cross(UPZ).normalized()
    armour.append(pad(f'Pad_thumb_{s}', head(b).lerp(tail(b), 0.5), dirb, side_ax, (tail(b) - head(b)).length * 0.6, 0.015, b, GLOVE_BVH, shape=2.4, thick=0.0022, nu=10, nv=10))
    # velcro tab on the wrist strap (outer side)
    sbvh, _ = bvh_of(straps[SIDES.index(s)])
    ax = axis(s); e1 = (UPZ - ax * UPZ.dot(ax)).normalized(); e2 = ax.cross(e1)
    tab_c = wrist(s) - ax * (sum(STRAP) / 2) + (e1 * 0.5 + e2 * (0.85 if s == 'l' else -0.85)).normalized() * 0.03
    armour.append(pad(f'Tab_{s}', tab_c, -ax, e1.cross(-ax).normalized(), STRAP[1] - STRAP[0] + 0.004, 0.024, f'lowerarm_{s}', sbvh, shape=4.0, thick=0.0016, nu=14, nv=8, tuck=0.0002, slot='Strap'))

# ================================================================ join + skin
bpy.ops.object.select_all(action='DESELECT')
parts = [glove] + sleeves + straps + armour
for o in parts: o.select_set(True)
bpy.context.view_layer.objects.active = glove
bpy.ops.object.join()
arms = glove; arms.name = 'Arms'
bpy.data.objects.remove(BASE)
arms.parent = ARM
mod = arms.modifiers.new('Armature', 'ARMATURE'); mod.object = ARM
me = arms.data
# vertex colour: R = palm side (suede palm / finger pads), G = 0, B = 0
col = me.color_attributes.new('Col', 'BYTE_COLOR', 'POINT')
for v in me.vertices:
    s = side_of(v.co); d = up_d(s, v.co)
    col.data[v.index].color = (ss(0.25, 0.6, max(0.0, -v.normal.z)) * (1 - ss(-0.01, 0.015, d)), 0, 0, 1)
me.color_attributes.active_color = col
print('ARMS tris', sum(len(p.vertices) - 2 for p in me.polygons), 'verts', len(me.vertices))

# ================================================================ AO bake on a second UV set
def bake_ao(o, size=2048):
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'; sc.cycles.samples = 48
    uv = o.data.uv_layers.new(name='AO'); o.data.uv_layers.active = uv
    bpy.ops.object.select_all(action='DESELECT'); o.select_set(True); bpy.context.view_layer.objects.active = o
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.002, area_weight=0.0)
    bpy.ops.uv.pack_islands(margin=0.002)
    bpy.ops.object.mode_set(mode='OBJECT')
    img = bpy.data.images.new('ao', size, size)
    for m in MATS.values():
        n = m.node_tree.nodes.new('ShaderNodeTexImage'); n.image = img; m.node_tree.nodes.active = n
    sc.render.bake.margin = 8
    sc.world = bpy.data.worlds.new('w'); sc.world.color = (1, 1, 1)
    sc.world.light_settings.distance = 0.05
    bpy.ops.object.bake(type='AO')
    img.filepath_raw = f'{OUT}/pilot-arms-ao.jpg'; img.file_format = 'JPEG'
    sc.render.image_settings.quality = 88
    img.save()
    for m in MATS.values():
        for n in list(m.node_tree.nodes):
            if n.type == 'TEX_IMAGE': m.node_tree.nodes.remove(n)
    o.data.uv_layers.active = o.data.uv_layers['UVMap']
if BAKE: bake_ao(arms)

bpy.ops.object.select_all(action='DESELECT')
arms.select_set(True); ARM.select_set(True)
bpy.ops.export_scene.gltf(filepath=f'{OUT}/pilot-arms.glb', export_format='GLB', use_selection=True,
                          export_skins=True, export_animations=False, export_morph=False,
                          export_vertex_color='ACTIVE', export_image_format='NONE', export_tangents=False, export_yup=True)
print('exported')

if PREVIEW:
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'; sc.cycles.samples = 24; sc.cycles.device = 'CPU'
    sc.render.resolution_x, sc.render.resolution_y = 1100, 800
    cols = {'Glove': (0.03, 0.03, 0.032), 'Skin': (0.55, 0.33, 0.24), 'Armour': (0.09, 0.09, 0.095), 'Strap': (0.12, 0.1, 0.07), 'Sleeve': (0.06, 0.08, 0.05), 'SleeveIn': (0.02, 0.02, 0.02)}
    for n, m in MATS.items():
        bs = m.node_tree.nodes.get('Principled BSDF'); bs.inputs['Base Color'].default_value = (*cols[n], 1); bs.inputs['Roughness'].default_value = 0.55
    sc.world = sc.world or bpy.data.worlds.new('w'); sc.world.color = (0.3, 0.3, 0.32)
    sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN')); sun.data.energy = 4
    sun.rotation_euler = (0.6, 0.3, 0.8); bpy.context.collection.objects.link(sun)
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); bpy.context.collection.objects.link(cam)
    cam.data.lens = 40; sc.camera = cam
    tgt = head('hand_l') + Vector((0.04, 0.0, 0.0))
    for name, off in (('top', Vector((-0.14, -0.2, 0.3))), ('bot', Vector((-0.05, -0.25, -0.26)))):
        cam.location = tgt + off
        cam.rotation_euler = (tgt - cam.location).to_track_quat('-Z', 'Y').to_euler()
        sc.render.filepath = PREVIEW.replace('.png', f'-{name}.png')
        bpy.ops.render.render(write_still=True)
