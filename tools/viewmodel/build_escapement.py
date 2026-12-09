"""Build the Escapement wrist device (Unit 2 of the SECOND HAND viewmodel rebuild).

Models the military sci-fi Escapement on the left forearm flat sleeve spot,
bakes 1024px PBR textures (public/models/textures/escapement_*.webp), rigs
rigidly to lowerarm_l while keeping escapement_dial / escapement_ring /
escapement_sweep as separate addressable glTF nodes, checks posed rifle-hold
clearances against sleeve & skin, and renders cuff-closeup.png.

Can be invoked from build_arms.py (default full pipeline) or standalone:
    /workspace/hinge-run/bpyenv/bin/python tools/viewmodel/build_arms.py
"""
import math
import os
import sys
import numpy as np

import bpy
import bmesh
from mathutils import Vector, Matrix, Quaternion
from mathutils.bvhtree import BVHTree

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
TEX_SRC = '/workspace/tools/src/textures'
OUT_TEX_DIR = os.path.join(REPO_ROOT, 'public', 'models', 'textures')
SHOT_DIR = '/workspace/hinge-shots/rebuild'
FONT_STENCIL = '/usr/share/fonts/truetype/sand-box/google/Barlow Semi Condensed/BarlowSemiCondensed-Bold.ttf'


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0))) if abs(e1 - e0) > 1e-8 else 0.0
    return t * t * (3.0 - 2.0 * t)


def compute_mount_frame(sleeve, landmarks):
    """Compute orthonormal frame (O_mount, X_rad, Y_distal, Z_dorsal) on the left forearm flat spot."""
    wr = landmarks['l']['wrist']
    el = landmarks['l']['elbow']
    ax_distal = (wr - el).normalized()  # elbow -> wrist
    dorsal_hint = Vector((0.94, 0.16, 0.28)).normalized()
    u_ax = ax_distal.cross(dorsal_hint).normalized()   # ulnar/posterior
    v_ax = u_ax.cross(ax_distal).normalized()          # dorsal/outer (~player eye)

    deps = bpy.context.evaluated_depsgraph_get()
    ev = sleeve.evaluated_get(deps)
    bm_s = bmesh.new()
    bm_s.from_mesh(ev.to_mesh())
    bm_s.normal_update()
    bvh_s = BVHTree.FromBMesh(bm_s)
    ev.to_mesh_clear()

    # Center of the 9cm flat spot (2cm..11cm above wrist -> center at 6.5cm)
    d_center = 0.065
    c_line = wr - ax_distal * d_center
    hit, nrm, _, _ = bvh_s.ray_cast(c_line + v_ax * 0.12, -v_ax, 0.14)
    if hit is None:
        hit, nrm, _, _ = bvh_s.find_nearest(c_line + v_ax * 0.042)

    # Local right-handed frame:
    # +Y = toward wrist (12 o'clock from player POV), +Z = dorsal outward, +X = thumb/radial side
    z_ax = (v_ax * 0.65 + nrm * 0.35).normalized()
    y_ax = (ax_distal - z_ax * ax_distal.dot(z_ax)).normalized()
    x_ax = y_ax.cross(z_ax).normalized()
    z_ax = x_ax.cross(y_ax).normalized()

    rot_mat = Matrix((x_ax, y_ax, z_ax)).transposed().to_4x4()
    mount_mat = Matrix.Translation(hit) @ rot_mat

    return {
        'origin': hit.copy(),
        'x': x_ax,
        'y': y_ax,
        'z': z_ax,
        'mount_mat': mount_mat,
        'wr': wr,
        'el': el,
        'ax_distal': ax_distal,
        'u_ax': u_ax,
        'v_ax': v_ax,
        'bvh_s': bvh_s,
        'bm_s': bm_s,
    }


def sample_sleeve_world(frame, d_up, ang, offset=0.0):
    """Raycast onto left sleeve at axial distance d_up (from wrist) and angle ang around dorsal."""
    wr = frame['wr']
    ax_d = frame['ax_distal']
    c = wr - ax_d * d_up
    rdir = (frame['v_ax'] * math.cos(ang) + frame['u_ax'] * math.sin(ang)).normalized()
    hit, _, _, _ = frame['bvh_s'].ray_cast(c + rdir * 0.12, -rdir, 0.14)
    if hit is None:
        hit, _, _, _ = frame['bvh_s'].find_nearest(c + rdir * 0.042)
    return hit + rdir * offset, rdir


def apply_bevel_and_triangulate_ngons(obj, width=0.0008, segments=2):
    """Apply a real Blender Bevel modifier cleanly and triangulate >4-gon faces."""
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.select_all(action='DESELECT')
    obj.select_set(True)
    bev = obj.modifiers.new('EscBevel', 'BEVEL')
    bev.offset_type = 'OFFSET'
    bev.width = width
    bev.segments = segments
    bev.limit_method = 'ANGLE'
    bev.angle_limit = math.radians(32.0)
    bev.use_clamp_overlap = True
    bev.harden_normals = False
    bpy.ops.object.modifier_apply(modifier=bev.name)

    # Ensure target mesh has enough material slots so material_index isn't clamped
    while len(obj.data.materials) < 3:
        obj.data.materials.append(None)

    bm = bmesh.new()
    bm.from_mesh(obj.data)
    ngons = [f for f in bm.faces if len(f.verts) > 4]
    if ngons:
        bmesh.ops.triangulate(bm, faces=ngons)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()
    for p in obj.data.polygons:
        p.use_smooth = True
    obj.data.update()


def add_box_part(bm, x0, x1, y0, y1, z0, z1, mat_idx=0, taper_top=0.0, chamf_xy=0.0):
    """Create a manifold octagonal-chamfered or rectangular block in local space."""
    cx, cy = (x0 + x1) * 0.5, (y0 + y1) * 0.5
    hx, hy = (x1 - x0) * 0.5, (y1 - y0) * 0.5
    c = min(chamf_xy, hx * 0.45, hy * 0.45)

    def make_loop(z_val, shrink):
        sx = max(0.0005, hx - shrink)
        sy = max(0.0005, hy - shrink)
        cs = max(0.0, c - shrink * 0.5)
        if cs > 1e-5:
            pts = [
                (cx - sx + cs, cy - sy),
                (cx + sx - cs, cy - sy),
                (cx + sx, cy - sy + cs),
                (cx + sx, cy + sy - cs),
                (cx + sx - cs, cy + sy),
                (cx - sx + cs, cy + sy),
                (cx - sx, cy + sy - cs),
                (cx - sx, cy - sy + cs),
            ]
        else:
            pts = [(cx - sx, cy - sy), (cx + sx, cy - sy), (cx + sx, cy + sy), (cx - sx, cy + sy)]
        return [bm.verts.new((px, py, z_val)) for (px, py) in pts]

    bot = make_loop(z0, 0.0)
    top = make_loop(z1, taper_top)
    n = len(bot)
    f_bot = bm.faces.new(list(reversed(bot)))
    f_top = bm.faces.new(top)
    f_bot.material_index = mat_idx
    f_top.material_index = mat_idx
    for i in range(n):
        inext = (i + 1) % n
        f = bm.faces.new((bot[i], bot[inext], top[inext], top[i]))
        f.material_index = mat_idx


def build_escapement_meshes(frame):
    """Construct escapement_housing (multi-part bevelled military sci-fi rig), dial, ring, sweep."""
    mount_inv = frame['mount_mat'].inverted()
    dial_local_c = Vector((0.0, 0.011, 0.0128))  # ~12.8mm proud of sleeve at dial floor (above 10.6mm deck!)
    dial_tilt = Matrix.Rotation(math.radians(-5.0), 4, 'X')  # subtle 5 deg tilt toward eye
    dial_local_mat = Matrix.Translation(dial_local_c) @ dial_tilt
    dial_world_mat = frame['mount_mat'] @ dial_local_mat

    # ------------------------------------------------------------------
    # 1. Conformed Base Saddle (wraps ~40% circumference = +-72 deg, 9cm long)
    # ------------------------------------------------------------------
    saddle_obj = bpy.data.objects.new('_EscSaddle', bpy.data.meshes.new('_EscSaddle'))
    bpy.context.scene.collection.objects.link(saddle_obj)
    for _ in range(3):
        saddle_obj.data.materials.append(None)
    bm_sad = bmesh.new()

    ny, na = 10, 14
    # Axial span: d_up in [0.020, 0.110] -> 90mm long starting 2cm above wrist
    # Angle span: [-72 deg, +72 deg] -> 144 deg = 40% of 360 deg circumference
    d_vals = [0.020 + (i / ny) * 0.090 for i in range(ny + 1)]
    a_vals = [math.radians(-72.0 + (j / na) * 144.0) for j in range(na + 1)]

    inner_grid = []
    outer_grid = []
    for iy, d_up in enumerate(d_vals):
        ty = (iy / ny) * 2.0 - 1.0  # -1 = wrist (distal), +1 = elbow (proximal)
        in_row, out_row = [], []
        for ia, ang in enumerate(a_vals):
            ta = (ia / na) * 2.0 - 1.0
            # Taper saddle corners smoothly at distal/proximal flanks
            corner_mask = 1.0 - smoothstep(0.72, 1.0, abs(ty)) * smoothstep(0.60, 1.0, abs(ta))
            # Tuck underside -1.5mm inside sleeve so zero gap or floating
            p_in, rdir = sample_sleeve_world(frame, d_up, ang, offset=-0.0015)
            # Outer saddle shell: 5.5mm thick on center crown, tapering to 1.6mm at flanks
            flank_taper = 1.0 - 0.65 * (abs(ta) ** 1.6)
            end_taper = 1.0 - 0.45 * (abs(ty) ** 2.2)
            th = (0.0018 + 0.0046 * flank_taper * end_taper) * (0.45 + 0.55 * corner_mask)
            p_out = p_in + rdir * (0.0015 + th)
            in_row.append(bm_sad.verts.new(mount_inv @ p_in))
            out_row.append(bm_sad.verts.new(mount_inv @ p_out))
        inner_grid.append(in_row)
        outer_grid.append(out_row)

    for iy in range(ny):
        for ia in range(na):
            f_out = bm_sad.faces.new((outer_grid[iy][ia], outer_grid[iy][ia + 1], outer_grid[iy + 1][ia + 1], outer_grid[iy + 1][ia]))
            f_out.material_index = 0
            f_in = bm_sad.faces.new((inner_grid[iy][ia], inner_grid[iy + 1][ia], inner_grid[iy + 1][ia + 1], inner_grid[iy][ia + 1]))
            f_in.material_index = 0
    # Close perimeter rims
    for iy in range(ny):
        f1 = bm_sad.faces.new((inner_grid[iy][0], outer_grid[iy][0], outer_grid[iy + 1][0], inner_grid[iy + 1][0]))
        f2 = bm_sad.faces.new((outer_grid[iy][na], inner_grid[iy][na], inner_grid[iy + 1][na], outer_grid[iy + 1][na]))
        f1.material_index = 0; f2.material_index = 0
    for ia in range(na):
        f1 = bm_sad.faces.new((outer_grid[0][ia], inner_grid[0][ia], inner_grid[0][ia + 1], outer_grid[0][ia + 1]))
        f2 = bm_sad.faces.new((inner_grid[ny][ia], outer_grid[ny][ia], outer_grid[ny][ia + 1], inner_grid[ny][ia + 1]))
        f1.material_index = 0; f2.material_index = 0

    bmesh.ops.recalc_face_normals(bm_sad, faces=bm_sad.faces)
    bm_sad.to_mesh(saddle_obj.data)
    bm_sad.free()
    for p in saddle_obj.data.polygons:
        p.use_smooth = True
    saddle_obj.data.update()

    # ------------------------------------------------------------------
    # 2. Hard-Surface Layered Gunmetal Housing Plates (with applied BEVEL modifier!)
    # ------------------------------------------------------------------
    plates_obj = bpy.data.objects.new('_EscPlates', bpy.data.meshes.new('_EscPlates'))
    bpy.context.scene.collection.objects.link(plates_obj)
    for _ in range(3):
        plates_obj.data.materials.append(None)
    bm_p = bmesh.new()

    # Layer 2A: Main mid-chassis deck (kept below dial floor z=0.0114 so dial never clips!)
    # Distal dial chassis block (y in [-0.011, +0.036], top z=0.0106)
    add_box_part(bm_p, -0.023, 0.023, -0.011, 0.036, 0.0025, 0.0106, mat_idx=0, taper_top=0.0018, chamf_xy=0.0065)
    # Proximal electronics/stencil manifold block (y in [-0.038, -0.0124], crisp 1.4mm engraved seam)
    add_box_part(bm_p, -0.021, 0.021, -0.038, -0.0124, 0.0025, 0.0098, mat_idx=0, taper_top=0.0015, chamf_xy=0.0055)
    # Recessed seam bridge core underneath
    add_box_part(bm_p, -0.018, 0.018, -0.016, -0.008, 0.0025, 0.0082, mat_idx=0, taper_top=0.0, chamf_xy=0.002)

    # Layer 2B: Angled flat stencil nameplate on proximal deck (for LONGCASE · ESC-2, readable at 35cm!)
    bm_np = bmesh.new()
    add_box_part(bm_np, -0.0175, 0.0175, -0.0062, 0.0062, -0.0012, 0.0016, mat_idx=0, taper_top=0.0005, chamf_xy=0.0018)
    np_mat = Matrix.Translation(Vector((0.0, -0.0245, 0.0108))) @ Matrix.Rotation(math.radians(-11.0), 4, 'X')
    bmesh.ops.transform(bm_np, matrix=np_mat, verts=bm_np.verts)
    tmp_m = bpy.data.meshes.new('_tmp_np'); bm_np.to_mesh(tmp_m); bm_np.free()
    bm_p.from_mesh(tmp_m); bpy.data.meshes.remove(tmp_m)

    # Layer 3A: Chamfered circular dial bezel collar around dial well
    n_bez = 24
    r_in, r_out_bot, r_out_top = 0.0147, 0.0188, 0.0172
    z_floor, z_top = -0.0024, 0.0044
    bm_bez = bmesh.new()
    v_bi = [bm_bez.verts.new((r_in * math.cos(2 * math.pi * i / n_bez), r_in * math.sin(2 * math.pi * i / n_bez), z_floor)) for i in range(n_bez)]
    v_bo = [bm_bez.verts.new((r_out_bot * math.cos(2 * math.pi * i / n_bez), r_out_bot * math.sin(2 * math.pi * i / n_bez), z_floor)) for i in range(n_bez)]
    v_ti = [bm_bez.verts.new((r_in * math.cos(2 * math.pi * i / n_bez), r_in * math.sin(2 * math.pi * i / n_bez), z_top)) for i in range(n_bez)]
    v_to = [bm_bez.verts.new((r_out_top * math.cos(2 * math.pi * i / n_bez), r_out_top * math.sin(2 * math.pi * i / n_bez), z_top)) for i in range(n_bez)]
    for i in range(n_bez):
        inext = (i + 1) % n_bez
        for quad in (
            (v_bi[i], v_ti[i], v_ti[inext], v_bi[inext]),
            (v_ti[i], v_to[i], v_to[inext], v_ti[inext]),
            (v_to[i], v_bo[i], v_bo[inext], v_to[inext]),
            (v_bo[i], v_bi[i], v_bi[inext], v_bo[inext]),
        ):
            f = bm_bez.faces.new(quad)
            f.material_index = 0
    bmesh.ops.transform(bm_bez, matrix=dial_local_mat, verts=bm_bez.verts)
    tmp_m = bpy.data.meshes.new('_tmp_bez'); bm_bez.to_mesh(tmp_m); bm_bez.free()
    bm_p.from_mesh(tmp_m); bpy.data.meshes.remove(tmp_m)

    # Layer 3B: Twin armoured bumper shroud rails flanking the dial (max ~18.5mm proud)
    for sx in (-1.0, 1.0):
        x_in = 0.0170 * sx
        x_out = 0.0230 * sx
        add_box_part(
            bm_p, min(x_in, x_out), max(x_in, x_out),
            -0.0085, 0.0305, 0.0092, 0.0182,
            mat_idx=0, taper_top=0.0012, chamf_xy=0.0022,
        )

    # Side actuator button + guard ears on thumb-side (+X) flank
    add_box_part(bm_p, 0.020, 0.0272, -0.005, 0.016, 0.0045, 0.0102, mat_idx=0, taper_top=0.0006, chamf_xy=0.0018)
    add_box_part(bm_p, 0.023, 0.0292, -0.001, 0.012, 0.0058, 0.0092, mat_idx=0, taper_top=0.0004, chamf_xy=0.0012)

    # 4 slotted strap anchor lugs (2 on +X side, 2 on -X side)
    for sx in (-1.0, 1.0):
        for y_lug in (-0.024, 0.024):
            x_a, x_b = 0.019 * sx, 0.0282 * sx
            add_box_part(bm_p, min(x_a, x_b), max(x_a, x_b), y_lug - 0.007, y_lug + 0.007, 0.0005, 0.0066, mat_idx=0, taper_top=0.0008, chamf_xy=0.0015)

    # Conduit strain-relief gland collar on proximal-ulnar (-X, -Y) corner
    add_box_part(bm_p, -0.022, -0.010, -0.043, -0.033, 0.0020, 0.0092, mat_idx=0, taper_top=0.0008, chamf_xy=0.0020)

    # 6 small chamfered hex bolts seated in plates
    bolt_coords = [
        (-0.0175, 0.0315, 0.0104),
        (0.0175, 0.0315, 0.0104),
        (-0.0175, -0.0075, 0.0104),
        (0.0175, -0.0075, 0.0104),
        (-0.0165, -0.0335, 0.0096),
        (0.0165, -0.0335, 0.0096),
    ]
    for bx, by, bz in bolt_coords:
        res = bmesh.ops.create_cone(
            bm_p, cap_ends=True, cap_tris=False, segments=6,
            radius1=0.0017, radius2=0.00145, depth=0.0014,
            matrix=Matrix.Translation((bx, by, bz + 0.0004)),
        )
        for v in res['verts']:
            for f in v.link_faces:
                f.material_index = 0

    bmesh.ops.recalc_face_normals(bm_p, faces=bm_p.faces)
    bm_p.to_mesh(plates_obj.data)
    bm_p.free()
    apply_bevel_and_triangulate_ngons(plates_obj, width=0.00075, segments=1)

    # ------------------------------------------------------------------
    # 3. Webbing Strap + Gunmetal Buckle + Braided Conduit Cable (all into housing)
    # ------------------------------------------------------------------
    hw_obj = bpy.data.objects.new('_EscHardware', bpy.data.meshes.new('_EscHardware'))
    bpy.context.scene.collection.objects.link(hw_obj)
    for _ in range(3):
        hw_obj.data.materials.append(None)
    bm_hw = bmesh.new()

    # Two parallel tactical webbing straps wrapping around the underside of the forearm
    # Angles from +56 deg around +-180 deg to -56 deg (248 deg under-forearm wrap!)
    n_wrap = 16
    wrap_angs = [math.radians(56.0 + (i / n_wrap) * 248.0) for i in range(n_wrap + 1)]
    for d_strap_center, half_w in ((0.041, 0.0080), (0.089, 0.0080)):
        r_out, r_in = [], []
        for ang in wrap_angs:
            ring_o, ring_i = [], []
            for d_off in (-half_w, half_w):
                p_in, rdir = sample_sleeve_world(frame, d_strap_center + d_off, ang, offset=-0.0008)
                p_out = p_in + rdir * 0.0028  # 2.0mm webbing proud of sleeve
                ring_i.append(bm_hw.verts.new(mount_inv @ p_in))
                ring_o.append(bm_hw.verts.new(mount_inv @ p_out))
            r_in.append(ring_i)
            r_out.append(ring_o)
        for i in range(n_wrap):
            for quad in (
                (r_out[i][0], r_out[i][1], r_out[i + 1][1], r_out[i + 1][0]),
                (r_in[i][1], r_in[i][0], r_in[i + 1][0], r_in[i + 1][1]),
                (r_in[i][0], r_out[i][0], r_out[i + 1][0], r_in[i + 1][0]),
                (r_out[i][1], r_in[i][1], r_in[i + 1][1], r_out[i + 1][1]),
            ):
                f = bm_hw.faces.new(quad)
                f.material_index = 1  # Webbing material ID

        # Gunmetal ladder-lock buckle sitting cleanly on the lower-outer flank (ang ~ +78 deg)
        b_ang = math.radians(78.0)
        p_buck, b_rdir = sample_sleeve_world(frame, d_strap_center, b_ang, offset=0.0024)
        b_u = (frame['v_ax'] * -math.sin(b_ang) + frame['u_ax'] * math.cos(b_ang)).normalized()
        b_v = frame['ax_distal']
        b_mat = mount_inv @ Matrix.Translation(p_buck) @ Matrix((b_u, b_v, b_rdir)).transposed().to_4x4()
        bm_bk = bmesh.new()
        # Outer frame bars of ladder-lock buckle
        add_box_part(bm_bk, -0.0075, 0.0075, -half_w - 0.0025, -half_w + 0.0012, -0.0015, 0.0022, mat_idx=0, chamf_xy=0.0005)
        add_box_part(bm_bk, -0.0075, 0.0075, half_w - 0.0012, half_w + 0.0025, -0.0015, 0.0022, mat_idx=0, chamf_xy=0.0005)
        add_box_part(bm_bk, -0.0075, -0.0040, -half_w - 0.0025, half_w + 0.0025, -0.0015, 0.0022, mat_idx=0, chamf_xy=0.0005)
        add_box_part(bm_bk, 0.0040, 0.0075, -half_w - 0.0025, half_w + 0.0025, -0.0015, 0.0022, mat_idx=0, chamf_xy=0.0005)
        add_box_part(bm_bk, -0.0014, 0.0014, -half_w - 0.001, half_w + 0.001, -0.0008, 0.0024, mat_idx=0)
        bmesh.ops.transform(bm_bk, matrix=b_mat, verts=bm_bk.verts)
        tmp_m = bpy.data.meshes.new('_tmp_bk')
        for _ in range(3):
            tmp_m.materials.append(None)
        bm_bk.to_mesh(tmp_m); bm_bk.free()
        bm_hw.from_mesh(tmp_m); bpy.data.meshes.remove(tmp_m)

    # Braided / segmented conduit cable running from proximal gland (-X, -Y) and tucking into sleeve
    n_cab = 14
    n_ring = 8
    cab_rings = []
    for ic in range(n_cab + 1):
        t = ic / n_cab
        # Smooth S-curve along forearm proximally from d_up=0.104 (housing) to d_up=0.152 (sleeve tuck)
        d_c = 0.102 + t * 0.052
        ang_c = math.radians(-26.0 - 20.0 * smoothstep(0.0, 1.0, t))
        # Height above sleeve: exits gland at +5.2mm, hugs sleeve at +3.0mm, tucks -3.0mm inside sleeve at t=1!
        off_c = 0.0052 * (1.0 - t) + 0.0032 * math.sin(math.pi * min(1.0, t * 1.1)) - 0.0045 * smoothstep(0.75, 1.0, t)
        p_c, rdir_c = sample_sleeve_world(frame, d_c, ang_c, offset=off_c)
        p_loc = mount_inv @ p_c
        # Segmented corrugation ribs along cable
        rib = 1.0 + 0.14 * math.sin(t * math.pi * 24.0)
        rad = 0.0028 * rib
        cab_rings.append((p_loc, (mount_inv.to_3x3() @ rdir_c).normalized(), rad))

    ring_verts = []
    for ic, (p_loc, n_loc, rad) in enumerate(cab_rings):
        p_prev = cab_rings[max(0, ic - 1)][0]
        p_next = cab_rings[min(n_cab, ic + 1)][0]
        tan = (p_next - p_prev).normalized()
        u_c = tan.cross(n_loc).normalized()
        v_c = u_c.cross(tan).normalized()
        rv = []
        for ir in range(n_ring):
            a = (ir / n_ring) * 2.0 * math.pi
            rv.append(bm_hw.verts.new(p_loc + (u_c * math.cos(a) + v_c * math.sin(a)) * rad))
        ring_verts.append(rv)
    for ic in range(n_cab):
        for ir in range(n_ring):
            irn = (ir + 1) % n_ring
            f = bm_hw.faces.new((ring_verts[ic][ir], ring_verts[ic][irn], ring_verts[ic + 1][irn], ring_verts[ic + 1][ir]))
            f.material_index = 2  # Cable material ID
    # Sleeve port grommet collar where cable enters sleeve (d_up=0.146, ang=-44 deg)
    p_port, rdir_p = sample_sleeve_world(frame, 0.146, math.radians(-44.0), offset=0.0006)
    p_port_loc = mount_inv @ p_port
    z_p = (mount_inv.to_3x3() @ rdir_p).normalized()
    x_p = Vector((0, 1, 0)).cross(z_p).normalized()
    y_p = z_p.cross(x_p).normalized()
    grom_mat = Matrix.Translation(p_port_loc) @ Matrix((x_p, y_p, z_p)).transposed().to_4x4()
    res = bmesh.ops.create_cone(
        bm_hw, cap_ends=True, cap_tris=False, segments=12,
        radius1=0.0052, radius2=0.0040, depth=0.0026, matrix=grom_mat,
    )
    for v in res['verts']:
        for f in v.link_faces:
            f.material_index = 0

    bmesh.ops.recalc_face_normals(bm_hw, faces=bm_hw.faces)
    bm_hw.to_mesh(hw_obj.data)
    bm_hw.free()
    for p in hw_obj.data.polygons:
        p.use_smooth = True
    hw_obj.data.update()

    # Combine Saddle + Bevelled Plates + Hardware into single mesh `escapement_housing`
    housing = bpy.data.objects.new('escapement_housing', bpy.data.meshes.new('escapement_housing'))
    bpy.context.scene.collection.objects.link(housing)
    for _ in range(3):
        housing.data.materials.append(None)
    bm_all = bmesh.new()
    for part in (saddle_obj, plates_obj, hw_obj):
        bm_all.from_mesh(part.data)
        bpy.data.objects.remove(part, do_unlink=True)
    # Triangulate non-quads and compute per-vertex EdgeWear attribute from real edge angles
    ngons = [f for f in bm_all.faces if len(f.verts) != 4 and len(f.verts) != 3]
    if ngons:
        bmesh.ops.triangulate(bm_all, faces=ngons)
    bmesh.ops.recalc_face_normals(bm_all, faces=bm_all.faces)
    bm_all.to_mesh(housing.data)
    bm_all.free()
    housing.matrix_world = frame['mount_mat']
    for p in housing.data.polygons:
        p.use_smooth = True
    housing.data.update()

    # Tag EdgeWear vertex color attribute (1.0 on sharp/bevel edges >= 18 deg, 0.0 on smooth saddle/straps)
    def tag_edge_wear(obj):
        bm_ew = bmesh.new()
        bm_ew.from_mesh(obj.data)
        col_lay = bm_ew.loops.layers.color.new('EdgeWear')
        vert_wear = {}
        for v in bm_ew.verts:
            max_ang = 0.0
            for e in v.link_edges:
                if not e.is_boundary:
                    max_ang = max(max_ang, e.calc_face_angle(0.0))
            w = smoothstep(math.radians(18.0), math.radians(48.0), max_ang)
            vert_wear[v] = w
        for f in bm_ew.faces:
            # Zero out edge wear on non-metal material slots (webbing=1, cable=2)
            m_idx = f.material_index
            for l in f.loops:
                w = vert_wear[l.vert] if m_idx == 0 else 0.0
                l[col_lay] = (w, w, w, 1.0)
        bm_ew.to_mesh(obj.data)
        bm_ew.free()

    tag_edge_wear(housing)

    # ------------------------------------------------------------------
    # 4. Separate Node: `escapement_dial` (28mm ceramic dial face, local +Z = dial normal)
    # ------------------------------------------------------------------
    dial = bpy.data.objects.new('escapement_dial', bpy.data.meshes.new('escapement_dial'))
    bpy.context.scene.collection.objects.link(dial)
    bm_d = bmesh.new()
    n_d = 32
    r_d = 0.0140  # 28mm diameter (within 26..30mm spec)
    v_ctr = bm_d.verts.new((0.0, 0.0, 0.0))
    v_top = [bm_d.verts.new((r_d * math.cos(2 * math.pi * i / n_d), r_d * math.sin(2 * math.pi * i / n_d), 0.0)) for i in range(n_d)]
    v_bot = [bm_d.verts.new((r_d * math.cos(2 * math.pi * i / n_d), r_d * math.sin(2 * math.pi * i / n_d), -0.0018)) for i in range(n_d)]
    for i in range(n_d):
        inext = (i + 1) % n_d
        bm_d.faces.new((v_ctr, v_top[i], v_top[inext]))
        bm_d.faces.new((v_top[i], v_bot[i], v_bot[inext], v_top[inext]))
    bmesh.ops.recalc_face_normals(bm_d, faces=bm_d.faces)
    bm_d.to_mesh(dial.data)
    bm_d.free()
    dial.matrix_world = dial_world_mat
    for p in dial.data.polygons:
        p.use_smooth = True
    dial.data.update()

    # ------------------------------------------------------------------
    # 5. Separate Node: `escapement_ring` (emissive white indicator ring)
    # ------------------------------------------------------------------
    ring = bpy.data.objects.new('escapement_ring', bpy.data.meshes.new('escapement_ring'))
    bpy.context.scene.collection.objects.link(ring)
    bm_r = bmesh.new()
    n_rg = 36
    r_rg_in, r_rg_out = 0.0135, 0.0146
    z_rg_b, z_rg_t = -0.0001, 0.0008
    vb_i = [bm_r.verts.new((r_rg_in * math.cos(2 * math.pi * i / n_rg), r_rg_in * math.sin(2 * math.pi * i / n_rg), z_rg_b)) for i in range(n_rg)]
    vb_o = [bm_r.verts.new((r_rg_out * math.cos(2 * math.pi * i / n_rg), r_rg_out * math.sin(2 * math.pi * i / n_rg), z_rg_b)) for i in range(n_rg)]
    vt_i = [bm_r.verts.new((r_rg_in * math.cos(2 * math.pi * i / n_rg), r_rg_in * math.sin(2 * math.pi * i / n_rg), z_rg_t)) for i in range(n_rg)]
    vt_o = [bm_r.verts.new((r_rg_out * math.cos(2 * math.pi * i / n_rg), r_rg_out * math.sin(2 * math.pi * i / n_rg), z_rg_t)) for i in range(n_rg)]
    for i in range(n_rg):
        inext = (i + 1) % n_rg
        bm_r.faces.new((vb_i[i], vt_i[i], vt_i[inext], vb_i[inext]))
        bm_r.faces.new((vt_i[i], vt_o[i], vt_o[inext], vt_i[inext]))
        bm_r.faces.new((vt_o[i], vb_o[i], vb_o[inext], vt_o[inext]))
    bmesh.ops.recalc_face_normals(bm_r, faces=bm_r.faces)
    bm_r.to_mesh(ring.data)
    bm_r.free()
    apply_bevel_and_triangulate_ngons(ring, width=0.00018, segments=1)
    ring.matrix_world = dial_world_mat

    # ------------------------------------------------------------------
    # 6. Separate Node: `escapement_sweep` (origin at dial centre, rotates around local +Z)
    # ------------------------------------------------------------------
    sweep = bpy.data.objects.new('escapement_sweep', bpy.data.meshes.new('escapement_sweep'))
    bpy.context.scene.collection.objects.link(sweep)
    bm_sw = bmesh.new()
    # Sleek tapered military sweep needle pointing along +Y (12 o'clock), sitting at z = +1.1mm..+1.8mm
    z0_s, z1_s = 0.0010, 0.0017
    needle_pts = [
        (-0.0009, -0.0036),
        (0.0009, -0.0036),
        (0.00075, 0.0020),
        (0.00028, 0.0118),
        (-0.00028, 0.0118),
        (-0.00075, 0.0020),
    ]
    vb = [bm_sw.verts.new((px, py, z0_s)) for (px, py) in needle_pts]
    vt = [bm_sw.verts.new((px * 0.72, py, z1_s)) for (px, py) in needle_pts]
    bm_sw.faces.new(list(reversed(vb)))
    bm_sw.faces.new(vt)
    for i in range(len(needle_pts)):
        inext = (i + 1) % len(needle_pts)
        bm_sw.faces.new((vb[i], vb[inext], vt[inext], vt[i]))
    # Central pivot cap
    bmesh.ops.create_cone(
        bm_sw, cap_ends=True, cap_tris=False, segments=12,
        radius1=0.0019, radius2=0.0015, depth=0.0013,
        matrix=Matrix.Translation((0.0, 0.0, 0.00145)),
    )
    bmesh.ops.recalc_face_normals(bm_sw, faces=bm_sw.faces)
    # Triangulate sweep faces cleanly so glTF tangents compute without warnings
    bmesh.ops.triangulate(bm_sw, faces=bm_sw.faces)
    bm_sw.to_mesh(sweep.data)
    bm_sw.free()
    for p in sweep.data.polygons:
        p.use_smooth = True
    sweep.data.update()
    sweep.matrix_world = dial_world_mat

    # Tag EdgeWear on sweep too
    bm_sw_ew = bmesh.new()
    bm_sw_ew.from_mesh(sweep.data)
    col_sw = bm_sw_ew.loops.layers.color.new('EdgeWear')
    for f in bm_sw_ew.faces:
        for l in f.loops:
            max_ang = max((e.calc_face_angle(0.0) for e in l.vert.link_edges if not e.is_boundary), default=0.0)
            w = smoothstep(math.radians(18.0), math.radians(48.0), max_ang)
            l[col_sw] = (w, w, w, 1.0)
    bm_sw_ew.to_mesh(sweep.data)
    bm_sw_ew.free()

    return housing, dial, ring, sweep, np_mat, dial_world_mat


def setup_escapement_uvs(housing, dial, ring, sweep):
    """Unwrap housing+sweep together (mat_escapement) and dial cleanly (mat_escapement_ceramic)."""
    # 1. Housing + Sweep share UVMap into mat_escapement (1024px)
    # Boost nameplate polygon UVs (near proximal deck) so LONGCASE · ESC-2 stencil is tack-sharp
    for obj in (housing, sweep):
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        if not bm.loops.layers.uv:
            bm.loops.layers.uv.new('UVMap')
        for e in bm.edges:
            if e.is_boundary or e.calc_face_angle(0.0) > math.radians(38.0):
                e.seam = True
        bm.to_mesh(obj.data)
        bm.free()
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.uv.unwrap(method='ANGLE_BASED', margin=0.012)
        bpy.ops.object.mode_set(mode='OBJECT')

    # Scale up nameplate island (y in [-0.032, -0.017], z > 0.009) 2.2x before packing
    bm = bmesh.new()
    bm.from_mesh(housing.data)
    uv_lay = bm.loops.layers.uv.active
    for f in bm.faces:
        c = f.calc_center_median()
        if -0.033 <= c.y <= -0.016 and abs(c.x) <= 0.019 and c.z >= 0.009:
            for l in f.loops:
                l[uv_lay].uv *= 2.4
    bm.to_mesh(housing.data)
    bm.free()

    bpy.ops.object.select_all(action='DESELECT')
    housing.select_set(True)
    sweep.select_set(True)
    bpy.context.view_layer.objects.active = housing
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(margin=0.010, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # 2. Dial (planar top-down UV projection centered cleanly in [0, 1]^2)
    bm_d = bmesh.new()
    bm_d.from_mesh(dial.data)
    uv_d = bm_d.loops.layers.uv.new('UVMap')
    for f in bm_d.faces:
        for l in f.loops:
            co = l.vert.co
            l[uv_d].uv = (0.5 + co.x / 0.030, 0.5 + co.y / 0.030)
    bm_d.to_mesh(dial.data)
    bm_d.free()
    dial.data.uv_layers['UVMap'].active = True
    dial.data.uv_layers['UVMap'].active_render = True

    # 3. Ring (simple UVMap)
    bpy.ops.object.select_all(action='DESELECT')
    ring.select_set(True)
    bpy.context.view_layer.objects.active = ring
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=1.15, island_margin=0.02)
    bpy.ops.object.mode_set(mode='OBJECT')


def bake_escapement_textures(housing, dial, sweep, frame, np_mat, dial_world_mat):
    """Bake 1024px escapement_*.webp maps: gunmetal+bevel wear+stencil+webbing, ceramic dial+12 ticks."""
    import build_arms as ba
    sz = 1024
    os.makedirs(OUT_TEX_DIR, exist_ok=True)

    # ------------------------------------------------------------------
    # Part 1: mat_escapement (housing + sweep -> 1024px)
    # ------------------------------------------------------------------
    print('Baking Escapement housing & hardware (1024px)...')

    def make_gunmetal_bake_mat():
        m = bpy.data.materials.new('_BakeEscMetal')
        m.use_nodes = True
        nt = m.node_tree; nt.nodes.clear()
        out = nt.nodes.new('ShaderNodeOutputMaterial')
        bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
        nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])

        tc = nt.nodes.new('ShaderNodeTexCoord')
        noise_fine = nt.nodes.new('ShaderNodeTexNoise')
        noise_fine.inputs['Scale'].default_value = 320.0
        noise_fine.inputs['Detail'].default_value = 6.0
        noise_fine.inputs['Roughness'].default_value = 0.65
        nt.links.new(tc.outputs['Object'], noise_fine.inputs['Vector'])

        noise_wear = nt.nodes.new('ShaderNodeTexNoise')
        noise_wear.inputs['Scale'].default_value = 140.0
        noise_wear.inputs['Detail'].default_value = 4.0
        nt.links.new(tc.outputs['Object'], noise_wear.inputs['Vector'])

        # Curvature / bevel edge wear driven by geometric EdgeWear attribute + noise breakup!
        ew_attr = nt.nodes.new('ShaderNodeAttribute')
        ew_attr.attribute_name = 'EdgeWear'

        wear_mul = nt.nodes.new('ShaderNodeMath'); wear_mul.operation = 'MULTIPLY'
        nt.links.new(ew_attr.outputs['Fac'], wear_mul.inputs[0])
        wear_noise_r = nt.nodes.new('ShaderNodeMapRange')
        wear_noise_r.inputs['From Min'].default_value = 0.25
        wear_noise_r.inputs['From Max'].default_value = 0.72
        wear_noise_r.inputs['To Min'].default_value = 0.35
        wear_noise_r.inputs['To Max'].default_value = 1.0
        nt.links.new(noise_wear.outputs['Fac'], wear_noise_r.inputs['Value'])
        nt.links.new(wear_noise_r.outputs['Result'], wear_mul.inputs[1])

        # Dark matte gunmetal base -> lighter worn steel on bevels
        mix_col = nt.nodes.new('ShaderNodeMix'); mix_col.data_type = 'RGBA'
        mix_col.inputs['A'].default_value = (0.042, 0.045, 0.052, 1.0)
        mix_col.inputs['B'].default_value = (0.20, 0.21, 0.23, 1.0)
        nt.links.new(wear_mul.outputs['Value'], mix_col.inputs['Factor'])
        nt.links.new(mix_col.outputs['Result'], bsdf.inputs['Base Color'])

        # Roughness 0.45..0.60 (slightly smoother/shinier on worn bevels ~0.45, matte ~0.58 on flats)
        r_map = nt.nodes.new('ShaderNodeMapRange')
        r_map.inputs['From Min'].default_value = 0.0
        r_map.inputs['From Max'].default_value = 1.0
        r_map.inputs['To Min'].default_value = 0.48
        r_map.inputs['To Max'].default_value = 0.60
        nt.links.new(noise_fine.outputs['Fac'], r_map.inputs['Value'])
        r_sub = nt.nodes.new('ShaderNodeMath'); r_sub.operation = 'SUBTRACT'
        nt.links.new(r_map.outputs['Result'], r_sub.inputs[0])
        r_w = nt.nodes.new('ShaderNodeMath'); r_w.operation = 'MULTIPLY'
        r_w.inputs[1].default_value = 0.08
        nt.links.new(wear_mul.outputs['Value'], r_w.inputs[0])
        nt.links.new(r_w.outputs['Value'], r_sub.inputs[1])
        nt.links.new(r_sub.outputs['Value'], bsdf.inputs['Roughness'])

        bsdf.inputs['Metallic'].default_value = 0.85

        bump = nt.nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = 0.14
        bump.inputs['Distance'].default_value = 0.00018
        nt.links.new(noise_fine.outputs['Fac'], bump.inputs['Height'])
        nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])
        return m

    def make_webbing_bake_mat():
        m = ba.build_box_cc0_bake_mat(
            '_BakeEscWebbing',
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_diff_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_nor_gl_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_rough_2k.jpg'),
            scale=38.0,
            tint_rgb=(0.09, 0.095, 0.105),
            rough_range=(0.80, 0.94),
            bump_dist=0.00038,
        )
        m.node_tree.nodes['Principled BSDF'].inputs['Metallic'].default_value = 0.0
        return m

    def make_cable_bake_mat():
        m = ba.build_box_cc0_bake_mat(
            '_BakeEscCable',
            os.path.join(TEX_SRC, 'Fabric030', 'Fabric030_2K-JPG_Color.jpg'),
            os.path.join(TEX_SRC, 'Fabric030', 'Fabric030_2K-JPG_Displacement.jpg'),
            os.path.join(TEX_SRC, 'Fabric030', 'Fabric030_2K-JPG_Roughness.jpg'),
            scale=46.0,
            tint_rgb=(0.08, 0.085, 0.095),
            rough_range=(0.68, 0.84),
            bump_dist=0.00032,
        )
        m.node_tree.nodes['Principled BSDF'].inputs['Metallic'].default_value = 0.10
        return m

    m_metal = make_gunmetal_bake_mat()
    m_web = make_webbing_bake_mat()
    m_cable = make_cable_bake_mat()

    housing.data.materials.clear()
    housing.data.materials.append(m_metal)
    housing.data.materials.append(m_web)
    housing.data.materials.append(m_cable)
    sweep.data.materials.clear()
    sweep.data.materials.append(m_metal)

    # Note: Cycles DIFFUSE bake returns black on Metallic=0.85! So bake Base Color via EMIT (or temporary Metallic=0)
    # and bake Metallic separately via EMIT/Shader or material mask!
    img_alb = ba.new_bake_image('esc_alb', sz, is_srgb=True)
    img_nrm = ba.new_bake_image('esc_nrm', sz, is_srgb=False)
    img_rgh = ba.new_bake_image('esc_rgh', sz, is_srgb=False)
    img_met = ba.new_bake_image('esc_met', sz, is_srgb=False)
    img_ao = ba.new_bake_image('esc_ao', sz, is_srgb=False)

    # Create _BakeTarget in all 3 materials so Blender bakes multi-slot materials cleanly!
    def prep_bake_slot(mat, img):
        nt = mat.node_tree
        tn = nt.nodes.get('_BakeTarget')
        if tn is None:
            tn = nt.nodes.new('ShaderNodeTexImage')
            tn.name = '_BakeTarget'
        tn.image = img
        for n in nt.nodes:
            n.select = False
        tn.select = True
        nt.nodes.active = tn

    def run_multi_bake(obj, btype, img, samples=4, clear=False, pass_filter=None):
        bpy.context.scene.render.bake.use_clear = clear
        for mat in obj.data.materials:
            prep_bake_slot(mat, img)
        ba.run_bake(obj, btype, img, samples=samples, margin=8, pass_filter=pass_filter)

    # Hide dial/ring during housing AO so dial well interior stays naturally shaded without Z-blocking
    for o in bpy.data.objects:
        o.hide_render = (o not in (housing, sweep))
    bpy.context.view_layer.update()

    # 1. Normal, Roughness, AO
    for idx, obj in enumerate((housing, sweep)):
        for o in bpy.data.objects:
            o.hide_render = (o not in (housing, sweep))
        run_multi_bake(obj, 'NORMAL', img_nrm, samples=4, clear=(idx == 0))
        run_multi_bake(obj, 'ROUGHNESS', img_rgh, samples=4, clear=(idx == 0))
        run_multi_bake(obj, 'AO', img_ao, samples=24, clear=(idx == 0))

    # 2. Albedo (temporarily set Metallic=0 on bake mats so DIFFUSE COLOR bakes full albedo!)
    saved_links = []
    for m in (m_metal, m_web, m_cable):
        bsdf = m.node_tree.nodes['Principled BSDF']
        bsdf.inputs['Metallic'].default_value = 0.0
    for idx, obj in enumerate((housing, sweep)):
        run_multi_bake(obj, 'DIFFUSE', img_alb, samples=4, clear=(idx == 0), pass_filter={'COLOR'})

    # 3. Metallic channel bake via EMIT on each slot
    def set_emit_value(mat, val):
        nt = mat.node_tree
        out = nt.nodes['Material Output']
        em = nt.nodes.get('_EmitMet') or nt.nodes.new('ShaderNodeEmission')
        em.name = '_EmitMet'
        em.inputs['Color'].default_value = (val, val, val, 1.0)
        nt.links.new(em.outputs['Emission'], out.inputs['Surface'])

    set_emit_value(m_metal, 0.85)
    set_emit_value(m_web, 0.0)
    set_emit_value(m_cable, 0.15)
    for idx, obj in enumerate((housing, sweep)):
        run_multi_bake(obj, 'EMIT', img_met, samples=1, clear=(idx == 0))

    # Restore BSDF links on bake mats before stencil bake
    for m in (m_metal, m_web, m_cable):
        nt = m.node_tree
        bsdf_node = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
        nt.links.new(bsdf_node.outputs['BSDF'], nt.nodes['Material Output'].inputs['Surface'])

    # 4. Bake crisp `LONGCASE · ESC-2` stencil onto nameplate via Selected-to-Active EMIT!
    bpy.ops.object.text_add()
    txt_obj = bpy.context.active_object
    txt_obj.name = '_EscStencilText'
    txt_obj.data.body = 'LONGCASE · ESC-2'
    if os.path.exists(FONT_STENCIL):
        txt_obj.data.font = bpy.data.fonts.load(FONT_STENCIL)
    txt_obj.data.size = 0.0044
    txt_obj.data.align_x = 'CENTER'
    txt_obj.data.align_y = 'CENTER'
    txt_obj.data.extrude = 0.0004
    txt_obj.matrix_world = frame['mount_mat'] @ np_mat @ Matrix.Translation((0.0, 0.0, 0.0025))

    m_st = bpy.data.materials.new('_BakeStencil')
    m_st.use_nodes = True
    nt_s = m_st.node_tree; nt_s.nodes.clear()
    out_s = nt_s.nodes.new('ShaderNodeOutputMaterial')
    em_s = nt_s.nodes.new('ShaderNodeEmission')
    em_s.inputs['Color'].default_value = (1.0, 1.0, 1.0, 1.0)
    nt_s.links.new(em_s.outputs['Emission'], out_s.inputs['Surface'])
    txt_obj.data.materials.append(m_st)

    # Convert Text to Mesh for reliable Selected-to-Active baking
    bpy.ops.object.select_all(action='DESELECT')
    txt_obj.select_set(True)
    bpy.context.view_layer.objects.active = txt_obj
    bpy.ops.object.convert(target='MESH')

    img_stencil = ba.new_bake_image('esc_stencil', sz, is_srgb=False)
    for o in bpy.data.objects:
        o.hide_render = (o not in (housing, txt_obj))
    prep_bake_slot(m_metal, img_stencil)
    prep_bake_slot(m_web, img_stencil)
    prep_bake_slot(m_cable, img_stencil)
    bpy.context.scene.render.bake.use_clear = True
    ba.run_bake(housing, 'EMIT', img_stencil, samples=2, margin=0,
                selected_to_active=True, source_obj=txt_obj, cage_extrusion=0.005, max_ray_distance=0.01)

    alb = ba.img_to_numpy(img_alb)[:, :, :3]
    nrm = ba.img_to_numpy(img_nrm)[:, :, :3]
    rgh = ba.img_to_numpy(img_rgh)[:, :, 0]
    met = ba.img_to_numpy(img_met)[:, :, 0]
    ao = ba.img_to_numpy(img_ao)[:, :, 0]
    stencil_m = np.clip(ba.img_to_numpy(img_stencil)[:, :, 0], 0.0, 1.0)

    # Composite stencil paint (high-contrast tactical off-white stencilling, painted non-metallic)
    alb *= (0.78 + 0.22 * ao[:, :, None])
    st3 = stencil_m[:, :, None]
    stencil_col = np.array([0.74, 0.75, 0.71], dtype=np.float32)  # worn off-white military stencil
    alb = alb * (1.0 - 0.92 * st3) + stencil_col * (0.92 * st3)
    rgh = rgh * (1.0 - 0.85 * stencil_m) + 0.66 * (0.85 * stencil_m)
    met = met * (1.0 - 0.90 * stencil_m)

    orm = np.stack([np.clip(ao, 0.0, 1.0), np.clip(rgh, 0.05, 1.0), np.clip(met, 0.0, 1.0)], axis=2)

    ba.save_image_webp(ba.numpy_to_img('out_esc_alb', alb, is_srgb=True),
                       os.path.join(OUT_TEX_DIR, 'escapement_albedo.webp'), quality=88)
    ba.save_image_webp(ba.numpy_to_img('out_esc_nrm', nrm, is_srgb=False),
                       os.path.join(OUT_TEX_DIR, 'escapement_normal.webp'), quality=92)
    ba.save_image_webp(ba.numpy_to_img('out_esc_orm', orm, is_srgb=False),
                       os.path.join(OUT_TEX_DIR, 'escapement_orm.webp'), quality=88)

    bpy.data.objects.remove(txt_obj, do_unlink=True)
    for im in (img_alb, img_nrm, img_rgh, img_met, img_ao, img_stencil):
        bpy.data.images.remove(im)

    # ------------------------------------------------------------------
    # Part 2: mat_escapement_ceramic (dial -> 1024px, off-white matte ceramic + 12 ticks)
    # ------------------------------------------------------------------
    print('Baking Escapement ceramic dial (1024px)...')
    m_dial_bake = bpy.data.materials.new('_BakeEscDial')
    m_dial_bake.use_nodes = True
    nt_d = m_dial_bake.node_tree; nt_d.nodes.clear()
    out_d = nt_d.nodes.new('ShaderNodeOutputMaterial')
    bsdf_d = nt_d.nodes.new('ShaderNodeBsdfPrincipled')
    nt_d.links.new(bsdf_d.outputs['BSDF'], out_d.inputs['Surface'])
    tc_d = nt_d.nodes.new('ShaderNodeTexCoord')
    n_cer = nt_d.nodes.new('ShaderNodeTexNoise')
    n_cer.inputs['Scale'].default_value = 350.0
    n_cer.inputs['Detail'].default_value = 4.0
    nt_d.links.new(tc_d.outputs['Object'], n_cer.inputs['Vector'])
    mix_cer = nt_d.nodes.new('ShaderNodeMix'); mix_cer.data_type = 'RGBA'
    mix_cer.inputs['A'].default_value = (0.74, 0.71, 0.64, 1.0)
    mix_cer.inputs['B'].default_value = (0.80, 0.77, 0.70, 1.0)
    nt_d.links.new(n_cer.outputs['Fac'], mix_cer.inputs['Factor'])
    nt_d.links.new(mix_cer.outputs['Result'], bsdf_d.inputs['Base Color'])
    bsdf_d.inputs['Roughness'].default_value = 0.68
    bsdf_d.inputs['Metallic'].default_value = 0.0
    dial.data.materials.clear()
    dial.data.materials.append(m_dial_bake)

    # Build temporary tick marks geometry right over the dial to bake crisp 12 marks
    ticks_obj = bpy.data.objects.new('_EscDialTicks', bpy.data.meshes.new('_EscDialTicks'))
    bpy.context.scene.collection.objects.link(ticks_obj)
    bm_tk = bmesh.new()
    for i in range(12):
        # 12 o'clock at +Y (angle pi/2 - i * pi/6)
        ang = math.pi * 0.5 - i * (math.pi / 6.0)
        ca, sa = math.cos(ang), math.sin(ang)
        is_12 = (i == 0)
        is_card = (i % 3 == 0)
        r_inner = 0.0094 if is_12 else (0.0102 if is_card else 0.0108)
        r_outer = 0.0128
        half_w = 0.00048 if is_card else 0.00030
        offsets = [(-half_w * 1.4, -half_w * 0.3), (half_w * 0.3, half_w * 1.4)] if is_12 else [(-half_w, half_w)]
        for w0, w1 in offsets:
            p0 = Vector((ca * r_inner - sa * w0, sa * r_inner + ca * w0, 0.0004))
            p1 = Vector((ca * r_inner - sa * w1, sa * r_inner + ca * w1, 0.0004))
            p2 = Vector((ca * r_outer - sa * w1, sa * r_outer + ca * w1, 0.0004))
            p3 = Vector((ca * r_outer - sa * w0, sa * r_outer + ca * w0, 0.0004))
            bm_tk.faces.new([bm_tk.verts.new(p) for p in (p0, p1, p2, p3)])
    # Subtle fine inner minute circle ring (radius 9.2mm)
    n_c = 64
    for i in range(n_c):
        a0 = (i / n_c) * 2.0 * math.pi
        a1 = ((i + 1) / n_c) * 2.0 * math.pi
        r0, r1 = 0.0089, 0.00915
        pts = [
            (r0 * math.cos(a0), r0 * math.sin(a0), 0.0004),
            (r1 * math.cos(a0), r1 * math.sin(a0), 0.0004),
            (r1 * math.cos(a1), r1 * math.sin(a1), 0.0004),
            (r0 * math.cos(a1), r0 * math.sin(a1), 0.0004),
        ]
        bm_tk.faces.new([bm_tk.verts.new(p) for p in pts])
    bm_tk.to_mesh(ticks_obj.data)
    bm_tk.free()
    ticks_obj.matrix_world = dial_world_mat
    ticks_obj.data.materials.append(m_st)

    img_d_alb = ba.new_bake_image('esc_d_alb', sz, is_srgb=True)
    img_d_ao = ba.new_bake_image('esc_d_ao', sz, is_srgb=False)
    img_d_tk = ba.new_bake_image('esc_d_tk', sz, is_srgb=False)

    for o in bpy.data.objects:
        o.hide_render = (o not in (dial, housing))
    bpy.context.scene.render.bake.use_clear = True
    ba.run_bake(dial, 'DIFFUSE', img_d_alb, samples=2, margin=8, pass_filter={'COLOR'})
    ba.run_bake(dial, 'AO', img_d_ao, samples=24, margin=8)

    for o in bpy.data.objects:
        o.hide_render = (o not in (dial, ticks_obj))
    ba.run_bake(dial, 'EMIT', img_d_tk, samples=2, margin=0,
                selected_to_active=True, source_obj=ticks_obj, cage_extrusion=0.003, max_ray_distance=0.006)

    d_alb = ba.img_to_numpy(img_d_alb)[:, :, :3]
    d_ao = ba.img_to_numpy(img_d_ao)[:, :, 0]
    d_tk = np.clip(ba.img_to_numpy(img_d_tk)[:, :, 0], 0.0, 1.0)

    d_alb *= (0.85 + 0.15 * d_ao[:, :, None])
    tick_col = np.array([0.045, 0.048, 0.055], dtype=np.float32)
    d_alb = d_alb * (1.0 - 0.95 * d_tk[:, :, None]) + tick_col * (0.95 * d_tk[:, :, None])
    d_rgh = np.full((sz, sz), 0.68, dtype=np.float32) * (1.0 - 0.3 * d_tk) + 0.45 * (0.3 * d_tk)
    d_orm = np.stack([np.clip(d_ao, 0.0, 1.0), d_rgh, np.zeros_like(d_ao)], axis=2)

    ba.save_image_webp(ba.numpy_to_img('out_esc_cer_alb', d_alb, is_srgb=True),
                       os.path.join(OUT_TEX_DIR, 'escapement_ceramic_albedo.webp'), quality=88)
    ba.save_image_webp(ba.numpy_to_img('out_esc_cer_orm', d_orm, is_srgb=False),
                       os.path.join(OUT_TEX_DIR, 'escapement_ceramic_orm.webp'), quality=88)

    bpy.data.objects.remove(ticks_obj, do_unlink=True)
    for im in (img_d_alb, img_d_ao, img_d_tk):
        bpy.data.images.remove(im)


def assign_escapement_materials(housing, dial, ring, sweep):
    """Assign mat_escapement, mat_escapement_ceramic, and mat_escapement_ring."""
    import build_arms as ba

    def build_esc_mat(mat_name, prefix, has_normal=True):
        mat = bpy.data.materials.new(mat_name)
        mat.use_nodes = True
        nt = mat.node_tree; nt.nodes.clear()
        out = nt.nodes.new('ShaderNodeOutputMaterial')
        bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
        nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])
        uv = nt.nodes.new('ShaderNodeUVMap'); uv.uv_map = 'UVMap'

        def load(suffix, non_color=False):
            path = os.path.join(OUT_TEX_DIR, f'{prefix}_{suffix}.webp')
            im = bpy.data.images.load(path, check_existing=False)
            im.colorspace_settings.name = 'Non-Color' if non_color else 'sRGB'
            node = nt.nodes.new('ShaderNodeTexImage')
            node.image = im
            nt.links.new(uv.outputs['UV'], node.inputs['Vector'])
            return node

        t_alb = load('albedo', non_color=False)
        t_orm = load('orm', non_color=True)
        sep = nt.nodes.new('ShaderNodeSeparateColor')
        nt.links.new(t_orm.outputs['Color'], sep.inputs['Color'])

        gltf_ng = bpy.data.node_groups.get('glTF Material Output')
        if gltf_ng is None:
            gltf_ng = bpy.data.node_groups.new('glTF Material Output', 'ShaderNodeTree')
            gltf_ng.interface.new_socket(name='Occlusion', in_out='INPUT', socket_type='NodeSocketFloat')
        gltf_node = nt.nodes.new('ShaderNodeGroup')
        gltf_node.node_tree = gltf_ng
        nt.links.new(sep.outputs['Red'], gltf_node.inputs['Occlusion'])

        nt.links.new(t_alb.outputs['Color'], bsdf.inputs['Base Color'])
        nt.links.new(sep.outputs['Green'], bsdf.inputs['Roughness'])
        nt.links.new(sep.outputs['Blue'], bsdf.inputs['Metallic'])

        if has_normal:
            t_nrm = load('normal', non_color=True)
            nmap = nt.nodes.new('ShaderNodeNormalMap')
            nmap.inputs['Strength'].default_value = 1.0
            nt.links.new(t_nrm.outputs['Color'], nmap.inputs['Color'])
            nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
        return mat

    m_esc = build_esc_mat('mat_escapement', 'escapement', has_normal=True)
    m_cer = build_esc_mat('mat_escapement_ceramic', 'escapement_ceramic', has_normal=False)

    # Emissive white base for escapement_ring (runtime code tints color/emissive!)
    m_ring = bpy.data.materials.new('mat_escapement_ring')
    m_ring.use_nodes = True
    bsdf_r = m_ring.node_tree.nodes.get('Principled BSDF')
    bsdf_r.inputs['Base Color'].default_value = (1.0, 1.0, 1.0, 1.0)
    bsdf_r.inputs['Roughness'].default_value = 0.25
    bsdf_r.inputs['Metallic'].default_value = 0.0
    bsdf_r.inputs['Emission Color'].default_value = (1.0, 1.0, 1.0, 1.0)
    bsdf_r.inputs['Emission Strength'].default_value = 1.0

    housing.data.materials.clear(); housing.data.materials.append(m_esc)
    sweep.data.materials.clear(); sweep.data.materials.append(m_esc)
    dial.data.materials.clear(); dial.data.materials.append(m_cer)
    ring.data.materials.clear(); ring.data.materials.append(m_ring)


def rig_escapement_to_lowerarm(arm_obj, esc_objs):
    """Bone-parent all Escapement objects to lowerarm_l preserving exact world transforms & origins."""
    for obj in esc_objs:
        mw = obj.matrix_world.copy()
        obj.parent = arm_obj
        obj.parent_type = 'BONE'
        obj.parent_bone = 'lowerarm_l'
        obj.matrix_world = mw
    bpy.context.view_layer.update()


def check_escapement_rifle_clearance(arm_obj, skin_low, sleeve, housing, dial, ring, sweep):
    """Pose left arm cupping a rifle handguard and measure sleeve/skin penetration into Escapement."""
    import build_arms as ba
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    # Rifle-hold left arm cupping handguard (same pose as asset-grip)
    sh_l = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_l'].head
    el_l = Vector((0.19, -0.24, 1.14))
    wr_l = Vector((0.045, -0.57, 1.33))
    ba.set_bone_world_dir(arm_obj, 'upperarm_l', el_l - sh_l, Vector((1.0, 0.0, 0.2)))
    ba.set_bone_world_dir(arm_obj, 'lowerarm_l', wr_l - el_l, Vector((0.75, 0.0, 0.65)))
    ba.set_bone_world_dir(arm_obj, 'hand_l', Vector((-0.65, -0.70, 0.28)), Vector((0.72, -0.35, -0.60)))
    for d, c1, c2, c3 in (('index', 34, 48, 28), ('middle', 38, 54, 32), ('ring', 42, 58, 34), ('pinky', 46, 58, 34)):
        arm_obj.pose.bones[f'{d}_01_l'].rotation_euler = (math.radians(c1), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_02_l'].rotation_euler = (math.radians(c2), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_03_l'].rotation_euler = (math.radians(c3), 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    deps = bpy.context.evaluated_depsgraph_get()

    # Check whether any ArmSleeve or ArmSkin vertex pokes ABOVE/OUTSIDE the housing top or dial face
    # Specifically: transform posed sleeve/skin vertices in the left forearm into dial local space and housing local space
    # and check dial well & top deck clearance!
    dial_inv = dial.matrix_world.inverted()
    hous_inv = housing.matrix_world.inverted()

    ev_slv = sleeve.evaluated_get(deps)
    m_slv = ev_slv.to_mesh()
    ev_skn = skin_low.evaluated_get(deps)
    m_skn = ev_skn.to_mesh()

    dial_hits = 0
    top_hits = 0
    max_pen = 0.0
    for src_mesh, label in ((m_slv, 'sleeve'), (m_skn, 'skin')):
        for v in src_mesh.vertices:
            if v.co.x < 0.0:
                continue
            p_dial = dial_inv @ v.co
            r_xy = math.hypot(p_dial.x, p_dial.y)
            # Inside dial cylinder (R < 15mm) and above dial floor (z > -1.0mm)
            if r_xy < 0.0155 and p_dial.z > -0.0010 and p_dial.z < 0.015:
                dial_hits += 1
                max_pen = max(max_pen, p_dial.z + 0.001)
            # Also check housing upper deck (local z > 0.004m inside housing footprint)
            p_h = hous_inv @ v.co
            if abs(p_h.x) < 0.022 and -0.038 < p_h.y < 0.036 and 0.004 < p_h.z < 0.022:
                top_hits += 1
                max_pen = max(max_pen, p_h.z - 0.004)

    ev_slv.to_mesh_clear()
    ev_skn.to_mesh_clear()
    print(f'Posed rifle-hold Escapement clearance: dial_hits={dial_hits}, top_hits={top_hits}, max_pen={max_pen*1000:.2f} mm')

    # Reset pose
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()


def render_cuff_closeup(arm_obj, game_objs, landmarks):
    """Render cuff-closeup.png: left forearm & Escapement ~30cm away, 3/4 player-eye view."""
    import build_arms as ba
    os.makedirs(SHOT_DIR, exist_ok=True)
    scene = bpy.context.scene
    for o in bpy.data.objects:
        o.hide_render = (o not in game_objs)

    lights = ba.setup_studio_lighting(scene)
    cam_data = bpy.data.cameras.new('CuffCam')
    cam_obj = bpy.data.objects.new('CuffCam', cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    # Pose left arm into rifle-cupping position (slightly turned toward player's eye so Escapement & stencil shine)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    sh_l = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_l'].head
    el_l = Vector((0.19, -0.24, 1.14))
    wr_l = Vector((0.045, -0.57, 1.33))
    ba.set_bone_world_dir(arm_obj, 'upperarm_l', el_l - sh_l, Vector((1.0, 0.0, 0.2)))
    ba.set_bone_world_dir(arm_obj, 'lowerarm_l', wr_l - el_l, Vector((0.75, 0.0, 0.65)))
    ba.set_bone_world_dir(arm_obj, 'hand_l', Vector((-0.65, -0.70, 0.28)), Vector((0.72, -0.35, -0.60)))
    for d, c1, c2, c3 in (('index', 34, 48, 28), ('middle', 38, 54, 32), ('ring', 42, 58, 34), ('pinky', 46, 58, 34)):
        arm_obj.pose.bones[f'{d}_01_l'].rotation_euler = (math.radians(c1), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_02_l'].rotation_euler = (math.radians(c2), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_03_l'].rotation_euler = (math.radians(c3), 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    # Rotate sweep hand slightly (+30 deg) to show dial responsiveness and non-zero angle
    sweep = bpy.data.objects['escapement_sweep']
    orig_sw_rot = sweep.rotation_euler.copy()
    sweep.rotation_mode = 'XYZ'
    sweep.rotation_euler = (0.0, 0.0, math.radians(-30.0))
    bpy.context.view_layer.update()

    # Position camera ~30cm away in 3/4 player-eye perspective looking at the Escapement housing
    housing = bpy.data.objects['escapement_housing']
    h_mat = housing.matrix_world
    h_center = h_mat @ Vector((0.0, -0.004, 0.012))
    h_x = (h_mat.to_3x3() @ Vector((1, 0, 0))).normalized()
    h_y = (h_mat.to_3x3() @ Vector((0, 1, 0))).normalized()
    h_z = (h_mat.to_3x3() @ Vector((0, 0, 1))).normalized()

    # 3/4 view from player's eye (proximal -Y, slightly thumb-side +X, elevated along +Z)
    view_dir = (h_z * 0.78 - h_y * 0.50 + h_x * 0.36).normalized()
    cam_data.lens = 50.0
    cam_obj.location = h_center + view_dir * 0.28
    cam_obj.rotation_euler = (h_center - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()

    scene.render.filepath = os.path.join(SHOT_DIR, 'cuff-closeup.png')
    bpy.ops.render.render(write_still=True)

    # Reset sweep & arm pose
    sweep.rotation_euler = orig_sw_rot
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    bpy.data.objects.remove(cam_obj, do_unlink=True)
    for lo in lights:
        bpy.data.objects.remove(lo, do_unlink=True)


def build_escapement_on_arms(arm_obj, skin_low, sleeve, landmarks, skip_bakes=False):
    """Build, texture-bake, rig, and verify the Escapement wrist device on the left forearm."""
    # Ensure rest pose before geometry construction
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    frame = compute_mount_frame(sleeve, landmarks)
    housing, dial, ring, sweep, np_mat, dial_world_mat = build_escapement_meshes(frame)
    frame['bm_s'].free()

    esc_objs = [housing, dial, ring, sweep]
    for o in esc_objs:
        tris = sum(len(p.vertices) - 2 for p in o.data.polygons)
        print(f'  Escapement part {o.name:20s}: polys={len(o.data.polygons):4d}, tris={tris:4d}')

    setup_escapement_uvs(housing, dial, ring, sweep)
    if not skip_bakes:
        bake_escapement_textures(housing, dial, sweep, frame, np_mat, dial_world_mat)
    assign_escapement_materials(housing, dial, ring, sweep)
    rig_escapement_to_lowerarm(arm_obj, esc_objs)
    check_escapement_rifle_clearance(arm_obj, skin_low, sleeve, housing, dial, ring, sweep)
    return esc_objs
