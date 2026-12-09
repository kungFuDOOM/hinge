"""Build Vaughn's first-person rigged PBR arms asset (public/models/vaughn-arms.glb).

Unit 1 of the SECOND HAND viewmodel rebuild.
Source mesh: Blender Studio Human Base Meshes v1.4.1 (GEO-body_male_realistic, CC0).
Textures: CC0 sets from ambientCG and Poly Haven + procedural skin from baked sculpt.

Run end-to-end:
    /workspace/hinge-run/bpyenv/bin/python tools/viewmodel/build_arms.py
"""
import argparse
import math
import os
import sys
import time
import numpy as np

import bpy
import bmesh
from mathutils import Vector, Matrix, Quaternion
from mathutils.bvhtree import BVHTree

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
HBM_BLEND = '/workspace/tools/src/hbm/human-base-meshes-bundle-v1.4.1/human_base_meshes_bundle.blend'
TEX_SRC = '/workspace/tools/src/textures'
OUT_GLB = os.path.join(REPO_ROOT, 'public', 'models', 'vaughn-arms.glb')
OUT_TEX_DIR = os.path.join(REPO_ROOT, 'public', 'models', 'textures')
SHOT_DIR = '/workspace/hinge-shots/rebuild'

DIGITS = ('thumb', 'index', 'middle', 'ring', 'pinky')
REQUIRED_BONES = (
    ['root']
    + [
        f'{n}_{s}'
        for s in ('l', 'r')
        for n in (
            'upperarm', 'lowerarm', 'hand',
            'thumb_01', 'thumb_02', 'thumb_03',
            'index_01', 'index_02', 'index_03',
            'middle_01', 'middle_02', 'middle_03',
            'ring_01', 'ring_02', 'ring_03',
            'pinky_01', 'pinky_02', 'pinky_03',
        )
    ]
)


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0))) if abs(e1 - e0) > 1e-8 else 0.0
    return t * t * (3.0 - 2.0 * t)


def clear_scene_keep(keep_objs):
    keep_set = set(keep_objs)
    for o in list(bpy.data.objects):
        if o not in keep_set:
            bpy.data.objects.remove(o, do_unlink=True)
    for col in list(bpy.data.collections):
        if col != bpy.context.scene.collection:
            bpy.data.collections.remove(col)


def load_source_arms():
    """Open HBM bundle, extract high (Multires 3) and low (Multires 1) cut arms."""
    bpy.ops.wm.open_mainfile(filepath=HBM_BLEND)
    src = bpy.data.objects['GEO-body_male_realistic']
    src.location = (0.0, 0.0, 0.0)
    src.rotation_euler = (0.0, 0.0, 0.0)
    src.scale = (1.0, 1.0, 1.0)
    bpy.context.view_layer.update()

    # Make sure it's linked to the scene collection
    if src.name not in bpy.context.scene.collection.objects:
        bpy.context.scene.collection.objects.link(src)

    # Duplicate for low (level 1) and high (level 3)
    def bake_multires_copy(name, level):
        dup = src.copy()
        dup.data = src.data.copy()
        dup.name = name
        bpy.context.scene.collection.objects.link(dup)
        mr = dup.modifiers.get('Multires')
        if mr:
            mr.levels = level
            mr.render_levels = level
        bpy.context.view_layer.objects.active = dup
        dup.select_set(True)
        bpy.ops.object.convert(target='MESH')
        dup.select_set(False)
        return dup

    skin_low = bake_multires_copy('ArmSkin', 1)
    skin_low.data.name = 'ArmSkin'
    skin_high = bake_multires_copy('ArmSkinHigh', 3)
    clear_scene_keep([skin_low, skin_high])

    # Cut both arms symmetrically from mid upper arm to fingertips (below the armpit)
    # Shoulder ~ (0.188, 0.002, 1.355), Elbow ~ (0.285, 0.005, 1.122)
    # At t=0.61, cut_p_l ~ (0.247, 0.004, 1.213), ~0.340m above wrist (neatly inside 0.358m sleeve)
    shoulder_l = Vector((0.188, 0.002, 1.355))
    elbow_l = Vector((0.285, 0.005, 1.122))
    cut_p_l = shoulder_l.lerp(elbow_l, 0.61)
    cut_n_l = (elbow_l - shoulder_l).normalized()

    cut_p_r = Vector((-cut_p_l.x, cut_p_l.y, cut_p_l.z))
    cut_n_r = Vector((-cut_n_l.x, cut_n_l.y, cut_n_l.z))

    for obj, cap_cut in ((skin_low, True), (skin_high, False)):
        cut_arms_bmesh(obj, cut_p_l, cut_n_l, cut_p_r, cut_n_r, cap_cut=cap_cut)
        # Smooth shading on all faces
        for p in obj.data.polygons:
            p.use_smooth = True

    return skin_low, skin_high


def cut_arms_bmesh(obj, cut_p_l, cut_n_l, cut_p_r, cut_n_r, cap_cut=True):
    """Keep only left and right arm islands distal to the mid-upper-arm cut planes."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    # Delete obvious non-arm geometry (torso/legs/head) first; ribcage is |x|<0.205
    del_faces = [
        f for f in bm.faces
        if f.calc_center_median().z < 0.68 or abs(f.calc_center_median().x) < 0.205
    ]
    bmesh.ops.delete(bm, geom=del_faces, context='FACES')
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    # Slice upper-arm loop cleanly on each side (only faces above elbow z > 1.05)
    for side_sign, plane_co, plane_no in (
        (1.0, cut_p_l, cut_n_l),
        (-1.0, cut_p_r, cut_n_r),
    ):
        side_faces = [
            f for f in bm.faces
            if f.calc_center_median().x * side_sign > 0 and f.calc_center_median().z > 1.05
        ]
        side_edges = list({e for f in side_faces for e in f.edges})
        side_verts = list({v for f in side_faces for v in f.verts})
        bmesh.ops.bisect_plane(
            bm,
            geom=side_verts + side_edges + side_faces,
            dist=1e-5,
            plane_co=plane_co,
            plane_no=plane_no,
            clear_inner=True,
            clear_outer=False,
        )

    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    # Keep ONLY the two connected face islands containing the left/right hands (|x| > 0.40)
    keep_faces = set()
    for side_sign in (1.0, -1.0):
        seed_face = max(
            bm.faces,
            key=lambda f: f.calc_center_median().x * side_sign if f.calc_center_median().z < 0.95 else -999.0,
        )
        stack = [seed_face]
        while stack:
            cur = stack.pop()
            if cur in keep_faces:
                continue
            keep_faces.add(cur)
            for e in cur.edges:
                for nf in e.link_faces:
                    if nf not in keep_faces:
                        stack.append(nf)

    drop_faces = [f for f in bm.faces if f not in keep_faces]
    if drop_faces:
        bmesh.ops.delete(bm, geom=drop_faces, context='FACES')

    # Cap the single boundary loop at each upper-arm cut if requested
    if cap_cut:
        bm.edges.ensure_lookup_table()
        for side_sign in (1.0, -1.0):
            bnd_edges = [
                e for e in bm.edges
                if e.is_boundary and e.verts[0].co.x * side_sign > 0 and e.verts[0].co.z > 1.10
            ]
            if bnd_edges:
                created = bmesh.ops.contextual_create(bm, geom=bnd_edges)
                cap_faces = [g for g in created.get('faces', []) if isinstance(g, bmesh.types.BMFace)]
                if cap_faces:
                    bmesh.ops.triangulate(bm, faces=cap_faces)

    loose_v = [v for v in bm.verts if not v.link_faces]
    if loose_v:
        bmesh.ops.delete(bm, geom=loose_v, context='VERTS')

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    # Triangulate any ngons (>4 verts) so glTF tangent calculation succeeds cleanly
    ngons = [f for f in bm.faces if len(f.verts) > 4]
    if ngons:
        bmesh.ops.triangulate(bm, faces=ngons)
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.validate(verbose=False)
    obj.data.update()


def find_arm_landmarks(skin_low):
    """Compute anatomical joint centers for left & right arms directly from mesh geometry."""
    verts = [v.co.copy() for v in skin_low.data.vertices]
    landmarks = {}

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        sv = [v for v in verts if v.x * sx > 0.15]

        def slice_center(z_min, z_max, x_min=0.18, y_min=-0.25, y_max=0.25):
            pts = [
                v for v in sv
                if z_min <= v.z <= z_max and v.x * sx >= x_min and y_min <= v.y <= y_max
            ]
            if not pts:
                return None
            return sum(pts, Vector()) / len(pts)

        # Shoulder pivot (anatomical glenoid, slightly proximal to cut)
        shoulder = Vector((0.188 * sx, 0.002, 1.355))
        # Elbow joint: around z=1.122
        elbow = slice_center(1.112, 1.132, x_min=0.23)
        # Wrist joint: narrowest loop around z=0.892..0.905
        wrist = slice_center(0.892, 0.908, x_min=0.33)

        # Fingers: trace exact joint centers from tips
        def tip_search(x_min, y_lo, y_hi, z_lo, z_hi, key_fn):
            cand = [
                v for v in sv
                if v.x * sx > x_min and y_lo <= v.y <= y_hi and z_lo <= v.z <= z_hi
            ]
            return min(cand, key=key_fn)

        # Finger tips in A-pose (strictly bounded per finger)
        tip_thumb = tip_search(0.34, -0.200, -0.155, 0.795, 0.840, lambda v: v.y)
        tip_index = tip_search(0.38, -0.175, -0.156, 0.735, 0.760, lambda v: v.z)
        tip_middle = tip_search(0.38, -0.152, -0.125, 0.700, 0.740, lambda v: v.z)
        tip_ring = tip_search(0.38, -0.125, -0.090, 0.700, 0.740, lambda v: v.z)
        tip_pinky = tip_search(0.38, -0.085, -0.045, 0.700, 0.750, lambda v: v.z)

        # Anatomical joint chain positions derived from mesh slice centers along each digit
        # Format: [joint_01, joint_02, joint_03, tip]
        # Note: for thumb, 01=CMC base, 02=MCP, 03=IP
        # For fingers, 01=MCP knuckle, 02=PIP, 03=DIP
        def digit_center_at_z(z0, y_lo, y_hi, tol=0.007):
            c = slice_center(z0 - tol, z0 + tol, x_min=0.37, y_min=y_lo, y_max=y_hi)
            return c

        # Thumb marches along -Y and -Z from CMC to tip
        th_01 = Vector((0.380 * sx, -0.095, 0.858))
        th_02 = slice_center(0.830, 0.845, x_min=0.34, y_min=-0.150, y_max=-0.125)
        th_03 = slice_center(0.812, 0.824, x_min=0.34, y_min=-0.168, y_max=-0.148)

        idx_01 = digit_center_at_z(0.800, -0.152, -0.125)
        idx_02 = digit_center_at_z(0.774, -0.165, -0.142)
        idx_03 = digit_center_at_z(0.754, -0.175, -0.154)

        mid_01 = digit_center_at_z(0.790, -0.125, -0.100)
        mid_02 = digit_center_at_z(0.764, -0.142, -0.118)
        mid_03 = digit_center_at_z(0.738, -0.148, -0.128)

        rng_01 = digit_center_at_z(0.786, -0.100, -0.074)
        rng_02 = digit_center_at_z(0.758, -0.114, -0.088)
        rng_03 = digit_center_at_z(0.732, -0.120, -0.098)

        pnk_01 = digit_center_at_z(0.786, -0.075, -0.052)
        pnk_02 = digit_center_at_z(0.760, -0.075, -0.052)
        pnk_03 = digit_center_at_z(0.738, -0.075, -0.052)

        landmarks[s] = {
            'shoulder': shoulder,
            'elbow': elbow,
            'wrist': wrist,
            'thumb': [th_01, th_02, th_03, tip_thumb],
            'index': [idx_01, idx_02, idx_03, tip_index],
            'middle': [mid_01, mid_02, mid_03, tip_middle],
            'ring': [rng_01, rng_02, rng_03, tip_ring],
            'pinky': [pnk_01, pnk_02, pnk_03, tip_pinky],
        }
        for k, v in landmarks[s].items():
            if isinstance(v, list):
                assert all(p is not None for p in v), f'Missing landmark {s}.{k}: {v}'
            else:
                assert v is not None, f'Missing landmark {s}.{k}'

    return landmarks


def build_armature(landmarks):
    """Create the single Armature object with exact required bone names."""
    arm_data = bpy.data.armatures.new('Armature')
    arm_obj = bpy.data.objects.new('Armature', arm_data)
    bpy.context.scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='EDIT')

    eb = arm_data.edit_bones
    root = eb.new('root')
    root.head = Vector((0.0, 0.0, 0.0))
    root.tail = Vector((0.0, 0.0, 0.25))
    root.use_deform = False

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        lm = landmarks[s]
        dorsal = Vector((sx, 0.15, 0.25)).normalized()

        up = eb.new(f'upperarm_{s}')
        up.head = lm['shoulder']
        up.tail = lm['elbow']
        up.parent = root
        up.use_deform = True
        up.align_roll(dorsal)

        lo = eb.new(f'lowerarm_{s}')
        lo.head = lm['elbow']
        lo.tail = lm['wrist']
        lo.parent = up
        lo.use_connect = True
        lo.use_deform = True
        lo.align_roll(dorsal)

        ha = eb.new(f'hand_{s}')
        ha.head = lm['wrist']
        hand_dir = (lm['middle'][0] - lm['wrist']).normalized()
        ha.tail = lm['wrist'] + hand_dir * 0.075
        ha.parent = lo
        ha.use_connect = True
        ha.use_deform = True
        ha.align_roll(dorsal)

        for d in DIGITS:
            pts = lm[d]
            # Thumb nail faces outward-forward (-Y, +X*sx)
            roll_vec = Vector((0.65 * sx, -0.76, 0.15)).normalized() if d == 'thumb' else dorsal
            prev = ha
            for idx in range(3):
                b = eb.new(f'{d}_0{idx+1}_{s}')
                b.head = pts[idx]
                b.tail = pts[idx + 1]
                b.parent = prev
                b.use_connect = (idx > 0)
                b.use_deform = True
                b.align_roll(roll_vec)
                prev = b

    bpy.ops.object.mode_set(mode='OBJECT')
    # Verify exact bone list
    names = [b.name for b in arm_obj.data.bones]
    assert set(names) == set(REQUIRED_BONES) and len(names) == len(REQUIRED_BONES), (
        f'Bone mismatch: {set(names) ^ set(REQUIRED_BONES)}'
    )
    return arm_obj


def assign_skin_weights(skin_low, arm_obj, landmarks):
    """Compute automatic bone heat weights, then refine wrist twist & digit isolation."""
    bpy.ops.object.select_all(action='DESELECT')
    skin_low.select_set(True)
    arm_obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.parent_set(type='ARMATURE_AUTO')
    bpy.ops.object.select_all(action='DESELECT')

    # Ensure Armature modifier uses standard linear blend skinning (matches glTF/Three.js!)
    for m in skin_low.modifiers:
        if m.type == 'ARMATURE':
            m.use_deform_preserve_volume = False

    # Refine wrist twist transition to prevent candy-wrapper pinch, strip opposite-side weights
    vgroups = skin_low.vertex_groups
    vg_by_name = {vg.name: vg for vg in vgroups}
    mesh = skin_low.data

    for v in mesh.vertices:
        s = 'l' if v.co.x >= 0 else 'r'
        other_s = 'r' if s == 'l' else 'l'
        lm = landmarks[s]

        # Zero out opposite-side bones completely
        for g in list(v.groups):
            gname = vgroups[g.group].name
            if gname.endswith(f'_{other_s}'):
                vg_by_name[gname].remove([v.index])

        # Smooth forearm/wrist transition zone to prevent candy-wrapper pinch under LBS twist
        elbow = lm['elbow']
        wrist = lm['wrist']
        ax_l = (wrist - elbow).normalized()
        lower_len = (wrist - elbow).length
        along_l = (v.co - elbow).dot(ax_l)  # 0 at elbow, lower_len at wrist

        if 0.60 * lower_len <= along_l <= lower_len + 0.020:
            cur = {vgroups[g.group].name: g.weight for g in v.groups}
            arm_w = cur.get(f'lowerarm_{s}', 0.0) + cur.get(f'hand_{s}', 0.0)
            if arm_w > 0.75:
                t = smoothstep(lower_len - 0.055, lower_len + 0.015, along_l)
                vg_by_name[f'hand_{s}'].add([v.index], arm_w * t, 'REPLACE')
                vg_by_name[f'lowerarm_{s}'].add([v.index], arm_w * (1.0 - t), 'REPLACE')

        # Clamp finger_01 bleed back into the palm (proximal to MCP line -> move to hand_s)
        # Prevents palm creasing when index extends for trigger while middle/ring/pinky grip
        cur = {vgroups[g.group].name: g.weight for g in v.groups}
        hand_dir = (lm['middle'][0] - wrist).normalized()
        for d in ('index', 'middle', 'ring', 'pinky'):
            mcp = lm[d][0]
            pip = lm[d][1]
            f_dir = (pip - mcp).normalized()
            along_mcp = (v.co - mcp).dot(f_dir)
            if along_mcp < 0.004:
                # Smoothly ramp finger_01..03 weights to 0 over [-1.0cm, +0.4cm] across MCP
                keep = smoothstep(-0.010, 0.004, along_mcp)
                moved = 0.0
                for j in (1, 2, 3):
                    bname = f'{d}_0{j}_{s}'
                    w = cur.get(bname, 0.0)
                    if w > 0.0:
                        nw = w * keep
                        moved += (w - nw)
                        if nw > 1e-4:
                            vg_by_name[bname].add([v.index], nw, 'REPLACE')
                        else:
                            vg_by_name[bname].remove([v.index])
                if moved > 0.0:
                    vg_by_name[f'hand_{s}'].add([v.index], moved, 'ADD')

    # Normalize all vertex weights
    bpy.context.view_layer.objects.active = skin_low
    bpy.ops.object.mode_set(mode='WEIGHT_PAINT')
    bpy.ops.object.vertex_group_normalize_all(lock_active=False)
    bpy.ops.object.mode_set(mode='OBJECT')


def spread_rest_fingers(arm_obj, skin_low, skin_high):
    """Slightly spread fingers in rest pose on Armature + both skin_low and skin_high."""
    bpy.ops.object.select_all(action='DESELECT')
    skin_high.parent = arm_obj

    dt = skin_high.modifiers.new('DataTransfer', 'DATA_TRANSFER')
    dt.object = skin_low
    dt.use_vert_data = True
    dt.data_types_verts = {'VGROUP_WEIGHTS'}
    dt.vert_mapping = 'NEAREST'
    bpy.context.view_layer.objects.active = skin_high
    bpy.ops.object.datalayout_transfer(modifier=dt.name)
    bpy.ops.object.modifier_apply(modifier=dt.name)

    mod_arm = skin_high.modifiers.new('Armature', 'ARMATURE')
    mod_arm.object = arm_obj
    mod_arm.use_deform_preserve_volume = False

    # Pose fingers slightly spread (local Z rotation around dorsal axis)
    # Note: bone +Z = dorsal, +Y = along finger, +X = radial (thumbward)
    # Positive rotation around +Z swings +Y toward -X (away from thumb, toward pinky)
    splay_deg = {
        'thumb': -5.0,   # away from index
        'index': -4.5,   # toward thumb
        'middle': 0.0,
        'ring': 3.5,     # toward pinky
        'pinky': 6.0,
    }
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for s in ('l', 'r'):
        sign = 1.0 if s == 'l' else -1.0
        for d, deg in splay_deg.items():
            pb = arm_obj.pose.bones[f'{d}_01_{s}']
            pb.rotation_mode = 'XYZ'
            pb.rotation_euler = (0.0, 0.0, math.radians(deg * sign))
    bpy.context.view_layer.update()

    # Apply Armature pose to skin_low and skin_high, then apply Pose as Rest Pose
    bpy.ops.object.mode_set(mode='OBJECT')
    for mesh_obj in (skin_low, skin_high):
        bpy.context.view_layer.objects.active = mesh_obj
        for m in list(mesh_obj.modifiers):
            if m.type == 'ARMATURE':
                bpy.ops.object.modifier_apply(modifier=m.name)
                break

    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    bpy.ops.pose.armature_apply(selected=False)
    bpy.ops.object.mode_set(mode='OBJECT')

    # Re-add Armature modifier to skin_low (skin_high stays unrigged static sculpt target)
    mod = skin_low.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm_obj
    mod.use_deform_preserve_volume = False


def transfer_weights_from_skin(target_obj, skin_low, arm_obj):
    """Transfer bone weights from skin_low via nearest surface interpolation and attach Armature."""
    bpy.ops.object.select_all(action='DESELECT')
    target_obj.parent = arm_obj
    dt = target_obj.modifiers.new('DataTransfer', 'DATA_TRANSFER')
    dt.object = skin_low
    dt.use_vert_data = True
    dt.data_types_verts = {'VGROUP_WEIGHTS'}
    dt.vert_mapping = 'POLYINTERP_NEAREST'
    bpy.context.view_layer.objects.active = target_obj
    bpy.ops.object.datalayout_transfer(modifier=dt.name)
    bpy.ops.object.modifier_apply(modifier=dt.name)

    # Normalize weights
    bpy.ops.object.mode_set(mode='WEIGHT_PAINT')
    bpy.ops.object.vertex_group_normalize_all(lock_active=False)
    bpy.ops.object.mode_set(mode='OBJECT')

    mod = target_obj.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm_obj
    mod.use_deform_preserve_volume = False


def build_arm_bvh(skin_low):
    """Build per-side BVHTrees and vertex normals for fast raycast/offset fitting."""
    deps = bpy.context.evaluated_depsgraph_get()
    ev = skin_low.evaluated_get(deps)
    bm = bmesh.new()
    bm.from_mesh(ev.to_mesh())
    bm.normal_update()
    bvh = BVHTree.FromBMesh(bm)
    ev.to_mesh_clear()
    return bvh, bm


def build_glove_mesh(skin_low, arm_obj, landmarks):
    """Build fitted tactical fingerless (thumb/index/middle) + full (ring/pinky) glove."""
    glove = skin_low.copy()
    glove.data = skin_low.data.copy()
    glove.name = 'ArmGlove'
    bpy.context.scene.collection.objects.link(glove)
    for m in list(glove.modifiers):
        glove.modifiers.remove(m)
    glove.vertex_groups.clear()

    # Preserve HBM's clean longitudinal forearm & finger seams BEFORE cutting/extruding
    bpy.ops.object.select_all(action='DESELECT')
    glove.select_set(True)
    bpy.context.view_layer.objects.active = glove
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.seams_from_islands(mark_seams=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # Build geodesic digit map from fingertips on glove rest mesh
    import heapq
    bm = bmesh.new()
    bm.from_mesh(glove.data)
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    bm.normal_update()

    vert_digit = {}
    for s in ('l', 'r'):
        pq = []
        best = {}
        for d in DIGITS:
            tip_co = landmarks[s][d][3]
            tip_v = min(bm.verts, key=lambda v: (v.co - tip_co).length)
            best[tip_v.index] = (0.0, d)
            heapq.heappush(pq, (0.0, d, tip_v.index))
        while pq:
            dist, d, vi = heapq.heappop(pq)
            if dist > 0.082 or dist > best[vi][0] + 1e-7:
                continue
            vert_digit[vi] = (s, d)
            v = bm.verts[vi]
            for e in v.link_edges:
                ov = e.other_vert(v)
                nd = dist + (ov.co - v.co).length
                if nd < 0.082 and (ov.index not in best or nd < best[ov.index][0]):
                    best[ov.index] = (nd, d)
                    heapq.heappush(pq, (nd, d, ov.index))

    # Delete forearm faces beyond gauntlet (up_d > 0.062m above wrist)
    del_faces = []
    for f in bm.faces:
        c = f.calc_center_median()
        s = 'l' if c.x >= 0 else 'r'
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        ax = (wr - el).normalized()
        up_d = (wr - c).dot(ax)
        if up_d > 0.064:
            del_faces.append(f)
    bmesh.ops.delete(bm, geom=del_faces, context='FACES')
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    # Rebuild vert_digit after deletion by coordinate match
    # Cut thumb, index, middle cleanly just proximal to DIP / IP joint (exposing nail & pad)
    cut_specs = {
        'thumb': 0.88,   # along thumb_02 -> thumb_03
        'index': 0.85,   # along index_02 -> index_03
        'middle': 0.85,  # along middle_02 -> middle_03
    }
    for s in ('l', 'r'):
        for d, frac in cut_specs.items():
            pts = landmarks[s][d]
            p_start, p_end = pts[1], pts[2]
            plane_co = p_start.lerp(p_end, frac)
            # plane_no points distally toward tip so clear_outer deletes distal tip
            plane_no = (pts[3] - p_start).normalized()
            # Select faces belonging to this digit near/distal to the cut
            d_faces = []
            for f in bm.faces:
                fc = f.calc_center_median()
                if (fc.x >= 0) != (s == 'l'):
                    continue
                # Check vertex proximity to this digit's distal segments
                dist_seg = min(
                    ((fc - p_end).length),
                    ((fc - pts[3]).length),
                    ((fc - plane_co).length),
                )
                if dist_seg < 0.032:
                    # Also ensure closer to this digit than adjacent digits
                    d_other = min(
                        (fc - landmarks[s][od][2]).length
                        for od in DIGITS if od != d
                    )
                    if (fc - p_end).length < d_other + 0.003 or (fc - pts[3]).length < d_other:
                        d_faces.append(f)
            if d_faces:
                d_edges = list({e for f in d_faces for e in f.edges})
                d_verts = list({v for f in d_faces for v in f.verts})
                bmesh.ops.bisect_plane(
                    bm,
                    geom=d_verts + d_edges + d_faces,
                    dist=1e-5,
                    plane_co=plane_co,
                    plane_no=plane_no,
                    clear_inner=False,
                    clear_outer=True,
                )

    loose_v = [v for v in bm.verts if not v.link_faces]
    if loose_v:
        bmesh.ops.delete(bm, geom=loose_v, context='VERTS')
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    bm.normal_update()

    # Measure distance to cut boundary edges so we can taper offset cleanly to a snug hem
    bnd_verts = {v for e in bm.edges if e.is_boundary for v in e.verts}
    gauntlet_bnd = set()
    finger_bnd = set()
    for v in bnd_verts:
        s = 'l' if v.co.x >= 0 else 'r'
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        up_d = (wr - v.co).dot((wr - el).normalized())
        if up_d > 0.045:
            gauntlet_bnd.add(v)
        else:
            finger_bnd.add(v)

    # Gentle Laplacian smoothing on dorsal/palmar hand body (not fingers/rims) so glove bridges tendons tautly
    non_bnd_hand = []
    for v in bm.verts:
        if v in bnd_verts:
            continue
        s = 'l' if v.co.x >= 0 else 'r'
        wr = landmarks[s]['wrist']
        mid_mcp = landmarks[s]['middle'][0]
        hand_ax = (mid_mcp - wr).normalized()
        along_h = (v.co - wr).dot(hand_ax)
        if -0.045 < along_h < 0.078:
            non_bnd_hand.append(v)
    for _ in range(2):
        nxt = {}
        for v in non_bnd_hand:
            nbrs = [e.other_vert(v).co for e in v.link_edges]
            if nbrs:
                avg = sum(nbrs, Vector()) / len(nbrs)
                nxt[v] = v.co.lerp(avg, 0.35)
        for v, co in nxt.items():
            v.co = co
    bm.normal_update()

    # Normal-direction offset (1.2mm hand, 1.5mm gauntlet, tapering to 0.35mm at finger hems)
    orig_co = {v: v.co.copy() for v in bm.verts}
    orig_no = {v: v.normal.copy() for v in bm.verts}
    for v in bm.verts:
        s = 'l' if v.co.x >= 0 else 'r'
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        ax = (wr - el).normalized()
        up_d = (wr - v.co).dot(ax)
        # Distance to nearest finger cut rim
        d_fcut = min(((v.co - bv.co).length for bv in finger_bnd), default=1.0)
        hem_t = smoothstep(0.0, 0.008, d_fcut)
        off = 0.0012 + 0.0004 * smoothstep(0.0, 0.055, up_d)
        off *= (0.30 + 0.70 * hem_t)
        v.co = orig_co[v] + orig_no[v] * off

    # Create rolled inward hem at finger cuts & gauntlet edge so edges never float
    for bset, depth in ((finger_bnd, 0.0010), (gauntlet_bnd, 0.0014)):
        edges = [e for e in bm.edges if e.is_boundary and e.verts[0] in bset and e.verts[1] in bset]
        if not edges:
            continue
        for e in edges:
            e.seam = True  # Separate rolled hem strips from main glove UV islands
        ret = bmesh.ops.extrude_edge_only(bm, edges=edges)
        new_verts = [g for g in ret['geom'] if isinstance(g, bmesh.types.BMVert)]
        for nv in new_verts:
            # Find original normal roughly and push inward into skin surface
            nv.normal_update()
            # Move slightly inward toward center/skin
            s = 'l' if nv.co.x >= 0 else 'r'
            ax_center = landmarks[s]['wrist']
            # Use linked faces' opposite normal or radial inward
            inward = -nv.normal if nv.normal.length > 0.1 else (ax_center - nv.co).normalized()
            nv.co += inward * depth

    # Mark explicit ulnar seam along gauntlet (ulnar side faces +Y) so gauntlet unwraps flat, not as a donut!
    for e in bm.edges:
        if e.seam:
            continue
        v0, v1 = e.verts[0].co, e.verts[1].co
        c = (v0 + v1) * 0.5
        s = 'l' if c.x >= 0 else 'r'
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        up_d = (wr - c).dot((wr - el).normalized())
        if up_d > 0.005 and c.y > wr.y + 0.015:
            # Edges running roughly axially along the ulnar/posterior wrist
            if abs((v1 - v0).normalized().dot((wr - el).normalized())) > 0.55:
                e.seam = True

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    ngons = [f for f in bm.faces if len(f.verts) > 4]
    if ngons:
        bmesh.ops.triangulate(bm, faces=ngons)
    bm.to_mesh(glove.data)
    bm.free()
    glove.data.name = 'ArmGlove'
    for p in glove.data.polygons:
        p.use_smooth = True
    glove.data.update()

    transfer_weights_from_skin(glove, skin_low, arm_obj)
    return glove


def raycast_onto_bvh(bvh, origin, direction, max_dist=0.06):
    hit, nrm, idx, dist = bvh.ray_cast(origin, direction, max_dist)
    return hit, nrm


def build_armour_mesh(glove, arm_obj, landmarks):
    """Build moulded low-profile MCP knuckle bridge + proximal finger bumper plates."""
    deps = bpy.context.evaluated_depsgraph_get()
    ev = glove.evaluated_get(deps)
    bm_g = bmesh.new()
    bm_g.from_mesh(ev.to_mesh())
    bm_g.normal_update()
    bvh_g = BVHTree.FromBMesh(bm_g)
    ev.to_mesh_clear()

    armour = bpy.data.objects.new('ArmArmour', bpy.data.meshes.new('ArmArmour'))
    bpy.context.scene.collection.objects.link(armour)
    armour.parent = arm_obj

    bm = bmesh.new()
    rigid_vert_bones = {}  # v.index -> bone_name

    def add_projected_plate(u_steps, v_steps, center_fn, u_vec, v_vec, dorsal_dir,
                            u_half, v_half, thickness_fn, bone_name):
        # Sample glove hits into a grid, then smooth base surface so armour doesn't inherit skin wrinkles
        base_hits = [[None] * (u_steps + 1) for _ in range(v_steps + 1)]
        raw_hits = [[None] * (u_steps + 1) for _ in range(v_steps + 1)]
        su_sv = [[None] * (u_steps + 1) for _ in range(v_steps + 1)]
        for iv in range(v_steps + 1):
            tv = (iv / v_steps) * 2.0 - 1.0
            for iu in range(u_steps + 1):
                tu = (iu / u_steps) * 2.0 - 1.0
                r_sq = tu * tu + tv * tv
                if r_sq > 1e-6:
                    scale = max(abs(tu), abs(tv)) / math.sqrt(r_sq)
                    su = tu * (0.40 + 0.60 * scale)
                    sv = tv * (0.40 + 0.60 * scale)
                else:
                    su, sv = tu, tv
                su_sv[iv][iu] = (tu, tv, su, sv)
                base_p = center_fn(su, sv) + u_vec * (su * u_half) + v_vec * (sv * v_half)
                ray_orig = base_p + dorsal_dir * 0.035
                hit, _ = raycast_onto_bvh(bvh_g, ray_orig, -dorsal_dir, 0.07)
                if hit is None:
                    hit, _, _, _ = bvh_g.find_nearest(base_p)
                raw_hits[iv][iu] = hit.copy()
                base_hits[iv][iu] = hit.copy()

        # Smooth base surface across interior & boundary so armour bridges smoothly over tendons/valleys
        for _ in range(24):
            nxt = [[base_hits[iv][iu].copy() for iu in range(u_steps + 1)] for iv in range(v_steps + 1)]
            for iv in range(v_steps + 1):
                for iu in range(u_steps + 1):
                    nbrs = []
                    for di, dj in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        ni, nj = iv + di, iu + dj
                        if 0 <= ni <= v_steps and 0 <= nj <= u_steps:
                            nbrs.append(base_hits[ni][nj])
                    avg = sum(nbrs, Vector()) / len(nbrs)
                    is_edge = (iv in (0, v_steps) or iu in (0, u_steps))
                    cand = base_hits[iv][iu].lerp(avg, 0.35 if is_edge else 0.78)
                    min_dot = 0.0014 if is_edge else 0.0018
                    diff = (cand - raw_hits[iv][iu]).dot(dorsal_dir)
                    if diff < min_dot:
                        cand += dorsal_dir * (min_dot - diff)
                    nxt[iv][iu] = cand
            base_hits = nxt

        grid = []
        for iv in range(v_steps + 1):
            row = []
            for iu in range(u_steps + 1):
                tu, tv, su, sv = su_sv[iv][iu]
                edge_dist = 1.0 - max(abs(tu), abs(tv))
                th = thickness_fn(su, sv, edge_dist)
                bh = base_hits[iv][iu]
                p_top = bh + dorsal_dir * th
                v_top = bm.verts.new(p_top)
                row.append((v_top, raw_hits[iv][iu], dorsal_dir, edge_dist))
            grid.append(row)

        for iv in range(v_steps):
            for iu in range(u_steps):
                v00 = grid[iv][iu][0]
                v10 = grid[iv][iu + 1][0]
                v11 = grid[iv + 1][iu + 1][0]
                v01 = grid[iv + 1][iu][0]
                bm.faces.new((v00, v10, v11, v01))

        # Extrude perimeter skirt down -0.6mm into glove so plate never floats
        ring_items = (
            [grid[0][iu] for iu in range(u_steps)]
            + [grid[iv][u_steps] for iv in range(v_steps)]
            + [grid[v_steps][iu] for iu in range(u_steps, 0, -1)]
            + [grid[iv][0] for iv in range(v_steps, 0, -1)]
        )
        skirt_verts = [bm.verts.new(hit - nrm * 0.0006) for (_, hit, nrm, _) in ring_items]
        n_ring = len(ring_items)
        for k in range(n_ring):
            kn = (k + 1) % n_ring
            bm.faces.new((ring_items[k][0], ring_items[kn][0], skirt_verts[kn], skirt_verts[k]))

        for row in grid:
            for item in row:
                rigid_vert_bones[item[0]] = bone_name
        for sv in skirt_verts:
            rigid_vert_bones[sv] = bone_name

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        lm = landmarks[s]
        wr = lm['wrist']
        dorsal = Vector((0.94 * sx, 0.16, 0.28)).normalized()

        # 1. Main dorsal MCP knuckle bridge across index..pinky knuckles
        p_idx = lm['index'][0]
        p_mid = lm['middle'][0]
        p_rng = lm['ring'][0]
        p_pnk = lm['pinky'][0]
        # Shift slightly proximally (~6mm back from MCP center) so it sits cleanly on metacarpal heads
        knuckle_dir = (p_mid - wr).normalized()
        arc_pts = [p_idx, p_mid, p_rng, p_pnk]
        # Build u_vec (index->pinky) and v_vec (proximal->distal)
        u_vec = (p_pnk - p_idx).normalized()
        v_vec = (knuckle_dir - u_vec * knuckle_dir.dot(u_vec)).normalized()
        k_center = (p_idx + p_pnk) * 0.5 - v_vec * 0.008

        def mcp_center(su, sv):
            # Follow natural arch of knuckles along U
            t01 = (su + 1.0) * 0.5
            if t01 < 0.333:
                p = p_idx.lerp(p_mid, t01 / 0.333)
            elif t01 < 0.666:
                p = p_mid.lerp(p_rng, (t01 - 0.333) / 0.333)
            else:
                p = p_rng.lerp(p_pnk, (t01 - 0.666) / 0.334)
            return p - v_vec * 0.008 - u_vec * (su * 0.036)

        def mcp_thickness(su, sv, edge_d):
            # 4 subtle domed knuckle lobes along su at [-0.68, -0.22, +0.24, +0.68]
            bevel = smoothstep(0.0, 0.20, edge_d)
            lobe = 0.0
            for kc in (-0.68, -0.22, 0.24, 0.68):
                du = (su - kc) / 0.22
                dv = sv / 0.65
                lobe = max(lobe, math.exp(-(du * du + dv * dv * 1.4)))
            # Subtle center channel groove at sv ~ 0
            flex_groove = 1.0 - 0.14 * math.exp(-(sv * 4.5) ** 2)
            return 0.0006 + bevel * (0.0018 + 0.0022 * lobe) * flex_groove

        add_projected_plate(
            24, 10, mcp_center, u_vec, v_vec, dorsal,
            0.037, 0.013, mcp_thickness, f'hand_{s}',
        )

        # 2. Low-profile dorsal proximal-phalanx bumper pads on the 4 fingers
        for d in ('index', 'middle', 'ring', 'pinky'):
            pts = lm[d]
            f_dir = (pts[1] - pts[0]).normalized()
            f_u = f_dir.cross(dorsal).normalized()
            f_c = pts[0].lerp(pts[1], 0.52)

            def pad_center(su, sv, c=f_c):
                return c

            def pad_th(su, sv, edge_d):
                bevel = smoothstep(0.0, 0.28, edge_d)
                # Two slim horizontal flex ribs
                rib = 1.0 - 0.22 * math.exp(-((abs(sv) - 0.22) * 8.0) ** 2)
                return bevel * 0.0019 * rib

            half_w = 0.0052 if d == 'pinky' else 0.0064
            half_l = (pts[1] - pts[0]).length * 0.30
            add_projected_plate(
                8, 8, pad_center, f_u, f_dir, dorsal,
                half_w, half_l, pad_th, f'{d}_01_{s}',
            )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.verts.index_update()
    rigid_idx_bones = {v.index: bname for v, bname in rigid_vert_bones.items()}
    bm.to_mesh(armour.data)
    bm.free()
    for p in armour.data.polygons:
        p.use_smooth = True
    armour.data.update()

    # Assign 100% rigid bone weights per plate
    for b in arm_obj.data.bones:
        if b.use_deform:
            armour.vertex_groups.new(name=b.name)
    for vi, bname in rigid_idx_bones.items():
        armour.vertex_groups[bname].add([vi], 1.0, 'REPLACE')

    mod = armour.modifiers.new('Armature', 'ARMATURE')
    mod.object = arm_obj
    mod.use_deform_preserve_volume = False
    return armour


def build_strap_mesh(glove, skin_low, arm_obj, landmarks):
    """Build velcro tactical wrist strap wrapping around the glove wrist."""
    deps = bpy.context.evaluated_depsgraph_get()
    ev = glove.evaluated_get(deps)
    bm_g = bmesh.new()
    bm_g.from_mesh(ev.to_mesh())
    bm_g.normal_update()
    bvh_g = BVHTree.FromBMesh(bm_g)
    ev.to_mesh_clear()

    strap = bpy.data.objects.new('ArmStrap', bpy.data.meshes.new('ArmStrap'))
    bpy.context.scene.collection.objects.link(strap)
    bm = bmesh.new()

    n_rad = 36
    # Strap axial span: -0.006m to +0.013m around wrist (cleanly below sleeve cuff at 0.020m)
    ax_offsets = [-0.006, -0.003, 0.001, 0.006, 0.010, 0.013]

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        ax = (wr - el).normalized()  # elbow -> wrist
        dorsal = Vector((0.94 * sx, 0.16, 0.28)).normalized()
        u_ax = ax.cross(dorsal).normalized()
        v_ax = u_ax.cross(ax).normalized()  # ~dorsal

        rings = []
        for iz, d_up in enumerate(ax_offsets):
            c = wr - ax * d_up
            ring = []
            bevel = 0.35 if iz in (0, len(ax_offsets) - 1) else 1.0
            for ir in range(n_rad):
                ang = (ir / n_rad) * 2.0 * math.pi
                rdir = (v_ax * math.cos(ang) + u_ax * math.sin(ang)).normalized()
                hit, nrm = raycast_onto_bvh(bvh_g, c + rdir * 0.08, -rdir, 0.09)
                if hit is None:
                    hit, nrm, _, _ = bvh_g.find_nearest(c + rdir * 0.032)
                # Overlapping velcro tab step on dorsal-outer arc + cinch loop ridge on radial side
                ang_w = math.atan2(math.sin(ang), math.cos(ang))  # [-pi, pi]
                tab_overlap = smoothstep(-0.35, -0.15, ang_w) * (1.0 - smoothstep(0.70, 0.90, ang_w))
                keeper_loop = math.exp(-((ang_w + 0.55) * 9.0) ** 2) * (0.5 + 0.5 * (iz in (1, 2, 3, 4)))
                th = 0.0012 + bevel * (0.0015 + 0.0015 * tab_overlap + 0.0016 * keeper_loop)
                ring.append(bm.verts.new(hit + rdir * th))
            rings.append(ring)

        # Outer faces
        for iz in range(len(rings) - 1):
            for ir in range(n_rad):
                irn = (ir + 1) % n_rad
                bm.faces.new((rings[iz][ir], rings[iz][irn], rings[iz + 1][irn], rings[iz + 1][ir]))

        # Inner backing edge loops tucked onto glove (-0.3mm) so edges are closed
        for edge_iz, flip in ((0, True), (len(rings) - 1, False)):
            d_up = ax_offsets[edge_iz]
            c = wr - ax * d_up
            in_ring = []
            for ir in range(n_rad):
                ang = (ir / n_rad) * 2.0 * math.pi
                rdir = (v_ax * math.cos(ang) + u_ax * math.sin(ang)).normalized()
                hit, _ = raycast_onto_bvh(bvh_g, c + rdir * 0.08, -rdir, 0.09)
                if hit is None:
                    hit, _, _, _ = bvh_g.find_nearest(c + rdir * 0.032)
                in_ring.append(bm.verts.new(hit - rdir * 0.0003))
            for ir in range(n_rad):
                irn = (ir + 1) % n_rad
                if flip:
                    bm.faces.new((in_ring[ir], in_ring[irn], rings[edge_iz][irn], rings[edge_iz][ir]))
                else:
                    bm.faces.new((rings[edge_iz][ir], rings[edge_iz][irn], in_ring[irn], in_ring[ir]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(strap.data)
    bm.free()
    for p in strap.data.polygons:
        p.use_smooth = True
    strap.data.update()

    transfer_weights_from_skin(strap, skin_low, arm_obj)
    return strap


def build_sleeve_mesh(skin_low, glove, arm_obj, landmarks):
    """Build grey-blue twill combat-shirt sleeve with cuff, folds & smooth left-forearm mount spot."""
    deps = bpy.context.evaluated_depsgraph_get()
    # Combined skin + glove BVH so sleeve always clears the tucked gauntlet
    bm_env = bmesh.new()
    for src_o in (skin_low, glove):
        ev = src_o.evaluated_get(deps)
        tmp = ev.to_mesh()
        bm_env.from_mesh(tmp)
        ev.to_mesh_clear()
    bm_env.normal_update()
    bvh_env = BVHTree.FromBMesh(bm_env)

    sleeve = bpy.data.objects.new('ArmSleeve', bpy.data.meshes.new('ArmSleeve'))
    bpy.context.scene.collection.objects.link(sleeve)
    bm = bmesh.new()
    uv_tile_layer = bm.loops.layers.uv.new('UV_tile')

    n_rad = 48
    # Axial distance up from wrist along arm centerline (0.020m = cuff edge -> 0.358m = mid upper arm)
    # Dense 6mm forearm spacing so folds are silky-smooth without faceting
    d_samples = (
        [0.020, 0.022, 0.027, 0.035, 0.044, 0.047]  # cuff hem + cuff band
        + [0.052 + i * 0.006 for i in range(24)]     # forearm 0.052..0.190
        + [0.198 + i * 0.010 for i in range(17)]     # elbow + upper arm 0.198..0.358
    )

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        wr = landmarks[s]['wrist']
        el = landmarks[s]['elbow']
        sh = landmarks[s]['shoulder']
        lower_len = (wr - el).length
        ax_lo = (wr - el).normalized()
        ax_up = (el - sh).normalized()
        dorsal = Vector((0.94 * sx, 0.16, 0.28)).normalized()

        # Centerline function along arm (smooth bend across elbow)
        def arm_center_and_frame(d_up):
            if d_up <= lower_len:
                t = max(0.0, d_up / lower_len)
                c = wr.lerp(el, t)
            else:
                t = (d_up - lower_len) / max(0.01, (el - sh).length)
                c = el.lerp(sh, t)
            blend = smoothstep(lower_len - 0.035, lower_len + 0.035, d_up)
            ax = ax_lo.lerp(ax_up, blend).normalized()
            u_ax = ax.cross(dorsal).normalized()
            v_ax = u_ax.cross(ax).normalized()  # dorsal (+X*sx)
            return c, ax, u_ax, v_ax

        rings = []
        last_hits = [None] * n_rad
        last_r = [0.045] * n_rad
        last_d = d_samples[0]
        for iz, d_up in enumerate(d_samples):
            c, ax, u_ax, v_ax = arm_center_and_frame(d_up)
            ring = []
            for ir in range(n_rad):
                ang = (ir / n_rad) * 2.0 * math.pi  # 0 = dorsal (+X*sx), pi/2 = ulnar/posterior
                rdir = (v_ax * math.cos(ang) + u_ax * math.sin(ang)).normalized()

                # Raycast inward from 12cm out to skin/gauntlet envelope (up to 0.340m)
                hit = None
                if d_up <= 0.340:
                    hit, _ = raycast_onto_bvh(bvh_env, c + rdir * 0.12, -rdir, 0.14)
                r_hit = (hit - c).dot(rdir) if hit is not None else -1.0
                if hit is None or (d_up > 0.28 and r_hit < last_r[ir] - 0.002):
                    if last_hits[ir] is not None:
                        hit = c + rdir * max(last_r[ir], 0.045)
                    else:
                        hit, _, _, _ = bvh_env.find_nearest(c + rdir * 0.048)
                else:
                    last_hits[ir] = hit.copy()
                    last_r[ir] = r_hit
                    last_d = d_up

                # Clean flat mount spot on LEFT forearm top/outer side:
                # 9cm long starting 2cm above wrist (d_up in 0.020..0.110), around dorsal (cos(ang) > 0)
                flat_l = 0.0
                if s == 'l':
                    ax_mask = smoothstep(0.018, 0.026, d_up) * (1.0 - smoothstep(0.105, 0.122, d_up))
                    ang_diff = math.atan2(math.sin(ang), math.cos(ang))  # [-pi, pi], 0 = dorsal
                    rad_mask = 1.0 - smoothstep(0.65, 1.05, abs(ang_diff))
                    flat_l = ax_mask * rad_mask

                # Base radial clearance over skin/gauntlet (+5.0mm at cuff/gauntlet, +3.6mm at upper arm)
                base_clear = 0.0050 - 0.0014 * smoothstep(0.18, 0.34, d_up)

                # Cuff band (d_up 0.020..0.046): slightly tailored doubled-over cuff (+2.2mm)
                cuff_step = (smoothstep(0.019, 0.023, d_up) * (1.0 - smoothstep(0.043, 0.048, d_up)))
                cuff_seam = 1.0 - 0.30 * math.exp(-((d_up - 0.045) * 350.0) ** 2)
                cuff_add = cuff_step * 0.0022 * cuff_seam

                # Natural pushed-up sleeve folds (wavelengths >= 4cm -> silky smooth, strictly >= 0 outward)
                # 1. Bunching folds above cuff (0.048..0.145)
                bunch_env = smoothstep(0.047, 0.062, d_up) * (1.0 - smoothstep(0.135, 0.195, d_up))
                fold1 = 0.5 + 0.5 * math.sin(d_up * 115.0 + 0.9 * math.sin(ang + 0.4))
                fold2 = 0.5 + 0.5 * math.cos(d_up * 155.0 - 1.1 * math.cos(ang * 2.0))
                bunch_folds = bunch_env * (0.0038 * (fold1 ** 1.3) + 0.0018 * fold2)

                # 2. Elbow & mid-arm diagonal creases (0.160..0.320)
                elbow_env = smoothstep(0.155, 0.210, d_up) * (1.0 - smoothstep(0.285, 0.340, d_up))
                e_fold = 0.5 + 0.5 * math.sin(d_up * 95.0 + 0.85 * math.sin(ang * 2.0 - 0.6))
                elbow_folds = elbow_env * 0.0032 * (e_fold ** 1.25)

                # 3. Slight gravity sag on bottom/inner underside
                underside = max(0.0, -math.cos(ang) * 0.6 - math.sin(ang) * 0.4)
                sag = underside * 0.0030 * smoothstep(0.045, 0.080, d_up) * (1.0 - smoothstep(0.30, 0.36, d_up))

                folds_total = (bunch_folds + elbow_folds + sag) * (1.0 - flat_l)
                cuff_add *= (1.0 - 0.45 * flat_l)

                # Flare top 3cm outward cleanly so sleeve clears the widening deltoid/bicep with zero clipping
                top_flare = 0.0085 * smoothstep(0.320, 0.358, d_up)
                offset = base_clear + cuff_add + folds_total + top_flare
                p_out = hit + rdir * offset
                v = bm.verts.new(p_out)
                ring.append((v, hit, rdir, ang, d_up, flat_l))
            rings.append(ring)

        # Gentle smoothing pass on sleeve folds (plus extra smoothing on left flat spot)
        for pass_idx in range(2):
            new_pos = {}
            for iz in range(1, len(rings) - 1):
                for ir in range(n_rad):
                    v, hit, rdir, ang, d_up, flat_l = rings[iz][ir]
                    ir_p = (ir - 1) % n_rad
                    ir_n = (ir + 1) % n_rad
                    avg = (
                        rings[iz - 1][ir][0].co
                        + rings[iz + 1][ir][0].co
                        + rings[iz][ir_p][0].co
                        + rings[iz][ir_n][0].co
                    ) * 0.25
                    weight = 0.45 * flat_l + 0.22 * (1.0 - flat_l)
                    cand = v.co.lerp(avg, weight)
                    min_clr = 0.0046 if d_up < 0.068 else 0.0034
                    c_min = hit + rdir * min_clr
                    if (cand - hit).dot(rdir) < min_clr:
                        cand = c_min
                    new_pos[v] = cand
            for v, co in new_pos.items():
                v.co = co

        # Build faces with cylindrical UV_tile for seamless twill weave baking
        for iz in range(len(rings) - 1):
            v0_t = (d_samples[iz] - d_samples[0]) / 0.30
            v1_t = (d_samples[iz + 1] - d_samples[0]) / 0.30
            for ir in range(n_rad):
                irn = (ir + 1) % n_rad
                u0 = ir / n_rad
                u1 = (ir + 1) / n_rad
                f = bm.faces.new((
                    rings[iz][ir][0],
                    rings[iz][irn][0],
                    rings[iz + 1][irn][0],
                    rings[iz + 1][ir][0],
                ))
                uvs = [(u0, v0_t), (u1, v0_t), (u1, v1_t), (u0, v1_t)]
                for lp, uv in zip(f.loops, uvs):
                    lp[uv_tile_layer].uv = uv

        # Inward rolled cuff hem at iz=0 (tucks cleanly UP inside sleeve toward gauntlet, no hollow void)
        cuff_in_verts = []
        for ir in range(n_rad):
            _, hit, rdir, ang, d_up, _ = rings[0][ir]
            cuff_in_verts.append(bm.verts.new(hit + rdir * 0.0018 - ax_lo * 0.008))
        for ir in range(n_rad):
            irn = (ir + 1) % n_rad
            f = bm.faces.new((rings[0][ir][0], rings[0][irn][0], cuff_in_verts[irn], cuff_in_verts[ir]))
            u0, u1 = ir / n_rad, (ir + 1) / n_rad
            for lp, uv in zip(f.loops, [(u0, 0.0), (u1, 0.0), (u1, 0.03), (u0, 0.03)]):
                lp[uv_tile_layer].uv = uv

        # Inward top hem at iz=-1 (tucks cleanly downward inside sleeve without clipping upper-arm skin)
        top_in_verts = []
        for ir in range(n_rad):
            _, hit, rdir, _, _, _ = rings[-1][ir]
            top_in_verts.append(bm.verts.new(hit + rdir * 0.0045 + ax_up * 0.008))
        for ir in range(n_rad):
            irn = (ir + 1) % n_rad
            f = bm.faces.new((rings[-1][ir][0], rings[-1][irn][0], top_in_verts[irn], top_in_verts[ir]))
            u0, u1 = ir / n_rad, (ir + 1) / n_rad
            for lp, uv in zip(f.loops, [(u0, 1.15), (u1, 1.15), (u1, 1.17), (u0, 1.17)]):
                lp[uv_tile_layer].uv = uv

    bm_env.free()
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(sleeve.data)
    bm.free()
    for p in sleeve.data.polygons:
        p.use_smooth = True
    sleeve.data.update()

    transfer_weights_from_skin(sleeve, skin_low, arm_obj)
    return sleeve


def check_posed_clearances(arm_obj, skin_low, glove, sleeve):
    """Verify in fist + rifle-grip poses that sleeve does not pierce skin."""
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    sh_r = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_r'].head
    el_r = Vector((-0.26, -0.18, 1.15))
    wr_r = Vector((-0.10, -0.40, 1.25))
    set_bone_world_dir(arm_obj, 'upperarm_r', el_r - sh_r, Vector((-1.0, 0.0, 0.3)))
    set_bone_world_dir(arm_obj, 'lowerarm_r', wr_r - el_r, Vector((-0.9, -0.2, 0.4)))
    set_bone_world_dir(arm_obj, 'hand_r', Vector((0.2, -0.95, 0.25)), Vector((-0.85, -0.15, 0.50)))
    for d in ('index', 'middle', 'ring', 'pinky'):
        for i, deg in ((1, 75), (2, 90), (3, 60)):
            arm_obj.pose.bones[f'{d}_0{i}_r'].rotation_euler = (math.radians(deg), 0.0, 0.0)

    sh_l = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_l'].head
    el_l = Vector((0.22, -0.22, 1.13))
    wr_l = Vector((0.06, -0.52, 1.26))
    set_bone_world_dir(arm_obj, 'upperarm_l', el_l - sh_l, Vector((1.0, 0.0, 0.3)))
    set_bone_world_dir(arm_obj, 'lowerarm_l', wr_l - el_l, Vector((0.7, 0.0, -0.7)))
    set_bone_world_dir(arm_obj, 'hand_l', Vector((-0.3, -0.85, 0.4)), Vector((0.6, -0.1, -0.8)))

    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    deps = bpy.context.evaluated_depsgraph_get()
    # Evaluate skin_low and check that sleeve vertices stay outside skin_low
    ev_skin = skin_low.evaluated_get(deps)
    bm_skin = bmesh.new()
    bm_skin.from_mesh(ev_skin.to_mesh())
    bm_skin.normal_update()
    bvh_skin = BVHTree.FromBMesh(bm_skin)
    ev_skin.to_mesh_clear()

    ev_slv = sleeve.evaluated_get(deps)
    m_slv = ev_slv.to_mesh()
    pierced = 0
    total_outer = 0
    for v in m_slv.vertices:
        # Ignore top/bottom tucked hem rim vertices (they intentionally sit near skin)
        loc, nrm, _, dist = bvh_skin.find_nearest(v.co)
        if loc is not None and dist < 0.025:
            total_outer += 1
            if (v.co - loc).dot(nrm) < -0.0012:  # > 1.2mm inside skin
                pierced += 1
    ev_slv.to_mesh_clear()
    bm_skin.free()
    print(f'Posed sleeve-vs-skin check: {pierced}/{total_outer} vertices >1.2mm inside skin')

    # Reset pose
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()


def set_bone_world_dir(arm_obj, bone_name, y_dir, z_hint):
    """Orient a pose bone in world space so local +Y aligns with y_dir and +Z near z_hint."""
    """Orient a pose bone in world space so local +Y aligns with y_dir and +Z near z_hint."""
    pb = arm_obj.pose.bones[bone_name]
    y_ax = y_dir.normalized()
    z_ax = (z_hint - y_ax * z_hint.dot(y_ax)).normalized()
    x_ax = y_ax.cross(z_ax).normalized()
    rot3 = Matrix((x_ax, y_ax, z_ax)).transposed()
    head_w = arm_obj.matrix_world @ pb.head
    pb.matrix = Matrix.Translation(head_w) @ rot3.to_4x4()
    bpy.context.view_layer.update()


def test_pose_and_render(arm_obj, objs, out_path):
    """Diagnostic test: pose right hand in fist, left hand in rifle cup grip, render check."""
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')

    for pb in arm_obj.pose.bones:
        pb.rotation_mode = 'XYZ'
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    # Right arm: elbow down/out, forearm forward, hand in tight fist with slight pronation
    sh_r = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_r'].head
    el_r = Vector((-0.26, -0.18, 1.15))
    wr_r = Vector((-0.10, -0.40, 1.25))
    set_bone_world_dir(arm_obj, 'upperarm_r', el_r - sh_r, Vector((-1.0, 0.0, 0.3)))
    set_bone_world_dir(arm_obj, 'lowerarm_r', wr_r - el_r, Vector((-0.9, -0.2, 0.4)))
    set_bone_world_dir(arm_obj, 'hand_r', Vector((0.2, -0.95, 0.25)), Vector((-0.85, -0.15, 0.50)))
    for d in ('index', 'middle', 'ring', 'pinky'):
        for i, deg in ((1, 75), (2, 90), (3, 60)):
            arm_obj.pose.bones[f'{d}_0{i}_r'].rotation_euler = (math.radians(deg), 0.0, 0.0)
    arm_obj.pose.bones['thumb_01_r'].rotation_euler = (math.radians(25), math.radians(-20), math.radians(-20))
    arm_obj.pose.bones['thumb_02_r'].rotation_euler = (math.radians(40), 0.0, 0.0)
    arm_obj.pose.bones['thumb_03_r'].rotation_euler = (math.radians(45), 0.0, 0.0)

    # Left arm: forward cupping a rifle handguard (palm facing up/right)
    sh_l = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_l'].head
    el_l = Vector((0.22, -0.22, 1.13))
    wr_l = Vector((0.06, -0.52, 1.26))
    set_bone_world_dir(arm_obj, 'upperarm_l', el_l - sh_l, Vector((1.0, 0.0, 0.3)))
    set_bone_world_dir(arm_obj, 'lowerarm_l', wr_l - el_l, Vector((0.7, 0.0, -0.7)))
    set_bone_world_dir(arm_obj, 'hand_l', Vector((-0.3, -0.85, 0.4)), Vector((0.6, -0.1, -0.8)))
    for d in ('index', 'middle', 'ring', 'pinky'):
        for i, deg in ((1, 35), (2, 55), (3, 35)):
            arm_obj.pose.bones[f'{d}_0{i}_l'].rotation_euler = (math.radians(deg), 0.0, 0.0)
    arm_obj.pose.bones['thumb_01_l'].rotation_euler = (math.radians(15), 0.0, math.radians(-15))
    arm_obj.pose.bones['thumb_02_l'].rotation_euler = (math.radians(25), 0.0, 0.0)

    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    # Compute center of posed hands for camera target
    hand_r_pos = arm_obj.matrix_world @ arm_obj.pose.bones['hand_r'].head
    hand_l_pos = arm_obj.matrix_world @ arm_obj.pose.bones['hand_l'].head
    mid = (hand_r_pos + hand_l_pos) * 0.5
    print('Test pose hand_r:', hand_r_pos, 'hand_l:', hand_l_pos)

    for o in bpy.data.objects:
        o.hide_render = (o not in objs)
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 24
    scene.render.resolution_x = 960
    scene.render.resolution_y = 540

    ldata = bpy.data.lights.new('TestSun', 'SUN')
    ldata.energy = 3.0
    lobj = bpy.data.objects.new('TestSun', ldata)
    lobj.rotation_euler = (0.7, 0.2, 0.4)
    scene.collection.objects.link(lobj)

    cdata = bpy.data.cameras.new('TestCam')
    cobj = bpy.data.objects.new('TestCam', cdata)
    scene.collection.objects.link(cobj)
    cobj.location = Vector((0.0, 0.05, 1.50))  # eye-ish perspective looking forward-down at hands
    cobj.rotation_euler = (mid - cobj.location).to_track_quat('-Z', 'Y').to_euler()
    scene.camera = cobj
    scene.render.filepath = out_path
    bpy.ops.render.render(write_still=True)

    # Reset pose
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    for pb in arm_obj.pose.bones:
        pb.rotation_euler = (0.0, 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.data.objects.remove(lobj, do_unlink=True)
    bpy.data.objects.remove(cobj, do_unlink=True)


def setup_clean_uvs(skin_low, glove, strap, armour, sleeve):
    """Create clean non-overlapping UVMap per material (mat_skin, mat_glove, mat_armour, mat_sleeve)."""
    # 1. ArmSkin: keep artist UDIM seams, boost hand texel density 2.2x, pack into [0, 1]^2
    bpy.ops.object.select_all(action='DESELECT')
    skin_low.select_set(True)
    bpy.context.view_layer.objects.active = skin_low
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.seams_from_islands(mark_seams=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # Unwrap any cap ngons/tris that lack proper UVs and boost hand island scale
    bm = bmesh.new()
    bm.from_mesh(skin_low.data)
    uv_lay = bm.loops.layers.uv.active
    for f in bm.faces:
        c = f.calc_center_median()
        for l in f.loops:
            uv = l[uv_lay].uv
            # Tile (3, *) is the hand in HBM UDIM; scale it 3.0x before packing for crisp nails & pores
            if int(math.floor(uv.x)) == 3:
                l[uv_lay].uv = Vector((uv.x * 3.0, uv.y * 3.0))
            # Upper arm cap faces near cut plane: assign clean tiny planar UV
            if c.z > 1.21 and len(f.verts) == 3:
                for e in f.edges:
                    e.seam = True
    bm.to_mesh(skin_low.data)
    bm.free()

    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(margin=0.008, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # 2. ArmGlove + ArmStrap (share mat_glove -> pack together with zero overlap)
    for obj in (glove, strap):
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        if obj == glove:
            # HBM seams & hem seams are already marked! Just mark any unseamed boundary edges and unwrap cleanly
            bpy.ops.mesh.region_to_loop()
            bpy.ops.mesh.mark_seam(clear=False)
            bpy.ops.mesh.select_all(action='SELECT')
            bpy.ops.uv.unwrap(method='ANGLE_BASED', margin=0.01)
        else:
            # Strap: cylindrical unwrap by marking hidden palmar seam (x~0 / inner)
            bpy.ops.object.mode_set(mode='OBJECT')
            bm = bmesh.new()
            bm.from_mesh(obj.data)
            if not bm.loops.layers.uv:
                bm.loops.layers.uv.new('UVMap')
            # Mark seams on top/bottom edges and one inner longitudinal edge
            for e in bm.edges:
                if e.is_boundary:
                    e.seam = True
                else:
                    v0, v1 = e.verts[0].co, e.verts[1].co
                    c = (v0 + v1) * 0.5
                    # Inner side faces toward body center X=0
                    if abs(c.x) < 0.365 and abs(v0.z - v1.z) > 0.002:
                        e.seam = True
            bm.to_mesh(obj.data)
            bm.free()
            bpy.ops.object.mode_set(mode='EDIT')
            bpy.ops.mesh.select_all(action='SELECT')
            bpy.ops.uv.unwrap(method='CONFORMAL', margin=0.01)
        bpy.ops.object.mode_set(mode='OBJECT')

    bpy.ops.object.select_all(action='DESELECT')
    glove.select_set(True)
    strap.select_set(True)
    bpy.context.view_layer.objects.active = glove
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(margin=0.012, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # 3. ArmArmour (mat_armour): seam along perimeter skirt edge, unwrap conformal
    bpy.ops.object.select_all(action='DESELECT')
    armour.select_set(True)
    bpy.context.view_layer.objects.active = armour
    bm = bmesh.new()
    bm.from_mesh(armour.data)
    if not bm.loops.layers.uv:
        bm.loops.layers.uv.new('UVMap')
    for e in bm.edges:
        if e.is_boundary or e.calc_face_angle(0.0) > 0.85:
            e.seam = True
    bm.to_mesh(armour.data)
    bm.free()
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.unwrap(method='ANGLE_BASED', margin=0.015)
    bpy.ops.uv.pack_islands(margin=0.015, rotate=True)
    bpy.ops.object.mode_set(mode='OBJECT')

    # 4. ArmSleeve (mat_sleeve): build clean non-overlapping UVMap from UV_tile (L in left half, R in right half)
    bm = bmesh.new()
    bm.from_mesh(sleeve.data)
    uv_tile = bm.loops.layers.uv['UV_tile']
    uv_main = bm.loops.layers.uv.new('UVMap')
    for f in bm.faces:
        s = 0 if f.calc_center_median().x >= 0 else 1
        for l in f.loops:
            tu, tv = l[uv_tile].uv
            # UV_tile u in [0, 1], v in [0, 1.17] -> map cleanly into two non-overlapping halves
            u_m = 0.02 + s * 0.50 + tu * 0.45
            v_m = 0.03 + (tv / 1.20) * 0.94
            l[uv_main].uv = (u_m, v_m)
    bm.to_mesh(sleeve.data)
    bm.free()
    sleeve.data.uv_layers.active = sleeve.data.uv_layers['UVMap']
    sleeve.data.uv_layers['UVMap'].active_render = True


def new_bake_image(name, size, is_srgb=False, float_buf=True):
    img = bpy.data.images.new(name, width=size, height=size, alpha=False, float_buffer=float_buf)
    img.colorspace_settings.name = 'sRGB' if is_srgb else 'Non-Color'
    return img


def save_image_webp(img, path, quality=85):
    """Save a Blender image to WebP using Standard color transform (no AgX double-tonemapping)."""
    s = bpy.context.scene
    s.display_settings.display_device = 'sRGB'
    s.view_settings.view_transform = 'Standard'
    s.view_settings.look = 'None'
    s.view_settings.exposure = 0.0
    s.view_settings.gamma = 1.0
    s.render.image_settings.file_format = 'WEBP'
    s.render.image_settings.color_mode = 'RGB'
    s.render.image_settings.quality = quality
    img.save_render(path, scene=s)


def img_to_numpy(img):
    w, h = img.size
    arr = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(arr)
    return arr.reshape((h, w, 4))


def numpy_to_img(name, arr, is_srgb=False):
    h, w, c = arr.shape
    img = new_bake_image(name, w, is_srgb=is_srgb, float_buf=True)
    if c == 3:
        rgba = np.ones((h, w, 4), dtype=np.float32)
        rgba[:, :, :3] = arr
    else:
        rgba = arr.astype(np.float32)
    img.pixels.foreach_set(np.clip(rgba, 0.0, 1.0).ravel())
    return img


def blend_normals_rnm(n1_01, n2_01, strength=1.0):
    """Reoriented Normal Mapping (OpenGL +Y tangent space) in numpy [0,1] -> [0,1]."""
    n1 = n1_01 * 2.0 - 1.0
    n2 = n2_01 * 2.0 - 1.0
    n2_xy = n2[:, :, :2] * strength
    n2_z = np.sqrt(np.clip(1.0 - np.sum(n2_xy * n2_xy, axis=2, keepdims=True), 1e-4, 1.0))
    t = n1.copy()
    t[:, :, 2] += 1.0
    u = np.concatenate([-n2_xy, n2_z], axis=2)
    dot_tu = np.sum(t * u, axis=2, keepdims=True)
    tz = np.maximum(t[:, :, 2:3], 1e-4)
    r = t * (dot_tu / tz) - u
    r_len = np.sqrt(np.maximum(np.sum(r * r, axis=2, keepdims=True), 1e-8))
    r /= r_len
    return np.clip(r * 0.5 + 0.5, 0.0, 1.0)


def run_bake(target_obj, bake_type, img, samples=4, margin=12, selected_to_active=False,
             source_obj=None, cage_extrusion=0.018, max_ray_distance=0.03, pass_filter=None):
    scene = bpy.context.scene
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = samples
    scene.cycles.use_denoising = False
    scene.render.bake.margin = margin
    scene.render.bake.margin_type = 'EXTEND'
    scene.render.bake.use_selected_to_active = selected_to_active
    scene.render.bake.cage_extrusion = cage_extrusion
    scene.render.bake.max_ray_distance = max_ray_distance
    if bake_type == 'NORMAL':
        scene.render.bake.normal_space = 'TANGENT'
        scene.render.bake.normal_r = 'POS_X'
        scene.render.bake.normal_g = 'POS_Y'
        scene.render.bake.normal_b = 'POS_Z'

    # Ensure active Image Texture node points to `img` in target_obj's active material
    mat = target_obj.data.materials[0]
    nt = mat.node_tree
    tex_node = nt.nodes.get('_BakeTarget')
    if tex_node is None:
        tex_node = nt.nodes.new('ShaderNodeTexImage')
        tex_node.name = '_BakeTarget'
    tex_node.image = img
    for n in nt.nodes:
        n.select = False
    tex_node.select = True
    nt.nodes.active = tex_node

    bpy.ops.object.select_all(action='DESELECT')
    if selected_to_active and source_obj is not None:
        source_obj.hide_render = False
        source_obj.hide_viewport = False
        source_obj.select_set(True)
    target_obj.hide_render = False
    target_obj.hide_viewport = False
    target_obj.select_set(True)
    bpy.context.view_layer.objects.active = target_obj

    kw = {'type': bake_type}
    if pass_filter is not None:
        kw['pass_filter'] = pass_filter
    bpy.ops.object.bake(**kw)


def bake_skin_textures(skin_low, skin_high, landmarks):
    """Bake Multires-3 normal/AO/cavity onto ArmSkin and synthesize procedural skin + pore maps."""
    sz = 2048
    print('Baking ArmSkin (2048px)...')

    # Temporary bake material on skin_low
    m_low = bpy.data.materials.new('_BakeSkinLow')
    m_low.use_nodes = True
    skin_low.data.materials.clear()
    skin_low.data.materials.append(m_low)

    # Temporary Pointiness material on skin_high
    m_high = bpy.data.materials.new('_BakeSkinHigh')
    m_high.use_nodes = True
    nt_h = m_high.node_tree
    nt_h.nodes.clear()
    out_h = nt_h.nodes.new('ShaderNodeOutputMaterial')
    emit_h = nt_h.nodes.new('ShaderNodeEmission')
    geom_h = nt_h.nodes.new('ShaderNodeNewGeometry')
    ramp_h = nt_h.nodes.new('ShaderNodeValToRGB')
    ramp_h.color_ramp.elements[0].position = 0.44
    ramp_h.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
    ramp_h.color_ramp.elements[1].position = 0.56
    ramp_h.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
    nt_h.links.new(geom_h.outputs['Pointiness'], ramp_h.inputs['Fac'])
    nt_h.links.new(ramp_h.outputs['Color'], emit_h.inputs['Color'])
    nt_h.links.new(emit_h.outputs['Emission'], out_h.inputs['Surface'])
    skin_high.data.materials.clear()
    skin_high.data.materials.append(m_high)

    # Hide other objects during skin bakes
    for o in bpy.data.objects:
        if o not in (skin_low, skin_high):
            o.hide_render = True

    # 1. Macro Normal from Multires-3 high sculpt
    img_n_macro = new_bake_image('skin_n_macro', sz, is_srgb=False)
    run_bake(skin_low, 'NORMAL', img_n_macro, samples=2, margin=16,
             selected_to_active=True, source_obj=skin_high)
    n_macro = img_to_numpy(img_n_macro)[:, :, :3]

    # 2. AO from Multires-3 high sculpt
    img_ao = new_bake_image('skin_ao', sz, is_srgb=False)
    run_bake(skin_low, 'AO', img_ao, samples=24, margin=16,
             selected_to_active=True, source_obj=skin_high)
    ao = img_to_numpy(img_ao)[:, :, 0]

    # 3. Curvature / Cavity (Pointiness) from Multires-3
    img_pt = new_bake_image('skin_pt', sz, is_srgb=False)
    run_bake(skin_low, 'EMIT', img_pt, samples=2, margin=16,
             selected_to_active=True, source_obj=skin_high)
    pointiness = img_to_numpy(img_pt)[:, :, 0]

    # 4. Bake 3D world position + world normal + procedural pore normal directly on skin_low
    nt_l = m_low.node_tree
    bsdf_l = nt_l.nodes['Principled BSDF']
    geom_l = nt_l.nodes.new('ShaderNodeNewGeometry')
    emit_l = nt_l.nodes.new('ShaderNodeEmission')
    out_l = nt_l.nodes['Material Output']

    # Encode position from [-0.6, 0.6]x[-0.4, 0.4]x[0.6, 1.5] -> [0, 1]
    vec_add = nt_l.nodes.new('ShaderNodeVectorMath')
    vec_add.operation = 'ADD'
    vec_add.inputs[1].default_value = (0.6, 0.4, -0.6)
    vec_mul = nt_l.nodes.new('ShaderNodeVectorMath')
    vec_mul.operation = 'MULTIPLY'
    vec_mul.inputs[1].default_value = (1.0 / 1.2, 1.0 / 0.8, 1.0 / 0.9)
    nt_l.links.new(geom_l.outputs['Position'], vec_add.inputs[0])
    nt_l.links.new(vec_add.outputs['Vector'], vec_mul.inputs[0])
    nt_l.links.new(vec_mul.outputs['Vector'], emit_l.inputs['Color'])
    nt_l.links.new(emit_l.outputs['Emission'], out_l.inputs['Surface'])
    img_pos = new_bake_image('skin_pos', sz, is_srgb=False)
    run_bake(skin_low, 'EMIT', img_pos, samples=1, margin=16)
    pos_enc = img_to_numpy(img_pos)[:, :, :3]
    pos_3d = pos_enc * np.array([1.2, 0.8, 0.9], dtype=np.float32) + np.array([-0.6, -0.4, 0.6], dtype=np.float32)

    # World normal [-1,1] -> [0,1]
    vec_n_mul = nt_l.nodes.new('ShaderNodeVectorMath')
    vec_n_mul.operation = 'MULTIPLY_ADD'
    vec_n_mul.inputs[1].default_value = (0.5, 0.5, 0.5)
    vec_n_mul.inputs[2].default_value = (0.5, 0.5, 0.5)
    nt_l.links.new(geom_l.outputs['Normal'], vec_n_mul.inputs[0])
    nt_l.links.new(vec_n_mul.outputs['Vector'], emit_l.inputs['Color'])
    img_wn = new_bake_image('skin_wn', sz, is_srgb=False)
    run_bake(skin_low, 'EMIT', img_wn, samples=1, margin=16)
    wn_3d = img_to_numpy(img_wn)[:, :, :3] * 2.0 - 1.0

    # 5. Procedural 3D pore micro-normal + tonal noise (baked on skin_low)
    nt_l.links.new(bsdf_l.outputs['BSDF'], out_l.inputs['Surface'])
    tex_coord = nt_l.nodes.new('ShaderNodeTexCoord')
    noise1 = nt_l.nodes.new('ShaderNodeTexNoise')
    noise1.inputs['Scale'].default_value = 420.0
    noise1.inputs['Detail'].default_value = 4.0
    noise1.inputs['Roughness'].default_value = 0.65
    noise2 = nt_l.nodes.new('ShaderNodeTexNoise')
    noise2.inputs['Scale'].default_value = 1100.0
    noise2.inputs['Detail'].default_value = 3.0
    mix_n = nt_l.nodes.new('ShaderNodeMix')
    mix_n.data_type = 'FLOAT'
    mix_n.inputs['Factor'].default_value = 0.45
    bump = nt_l.nodes.new('ShaderNodeBump')
    bump.inputs['Strength'].default_value = 0.28
    bump.inputs['Distance'].default_value = 0.00035
    nt_l.links.new(tex_coord.outputs['Object'], noise1.inputs['Vector'])
    nt_l.links.new(tex_coord.outputs['Object'], noise2.inputs['Vector'])
    nt_l.links.new(noise1.outputs['Fac'], mix_n.inputs['A'])
    nt_l.links.new(noise2.outputs['Fac'], mix_n.inputs['B'])
    nt_l.links.new(mix_n.outputs['Result'], bump.inputs['Height'])
    nt_l.links.new(bump.outputs['Normal'], bsdf_l.inputs['Normal'])

    img_n_pore = new_bake_image('skin_n_pore', sz, is_srgb=False)
    run_bake(skin_low, 'NORMAL', img_n_pore, samples=2, margin=16)
    n_pore = img_to_numpy(img_n_pore)[:, :, :3]

    # Also bake multi-scale 3D skin mottling noise into a scalar map for albedo variation
    noise_mac = nt_l.nodes.new('ShaderNodeTexNoise')
    noise_mac.inputs['Scale'].default_value = 32.0
    noise_mac.inputs['Detail'].default_value = 6.0
    noise_mac.inputs['Roughness'].default_value = 0.6
    nt_l.links.new(tex_coord.outputs['Object'], noise_mac.inputs['Vector'])
    nt_l.links.new(noise_mac.outputs['Fac'], emit_l.inputs['Color'])
    nt_l.links.new(emit_l.outputs['Emission'], out_l.inputs['Surface'])
    img_mottle = new_bake_image('skin_mottle', sz, is_srgb=False)
    run_bake(skin_low, 'EMIT', img_mottle, samples=1, margin=16)
    mottle = img_to_numpy(img_mottle)[:, :, 0]

    # --- Synthesize photoreal procedural skin Albedo, Normal, ORM in vectorized numpy ---
    # 1. Multi-scale cavity from baked tangent normal divergence + pointiness
    nx = n_macro[:, :, 0] * 2.0 - 1.0
    ny = n_macro[:, :, 1] * 2.0 - 1.0
    div_1 = (np.roll(nx, -2, axis=1) - np.roll(nx, 2, axis=1)) + (np.roll(ny, -2, axis=0) - np.roll(ny, 2, axis=0))
    div_2 = (np.roll(nx, -5, axis=1) - np.roll(nx, 5, axis=1)) + (np.roll(ny, -5, axis=0) - np.roll(ny, 5, axis=0))
    cavity = np.clip(0.5 + (div_1 * 0.65 + div_2 * 0.45) * 0.35 + (pointiness - 0.5) * 0.9, 0.0, 1.0)
    creases = np.clip((0.52 - cavity) * 2.5, 0.0, 1.0)  # dark inside knuckle wrinkles / nail groove

    # 2. Anatomical masks from pos_3d & wn_3d
    px, py, pz = pos_3d[:, :, 0], pos_3d[:, :, 1], pos_3d[:, :, 2]
    knuckle_mask = np.zeros((sz, sz), dtype=np.float32)
    tip_mask = np.zeros((sz, sz), dtype=np.float32)
    nail_mask = np.zeros((sz, sz), dtype=np.float32)
    nail_free_edge = np.zeros((sz, sz), dtype=np.float32)
    nail_lunula = np.zeros((sz, sz), dtype=np.float32)

    for s in ('l', 'r'):
        sx = 1.0 if s == 'l' else -1.0
        lm = landmarks[s]
        dorsal_w = np.array([0.94 * sx, 0.16, 0.28], dtype=np.float32)
        dorsal_w /= np.linalg.norm(dorsal_w)
        dorsal_align = np.clip(wn_3d[:, :, 0] * dorsal_w[0] + wn_3d[:, :, 1] * dorsal_w[1] + wn_3d[:, :, 2] * dorsal_w[2], 0.0, 1.0)

        for d in DIGITS:
            pts = lm[d]
            # Knuckle / joint redness around 01 (MCP), 02 (PIP), 03 (DIP)
            for j_idx, rad, amp in ((0, 0.016, 0.75), (1, 0.012, 0.65), (2, 0.010, 0.50)):
                jp = pts[j_idx]
                dist2 = (px - jp.x) ** 2 + (py - jp.y) ** 2 + (pz - jp.z) ** 2
                knuckle_mask = np.maximum(knuckle_mask, amp * np.exp(-dist2 / (rad * rad)) * (0.35 + 0.65 * dorsal_align))

            # Fingertip vascular flush (around distal segment 03 -> tip)
            p_dip, p_tip = pts[2], pts[3]
            seg = p_tip - p_dip
            seg_len = max(1e-4, seg.length)
            seg_u = seg / seg_len
            # Projection along distal phalanx
            proj = (px - p_dip.x) * seg_u.x + (py - p_dip.y) * seg_u.y + (pz - p_dip.z) * seg_u.z
            perp2 = (px - p_dip.x) ** 2 + (py - p_dip.y) ** 2 + (pz - p_dip.z) ** 2 - proj * proj
            in_tip = np.exp(-np.maximum(0.0, (proj - seg_len * 0.55) / (seg_len * 0.65)) ** 2) * np.exp(-perp2 / (0.011 ** 2))
            tip_mask = np.maximum(tip_mask, in_tip * (proj > -0.004))

            # Fingernail plate mask (dorsal side of distal phalanx)
            n_dors = np.array([0.65 * sx, -0.76, 0.15], dtype=np.float32) if d == 'thumb' else dorsal_w
            n_dors /= np.linalg.norm(n_dors)
            n_align = wn_3d[:, :, 0] * n_dors[0] + wn_3d[:, :, 1] * n_dors[1] + wn_3d[:, :, 2] * n_dors[2]
            # Lateral distance perpendicular to both seg_u and n_dors
            lat_ax = np.cross(np.array([seg_u.x, seg_u.y, seg_u.z]), n_dors)
            lat_ax /= max(1e-5, np.linalg.norm(lat_ax))
            lat_d = np.abs((px - p_dip.x) * lat_ax[0] + (py - p_dip.y) * lat_ax[1] + (pz - p_dip.z) * lat_ax[2])

            w_max = 0.0056 if d == 'thumb' else (0.0040 if d == 'pinky' else 0.0047)
            t_along = proj / seg_len  # 0 at DIP, 1 at fingertip
            # Nail plate covers t_along ~ [0.28, 0.90]
            along_m = np.clip((t_along - 0.25) / 0.08, 0.0, 1.0) * (1.0 - np.clip((t_along - 0.88) / 0.06, 0.0, 1.0))
            lat_m = 1.0 - np.clip((lat_d - w_max * 0.72) / (w_max * 0.30), 0.0, 1.0)
            dors_m = np.clip((n_align - 0.45) / 0.22, 0.0, 1.0)
            # Exclude nail groove dark crease using pointiness/cavity
            groove_cut = np.clip((cavity - 0.36) / 0.12, 0.0, 1.0)
            plate = along_m * lat_m * dors_m * groove_cut
            nail_mask = np.maximum(nail_mask, plate)

            # Lighter free edge at distal tip of nail (t_along ~ [0.76, 0.91])
            fe = plate * np.clip((t_along - 0.74) / 0.07, 0.0, 1.0)
            nail_free_edge = np.maximum(nail_free_edge, fe)

            # Subtle paler lunula crescent at proximal base of nail (t_along ~ [0.27, 0.42])
            lun = plate * np.exp(-((t_along - 0.33) / 0.07) ** 2)
            nail_lunula = np.maximum(nail_lunula, lun)

    # 3. Compose linear skin albedo
    # Base healthy Caucasian/olive-warm soldier skin (linear RGB)
    base_skin = np.array([0.46, 0.285, 0.205], dtype=np.float32)
    cool_var = np.array([0.39, 0.265, 0.200], dtype=np.float32)
    warm_red = np.array([0.44, 0.195, 0.145], dtype=np.float32)  # vascular redness for knuckles/tips
    crease_col = np.array([0.24, 0.135, 0.100], dtype=np.float32)

    m_f = np.clip((mottle - 0.35) / 0.35, 0.0, 1.0)[:, :, None]
    albedo = base_skin * (1.0 - 0.28 * m_f) + cool_var * (0.28 * m_f)
    # Subtle micro-pore brightness modulation
    pore_var = (np.mean(n_pore[:, :, :2], axis=2) - 0.5)[:, :, None]
    albedo *= (1.0 + pore_var * 0.10)
    # Vascular redness on knuckles and fingertips
    red_fac = np.clip(knuckle_mask * 0.42 + tip_mask * 0.38, 0.0, 0.65)[:, :, None]
    albedo = albedo * (1.0 - red_fac) + warm_red * red_fac
    # Darken creases & nail grooves slightly
    cr_fac = (creases * 0.48)[:, :, None]
    albedo = albedo * (1.0 - cr_fac) + crease_col * cr_fac

    # Fingernail coloring: pinkish-ivory nail bed + pale lunula + lighter ivory free edge
    nail_bed_col = np.array([0.56, 0.37, 0.33], dtype=np.float32)
    lunula_col = np.array([0.66, 0.54, 0.49], dtype=np.float32)
    free_edge_col = np.array([0.76, 0.70, 0.60], dtype=np.float32)
    nm = nail_mask[:, :, None]
    albedo = albedo * (1.0 - nm) + nail_bed_col * nm
    lm_f = (nail_lunula * 0.55)[:, :, None]
    albedo = albedo * (1.0 - lm_f) + lunula_col * lm_f
    fe_f = (nail_free_edge * 0.85)[:, :, None]
    albedo = albedo * (1.0 - fe_f) + free_edge_col * fe_f

    # Multiply subtle ambient occlusion into albedo crevices (0.25 weight so PBR AO handles the rest)
    albedo *= (0.78 + 0.22 * ao[:, :, None])

    # 4. Combine macro sculpt normal + fine pore micro-normal (attenuate pores on smooth nails)
    pore_str = (1.0 - 0.82 * nail_mask)[:, :, None]
    n_comb = blend_normals_rnm(n_macro, n_pore, strength=0.85)
    n_final = n_macro * (1.0 - pore_str) + n_comb * pore_str
    # Re-normalize
    nv = n_final * 2.0 - 1.0
    nv /= np.sqrt(np.maximum(np.sum(nv * nv, axis=2, keepdims=True), 1e-8))
    n_final = nv * 0.5 + 0.5

    # 5. ORM: R=AO, G=Roughness, B=Metallic (0)
    rough = 0.56 + 0.08 * (mottle - 0.5) + 0.10 * creases - 0.08 * tip_mask
    rough = rough * (1.0 - nail_mask) + 0.27 * nail_mask
    rough = np.clip(rough, 0.22, 0.82)
    orm = np.stack([np.clip(ao, 0.0, 1.0), rough, np.zeros_like(ao)], axis=2)

    os.makedirs(OUT_TEX_DIR, exist_ok=True)
    save_image_webp(numpy_to_img('out_skin_alb', albedo, is_srgb=True),
                    os.path.join(OUT_TEX_DIR, 'arms_skin_albedo.webp'), quality=85)
    save_image_webp(numpy_to_img('out_skin_nrm', n_final, is_srgb=False),
                    os.path.join(OUT_TEX_DIR, 'arms_skin_normal.webp'), quality=92)
    save_image_webp(numpy_to_img('out_skin_orm', orm, is_srgb=False),
                    os.path.join(OUT_TEX_DIR, 'arms_skin_orm.webp'), quality=85)

    for im in (img_n_macro, img_ao, img_pt, img_pos, img_wn, img_n_pore, img_mottle):
        bpy.data.images.remove(im)


def build_box_cc0_bake_mat(name, color_path, disp_path, rough_path, scale, tint_rgb,
                           rough_range=(0.4, 0.75), bump_dist=0.0008, use_uv_layer=None):
    """Create a Cycles bake shader driven by a CC0 texture set (via Box projection or UV)."""
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new('ShaderNodeOutputMaterial')
    bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])

    tc = nt.nodes.new('ShaderNodeTexCoord')
    mapping = nt.nodes.new('ShaderNodeMapping')
    mapping.inputs['Scale'].default_value = (scale, scale, scale)
    if use_uv_layer:
        uv_node = nt.nodes.new('ShaderNodeUVMap')
        uv_node.uv_map = use_uv_layer
        nt.links.new(uv_node.outputs['UV'], mapping.inputs['Vector'])
    else:
        nt.links.new(tc.outputs['Object'], mapping.inputs['Vector'])

    def load_tex(path, non_color=False):
        im = bpy.data.images.load(path, check_existing=True)
        im.colorspace_settings.name = 'Non-Color' if non_color else 'sRGB'
        node = nt.nodes.new('ShaderNodeTexImage')
        node.image = im
        if not use_uv_layer:
            node.projection = 'BOX'
            node.projection_blend = 0.25
        nt.links.new(mapping.outputs['Vector'], node.inputs['Vector'])
        return node

    col_tex = load_tex(color_path, non_color=False)
    # Tint CC0 diffuse with target tactical color + subtle pointiness edge-wear
    geom = nt.nodes.new('ShaderNodeNewGeometry')
    pt_ramp = nt.nodes.new('ShaderNodeValToRGB')
    pt_ramp.color_ramp.elements[0].position = 0.48
    pt_ramp.color_ramp.elements[0].color = (0.0, 0.0, 0.0, 1.0)
    pt_ramp.color_ramp.elements[1].position = 0.62
    pt_ramp.color_ramp.elements[1].color = (1.0, 1.0, 1.0, 1.0)
    nt.links.new(geom.outputs['Pointiness'], pt_ramp.inputs['Fac'])

    mix_tint = nt.nodes.new('ShaderNodeMix')
    mix_tint.data_type = 'RGBA'
    mix_tint.blend_type = 'MULTIPLY'
    mix_tint.inputs['Factor'].default_value = 1.0
    mix_tint.inputs['B'].default_value = (*tint_rgb, 1.0)
    nt.links.new(col_tex.outputs['Color'], mix_tint.inputs['A'])

    # Lighten raised edges subtly for edge wear
    mix_wear = nt.nodes.new('ShaderNodeMix')
    mix_wear.data_type = 'RGBA'
    mix_wear.blend_type = 'ADD'
    nt.links.new(pt_ramp.outputs['Color'], mix_wear.inputs['Factor'])
    nt.links.new(mix_tint.outputs['Result'], mix_wear.inputs['A'])
    mix_wear.inputs['B'].default_value = (0.025, 0.025, 0.028, 1.0)
    nt.links.new(mix_wear.outputs['Result'], bsdf.inputs['Base Color'])

    # Roughness remap
    r_tex = load_tex(rough_path, non_color=True)
    map_r = nt.nodes.new('ShaderNodeMapRange')
    map_r.inputs['From Min'].default_value = 0.0
    map_r.inputs['From Max'].default_value = 1.0
    map_r.inputs['To Min'].default_value = rough_range[0]
    map_r.inputs['To Max'].default_value = rough_range[1]
    nt.links.new(r_tex.outputs['Color'], map_r.inputs['Value'])
    nt.links.new(map_r.outputs['Result'], bsdf.inputs['Roughness'])

    # Normal: either NormalGL (when UV-mapped!) or Displacement->Bump (when Box-projected!)
    if use_uv_layer and 'nor_gl' in disp_path:
        n_tex = load_tex(disp_path, non_color=True)
        nmap = nt.nodes.new('ShaderNodeNormalMap')
        nmap.inputs['Strength'].default_value = 1.45
        nt.links.new(n_tex.outputs['Color'], nmap.inputs['Color'])
        nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
    else:
        d_tex = load_tex(disp_path, non_color=True)
        bump = nt.nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value = 0.36
        bump.inputs['Distance'].default_value = bump_dist
        nt.links.new(d_tex.outputs['Color'], bump.inputs['Height'])
        nt.links.new(bump.outputs['Normal'], bsdf.inputs['Normal'])

    return mat


def bake_cc0_material_set(target_objs, context_objs, mat_prefix, size, bake_mat_fn, margin=10):
    """Bake Albedo, Normal (OpenGL +Y), and ORM (AO, Roughness, Metallic=0) for a material group."""
    print(f'Baking {mat_prefix} ({size}px)...')

    img_alb = new_bake_image(f'{mat_prefix}_alb', size, is_srgb=True)
    img_nrm = new_bake_image(f'{mat_prefix}_nrm', size, is_srgb=False)
    img_rgh = new_bake_image(f'{mat_prefix}_rgh', size, is_srgb=False)
    img_ao = new_bake_image(f'{mat_prefix}_ao', size, is_srgb=False)

    scene = bpy.context.scene
    for idx, (obj, mat) in enumerate(zip(target_objs, [bake_mat_fn(o) for o in target_objs])):
        # When baking AO for an object, hide other target_objs in same group if tightly layered (e.g. strap over glove)
        for o in bpy.data.objects:
            o.hide_render = (o not in context_objs) or (o != obj and o in target_objs)
        obj.data.materials.clear()
        obj.data.materials.append(mat)
        scene.render.bake.use_clear = (idx == 0)
        run_bake(obj, 'DIFFUSE', img_alb, samples=2, margin=margin, pass_filter={'COLOR'})
        run_bake(obj, 'NORMAL', img_nrm, samples=2, margin=margin)
        run_bake(obj, 'ROUGHNESS', img_rgh, samples=2, margin=margin)
        run_bake(obj, 'AO', img_ao, samples=24, margin=margin)
    scene.render.bake.use_clear = True

    alb = img_to_numpy(img_alb)[:, :, :3]
    nrm = img_to_numpy(img_nrm)[:, :, :3]
    rgh = img_to_numpy(img_rgh)[:, :, 0]
    ao = img_to_numpy(img_ao)[:, :, 0]

    # Subtle contact AO darkening in albedo crevices
    alb *= (0.86 + 0.14 * ao[:, :, None])
    orm = np.stack([np.clip(ao, 0.0, 1.0), np.clip(rgh, 0.05, 1.0), np.zeros_like(ao)], axis=2)

    save_image_webp(numpy_to_img(f'out_{mat_prefix}_alb', alb, is_srgb=True),
                    os.path.join(OUT_TEX_DIR, f'arms_{mat_prefix}_albedo.webp'), quality=85)
    save_image_webp(numpy_to_img(f'out_{mat_prefix}_nrm', nrm, is_srgb=False),
                    os.path.join(OUT_TEX_DIR, f'arms_{mat_prefix}_normal.webp'), quality=92)
    save_image_webp(numpy_to_img(f'out_{mat_prefix}_orm', orm, is_srgb=False),
                    os.path.join(OUT_TEX_DIR, f'arms_{mat_prefix}_orm.webp'), quality=85)

    for im in (img_alb, img_nrm, img_rgh, img_ao):
        bpy.data.images.remove(im)


def bake_all_textures(skin_low, skin_high, glove, strap, armour, sleeve, landmarks):
    bake_skin_textures(skin_low, skin_high, landmarks)

    # Remove skin_high before gear AO bakes so it doesn't shadow gear
    bpy.data.objects.remove(skin_high, do_unlink=True)
    all_game = {skin_low, glove, strap, armour, sleeve}

    # Glove + Strap -> mat_glove (1024px) using ambientCG Leather027
    def glove_bake_mat(obj):
        if obj == glove:
            return build_box_cc0_bake_mat(
                '_BakeGlove',
                os.path.join(TEX_SRC, 'Leather027', 'Leather027_2K-JPG_Color.jpg'),
                os.path.join(TEX_SRC, 'Leather027', 'Leather027_2K-JPG_Displacement.jpg'),
                os.path.join(TEX_SRC, 'Leather027', 'Leather027_2K-JPG_Roughness.jpg'),
                scale=12.0,
                tint_rgb=(0.44, 0.45, 0.48),  # supple dark tactical charcoal leather
                rough_range=(0.50, 0.72),
                bump_dist=0.00032,
            )
        return build_box_cc0_bake_mat(
            '_BakeStrap',
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_diff_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_nor_gl_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_rough_2k.jpg'),
            scale=32.0,
            tint_rgb=(0.16, 0.17, 0.19),  # matte black nylon/velcro webbing
            rough_range=(0.78, 0.95),
            bump_dist=0.00035,
        )

    # Bake glove/strap AO without sleeve occlusion so tucked gauntlet doesn't turn pitch-black
    bake_cc0_material_set([glove, strap], {skin_low, glove, strap, armour}, 'glove', 1024, glove_bake_mat, margin=8)

    # Knuckle Armour -> mat_armour (1024px) using ambientCG Plastic012B (fine matte polymer)
    def armour_bake_mat(_obj):
        return build_box_cc0_bake_mat(
            '_BakeArmour',
            os.path.join(TEX_SRC, 'Plastic012B', 'Plastic012B_2K-JPG_Color.jpg'),
            os.path.join(TEX_SRC, 'Plastic012B', 'Plastic012B_2K-JPG_Displacement.jpg'),
            os.path.join(TEX_SRC, 'Plastic012B', 'Plastic012B_2K-JPG_Roughness.jpg'),
            scale=44.0,
            tint_rgb=(0.30, 0.31, 0.35),  # sleek dark matte TPR polymer
            rough_range=(0.42, 0.62),
            bump_dist=0.00014,
        )

    bake_cc0_material_set([armour], all_game, 'armour', 1024, armour_bake_mat, margin=10)

    # Sleeve -> mat_sleeve (2048px) using Poly Haven denim_fabric_05 (twill weave via UV_tile)
    def sleeve_bake_mat(_obj):
        return build_box_cc0_bake_mat(
            '_BakeSleeve',
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_diff_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_nor_gl_2k.jpg'),
            os.path.join(TEX_SRC, 'denim_fabric_05', 'denim_fabric_05_rough_2k.jpg'),
            scale=18.0,
            tint_rgb=(0.28, 0.37, 0.48),  # grounded muted grey-blue tactical combat shirt twill
            rough_range=(0.80, 0.96),
            bump_dist=0.0008,
            use_uv_layer='UV_tile',
        )

    # Exclude skin_low during sleeve AO bake so upper-arm cut cap doesn't darken top edge
    bake_cc0_material_set([sleeve], {glove, strap, sleeve}, 'sleeve', 2048, sleeve_bake_mat, margin=14)

    # Remove temporary UV_tile from sleeve so final GLB only has clean UVMap
    if 'UV_tile' in sleeve.data.uv_layers:
        sleeve.data.uv_layers.remove(sleeve.data.uv_layers['UV_tile'])


def build_pbr_material(mat_name, tex_prefix):
    """Build glTF-compliant Principled BSDF PBR material referencing external WebP textures."""
    mat = bpy.data.materials.new(mat_name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out = nt.nodes.new('ShaderNodeOutputMaterial')
    bsdf = nt.nodes.new('ShaderNodeBsdfPrincipled')
    nt.links.new(bsdf.outputs['BSDF'], out.inputs['Surface'])

    uv = nt.nodes.new('ShaderNodeUVMap')
    uv.uv_map = 'UVMap'

    def add_img(suffix, non_color=False):
        path = os.path.join(OUT_TEX_DIR, f'arms_{tex_prefix}_{suffix}.webp')
        im = bpy.data.images.load(path, check_existing=False)
        im.colorspace_settings.name = 'Non-Color' if non_color else 'sRGB'
        node = nt.nodes.new('ShaderNodeTexImage')
        node.image = im
        nt.links.new(uv.outputs['UV'], node.inputs['Vector'])
        return node

    t_alb = add_img('albedo', non_color=False)
    t_nrm = add_img('normal', non_color=True)
    t_orm = add_img('orm', non_color=True)

    # glTF ORM layout: R=AO, G=Roughness, B=Metallic
    sep = nt.nodes.new('ShaderNodeSeparateColor')
    nt.links.new(t_orm.outputs['Color'], sep.inputs['Color'])

    # Add glTF Occlusion node (glTF exporter looks for 'glTF Material Output' -> Occlusion)
    # Using Ambient Occlusion input or Mix(Multiply) on Base Color isn't needed if glTF reads R of ORM;
    # Blender's glTF exporter auto-packs ORM when R feeds a glTF Settings Occlusion input!
    # Also attach AO cleanly to ShaderNodeMix(MULTIPLY, factor=0.15) or glTF Settings node group:
    gltf_ng = bpy.data.node_groups.get('glTF Material Output')
    if gltf_ng is None:
        gltf_ng = bpy.data.node_groups.new('glTF Material Output', 'ShaderNodeTree')
        gltf_ng.interface.new_socket(name='Occlusion', in_out='INPUT', socket_type='NodeSocketFloat')
    gltf_node = nt.nodes.new('ShaderNodeGroup')
    gltf_node.node_tree = gltf_ng
    nt.links.new(sep.outputs['Red'], gltf_node.inputs['Occlusion'])

    nmap = nt.nodes.new('ShaderNodeNormalMap')
    nmap.inputs['Strength'].default_value = 1.0
    nt.links.new(t_nrm.outputs['Color'], nmap.inputs['Color'])

    nt.links.new(t_alb.outputs['Color'], bsdf.inputs['Base Color'])
    nt.links.new(sep.outputs['Green'], bsdf.inputs['Roughness'])
    nt.links.new(sep.outputs['Blue'], bsdf.inputs['Metallic'])
    nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
    return mat


def assign_final_materials(skin_low, glove, strap, armour, sleeve):
    m_skin = build_pbr_material('mat_skin', 'skin')
    m_glove = build_pbr_material('mat_glove', 'glove')
    m_armour = build_pbr_material('mat_armour', 'armour')
    m_sleeve = build_pbr_material('mat_sleeve', 'sleeve')

    skin_low.data.materials.clear(); skin_low.data.materials.append(m_skin)
    glove.data.materials.clear(); glove.data.materials.append(m_glove)
    strap.data.materials.clear(); strap.data.materials.append(m_glove)
    armour.data.materials.clear(); armour.data.materials.append(m_armour)
    sleeve.data.materials.clear(); sleeve.data.materials.append(m_sleeve)


def make_glb_external_textures(glb_path, tex_dir):
    """Rewrite a GLB exported by Blender so images reference external textures/arms_*.webp cleanly."""
    import json, struct
    with open(glb_path, 'rb') as f:
        magic, ver, length = struct.unpack('<III', f.read(12))
        assert magic == 0x46546C67 and ver == 2
        jlen, jtype = struct.unpack('<II', f.read(8))
        gltf = json.loads(f.read(jlen).decode('utf-8'))
        blen, btype = struct.unpack('<II', f.read(8))
        bin_data = f.read(blen)

    tex_files = sorted(
        (f for f in os.listdir(tex_dir) if f.startswith('arms_') and f.endswith('.webp')),
        key=lambda f: -len(f),
    )
    img_bvs = set()
    for idx, im in enumerate(gltf.get('images', [])):
        name = im.get('name', '')
        matched = None
        for fname in tex_files:
            stem = os.path.splitext(fname)[0]
            if stem == name or stem in name:
                matched = fname
                break
        if matched:
            if 'bufferView' in im:
                img_bvs.add(im['bufferView'])
            im.pop('bufferView', None)
            im['uri'] = f'textures/{matched}'
            im['mimeType'] = 'image/webp'
        else:
            print(f'Warning: GLB image[{idx}] name={name!r} left embedded')

    new_blob = bytearray()
    bv_remap = {}
    new_bvs = []
    for old_idx, bv in enumerate(gltf.get('bufferViews', [])):
        if old_idx in img_bvs:
            continue
        while len(new_blob) % 4:
            new_blob.append(0)
        off = bv.get('byteOffset', 0)
        ln = bv['byteLength']
        new_off = len(new_blob)
        new_blob.extend(bin_data[off:off + ln])
        nbv = dict(bv)
        nbv['byteOffset'] = new_off
        bv_remap[old_idx] = len(new_bvs)
        new_bvs.append(nbv)

    gltf['bufferViews'] = new_bvs
    for acc in gltf.get('accessors', []):
        if 'bufferView' in acc:
            acc['bufferView'] = bv_remap[acc['bufferView']]
    while len(new_blob) % 4:
        new_blob.append(0)
    gltf['buffers'][0]['byteLength'] = len(new_blob)

    js = json.dumps(gltf, separators=(',', ':')).encode('utf-8')
    while len(js) % 4:
        js += b' '
    total = 12 + 8 + len(js) + 8 + len(new_blob)
    with open(glb_path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, total))
        f.write(struct.pack('<II', len(js), 0x4E4F534A))
        f.write(js)
        f.write(struct.pack('<II', len(new_blob), 0x004E4942))
        f.write(new_blob)


def export_vaughn_glb(arm_obj, game_objs):
    """Export skinned meshes + Armature to public/models/vaughn-arms.glb with external WebP refs."""
    os.makedirs(os.path.dirname(OUT_GLB), exist_ok=True)
    bpy.ops.object.select_all(action='DESELECT')
    arm_obj.hide_viewport = False
    arm_obj.select_set(True)
    for o in game_objs:
        o.hide_viewport = False
        o.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj

    bpy.ops.export_scene.gltf(
        filepath=OUT_GLB,
        export_format='GLB',
        use_selection=True,
        export_apply=False,
        export_animations=False,
        export_skins=True,
        export_def_bones=False,
        export_normals=True,
        export_tangents=True,
        export_texcoords=True,
        export_materials='EXPORT',
        export_image_format='WEBP',
        export_image_quality=88,
        export_keep_originals=False,
    )
    make_glb_external_textures(OUT_GLB, OUT_TEX_DIR)
    print(f'Exported GLB: {OUT_GLB} ({os.path.getsize(OUT_GLB) / 1024:.1f} KB)')
    print(f'Exported GLB: {OUT_GLB} ({os.path.getsize(OUT_GLB) / 1024:.1f} KB)')


def make_clay_mat(name, rgba, rough=0.65):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = rgba
    bsdf.inputs['Roughness'].default_value = rough
    return m


def setup_studio_lighting(scene):
    """Configure soft 3-point studio lighting + neutral studio world + AgX view transform."""
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 64
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGB'
    scene.display_settings.display_device = 'sRGB'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.look = 'AgX - Medium High Contrast'
    scene.view_settings.exposure = 0.45

    world = bpy.data.worlds.new('StudioWorld')
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    bg.inputs['Color'].default_value = (0.09, 0.105, 0.125, 1.0)
    bg.inputs['Strength'].default_value = 0.85
    scene.world = world

    lights = []
    def add_area(name, loc, target, energy, size, color):
        ld = bpy.data.lights.new(name, 'AREA')
        ld.energy = energy
        ld.size = size
        ld.color = color
        lo = bpy.data.objects.new(name, ld)
        lo.location = Vector(loc)
        lo.rotation_euler = (Vector(target) - lo.location).to_track_quat('-Z', 'Y').to_euler()
        scene.collection.objects.link(lo)
        lights.append(lo)

    add_area('StudioKey', (-1.1, -1.3, 1.85), (0.0, -0.25, 1.05), 110.0, 1.4, (1.0, 0.96, 0.92))
    add_area('StudioFill', (1.4, -1.1, 1.35), (0.0, -0.25, 1.00), 55.0, 2.0, (0.86, 0.92, 1.0))
    add_area('StudioRim', (0.0, 1.15, 1.75), (0.0, -0.25, 1.05), 95.0, 1.5, (0.95, 0.97, 1.0))
    return lights


def render_previews(arm_obj, game_objs):
    """Render Cycles 64-sample previews: asset-rest.png, asset-grip.png, asset-closeup.png."""
    os.makedirs(SHOT_DIR, exist_ok=True)
    scene = bpy.context.scene
    for o in bpy.data.objects:
        o.hide_render = (o not in game_objs)

    lights = setup_studio_lighting(scene)
    cam_data = bpy.data.cameras.new('PreviewCam')
    cam_obj = bpy.data.objects.new('PreviewCam', cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    def reset_pose():
        bpy.context.view_layer.objects.active = arm_obj
        bpy.ops.object.mode_set(mode='POSE')
        for pb in arm_obj.pose.bones:
            pb.rotation_mode = 'XYZ'
            pb.rotation_euler = (0.0, 0.0, 0.0)
        bpy.ops.object.mode_set(mode='OBJECT')
        bpy.context.view_layer.update()

    # 1. asset-rest.png
    reset_pose()
    cam_data.lens = 38.0
    cam_obj.location = Vector((0.0, -1.42, 1.04))
    cam_obj.rotation_euler = (Vector((0.0, -0.05, 0.95)) - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = os.path.join(SHOT_DIR, 'asset-rest.png')
    bpy.ops.render.render(write_still=True)

    # 2. asset-grip.png
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')

    sh_r = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_r'].head
    el_r = Vector((-0.24, -0.18, 1.16))
    wr_r = Vector((-0.095, -0.29, 1.265))
    set_bone_world_dir(arm_obj, 'upperarm_r', el_r - sh_r, Vector((-1.0, 0.0, 0.2)))
    set_bone_world_dir(arm_obj, 'lowerarm_r', wr_r - el_r, Vector((-0.85, -0.2, 0.45)))
    set_bone_world_dir(arm_obj, 'hand_r', Vector((0.20, -0.92, -0.32)), Vector((-0.88, -0.18, 0.42)))
    # Index finger hooked onto trigger cylinder; middle/ring/pinky wrap pistol grip
    arm_obj.pose.bones['index_01_r'].rotation_euler = (math.radians(16), 0.0, math.radians(-2))
    arm_obj.pose.bones['index_02_r'].rotation_euler = (math.radians(38), 0.0, 0.0)
    arm_obj.pose.bones['index_03_r'].rotation_euler = (math.radians(30), 0.0, 0.0)
    for d, c1, c2, c3 in (('middle', 64, 82, 50), ('ring', 68, 84, 52), ('pinky', 70, 82, 52)):
        arm_obj.pose.bones[f'{d}_01_r'].rotation_euler = (math.radians(c1), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_02_r'].rotation_euler = (math.radians(c2), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_03_r'].rotation_euler = (math.radians(c3), 0.0, 0.0)
    # Keep thumb_01_r gentle so palm thenar doesn't crease; curl thumb_02/03 naturally
    arm_obj.pose.bones['thumb_01_r'].rotation_euler = (math.radians(5), 0.0, math.radians(5))
    arm_obj.pose.bones['thumb_02_r'].rotation_euler = (math.radians(24), 0.0, 0.0)
    arm_obj.pose.bones['thumb_03_r'].rotation_euler = (math.radians(28), 0.0, 0.0)

    sh_l = arm_obj.matrix_world @ arm_obj.pose.bones['upperarm_l'].head
    el_l = Vector((0.19, -0.24, 1.14))
    wr_l = Vector((0.045, -0.57, 1.33))
    set_bone_world_dir(arm_obj, 'upperarm_l', el_l - sh_l, Vector((1.0, 0.0, 0.2)))
    set_bone_world_dir(arm_obj, 'lowerarm_l', wr_l - el_l, Vector((0.75, 0.0, 0.65)))
    set_bone_world_dir(arm_obj, 'hand_l', Vector((-0.65, -0.70, 0.28)), Vector((0.72, -0.35, -0.60)))
    for d, c1, c2, c3 in (('index', 34, 48, 28), ('middle', 38, 54, 32), ('ring', 42, 58, 34), ('pinky', 46, 58, 34)):
        arm_obj.pose.bones[f'{d}_01_l'].rotation_euler = (math.radians(c1), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_02_l'].rotation_euler = (math.radians(c2), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_03_l'].rotation_euler = (math.radians(c3), 0.0, 0.0)
    arm_obj.pose.bones['thumb_01_l'].rotation_euler = (math.radians(14), 0.0, math.radians(-16))
    arm_obj.pose.bones['thumb_02_l'].rotation_euler = (math.radians(24), 0.0, 0.0)

    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    mock_objs = []
    mat_gun = make_clay_mat('_MockGun', (0.045, 0.048, 0.052, 1.0), rough=0.45)
    mat_gun.node_tree.nodes['Principled BSDF'].inputs['Metallic'].default_value = 0.75

    # Pistol grip nestled cleanly inside curled middle/ring/pinky fingers
    m_ring_r = arm_obj.matrix_world @ arm_obj.pose.bones['ring_01_r'].matrix
    grip_center = (arm_obj.matrix_world @ arm_obj.pose.bones['ring_02_r'].head) + (m_ring_r.to_3x3() @ Vector((0.0, 0.004, -0.018))) + Vector((0.0, 0.0, -0.016))
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.015, depth=0.080, location=grip_center)
    grip_box = bpy.context.active_object
    grip_box.scale = (0.82, 1.18, 1.0)
    grip_box.rotation_euler = (math.radians(-22), 0.0, 0.0)
    grip_box.data.materials.append(mat_gun)
    mock_objs.append(grip_box)

    # Trigger cylinder clearly visible right against the index_03_r fingertip pad
    m_idx3_r = arm_obj.matrix_world @ arm_obj.pose.bones['index_03_r'].matrix
    idx_pad = (arm_obj.matrix_world @ arm_obj.pose.bones['index_03_r'].head).lerp(
        arm_obj.matrix_world @ arm_obj.pose.bones['index_03_r'].tail, 0.40
    ) + (m_idx3_r.to_3x3() @ Vector((0.0, 0.0, -0.0085)))
    bpy.ops.mesh.primitive_cylinder_add(vertices=20, radius=0.004, depth=0.036, location=idx_pad)
    trig_cyl = bpy.context.active_object
    trig_cyl.rotation_euler = (math.radians(12), 0.0, 0.0)
    trig_cyl.data.materials.append(mat_gun)
    mock_objs.append(trig_cyl)

    m_mid_l = arm_obj.matrix_world @ arm_obj.pose.bones['middle_01_l'].matrix
    hg_center = (arm_obj.matrix_world @ arm_obj.pose.bones['middle_01_l'].head) + (m_mid_l.to_3x3() @ Vector((0.0, 0.012, -0.028)))
    bpy.ops.mesh.primitive_cube_add(size=1.0, location=hg_center)
    hg_box = bpy.context.active_object
    hg_box.scale = (0.042, 0.145, 0.044)
    hg_box.data.materials.append(mat_gun)
    mock_objs.append(hg_box)

    for mo in mock_objs:
        mo.hide_render = False

    cam_data.lens = 34.0
    cam_obj.location = Vector((-0.07, 0.04, 1.56))
    look_tgt = (grip_center + hg_center) * 0.5 + Vector((-0.02, -0.04, 0.01))
    cam_obj.rotation_euler = (look_tgt - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = os.path.join(SHOT_DIR, 'asset-grip.png')
    bpy.ops.render.render(write_still=True)

    for mo in mock_objs:
        bpy.data.objects.remove(mo, do_unlink=True)

    # 3. asset-closeup.png (right hand back, knuckles and nails, 35 cm away)
    reset_pose()
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='POSE')
    arm_obj.pose.bones['lowerarm_r'].rotation_euler = (math.radians(8), 0.0, math.radians(6))
    arm_obj.pose.bones['hand_r'].rotation_euler = (math.radians(5), 0.0, 0.0)
    for d, c1, c2, c3 in (('index', 12, 16, 12), ('middle', 15, 20, 14), ('ring', 18, 22, 16), ('pinky', 20, 24, 16)):
        arm_obj.pose.bones[f'{d}_01_r'].rotation_euler = (math.radians(c1), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_02_r'].rotation_euler = (math.radians(c2), 0.0, 0.0)
        arm_obj.pose.bones[f'{d}_03_r'].rotation_euler = (math.radians(c3), 0.0, 0.0)
    arm_obj.pose.bones['thumb_01_r'].rotation_euler = (math.radians(8), math.radians(-8), math.radians(-8))
    arm_obj.pose.bones['thumb_02_r'].rotation_euler = (math.radians(12), 0.0, 0.0)
    bpy.ops.object.mode_set(mode='OBJECT')
    bpy.context.view_layer.update()

    knuckle_r = arm_obj.matrix_world @ arm_obj.pose.bones['middle_01_r'].head
    tip_r = arm_obj.matrix_world @ arm_obj.pose.bones['middle_03_r'].tail
    target_c = knuckle_r.lerp(tip_r, 0.25)
    m_hand_r = arm_obj.matrix_world @ arm_obj.pose.bones['hand_r'].matrix
    dors_r = (m_hand_r.to_3x3() @ Vector((0.0, -0.20, 1.0))).normalized()
    cam_data.lens = 48.0
    cam_obj.location = target_c + dors_r * 0.35
    cam_obj.rotation_euler = (target_c - cam_obj.location).to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = os.path.join(SHOT_DIR, 'asset-closeup.png')
    bpy.ops.render.render(write_still=True)

    reset_pose()
    bpy.data.objects.remove(cam_obj, do_unlink=True)
    for lo in lights:
        bpy.data.objects.remove(lo, do_unlink=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage', default='full')
    args, _ = parser.parse_known_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else [])

    t0 = time.time()
    skin_low, skin_high = load_source_arms()
    landmarks = find_arm_landmarks(skin_low)
    arm_obj = build_armature(landmarks)
    assign_skin_weights(skin_low, arm_obj, landmarks)
    spread_rest_fingers(arm_obj, skin_low, skin_high)
    print(f'Skin low polys={len(skin_low.data.polygons)}, verts={len(skin_low.data.vertices)}, elapsed={time.time()-t0:.1f}s')

    if args.stage == 'skin_test':
        os.makedirs(SHOT_DIR, exist_ok=True)
        test_pose_and_render(arm_obj, {skin_low}, os.path.join(SHOT_DIR, 'diag_skin_pose.png'))
        return

    glove = build_glove_mesh(skin_low, arm_obj, landmarks)
    armour = build_armour_mesh(glove, arm_obj, landmarks)
    strap = build_strap_mesh(glove, skin_low, arm_obj, landmarks)
    sleeve = build_sleeve_mesh(skin_low, glove, arm_obj, landmarks)
    for o in (skin_low, glove, armour, strap, sleeve):
        tris = sum(len(p.vertices) - 2 for p in o.data.polygons)
        print(f'  Part {o.name:12s}: polys={len(o.data.polygons):5d}, tris={tris:5d}')
    total_tris = sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in (skin_low, glove, armour, strap, sleeve))
    print(f'  TOTAL tris = {total_tris}')

    check_posed_clearances(arm_obj, skin_low, glove, sleeve)

    if args.stage == 'gear_test':
        os.makedirs(SHOT_DIR, exist_ok=True)
        skin_low.data.materials.append(make_clay_mat('c_skin', (0.62, 0.39, 0.29, 1.0), 0.55))
        glove.data.materials.append(make_clay_mat('c_glove', (0.08, 0.08, 0.09, 1.0), 0.55))
        armour.data.materials.append(make_clay_mat('c_armour', (0.14, 0.15, 0.16, 1.0), 0.40))
        strap.data.materials.append(make_clay_mat('c_strap', (0.04, 0.04, 0.05, 1.0), 0.80))
        sleeve.data.materials.append(make_clay_mat('c_sleeve', (0.16, 0.22, 0.29, 1.0), 0.85))
        # Render rest pose + close-up of left hand/forearm flat spot + right hand back
        objs = {skin_low, glove, armour, strap, sleeve}
        for o in bpy.data.objects:
            o.hide_render = (o not in objs)
        scene = bpy.context.scene
        scene.render.engine = 'CYCLES'
        scene.cycles.device = 'CPU'
        scene.cycles.samples = 32
        scene.render.resolution_x = 1280
        scene.render.resolution_y = 720
        ldata = bpy.data.lights.new('Sun', 'SUN'); ldata.energy = 3.0
        lobj = bpy.data.objects.new('Sun', ldata)
        lobj.rotation_euler = (0.7, 0.2, 0.4)
        scene.collection.objects.link(lobj)
        cdata = bpy.data.cameras.new('Cam')
        cobj = bpy.data.objects.new('Cam', cdata)
        scene.collection.objects.link(cobj)
        scene.camera = cobj

        # 1. Rest pose full
        cobj.location = Vector((0.0, -1.15, 1.05))
        cobj.rotation_euler = (Vector((0.0, -0.05, 0.96)) - cobj.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(SHOT_DIR, 'diag_gear_rest.png')
        bpy.ops.render.render(write_still=True)

        # 2. Left hand + forearm flat spot closeup
        cobj.location = Vector((0.80, -0.25, 0.95))
        cobj.rotation_euler = (Vector((0.38, -0.08, 0.86)) - cobj.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(SHOT_DIR, 'diag_gear_left.png')
        bpy.ops.render.render(write_still=True)

        # 3. Posed grip test
        test_pose_and_render(arm_obj, objs, os.path.join(SHOT_DIR, 'diag_gear_pose.png'))
        return

    # Full build: UVs -> Bakes -> Materials -> GLB -> Preview renders
    setup_clean_uvs(skin_low, glove, strap, armour, sleeve)
    bake_all_textures(skin_low, skin_high, glove, strap, armour, sleeve, landmarks)
    assign_final_materials(skin_low, glove, strap, armour, sleeve)

    game_objs = [skin_low, glove, armour, strap, sleeve]
    export_vaughn_glb(arm_obj, game_objs)

    if args.stage != 'nobake_render':
        render_previews(arm_obj, set(game_objs))

    print('=== BUILD COMPLETE ===')
    print(f'Total triangles: {total_tris}')
    tex_files = sorted(f for f in os.listdir(OUT_TEX_DIR) if f.startswith('arms_'))
    tot_tex_bytes = sum(os.path.getsize(os.path.join(OUT_TEX_DIR, f)) for f in tex_files)
    glb_bytes = os.path.getsize(OUT_GLB)
    print(f'GLB size: {glb_bytes / (1024*1024):.2f} MB')
    for f in tex_files:
        print(f'  {f:28s}: {os.path.getsize(os.path.join(OUT_TEX_DIR, f)) / 1024:7.1f} KB')
    print(f'Textures total: {tot_tex_bytes / (1024*1024):.2f} MB')
    print(f'GLB + Textures total: {(glb_bytes + tot_tex_bytes) / (1024*1024):.2f} MB')


if __name__ == '__main__':
    main()
