# HINGE viewmodel rifle v4 ("Sexton" carbine, an original design): procedural hard-surface model.
#
#   python -I tools/build-rifle-v4.py -- <out-dir> [preview-prefix] [--nobake]
#
# Writes <out-dir>/rifle.glb (meshes + named material slots, no images) and <out-dir>/rifle-ao.jpg
# (baked on TEXCOORD_0: R = ambient occlusion, G = edge-wear mask from a Cycles bevel-normal bake,
# B = cavity). Materials (PBR, procedural detail normals/roughness) are made in src/render/rifle.js.
#
# Modelling: every part is an extruded profile (side profile along X, cross-section along Y) or
# an intersection of both, with boolean cuts (M-LOK slots, ejection port, magwell, ports) and
# then an angle-limited bevel + weighted normals so every edge catches a highlight.
#
# Blender axes: X right, Y forward (muzzle +Y), Z up. glTF export maps this to gun space
# (x right, y up, -z forward), so gun z = -Blender Y. Key points (gun space) match the
# viewmodel: sight line y 0.113, magwell top (0, -0.09, -0.075), muzzle (0, 0.008, -0.64).
#
# Exported nodes: Body (static), Mag (origin at the magwell top), Charge (charging handle),
# BoltRelease, Trigger, Lens; empties Muzzle, Sight, Eject, MagAt.
import bpy, bmesh, sys, math
from mathutils import Vector, Matrix

argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
OUT = argv[0] if argv else '/tmp'
PREVIEW = argv[1] if len(argv) > 1 and not argv[1].startswith('--') else None
BAKE = '--nobake' not in argv

bpy.ops.wm.read_factory_settings(use_empty=True)
SC = bpy.context.scene
MATS = {}
def mat(name):
    if name not in MATS:
        m = bpy.data.materials.new(name)
        MATS[name] = m
    return MATS[name]

def link(o):
    SC.collection.objects.link(o)
    return o

def mesh_obj(name, bm, slot):
    me = bpy.data.meshes.new(name)
    bm.normal_update()
    bm.to_mesh(me)
    bm.free()
    o = link(bpy.data.objects.new(name, me))
    o.data.materials.append(mat(slot))
    return o

def poly_prism(name, pts, a0, a1, axis, slot):
    """Extrude a closed 2D polygon. axis 'X': pts are (y, z), extruded x a0..a1.
    axis 'Y': pts are (x, z), extruded y a0..a1."""
    bm = bmesh.new()
    def v3(p, a):
        return (a, p[0], p[1]) if axis == 'X' else (p[0], a, p[1])
    lo = [bm.verts.new(v3(p, a0)) for p in pts]
    hi = [bm.verts.new(v3(p, a1)) for p in pts]
    n = len(pts)
    bm.faces.new(lo)
    bm.faces.new(list(reversed(hi)))
    for i in range(n):
        j = (i + 1) % n
        bm.faces.new((lo[i], lo[j], hi[j], hi[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return mesh_obj(name, bm, slot)

def box(name, c, s, slot):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = Vector((c[0] + v.co.x * s[0], c[1] + v.co.y * s[1], c[2] + v.co.z * s[2]))
    return mesh_obj(name, bm, slot)

def cyl(name, c, r, length, axis, slot, seg=32, r2=None):
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=seg, radius1=r, radius2=r if r2 is None else r2, depth=length)
    rot = {'X': Matrix.Rotation(math.pi / 2, 4, 'Y'), 'Y': Matrix.Rotation(-math.pi / 2, 4, 'X'), 'Z': Matrix()}[axis]
    bmesh.ops.transform(bm, matrix=Matrix.Translation(c) @ rot, verts=bm.verts)
    return mesh_obj(name, bm, slot)

def rrect(cx, cz, w, h, r, n=5):
    """Rounded rectangle outline (u, v) centred (cx, cz)."""
    pts = []
    for k, (sx, sz) in enumerate(((1, 1), (-1, 1), (-1, -1), (1, -1))):
        a0 = k * math.pi / 2
        ox, oz = cx + sx * (w / 2 - r), cz + sz * (h / 2 - r)
        for i in range(n + 1):
            a = a0 + (math.pi / 2) * i / n
            pts.append((ox + r * math.cos(a), oz + r * math.sin(a)))
    return pts

def boolean(o, cutter, op='DIFFERENCE', keep=False):
    m = o.modifiers.new('b', 'BOOLEAN')
    m.operation = op
    m.object = cutter
    m.solver = 'EXACT'
    apply_mods(o)
    if not keep:
        bpy.data.objects.remove(cutter)
    return o

def apply_mods(o):
    bpy.context.view_layer.objects.active = o
    for ob in bpy.context.selected_objects: ob.select_set(False)
    o.select_set(True)
    for m in list(o.modifiers):
        bpy.ops.object.modifier_apply(modifier=m.name)

def join(objs, name=None):
    objs = [o for o in objs if o]
    for ob in bpy.context.selected_objects: ob.select_set(False)
    for o in objs: o.select_set(True)
    bpy.context.view_layer.objects.active = objs[0]
    if len(objs) > 1: bpy.ops.object.join()
    if name: objs[0].name = name
    return objs[0]

def finish(o, width=0.0012, seg=2, angle=35):
    """Angle-limited bevel + weighted normals: hard-surface highlight on every edge."""
    bpy.context.view_layer.objects.active = o
    for ob in bpy.context.selected_objects: ob.select_set(False)
    o.select_set(True)
    bm = bmesh.new(); bm.from_mesh(o.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=1e-6)
    bm.to_mesh(o.data); bm.free()
    if width > 0:
        b = o.modifiers.new('bevel', 'BEVEL')
        b.width = width; b.segments = seg; b.limit_method = 'ANGLE'; b.angle_limit = math.radians(angle)
        b.harden_normals = True; b.use_clamp_overlap = True; b.miter_outer = 'MITER_ARC'
    bpy.ops.object.shade_smooth()
    w = o.modifiers.new('wn', 'WEIGHTED_NORMAL'); w.keep_sharp = True; w.weight = 100
    apply_mods(o)
    return o

PARTS = []    # static parts that join into Body
def part(o, width=0.0012, seg=2, angle=35):
    PARTS.append(finish(o, width, seg, angle))
    return o

# ------------------------------------------------------------------ upper receiver
cs_up = [(-0.0265, -0.019), (0.0265, -0.019), (0.0275, 0.030), (0.020, 0.0425), (-0.020, 0.0425), (-0.0275, 0.030)]
upper = poly_prism('upper', cs_up, -0.142, 0.145, 'Y', 'Metal')
side_up = [(-0.142, -0.019), (0.145, -0.019), (0.145, 0.043), (-0.128, 0.043), (-0.142, 0.030)]
boolean(upper, poly_prism('c', side_up, -0.05, 0.05, 'X', 'Metal'), 'INTERSECT')
boolean(upper, poly_prism('c', rrect(0.022, 0.004, 0.068, 0.024, 0.003), 0.022, 0.04, 'X', 'Metal'))   # ejection port (right)
# accent inlay groove (left), filled by the emissive Accent strip
boolean(upper, poly_prism('c', rrect(-0.01, 0.022, 0.17, 0.0042, 0.0019), -0.04, -0.0255, 'X', 'Metal'))
# side flats: a shallow relief panel on both sides of the upper
for sx in (-1, 1):
    boolean(upper, poly_prism('c', rrect(-0.055, 0.004, 0.10, 0.02, 0.004), sx * 0.0262, sx * 0.04, 'X', 'Metal'))
part(upper, 0.0011)
part(box('bolt', (0.016, 0.026, 0.004), (0.012, 0.064, 0.02), 'Steel'), 0.0006)  # bolt face behind the port
accent = poly_prism('Accent', rrect(-0.01, 0.022, 0.166, 0.0024, 0.0011), -0.0262, -0.0235, 'X', 'Accent')
finish(accent, 0)

# picatinny rail over the upper and handguard: base + teeth with chamfered sides
rail = poly_prism('rail', [(-0.0105, 0.0420), (0.0105, 0.0420), (0.0105, 0.0475), (0.0085, 0.0495), (-0.0085, 0.0495), (-0.0105, 0.0475)], -0.128, 0.402, 'Y', 'Metal')
teeth = []
y = -0.122
while y < 0.398:
    t = poly_prism('t', [(-0.0108, 0.049), (0.0108, 0.049), (0.0108, 0.0525), (0.0082, 0.0555), (-0.0082, 0.0555), (-0.0108, 0.0525)], y, y + 0.0052, 'Y', 'Metal')
    teeth.append(t)
    y += 0.01
rail = join([rail] + teeth)
part(rail, 0.0005, 1, 40)

# ------------------------------------------------------------------ lower receiver + magwell
side_lo = [(-0.136, -0.017), (-0.136, -0.048), (-0.118, -0.064), (0.024, -0.064), (0.030, -0.104), (0.034, -0.110),
           (0.124, -0.112), (0.131, -0.104), (0.128, -0.070), (0.142, -0.040), (0.142, -0.017)]
lower = poly_prism('lower', side_lo, -0.0285, 0.0285, 'X', 'Metal')
cs_lo = [(-0.0285, -0.012), (0.0285, -0.012), (0.0285, -0.090), (0.024, -0.12), (-0.024, -0.12), (-0.0285, -0.090)]
boolean(lower, poly_prism('c', cs_lo, -0.2, 0.2, 'Y', 'Metal'), 'INTERSECT')
boolean(lower, box('c', (0, 0.0755, -0.075), (0.029, 0.077, 0.09), 'Metal'))                        # mag opening
for sx in (-1, 1):                                                                                  # magwell relief
    boolean(lower, poly_prism('c', [(0.05, -0.098), (0.112, -0.1), (0.118, -0.05), (0.06, -0.047)], sx * 0.0272, sx * 0.04, 'X', 'Metal'))
    boolean(lower, poly_prism('c', rrect(-0.075, -0.040, 0.07, 0.016, 0.004), sx * 0.0275, sx * 0.04, 'X', 'Metal'))
boolean(lower, box('c', (0, -0.045, -0.064), (0.009, 0.05, 0.02), 'Metal'))                        # trigger slot
part(lower, 0.0011)
for yy in (-0.104, 0.122):                                                                          # takedown pins
    part(cyl('pin', (0, yy, -0.026), 0.0042, 0.06, 'X', 'Steel', 20), 0.0004)
# trigger guard (integral loop)
tg = poly_prism('tg', [(0.026, -0.060), (0.028, -0.094), (0.018, -0.104), (-0.080, -0.104), (-0.092, -0.090), (-0.090, -0.060)], -0.0075, 0.0075, 'X', 'Metal')
boolean(tg, poly_prism('c', [(0.019, -0.055), (0.019, -0.088), (0.012, -0.096), (-0.074, -0.096), (-0.084, -0.086), (-0.084, -0.055)], -0.02, 0.02, 'X', 'Metal'))
part(tg, 0.0012)
# selector lever (left, bronze) and mag release (right)
sel = poly_prism('sel', [(-0.08, -0.032), (-0.066, -0.032), (-0.058, -0.036), (-0.058, -0.042), (-0.066, -0.046), (-0.08, -0.044)], -0.034, -0.0285, 'X', 'Bronze')
part(sel, 0.0008)
part(cyl('selhub', (-0.0305, -0.074, -0.038), 0.0075, 0.004, 'X', 'Metal', 24), 0.0006)
part(cyl('magrel', (0.031, 0.015, -0.052), 0.0062, 0.006, 'X', 'Steel', 24), 0.0008)

# ------------------------------------------------------------------ pistol grip
grip_side = [(-0.074, -0.058), (-0.083, -0.084), (-0.089, -0.106), (-0.094, -0.122), (-0.093, -0.132), (-0.097, -0.142),
             (-0.104, -0.166), (-0.108, -0.180), (-0.118, -0.186), (-0.150, -0.184), (-0.158, -0.176), (-0.152, -0.148),
             (-0.142, -0.116), (-0.134, -0.088), (-0.133, -0.070), (-0.146, -0.060), (-0.140, -0.052), (-0.112, -0.058)]
grip = poly_prism('Grip', grip_side, -0.0155, 0.0155, 'X', 'Grip')
cs_g = [(-0.0155, 0), (0.0155, 0), (0.0155, -0.12), (0.0095, -0.2), (-0.0095, -0.2), (-0.0155, -0.12)]
boolean(grip, poly_prism('c', cs_g, -0.3, 0.1, 'Y', 'Grip'), 'INTERSECT')
part(grip, 0.0065, 4, 25)
part(poly_prism('gripcap', [(-0.112, -0.181), (-0.154, -0.180), (-0.160, -0.186), (-0.156, -0.192), (-0.116, -0.193), (-0.108, -0.187)], -0.0142, 0.0142, 'X', 'Polymer'), 0.0025, 2)

# ------------------------------------------------------------------ handguard (M-LOK style, hollow, octagonal)
def octa(w, h, c):
    return [(w, -h + c), (w, h - c), (w - c, h), (-w + c, h), (-w, h - c), (-w, -h + c), (-w + c, -h), (w - c, -h)]
hg = poly_prism('hg', octa(0.029, 0.039, 0.013), 0.142, 0.405, 'Y', 'Metal')
boolean(hg, poly_prism('c', octa(0.0255, 0.0355, 0.012), 0.13, 0.415, 'Y', 'Metal'))
slots = []
for yy in (0.178, 0.226, 0.274, 0.322, 0.370):
    for sx in (-1, 1):
        slots.append(poly_prism('s', [(yy + p[0], p[1]) for p in rrect(0, -0.004, 0.032, 0.0075, 0.0037)], sx * 0.02, sx * 0.04, 'X', 'Metal'))
    bm = bmesh.new()   # bottom slot: rounded rect in XY, extruded down
    pts = rrect(0, yy, 0.0075, 0.032, 0.0037)
    lo = [bm.verts.new((p[0], p[1], -0.05)) for p in pts]; hi = [bm.verts.new((p[0], p[1], -0.03)) for p in pts]
    bm.faces.new(lo); bm.faces.new(list(reversed(hi)))
    for i in range(len(pts)):
        j = (i + 1) % len(pts); bm.faces.new((lo[i], lo[j], hi[j], hi[i]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    slots.append(mesh_obj('s', bm, 'Metal'))
for yy in (0.20, 0.30):  # small round vents on the 45 deg faces
    for sx in (-1, 1):
        c = cyl('v', (sx * 0.027, yy, 0.031), 0.0042, 0.03, 'Z', 'Metal', 16)
        c.rotation_euler = (0, sx * math.radians(45), 0); apply_mods(c)
        slots.append(c)
boolean(hg, join(slots))
part(hg, 0.0010)
part(poly_prism('hgnut', octa(0.0272, 0.037, 0.012), 0.140, 0.152, 'Y', 'Metal'), 0.0015)
# hand stop under the front of the handguard
part(poly_prism('stop', [(0.352, -0.039), (0.392, -0.039), (0.394, -0.046), (0.382, -0.054), (0.362, -0.052)], -0.010, 0.010, 'X', 'Polymer'), 0.0018, 2)
# folded front sight on the rail
part(poly_prism('fsight', [(0.37, 0.0555), (0.398, 0.0555), (0.398, 0.064), (0.384, 0.066), (0.37, 0.061)], -0.009, 0.009, 'X', 'Metal'), 0.0009)

# ------------------------------------------------------------------ barrel, gas block, muzzle device
part(cyl('barrel', (0, 0.48, 0.008), 0.0105, 0.16, 'Y', 'Steel', 32), 0.0)
part(cyl('barrel2', (0, 0.553, 0.008), 0.0085, 0.02, 'Y', 'Steel', 32), 0.0)
gb = cyl('gas', (0, 0.413, 0.008), 0.0165, 0.018, 'Y', 'Steel', 32)
part(gb, 0.0012)
md = cyl('muzzle', (0, 0.598, 0.008), 0.0158, 0.08, 'Y', 'Steel', 40)
boolean(md, cyl('c', (0, 0.598, 0.008), 0.0072, 0.2, 'Y', 'Steel', 24))                        # bore
ports = []
for k, yy in enumerate((0.575, 0.594, 0.613)):
    for ang in (-50, 0, 50):
        p = box('p', (0, yy, 0.03), (0.0048 if k < 2 else 0.006, 0.0075, 0.02), 'Steel')
        p.rotation_euler = (0, math.radians(ang), 0)
        p.location = (0, 0, 0)
        apply_mods(p)
        bm = bmesh.new(); bm.from_mesh(p.data)
        bmesh.ops.transform(bm, matrix=Matrix.Translation((0, 0, 0.008)) @ Matrix.Rotation(math.radians(ang), 4, 'Y') @ Matrix.Translation((0, 0, -0.008)), verts=bm.verts)
        bm.to_mesh(p.data); bm.free()
        ports.append(p)
boolean(md, join(ports))
# crown chamfer
boolean(md, cyl('c', (0, 0.642, 0.008), 0.03, 0.02, 'Y', 'Steel', 40, r2=0.0), 'DIFFERENCE')
part(md, 0.0008, 2, 30)
part(cyl('mring', (0, 0.556, 0.008), 0.0168, 0.006, 'Y', 'Bronze', 40), 0.0008)

# ------------------------------------------------------------------ buffer tube + stock + butt pad
# skeleton stock folded along the RIGHT side of the receiver (hidden behind it at hip, out of
# the frame): end cap with hinge knuckle, open frame arm, rubber butt pad at the front
part(poly_prism('endcap', [(-0.152, 0.036), (-0.140, 0.040), (-0.140, -0.050), (-0.152, -0.052)], -0.024, 0.024, 'X', 'Metal'), 0.0015)
part(cyl('hinge', (0.030, -0.150, -0.006), 0.0065, 0.07, 'Z', 'Steel', 24), 0.0006)
fold = poly_prism('fold', [(-0.150, 0.026), (0.075, 0.020), (0.090, 0.012), (0.090, -0.044), (0.075, -0.050), (-0.150, -0.040)], 0.0300, 0.0395, 'X', 'Polymer')
boolean(fold, poly_prism('c', [(-0.125, 0.012), (0.060, 0.008), (0.060, -0.030), (-0.125, -0.026)], 0.02, 0.05, 'X', 'Polymer'))
part(fold, 0.0018, 2)
part(poly_prism('butt', [(0.090, 0.014), (0.102, 0.012), (0.102, -0.046), (0.090, -0.046)], 0.0295, 0.0405, 'X', 'Rubber'), 0.0025, 2)
# QD sling cup on the castle plate, left
part(cyl('qd', (-0.026, -0.146, -0.03), 0.0068, 0.006, 'X', 'Steel', 24), 0.0008)

# ------------------------------------------------------------------ optic (original hex-hood reflex)
part(poly_prism('mount', [(-0.030, 0.0555), (0.030, 0.0555), (0.026, 0.0600), (-0.026, 0.0600)], -0.0145, 0.0145, 'X', 'Optic'), 0.0012)
part(cyl('knob', (0.020, 0.0, 0.0585), 0.0072, 0.01, 'X', 'Bronze', 24), 0.0008)
cs_o = [(0.0245, 0.0560), (0.0285, 0.0820), (0.0255, 0.1160), (0.014, 0.1305), (-0.014, 0.1305), (-0.0255, 0.1160), (-0.0285, 0.0820), (-0.0245, 0.0560)]
opt = poly_prism('optic', cs_o, -0.038, 0.034, 'Y', 'Optic')
boolean(opt, poly_prism('c', [(-0.038, 0.06), (0.034, 0.06), (0.034, 0.1120), (0.018, 0.1360), (-0.038, 0.1360)], -0.05, 0.05, 'X', 'Optic'), 'INTERSECT')
boolean(opt, poly_prism('c', rrect(0, 0.0985, 0.037, 0.033, 0.006), -0.0840, 0.0840, 'Y', 'Optic'))
boolean(opt, poly_prism('c', [(-0.026, 0.0580), (0.026, 0.0580), (0.026, 0.0780), (-0.026, 0.0780)], -0.022, 0.022, 'Y', 'Optic'))  # waist under the hood (obase refills it narrower)
part(opt, 0.0011)
part(poly_prism('obase', [(-0.026, 0.0565), (0.026, 0.0565), (0.026, 0.0800), (-0.026, 0.0800)], -0.0175, 0.0175, 'X', 'Optic'), 0.0014)
part(cyl('turret', (0.030, 0.004, 0.0870), 0.0105, 0.012, 'X', 'Optic', 32), 0.0009)
part(cyl('tcap', (0.0362, 0.004, 0.0870), 0.0092, 0.003, 'X', 'Bronze', 32), 0.0006)
for i, yy in enumerate((-0.024, -0.010)):
    part(box('btn', (-0.006 + i * 0.012, -0.031, 0.1315), (0.008, 0.006, 0.003), 'Rubber'), 0.0008)
part(box('emitter', (0, -0.033, 0.0810), (0.008, 0.006, 0.006), 'Optic'), 0.0008)

# ------------------------------------------------------------------ separate moving parts
# magazine (origin at the magwell top, gun (0, -0.09, -0.075) -> Blender (0, 0.075, -0.09))
def mag_side(t):  # t 0 top .. 1 bottom; returns (front y, back y, z)
    z = -0.024 - t * 0.218
    bend = 0.030 * t * t
    return 0.111 + bend, 0.040 + bend, z
N = 12
front = [(mag_side(i / N)[0], mag_side(i / N)[2]) for i in range(N + 1)]
back = [(mag_side(i / N)[1], mag_side(i / N)[2]) for i in range(N + 1)]
mag = poly_prism('Mag', front + list(reversed(back)), -0.0135, 0.0135, 'X', 'MagPoly')
for sx in (-1, 1):  # recessed side panel with grip ribs
    boolean(mag, poly_prism('c', [(f[0] - 0.009, f[1]) for f in front[5:12]] + [(b[0] + 0.009, b[1]) for b in reversed(back[5:12])], sx * 0.0125, sx * 0.03, 'X', 'MagPoly'))
ribs = []
for i in range(6, 12):
    f, b = mag_side(i / N + 0.04), mag_side(i / N + 0.04)
    for sx in (-1, 1):
        ribs.append(poly_prism('r', [(f[1] + 0.012, f[2] - 0.0018), (f[0] - 0.012, f[2] - 0.0018), (f[0] - 0.012, f[2] + 0.0018), (f[1] + 0.012, f[2] + 0.0018)], sx * 0.0115, sx * 0.0137, 'X', 'MagPoly'))
mag = join([mag] + ribs)
fb = mag_side(1.0)
mag = join([mag, poly_prism('fp', [(fb[0] + 0.006, fb[2] + 0.004), (fb[0] + 0.006, fb[2] - 0.010), (fb[1] - 0.004, fb[2] - 0.010), (fb[1] - 0.004, fb[2] + 0.004)], -0.0162, 0.0162, 'X', 'MagPoly')])
finish(mag, 0.0014, 2, 30)
case = cyl('case', (0, 0.069, -0.0205), 0.0048, 0.045, 'Y', 'Brass', 20)
tip = cyl('tip', (0, 0.1, -0.0205), 0.0042, 0.018, 'Y', 'Brass', 20, r2=0.001)
for o in (case, tip): finish(o, 0)
mag = join([mag, case, tip], 'Mag')
charge = join([
    poly_prism('ch', [(-0.155, 0.031), (-0.120, 0.031), (-0.120, 0.039), (-0.155, 0.040)], -0.007, 0.007, 'X', 'Metal'),
    poly_prism('chw', [(-0.163, 0.028), (-0.146, 0.028), (-0.144, 0.042), (-0.163, 0.043)], -0.022, 0.022, 'X', 'Metal'),
], 'Charge')
finish(charge, 0.0012, 2)
latch = poly_prism('lat', [(-0.161, 0.030), (-0.149, 0.030), (-0.149, 0.041), (-0.161, 0.041)], -0.029, -0.021, 'X', 'Bronze')
finish(latch, 0.0012, 2)
charge = join([charge, latch], 'Charge')
bolt = poly_prism('BoltRelease', [(0.004, -0.024), (0.026, -0.030), (0.030, -0.040), (0.022, -0.048), (0.006, -0.042)], -0.0335, -0.0285, 'X', 'Bronze')
finish(bolt, 0.0009, 2)
trig = poly_prism('Trigger', [(-0.030, -0.058), (-0.020, -0.058), (-0.024, -0.072), (-0.032, -0.084), (-0.040, -0.090), (-0.042, -0.087), (-0.034, -0.077), (-0.030, -0.066)], -0.003, 0.003, 'X', 'Steel')
finish(trig, 0.0008, 2)
lens = poly_prism('Lens', rrect(0, 0.0985, 0.037, 0.033, 0.006), 0.0, 0.0012, 'Y', 'Glass')
finish(lens, 0)

for o in PARTS:  # collapsed stock position (keeps the butt out of the hip-fire frame)
    if o.name.split('.')[0] in ():
        o.data.transform(Matrix.Translation((0, 0.045, 0)))
body = join(PARTS + [accent], 'Body')

def empty(name, co):
    e = link(bpy.data.objects.new(name, None)); e.location = co; return e
empty('Muzzle', (0, 0.640, 0.008)); empty('Sight', (0, 0.0, 0.0975)); empty('Eject', (0.03, 0.024, 0.004)); empty('MagAt', (0, 0.075, -0.09))
# mag origin at the magwell top
bpy.context.scene.cursor.location = (0, 0.075, -0.09)
for ob in bpy.context.selected_objects: ob.select_set(False)
mag.select_set(True); bpy.context.view_layer.objects.active = mag
bpy.ops.object.origin_set(type='ORIGIN_CURSOR')

MOVING = [mag, charge, bolt, trig, lens]
ALL = [body] + MOVING
# ------------------------------------------------------------------ one shared UV atlas + bake
for ob in bpy.context.selected_objects: ob.select_set(False)
for o in ALL: o.select_set(True)
bpy.context.view_layer.objects.active = body
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.uv.smart_project(angle_limit=math.radians(50), island_margin=0.003, area_weight=0.0, scale_to_bounds=False)
bpy.ops.uv.pack_islands(margin=0.002, rotate=True)
bpy.ops.object.mode_set(mode='OBJECT')

tris = sum(len(o.data.polygons) for o in ALL)
print('faces', tris, {o.name: len(o.data.polygons) for o in ALL})

if BAKE:
    import numpy as np
    SIZE = 2048
    SC.render.engine = 'CYCLES'
    SC.cycles.device = 'CPU'
    SC.cycles.samples = 48
    SC.render.bake.margin = 8
    def bake(kind, setup):
        img = bpy.data.images.new(kind, SIZE, SIZE, alpha=False, float_buffer=True)
        for m in MATS.values():
            m.use_nodes = True
            nt = m.node_tree
            for n in list(nt.nodes):
                if n.type != 'OUTPUT_MATERIAL': nt.nodes.remove(n)
            outn = [n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'][0]
            setup(nt, outn)
            t = nt.nodes.new('ShaderNodeTexImage'); t.image = img; nt.nodes.active = t
        for ob in bpy.context.selected_objects: ob.select_set(False)
        for o in ALL: o.select_set(True)
        bpy.context.view_layer.objects.active = body
        bpy.ops.object.bake(type='AO' if kind == 'ao' else 'EMIT')
        return np.array(img.pixels[:]).reshape(SIZE, SIZE, 4)
    def ao_setup(nt, outn):
        d = nt.nodes.new('ShaderNodeBsdfDiffuse'); nt.links.new(d.outputs[0], outn.inputs[0])
    SC.world = bpy.data.worlds.new('w')
    SC.world.light_settings.distance = 0.05
    ao = bake('ao', ao_setup)
    def edge_setup(nt, outn):
        bev = nt.nodes.new('ShaderNodeBevel'); bev.inputs['Radius'].default_value = 0.0018; bev.samples = 8
        geo = nt.nodes.new('ShaderNodeNewGeometry')
        dot = nt.nodes.new('ShaderNodeVectorMath'); dot.operation = 'DOT_PRODUCT'
        nt.links.new(bev.outputs[0], dot.inputs[0]); nt.links.new(geo.outputs['Normal'], dot.inputs[1])
        mr = nt.nodes.new('ShaderNodeMapRange'); mr.inputs[1].default_value = 0.995; mr.inputs[2].default_value = 0.80
        nt.links.new(dot.outputs['Value'], mr.inputs[0])
        em = nt.nodes.new('ShaderNodeEmission'); nt.links.new(mr.outputs[0], em.inputs[0])
        nt.links.new(em.outputs[0], outn.inputs[0])
    SC.cycles.samples = 16
    edge = bake('edge', edge_setup)
    a = np.clip(ao[..., 0], 0, 1)
    e = np.clip(edge[..., 0], 0, 1)
    # cavity: local AO contrast (AO vs a blurred AO) for crevice darkening
    k = np.ones(9) / 9
    blur = a.copy()
    for ax in (0, 1): blur = np.apply_along_axis(lambda m: np.convolve(m, k, mode='same'), ax, blur)
    cav = np.clip(0.5 + (a - blur) * 4, 0, 1)
    rgb = np.stack([a, e, cav, np.ones_like(a)], -1)
    out = bpy.data.images.new('rifle-ao', SIZE, SIZE, alpha=False)
    out.pixels = rgb.astype(np.float32).ravel()
    out.filepath_raw = f'{OUT}/rifle-ao.jpg'; out.file_format = 'JPEG'
    SC.render.image_settings.file_format = 'JPEG'; SC.render.image_settings.color_mode = 'RGB'
    SC.render.image_settings.quality = 90
    out.save_render(f'{OUT}/rifle-ao.jpg')
    print('baked')

for m in MATS.values():  # names only in the glb; the web build makes the PBR materials
    m.use_nodes = False
for ob in bpy.context.selected_objects: ob.select_set(False)
for o in ALL: o.select_set(True)
for e in bpy.data.objects:
    if e.type == 'EMPTY': e.select_set(True)
bpy.ops.export_scene.gltf(filepath=f'{OUT}/rifle.glb', export_format='GLB', use_selection=True, export_apply=True,
                          export_normals=True, export_materials='EXPORT', export_image_format='NONE', export_yup=True)
print('exported')

if PREVIEW:
    SC.render.engine = 'BLENDER_WORKBENCH'
    SC.display.shading.light = 'STUDIO'; SC.display.shading.color_type = 'MATERIAL'
    SC.display.shading.show_cavity = True
    cols = {'Metal': (0.09, 0.09, 0.1), 'Polymer': (0.05, 0.05, 0.05), 'Grip': (0.06, 0.06, 0.06), 'Steel': (0.12, 0.12, 0.13), 'Bronze': (0.6, 0.38, 0.15),
            'Rubber': (0.03, 0.03, 0.03), 'Optic': (0.04, 0.04, 0.045), 'Accent': (1, 0.6, 0.1), 'MagPoly': (0.07, 0.065, 0.06), 'Brass': (0.8, 0.6, 0.2), 'Glass': (0.3, 0.5, 0.6)}
    for n, m in MATS.items(): m.diffuse_color = (*cols.get(n, (0.5, 0.5, 0.5)), 1)
    SC.render.resolution_x, SC.render.resolution_y = 1600, 900
    cam = link(bpy.data.objects.new('cam', bpy.data.cameras.new('cam')))
    cam.data.lens = 50; SC.camera = cam
    for i, (loc, tgt) in enumerate((((-1.1, 0.12, 0.12), (0, 0.13, -0.03)), ((-0.55, -0.45, 0.35), (0, 0.1, -0.02)), ((0.9, 0.3, 0.2), (0, 0.13, -0.03)), ((-0.25, 0.05, 0.06), (0, 0.05, -0.04)))):
        cam.location = loc
        d = Vector(tgt) - Vector(loc)
        cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
        SC.render.filepath = f'{PREVIEW}-{i}.png'
        bpy.ops.render.render(write_still=True)
print('done')
