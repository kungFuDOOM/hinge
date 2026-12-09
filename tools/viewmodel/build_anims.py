"""Build and export keyframed FPS viewmodel animations into public/models/vaughn-arms.glb.

Unit 3 of the SECOND HAND viewmodel rebuild.
Adds weapon/mag/mag_new/charge/bolt_release bones to Armature, authors 6 Bezier-eased
30 fps clips (hold, idle, ads, sprint, reload_tactical, reload_empty) using rifle.glb
as geometric reference, checks BVH hand-gun and mag-hand clearances, re-exports
public/models/vaughn-arms.glb with external WebP texture references preserved, and
renders 6-frame review strips for both reloads.

Run end-to-end:
    /workspace/hinge-run/bpyenv/bin/python tools/viewmodel/build_anims.py
"""
import argparse
import json
import math
import os
import struct
import sys
import time

import bpy
import bmesh
from mathutils import Vector, Matrix, Quaternion
from mathutils.bvhtree import BVHTree

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
ARMS_GLB = os.path.join(REPO_ROOT, 'public', 'models', 'vaughn-arms.glb')
RIFLE_GLB = os.path.join(REPO_ROOT, 'public', 'models', 'rifle.glb')
OUT_TEX_DIR = os.path.join(REPO_ROOT, 'public', 'models', 'textures')
SHOT_DIR = '/workspace/hinge-shots/rebuild'

FPS = 30
FOV_DEG = 62.0

# Three.js -> Blender coordinate conversion: v_gltf = C @ v_bl
C_GLTF = Matrix((
    (1.0, 0.0, 0.0, 0.0),
    (0.0, 0.0, 1.0, 0.0),
    (0.0, -1.0, 0.0, 0.0),
    (0.0, 0.0, 0.0, 1.0),
))
C_GLTF_INV = C_GLTF.inverted()

# Viewmodel placements from src/render/viewmodel.js (Three.js camera space)
HIP_POS_3 = (0.170, -0.068, -0.54)
HIP_ROT_3 = (0.08, 0.21, 0.11)  # Three.js intrinsic XYZ
SIGHT_POS_3 = (0.0, -0.0975, -0.34)
MAG_AT_BL = Vector((0.0, 0.075, -0.09))

# Character root placement in Three.js camera space
ROOT_POS_3 = (0.0, -1.50, 0.0)
ROOT_QUAT_3 = Quaternion((0.0, 1.0, 0.0), math.pi)

# Default shoulder / elbow hints in Blender camera space
SH_R_HIP = Vector((0.30, 0.00, -0.38))
EL_R_HIP = Vector((0.42, 0.12, -0.60))
# Lower left shoulder slightly so sleeve top flare stays completely offscreen
SH_L_HIP = Vector((-0.24, 0.22, -0.70))
EL_L_HIP = Vector((-0.18, 0.38, -0.50))


def three_to_bone_pose_matrix(pos3, rot3_xyz=(0.0, 0.0, 0.0)):
    """Build Blender PoseBone.matrix (Y-up/glTF-aligned bone axes) from Three.js pos and intrinsic XYZ Euler."""
    rx, ry, rz = rot3_xyz
    m3 = (
        Matrix.Translation(pos3)
        @ Matrix.Rotation(rx, 4, 'X')
        @ Matrix.Rotation(ry, 4, 'Y')
        @ Matrix.Rotation(rz, 4, 'Z')
    )
    return C_GLTF_INV @ m3


def bone_pose_to_world_rifle(pb_matrix):
    """Convert PoseBone.matrix (glTF-aligned bone) to Blender rifle world matrix."""
    return pb_matrix @ C_GLTF


def world_rifle_to_bone_pose(m_rifle):
    """Convert Blender rifle world matrix (Y-forward, Z-up) to PoseBone.matrix."""
    return m_rifle @ C_GLTF_INV


def load_assets():
    """Import vaughn-arms.glb and rifle.glb into a clean 30fps Blender scene."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.fps = FPS
    bpy.context.scene.render.fps_base = 1.0

    bpy.ops.import_scene.gltf(filepath=ARMS_GLB)
    for o in list(bpy.data.objects):
        if o.name.startswith('Icosphere') and o.type == 'MESH' and o.parent is None:
            bpy.data.objects.remove(o, do_unlink=True)

    arm_obj = bpy.data.objects['Armature']
    # Strip any previously exported animations/NLA tracks when re-authoring vaughn-arms.glb
    if arm_obj.animation_data:
        arm_obj.animation_data_clear()
    for a in list(bpy.data.actions):
        bpy.data.actions.remove(a)
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_mode = 'QUATERNION'
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)
    arm_meshes = [
        bpy.data.objects[n]
        for n in ('ArmSkin', 'ArmGlove', 'ArmArmour', 'ArmStrap', 'ArmSleeve')
    ]
    esc_objs = [
        bpy.data.objects[n]
        for n in ('escapement_housing', 'escapement_dial', 'escapement_ring', 'escapement_sweep')
    ]

    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=RIFLE_GLB)
    rifle_objs = {o.name: o for o in bpy.data.objects if o not in before}
    ref_map = {}
    for name, o in rifle_objs.items():
        o.name = f'Ref_{name}'
        ref_map[name] = o

    # Assign dark gunmetal/polymer/bronze preview materials to reference rifle meshes
    def rifle_mat(name, rgba, metal=0.4, rough=0.48):
        m = bpy.data.materials.new(name)
        m.use_nodes = True
        bsdf = m.node_tree.nodes.get('Principled BSDF')
        bsdf.inputs['Base Color'].default_value = rgba
        bsdf.inputs['Metallic'].default_value = metal
        bsdf.inputs['Roughness'].default_value = rough
        return m

    m_body = rifle_mat('_RefMetal', (0.045, 0.048, 0.052, 1.0), 0.55, 0.45)
    m_poly = rifle_mat('_RefPoly', (0.055, 0.052, 0.048, 1.0), 0.05, 0.65)
    m_bronze = rifle_mat('_RefBronze', (0.35, 0.20, 0.08, 1.0), 0.88, 0.34)
    for o in ref_map.values():
        if o.type == 'MESH':
            for slot in o.material_slots:
                if slot.material:
                    n = slot.material.name
                    if 'Bronze' in n or 'Brass' in n:
                        slot.material = m_bronze
                    elif 'Poly' in n or 'Grip' in n or 'Rubber' in n:
                        slot.material = m_poly
                    else:
                        slot.material = m_body

    return arm_obj, arm_meshes, esc_objs, ref_map


def add_weapon_bones(arm_obj):
    """Add weapon, mag, mag_new, charge, bolt_release bones to Armature."""
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode='EDIT')
    eb = arm_obj.data.edit_bones
    root = eb['root']

    def make_bone(name, head, parent, length=0.10):
        if name in eb:
            eb.remove(eb[name])
        b = eb.new(name)
        b.head = Vector(head)
        b.tail = Vector(head) + Vector((0.0, 0.0, length))
        b.roll = 0.0
        b.parent = parent
        b.use_connect = False
        b.use_deform = False
        return b

    wb = make_bone('weapon', (0.0, 0.0, 0.0), root, 0.14)
    make_bone('mag', MAG_AT_BL, wb, 0.08)
    make_bone('mag_new', (0.0, 0.0, 0.0), root, 0.08)
    make_bone('charge', (0.0, 0.0, 0.0), wb, 0.08)
    make_bone('bolt_release', (0.0, 0.0, 0.0), wb, 0.06)

    bpy.ops.object.mode_set(mode='OBJECT')

    lengths = {}
    for s in ('l', 'r'):
        lengths[s] = {
            'upper': arm_obj.data.bones[f'upperarm_{s}'].length,
            'lower': arm_obj.data.bones[f'lowerarm_{s}'].length,
        }
    return lengths


def attach_ref_rifle_to_bones(ref_map):
    """Prepare reference rifle objects + duplicate Ref_MagNew for runtime-synced previews."""
    mag_new = ref_map['Mag'].copy()
    mag_new.data = ref_map['Mag'].data
    mag_new.name = 'Ref_MagNew'
    bpy.context.scene.collection.objects.link(mag_new)
    ref_map['MagNew'] = mag_new
    for o in ref_map.values():
        o.parent = None
        o.location = (0.0, 0.0, 0.0)
        o.rotation_euler = (0.0, 0.0, 0.0)


def sync_ref_rifle(arm_obj, ref_map):
    """Sync reference rifle objects to current evaluated pose of weapon/mag/mag_new/charge/bolt_release."""
    bpy.context.view_layer.update()
    mw = arm_obj.matrix_world
    m_weapon = bone_pose_to_world_rifle(mw @ arm_obj.pose.bones['weapon'].matrix)
    m_mag = bone_pose_to_world_rifle(mw @ arm_obj.pose.bones['mag'].matrix)
    m_mag_new = bone_pose_to_world_rifle(mw @ arm_obj.pose.bones['mag_new'].matrix)
    m_charge = bone_pose_to_world_rifle(mw @ arm_obj.pose.bones['charge'].matrix)
    m_bolt = bone_pose_to_world_rifle(mw @ arm_obj.pose.bones['bolt_release'].matrix)

    for n in ('Body', 'Trigger', 'Lens', 'Muzzle', 'Sight', 'Eject', 'MagAt'):
        if n in ref_map:
            ref_map[n].matrix_world = m_weapon
    ref_map['Mag'].matrix_world = m_mag
    ref_map['MagNew'].matrix_world = m_mag_new
    ref_map['Charge'].matrix_world = m_charge
    ref_map['BoltRelease'].matrix_world = m_bolt
    bpy.context.view_layer.update()


def set_bone_axes_world(arm_obj, bone_name, head_pos, y_dir, z_hint):
    """Set pose bone world transform with exact head position, +Y along y_dir, +Z near z_hint."""
    pb = arm_obj.pose.bones[bone_name]
    y_ax = y_dir.normalized()
    z_ort = z_hint - y_ax * z_hint.dot(y_ax)
    if z_ort.length < 1e-6:
        z_ort = Vector((0, 0, 1)) if abs(y_ax.z) < 0.9 else Vector((1, 0, 0))
        z_ort = z_ort - y_ax * z_ort.dot(y_ax)
    z_ax = z_ort.normalized()
    x_ax = y_ax.cross(z_ax).normalized()
    z_ax = x_ax.cross(y_ax).normalized()
    rot3 = Matrix((x_ax, y_ax, z_ax)).transposed().to_4x4()
    pb.matrix = Matrix.Translation(head_pos) @ rot3
    bpy.context.view_layer.update()


def solve_arm_ik(arm_obj, lengths, side, wrist_pos, fingers_dir, dorsal_dir, shoulder_pos, elbow_hint, max_reach_frac=0.955):
    """Exact 2-bone analytic IK + wrist alignment (zero bone stretch, zero forearm twist kink)."""
    L1 = lengths[side]['upper']
    L2 = lengths[side]['lower']
    max_reach = (L1 + L2) * max_reach_frac
    min_reach = abs(L1 - L2) + 0.04

    sh = Vector(shoulder_pos)
    wr = Vector(wrist_pos)
    delta = wr - sh
    dist = delta.length
    if dist > max_reach:
        sh = wr - delta.normalized() * max_reach
        dist = max_reach
    elif dist < min_reach:
        sh = wr - (delta.normalized() if dist > 1e-5 else Vector((0, -1, 0))) * min_reach
        dist = min_reach

    u_dir = (wr - sh).normalized()
    eh = Vector(elbow_hint) - sh
    perp = eh - u_dir * eh.dot(u_dir)
    if perp.length < 1e-5:
        perp = Vector((1.0 if side == 'l' else -1.0, 0.0, -1.0))
        perp = perp - u_dir * perp.dot(u_dir)
    perp.normalize()

    cos_a = max(-0.999, min(0.999, (L1 * L1 + dist * dist - L2 * L2) / (2.0 * L1 * dist)))
    sin_a = math.sqrt(max(0.0, 1.0 - cos_a * cos_a))
    elbow = sh + u_dir * (L1 * cos_a) + perp * (L1 * sin_a)

    lower_dir = (wr - elbow).normalized()
    upper_dir = (elbow - sh).normalized()
    dors = Vector(dorsal_dir).normalized()

    set_bone_axes_world(arm_obj, f'upperarm_{side}', sh, upper_dir, dors)
    set_bone_axes_world(arm_obj, f'lowerarm_{side}', elbow, lower_dir, dors)
    set_bone_axes_world(arm_obj, f'hand_{side}', wr, Vector(fingers_dir), dors)


def set_digit_curls(arm_obj, side, curls, splays=None):
    """Set finger curls (deg around -X) and optional splays (deg around +Z) for all 5 digits."""
    splays = splays or {}
    for d in ('thumb', 'index', 'middle', 'ring', 'pinky'):
        c = curls.get(d, (0.0, 0.0, 0.0))
        sp = splays.get(d, (0.0, 0.0, 0.0))
        if isinstance(sp, (int, float)):
            sp = (sp, 0.0, 0.0)
        for i in range(3):
            pb = arm_obj.pose.bones[f'{d}_0{i+1}_{side}']
            pb.rotation_mode = 'QUATERNION'
            q_splay = Quaternion((0.0, 0.0, 1.0), math.radians(sp[i]))
            q_curl = Quaternion((1.0, 0.0, 0.0), math.radians(-c[i]))
            pb.rotation_quaternion = q_splay @ q_curl


def set_root_pose(arm_obj):
    """Set root bone at standard FPS body offset facing +Y."""
    pb = arm_obj.pose.bones['root']
    pb.rotation_mode = 'QUATERNION'
    pb.location = Vector(ROOT_POS_3)
    pb.rotation_quaternion = ROOT_QUAT_3.copy()
    bpy.context.view_layer.update()


def set_weapon_from_three(arm_obj, pos3, rot3_xyz=(0.0, 0.0, 0.0), mag_local_pos3=None, mag_local_rot3=(0.0, 0.0, 0.0), mag_new_world_rifle=None, charge_z3=0.0, bolt_x3=0.0):
    """Position weapon, mag, mag_new, charge, and bolt_release bones."""
    w_pb = arm_obj.pose.bones['weapon']
    w_pb.rotation_mode = 'QUATERNION'
    w_pb.matrix = three_to_bone_pose_matrix(pos3, rot3_xyz)
    bpy.context.view_layer.update()

    m_pb = arm_obj.pose.bones['mag']
    m_pb.rotation_mode = 'QUATERNION'
    m_pb.location = Vector(mag_local_pos3) if mag_local_pos3 else Vector((0.0, 0.0, 0.0))
    rx, ry, rz = mag_local_rot3
    m_pb.rotation_quaternion = (
        Quaternion((1.0, 0.0, 0.0), rx)
        @ Quaternion((0.0, 1.0, 0.0), ry)
        @ Quaternion((0.0, 0.0, 1.0), rz)
    )

    mn_pb = arm_obj.pose.bones['mag_new']
    mn_pb.rotation_mode = 'QUATERNION'
    if mag_new_world_rifle is not None:
        mn_pb.matrix = world_rifle_to_bone_pose(mag_new_world_rifle)
    else:
        # Parked safely offscreen below chest
        mn_pb.matrix = world_rifle_to_bone_pose(Matrix.Translation((-0.08, 0.12, -0.55)))

    c_pb = arm_obj.pose.bones['charge']
    c_pb.rotation_mode = 'QUATERNION'
    c_pb.location = Vector((0.0, 0.0, charge_z3))
    c_pb.rotation_quaternion = Quaternion()

    b_pb = arm_obj.pose.bones['bolt_release']
    b_pb.rotation_mode = 'QUATERNION'
    b_pb.location = Vector((bolt_x3, 0.0, 0.0))
    b_pb.rotation_quaternion = Quaternion()
    bpy.context.view_layer.update()


# ---------------------------------------------------------------------------
# Gun-space and Mag-space grip presets
# ---------------------------------------------------------------------------
RIGHT_HOLD = {
    'wrist': Vector((0.073, -0.174, -0.072)),
    'fingers': Vector((-0.10, 0.95, -0.28)).normalized(),
    'dorsal': Vector((0.54, -0.56, 0.63)).normalized(),
    'curls': {
        'index': (-24.0, -10.0, -8.0),    # straight along right receiver above trigger guard
        'middle': (46.0, 74.0, 52.0),
        'ring': (48.0, 76.0, 54.0),
        'pinky': (46.0, 74.0, 52.0),
        'thumb': (-20.0, 8.0, 10.0),
    },
    'splays': {
        'index': (28.0, 0.0, 0.0),
        'thumb': (-38.0, 0.0, 0.0),
    },
}

LEFT_HOLD = {
    'wrist': Vector((-0.060, 0.168, -0.062)),
    'fingers': Vector((0.00, 0.76, 0.65)).normalized(),
    'dorsal': Vector((-0.74, -0.45, 0.50)).normalized(),
    'curls': {
        'index': (6.0, 24.0, 16.0),
        'middle': (20.0, 40.0, 28.0),
        'ring': (26.0, 46.0, 32.0),
        'pinky': (30.0, 48.0, 32.0),
        'thumb': (-32.0, -6.0, -2.0),
    },
    'splays': {
        'index': (-3.0, 0.0, 0.0),
        'thumb': (14.0, 0.0, 0.0),
    },
}

# Left hand gripping a magazine (in Mag-origin local space, where Mag origin is at MagAt!)
# Mag extends from x=[-0.016,+0.016], y=[-0.035,+0.072], z=[-0.162,+0.074]
LEFT_MAG_GRIP = {
    'wrist': Vector((-0.082, -0.002, -0.108)),
    'fingers': Vector((0.35, 0.90, -0.25)).normalized(),
    'dorsal': Vector((-0.90, 0.28, -0.34)).normalized(),
    'curls': {
        'index': (48.0, 66.0, 38.0),
        'middle': (50.0, 68.0, 38.0),
        'ring': (50.0, 68.0, 38.0),
        'pinky': (42.0, 56.0, 28.0),
        'thumb': (-16.0, 8.0, 8.0),
    },
    'splays': {
        'index': (-4.0, 0.0, 0.0),
        'thumb': (-22.0, 0.0, 0.0),
    },
}

# Open hand below mag base (z=-0.252 in rifle coords) for the mag-slap beat
LEFT_MAG_SLAP = {
    'wrist': Vector((-0.056, 0.012, -0.332)),
    'fingers': Vector((0.20, 0.96, 0.16)).normalized(),
    'dorsal': Vector((-0.25, 0.15, -0.95)).normalized(),
    'curls': {
        'index': (4.0, 6.0, 4.0),
        'middle': (6.0, 8.0, 4.0),
        'ring': (8.0, 10.0, 6.0),
        'pinky': (10.0, 12.0, 6.0),
        'thumb': (4.0, 8.0, 4.0),
    },
    'splays': {
        'index': (-2.0, 0.0, 0.0),
        'thumb': (-16.0, 0.0, 0.0),
    },
}

# Left hand hooking the charging handle latch on left side of upper (x=-0.029, y=-0.16..-0.12, z=0.035)
LEFT_CHARGE_GRIP = {
    'wrist': Vector((-0.129, -0.228, 0.044)),
    'fingers': Vector((0.20, 0.96, -0.18)).normalized(),
    'dorsal': Vector((-0.88, 0.16, 0.45)).normalized(),
    'curls': {
        'index': (48.0, 66.0, 38.0),
        'middle': (54.0, 72.0, 42.0),
        'ring': (60.0, 76.0, 44.0),
        'pinky': (62.0, 74.0, 44.0),
        'thumb': (4.0, 14.0, 12.0),
    },
    'splays': {
        'index': (-6.0, 0.0, 0.0),
        'thumb': (-10.0, 0.0, 0.0),
    },
}


def apply_frame_grip(arm_obj, lengths, m_frame, side, grip, shoulder_world, elbow_hint_world):
    """Place a hand in an arbitrary local space (e.g. weapon, mag, charge) and solve 2-bone arm IK."""
    r3 = m_frame.to_3x3()
    wrist_w = m_frame @ grip['wrist']
    fingers_w = (r3 @ grip['fingers']).normalized()
    dorsal_w = (r3 @ grip['dorsal']).normalized()
    solve_arm_ik(arm_obj, lengths, side, wrist_w, fingers_w, dorsal_w, shoulder_world, elbow_hint_world)
    set_digit_curls(arm_obj, side, grip['curls'], grip.get('splays'))


def lerp_grip(a, b, t):
    """Smoothly blend two grip dicts (used for micro finger motion or hand-to-grip transitions)."""
    def lv(va, vb):
        return va.lerp(vb, t)
    curls = {}
    for d in ('thumb', 'index', 'middle', 'ring', 'pinky'):
        ca = a['curls'][d]
        cb = b['curls'][d]
        curls[d] = tuple(ca[i] + (cb[i] - ca[i]) * t for i in range(3))
    splays = {}
    for d in ('index', 'thumb'):
        sa = a.get('splays', {}).get(d, (0.0, 0.0, 0.0))
        sb = b.get('splays', {}).get(d, (0.0, 0.0, 0.0))
        splays[d] = tuple(sa[i] + (sb[i] - sa[i]) * t for i in range(3))
    return {
        'wrist': lv(a['wrist'], b['wrist']),
        'fingers': lv(a['fingers'], b['fingers']).normalized(),
        'dorsal': lv(a['dorsal'], b['dorsal']).normalized(),
        'curls': curls,
        'splays': splays,
    }


# ---------------------------------------------------------------------------
# Keyframe & F-curve Bezier helpers (Blender 5.3 channelbag API)
# ---------------------------------------------------------------------------
def get_all_animated_bones(arm_obj):
    """All bones keyed across animations."""
    return [pb.name for pb in arm_obj.pose.bones]


def create_action(arm_obj, name):
    """Create a new Action + Object slot and bind it to Armature."""
    if not arm_obj.animation_data:
        arm_obj.animation_data_create()
    act = bpy.data.actions.new(name)
    arm_obj.animation_data.action = act
    if hasattr(act, 'slots'):
        slot = act.slots.new(id_type='OBJECT', name=arm_obj.name)
        arm_obj.animation_data.action_slot = slot
    return act


def key_all_bones(arm_obj, frame, prev_quats, bone_names=None):
    """Key location and rotation_quaternion (with sign continuity) at exact float frame."""
    bone_names = bone_names or get_all_animated_bones(arm_obj)
    for bname in bone_names:
        pb = arm_obj.pose.bones[bname]
        pb.rotation_mode = 'QUATERNION'
        q = pb.rotation_quaternion.copy()
        if bname in prev_quats and q.dot(prev_quats[bname]) < 0.0:
            q = -q
            pb.rotation_quaternion = q
        prev_quats[bname] = q.copy()
        pb.keyframe_insert('location', frame=frame)
        pb.keyframe_insert('rotation_quaternion', frame=frame)


def apply_bezier_fcurves(arm_obj, act, key_eases=None, is_loop=False):
    """Set BEZIER interpolation with custom handles on all F-curves of `act`.

    key_eases: optional dict mapping rounded frame -> ease mode:
      'auto' (AUTO_CLAMPED smooth ease), 'in' (accelerate into key),
      'out' (decelerate/cushion out of key), 'snap' (steep attack, flat settle),
      'hold' (flat tangent both sides).
    """
    key_eases = key_eases or {}
    slot = arm_obj.animation_data.action_slot
    cb = act.layers[0].strips[0].channelbag(slot)
    for fc in cb.fcurves:
        kps = fc.keyframe_points
        n = len(kps)
        for kp in kps:
            kp.interpolation = 'BEZIER'
            kp.handle_left_type = 'AUTO_CLAMPED'
            kp.handle_right_type = 'AUTO_CLAMPED'
        fc.update()
        if not key_eases and not is_loop:
            continue
        # Apply custom handle slopes where specified
        for i, kp in enumerate(kps):
            fx = round(kp.co.x, 2)
            mode = key_eases.get(fx)
            if not mode and is_loop and (i == 0 or i == n - 1) and n >= 3:
                # Match loop endpoint tangents smoothly
                p_prev = kps[n - 2] if i == 0 else kps[i - 1]
                p_next = kps[1] if i == n - 1 else kps[i + 1]
                dt_l = max(0.5, kp.co.x - kps[i - 1].co.x) if i > 0 else max(0.5, kps[n - 1].co.x - kps[n - 2].co.x)
                dt_r = max(0.5, kps[i + 1].co.x - kp.co.x) if i < n - 1 else max(0.5, kps[1].co.x - kps[0].co.x)
                slope = (p_next.co.y - p_prev.co.y) / (dt_l + dt_r)
                kp.handle_left_type = 'FREE'
                kp.handle_right_type = 'FREE'
                kp.handle_left = (kp.co.x - dt_l * 0.35, kp.co.y - slope * dt_l * 0.35)
                kp.handle_right = (kp.co.x + dt_r * 0.35, kp.co.y + slope * dt_r * 0.35)
                continue
            if not mode:
                continue
            dt_l = (kp.co.x - kps[i - 1].co.x) * 0.38 if i > 0 else 1.5
            dt_r = (kps[i + 1].co.x - kp.co.x) * 0.38 if i < n - 1 else 1.5
            kp.handle_left_type = 'FREE'
            kp.handle_right_type = 'FREE'
            if mode == 'hold':
                kp.handle_left = (kp.co.x - dt_l, kp.co.y)
                kp.handle_right = (kp.co.x + dt_r, kp.co.y)
            elif mode == 'snap':
                # Sharp arrival from left, flat settle to right
                dy_l = (kp.co.y - kps[i - 1].co.y) if i > 0 else 0.0
                kp.handle_left = (kp.co.x - dt_l * 0.45, kp.co.y - dy_l * 0.12)
                kp.handle_right = (kp.co.x + dt_r, kp.co.y)
            elif mode == 'out':
                # Decelerate strongly into key, gentle start out
                kp.handle_left = (kp.co.x - dt_l * 1.15, kp.co.y)
                kp.handle_right = (kp.co.x + dt_r * 0.65, kp.co.y)
            elif mode == 'in':
                # Ease out of key cleanly, accelerate toward next
                kp.handle_left = (kp.co.x - dt_l * 0.65, kp.co.y)
                kp.handle_right = (kp.co.x + dt_r * 1.15, kp.co.y)
        fc.update()


def push_to_nla(arm_obj, act, name):
    """Push finished Action onto a muted NLA track so subsequent clips author cleanly without NLA bleed."""
    track = arm_obj.animation_data.nla_tracks.new()
    track.name = name
    track.strips.new(name, int(round(act.frame_range[0])), act)
    track.mute = True
    arm_obj.animation_data.action = None


# ---------------------------------------------------------------------------
# Clip authors
# ---------------------------------------------------------------------------
def build_pose_hold(arm_obj, lengths, index_curl_delta=0.0):
    set_root_pose(arm_obj)
    set_weapon_from_three(arm_obj, HIP_POS_3, HIP_ROT_3)
    m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)
    apply_gun_grip(arm_obj, lengths, m_w, 'r', RIGHT_HOLD, SH_R_HIP, EL_R_HIP)
    apply_gun_grip(arm_obj, lengths, m_w, 'l', LEFT_HOLD, SH_L_HIP, EL_L_HIP)


def apply_gun_grip(arm_obj, lengths, m_frame, side, grip, shoulder_world, elbow_hint_world):
    apply_frame_grip(arm_obj, lengths, m_frame, side, grip, shoulder_world, elbow_hint_world)


def author_hold(arm_obj, lengths):
    act = create_action(arm_obj, 'hold')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}
    for f in (0, 15):
        build_pose_hold(arm_obj, lengths)
        key_all_bones(arm_obj, f, prev_q)
    apply_bezier_fcurves(arm_obj, act, {0.0: 'hold', 15.0: 'hold'})
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'hold')


def author_ads(arm_obj, lengths):
    act = create_action(arm_obj, 'ads')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}
    sh_r = Vector((0.20, -0.14, -0.22))
    el_r = Vector((0.26, 0.04, -0.34))
    sh_l = Vector((-0.20, 0.02, -0.44))
    el_l = Vector((-0.14, 0.24, -0.35))
    for f in (0, 15):
        set_root_pose(arm_obj)
        set_weapon_from_three(arm_obj, SIGHT_POS_3, (0.0, 0.0, 0.0))
        m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)
        apply_gun_grip(arm_obj, lengths, m_w, 'r', RIGHT_HOLD, sh_r, el_r)
        apply_gun_grip(arm_obj, lengths, m_w, 'l', LEFT_HOLD, sh_l, el_l)
        key_all_bones(arm_obj, f, prev_q)
    apply_bezier_fcurves(arm_obj, act, {0.0: 'hold', 15.0: 'hold'})
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'ads')


def author_idle(arm_obj, lengths):
    """3.0 s loop (0..90 at 30 fps): subtle breathing, tiny grip re-settle, finger micro motion."""
    act = create_action(arm_obj, 'idle')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}
    frames = [0, 15, 30, 45, 60, 75, 90]
    for f in frames:
        ph = (f / 90.0) * 2.0 * math.pi
        # Two-harmonic breathing + tiny settle
        b1 = math.sin(ph)
        b2 = math.sin(2.0 * ph - 0.5)
        pos3 = (
            HIP_POS_3[0] + 0.0014 * math.cos(ph),
            HIP_POS_3[1] + 0.0028 * b1 + 0.0007 * b2,
            HIP_POS_3[2] - 0.0018 * b1,
        )
        rot3 = (
            HIP_ROT_3[0] + 0.008 * b1,
            HIP_ROT_3[1] + 0.005 * math.cos(ph),
            HIP_ROT_3[2] + 0.006 * b2,
        )
        set_root_pose(arm_obj)
        set_weapon_from_three(arm_obj, pos3, rot3)
        m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)

        # Subtle finger micro-motion & grip re-settle (relative to RIGHT_HOLD / LEFT_HOLD)
        micro = 1.5 * math.sin(ph + 0.8) + 0.8 * math.sin(2.0 * ph)
        rc = RIGHT_HOLD['curls']
        lc = LEFT_HOLD['curls']
        r_grip = {
            **RIGHT_HOLD,
            'curls': {
                **rc,
                'index': (rc['index'][0] + micro * 0.5, rc['index'][1] + micro * 0.4, rc['index'][2]),
                'middle': (rc['middle'][0] + micro, rc['middle'][1] + micro * 0.8, rc['middle'][2]),
                'ring': (rc['ring'][0] - micro * 0.5, rc['ring'][1], rc['ring'][2]),
            },
        }
        l_grip = {
            **LEFT_HOLD,
            'curls': {
                **lc,
                'index': (lc['index'][0] - micro * 0.6, lc['index'][1], lc['index'][2]),
                'thumb': (lc['thumb'][0] + micro * 0.8, lc['thumb'][1], lc['thumb'][2]),
            },
        }
        el_l = EL_L_HIP + Vector((0.0, 0.0, 0.004 * b1))
        el_r = EL_R_HIP + Vector((0.0, 0.0, 0.004 * b1))
        apply_gun_grip(arm_obj, lengths, m_w, 'r', r_grip, SH_R_HIP, el_r)
        apply_gun_grip(arm_obj, lengths, m_w, 'l', l_grip, SH_L_HIP, el_l)
        key_all_bones(arm_obj, f, prev_q)

    apply_bezier_fcurves(arm_obj, act, is_loop=True)
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'idle')


def author_sprint(arm_obj, lengths):
    """0.7 s loop (0..21 at 30 fps): gun canted & lowered across chest, matching run stride."""
    act = create_action(arm_obj, 'sprint')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}
    base_pos3 = (0.01, -0.175, -0.42)
    base_rot3 = (-0.34, 0.88, 0.28)
    sh_r = Vector((0.23, -0.04, -0.30))
    el_r = Vector((0.35, 0.14, -0.42))
    sh_l = Vector((-0.20, 0.08, -0.48))
    el_l = Vector((-0.10, 0.30, -0.38))

    frames = [0, 3, 5, 8, 10.5, 13, 16, 18, 21]
    for f in frames:
        ph = (f / 21.0) * 2.0 * math.pi
        # Classic figure-eight run pump (1 lateral cycle, 2 vertical footfalls per loop)
        pos3 = (
            base_pos3[0] + 0.022 * math.sin(ph),
            base_pos3[1] - 0.018 * abs(math.sin(ph)),
            base_pos3[2] + 0.014 * math.cos(ph * 2.0),
        )
        rot3 = (
            base_rot3[0] - 0.05 * math.cos(ph * 2.0),
            base_rot3[1] + 0.06 * math.sin(ph),
            base_rot3[2] + 0.05 * math.sin(ph),
        )
        set_root_pose(arm_obj)
        set_weapon_from_three(arm_obj, pos3, rot3)
        m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)
        el_l_f = el_l + Vector((0.012 * math.sin(ph), 0.0, -0.012 * abs(math.sin(ph))))
        el_r_f = el_r + Vector((0.012 * math.sin(ph), 0.0, -0.012 * abs(math.cos(ph))))
        apply_gun_grip(arm_obj, lengths, m_w, 'r', RIGHT_HOLD, sh_r, el_r_f)
        apply_gun_grip(arm_obj, lengths, m_w, 'l', LEFT_HOLD, sh_l, el_l_f)
        key_all_bones(arm_obj, f, prev_q)

    apply_bezier_fcurves(arm_obj, act, is_loop=True)
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'sprint')


def author_reload_tactical(arm_obj, lengths):
    """1.6/1.5 s (1.0667 s = 32 frames at 30 fps): weighted MW2019/TF2 tactical reload."""
    TOTAL_F = 32.0
    act = create_action(arm_obj, 'reload_tactical')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}

    # Key beats as (progress, weapon_pos3, weapon_rot3, l_mode, mag_loc3, mag_rot3, mn_loc_in_weapon, mn_rot, r_thumb_press, ease)
    # Note: mag_loc3 is in weapon/MagAt local coords (Three.js-aligned bone axes!)
    # mag_new is authored in weapon-relative coordinates when near gun, or camera-space at pouch!
    pouch_w = Matrix.Translation((-0.05, 0.34, -0.44)) @ Matrix.Rotation(math.radians(18), 4, 'Z') @ Matrix.Rotation(math.radians(-6), 4, 'X')

    def mag_mat_in_weapon(m_w, offset_bl, rot_euler_bl=(0.0, 0.0, 0.0)):
        m_local = (
            Matrix.Translation(MAG_AT_BL + Vector(offset_bl))
            @ Matrix.Rotation(rot_euler_bl[0], 4, 'X')
            @ Matrix.Rotation(rot_euler_bl[1], 4, 'Y')
            @ Matrix.Rotation(rot_euler_bl[2], 4, 'Z')
        )
        return m_w @ m_local

    # Beat table
    beats = [
        (0.00, HIP_POS_3, HIP_ROT_3, 'hold_l', (0, 0, 0), (0, 0, 0), None, 0.0, 'hold'),
        (0.06, (0.185, -0.075, -0.505), (0.18, 0.36, 0.18), 'release_prep', (0, 0, 0), (0, 0, 0), None, 0.4, 'auto'),
        (0.12, (0.165, -0.090, -0.485), (0.23, 0.44, 0.06), 'mag_grab', (0, 0, 0), (0, 0, 0), None, 1.0, 'out'),
        (0.16, (0.162, -0.088, -0.482), (0.24, 0.45, 0.04), 'mag_pull', (0, 0, 0), (0, 0, 0), None, 0.5, 'snap'),
        (0.20, (0.168, -0.080, -0.485), (0.22, 0.43, 0.08), 'mag_pull', (0.0, -0.095, 0.005), (-0.12, 0.0, 0.04), None, 0.0, 'in'),
        (0.25, (0.165, -0.085, -0.485), (0.23, 0.44, 0.06), 'mag_stow', (-0.03, -0.25, 0.04), (-0.28, 0.10, 0.18), None, 0.0, 'auto'),
        (0.30, (0.160, -0.090, -0.480), (0.24, 0.45, 0.05), 'pouch_down', (-0.08, -0.50, 0.12), (-0.4, 0.2, 0.3), None, 0.0, 'in'),
        (0.38, (0.158, -0.092, -0.480), (0.24, 0.45, 0.05), 'pouch_grab_new', (0.0, -0.75, 0.0), (0, 0, 0), pouch_w, 0.0, 'out'),
        (0.40, (0.159, -0.090, -0.4805), (0.238, 0.448, 0.052), 'mag_new_carry', (0.0, -0.75, 0.0), (0, 0, 0), 'rise_lo', 0.0, 'auto'),
        (0.425, (0.160, -0.088, -0.481), (0.235, 0.445, 0.055), 'mag_new_carry', (0.0, -0.75, 0.0), (0, 0, 0), 'rise', 0.0, 'auto'),
        (0.45, (0.162, -0.085, -0.482), (0.23, 0.44, 0.06), 'mag_new_carry', (0.0, -0.75, 0.0), (0, 0, 0), 'present', 0.0, 'auto'),
        (0.50, (0.163, -0.084, -0.483), (0.225, 0.435, 0.055), 'mag_new_carry', (0.0, -0.75, 0.0), (0, 0, 0), 'mid_align', 0.0, 'auto'),
        (0.55, (0.164, -0.084, -0.484), (0.22, 0.43, 0.05), 'mag_new_carry', (0.0, -0.75, 0.0), (0, 0, 0), 'align', 0.0, 'in'),
        (0.64, (0.170, -0.055, -0.496), (0.30, 0.41, 0.01), 'mag_new_carry', (0.0, 0.0, 0.0), (0, 0, 0), 'seat', 0.0, 'snap'),
        (0.69, (0.168, -0.072, -0.490), (0.24, 0.43, 0.05), 'slap_down', (0.0, 0.0, 0.0), (0, 0, 0), 'seat', 0.0, 'out'),
        (0.74, (0.172, -0.058, -0.495), (0.28, 0.41, 0.03), 'slap_hit', (0.0, 0.0, 0.0), (0, 0, 0), 'seat', 0.0, 'snap'),
        (0.79, (0.182, -0.064, -0.506), (0.22, 0.37, 0.12), 'return_out', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 'auto'),
        (0.84, (0.184, -0.068, -0.518), (0.15, 0.30, 0.14), 'return_hg', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 'auto'),
        (0.93, (0.178, -0.069, -0.528), (0.10, 0.255, 0.11), 'hold_l', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 'out'),
        (1.00, HIP_POS_3, HIP_ROT_3, 'hold_l', (0, 0, 0), (0, 0, 0), None, 0.0, 'hold'),
    ]

    key_eases = {}
    for p, pos3, rot3, l_mode, mag_p3, mag_r3, mn_spec, thumb_p, ease in beats:
        f = round(p * TOTAL_F, 2)
        key_eases[f] = ease
        set_root_pose(arm_obj)
        # First position weapon so we know m_w in world space
        set_weapon_from_three(arm_obj, pos3, rot3, mag_p3, mag_r3)
        m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)

        # Compute mag_new world matrix if active
        m_mn = None
        if mn_spec is pouch_w:
            m_mn = pouch_w
        elif mn_spec == 'rise_lo':
            m_mn = (m_w @ Matrix.Translation((-0.095, -0.02, -0.40)) @ Matrix.Rotation(math.radians(18), 4, 'Z') @ Matrix.Rotation(math.radians(-2), 4, 'X'))
        elif mn_spec == 'rise':
            m_mn = (m_w @ Matrix.Translation((-0.085, 0.00, -0.34)) @ Matrix.Rotation(math.radians(17), 4, 'Z') @ Matrix.Rotation(math.radians(2), 4, 'X'))
        elif mn_spec == 'present':
            m_mn = m_w @ Matrix.Translation((-0.075, 0.035, -0.22)) @ Matrix.Rotation(math.radians(16), 4, 'Z') @ Matrix.Rotation(math.radians(10), 4, 'X')
        elif mn_spec == 'mid_align':
            m_mn = mag_mat_in_weapon(m_w, (-0.040, 0.014, -0.092), (0.18, 0.0, 0.08))
        elif mn_spec == 'align':
            m_mn = mag_mat_in_weapon(m_w, (-0.002, 0.006, -0.048), (0.16, 0.0, 0.04))
        elif mn_spec == 'seat':
            m_mn = mag_mat_in_weapon(m_w, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0))

        set_weapon_from_three(arm_obj, pos3, rot3, mag_p3, mag_r3, mag_new_world_rifle=m_mn)
        m_mag = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['mag'].matrix)

        # Right hand stays on pistol grip; subtle thumb press for mag release
        rt = RIGHT_HOLD['curls']['thumb']
        r_grip = {
            **RIGHT_HOLD,
            'curls': {
                **RIGHT_HOLD['curls'],
                'thumb': (rt[0] + 4.0 * thumb_p, rt[1] + 8.0 * thumb_p, rt[2] + 6.0 * thumb_p),
            },
        }
        apply_gun_grip(arm_obj, lengths, m_w, 'r', r_grip, SH_R_HIP, EL_R_HIP)

        # Left arm/hand choreography
        if l_mode == 'hold_l':
            apply_gun_grip(arm_obj, lengths, m_w, 'l', LEFT_HOLD, SH_L_HIP, EL_L_HIP)
        elif l_mode == 'release_prep':
            prep_g = {
                **LEFT_HOLD,
                'wrist': Vector((-0.132, 0.082, -0.148)),
                'fingers': Vector((0.15, 0.85, -0.50)).normalized(),
                'dorsal': Vector((-0.90, 0.14, -0.40)).normalized(),
                'curls': {'index': (16, 22, 12), 'middle': (18, 24, 14), 'ring': (20, 26, 16), 'pinky': (22, 26, 16), 'thumb': (-6, 10, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_w, 'l', prep_g, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.04, -0.04)))
        elif l_mode in ('mag_grab', 'mag_pull', 'mag_stow'):
            apply_frame_grip(arm_obj, lengths, m_mag, 'l', LEFT_MAG_GRIP, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.04, -0.05)))
        elif l_mode == 'pouch_down':
            p_g = {
                **LEFT_MAG_GRIP,
                'wrist': Vector((-0.05, 0.34, -0.42)),
                'fingers': Vector((0.75, 0.58, -0.32)).normalized(),
                'dorsal': Vector((-0.82, 0.15, -0.55)).normalized(),
            }
            apply_frame_grip(arm_obj, lengths, Matrix.Identity(4), 'l', p_g, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.08, -0.10)))
        elif l_mode == 'pouch_grab_new':
            apply_frame_grip(arm_obj, lengths, m_mn, 'l', LEFT_MAG_GRIP, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.08, -0.10)))
        elif l_mode == 'mag_new_carry':
            apply_frame_grip(arm_obj, lengths, m_mn, 'l', LEFT_MAG_GRIP, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.04, -0.05)))
        elif l_mode == 'slap_down':
            slap_pre = {**LEFT_MAG_SLAP, 'wrist': LEFT_MAG_SLAP['wrist'] + Vector((-0.016, 0.0, -0.048))}
            apply_frame_grip(arm_obj, lengths, m_w, 'l', slap_pre, SH_L_HIP, EL_L_HIP + Vector((-0.02, -0.04, -0.06)))
        elif l_mode == 'slap_hit':
            apply_frame_grip(arm_obj, lengths, m_w, 'l', LEFT_MAG_SLAP, SH_L_HIP, EL_L_HIP + Vector((-0.02, -0.04, -0.05)))
        elif l_mode == 'return_out':
            out_g = {
                **LEFT_HOLD,
                'wrist': Vector((-0.140, 0.030, -0.220)),
                'fingers': Vector((0.18, 0.85, 0.49)).normalized(),
                'curls': {'index': (16, 26, 18), 'middle': (20, 30, 20), 'ring': (22, 32, 22), 'pinky': (24, 34, 22), 'thumb': (-10, 6, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_w, 'l', out_g, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.04, -0.04)))
        elif l_mode == 'return_hg':
            ret_g = lerp_grip(LEFT_MAG_SLAP, LEFT_HOLD, 0.7)
            ret_g['wrist'] = Vector((-0.082, 0.145, -0.082))
            apply_frame_grip(arm_obj, lengths, m_w, 'l', ret_g, SH_L_HIP, EL_L_HIP + Vector((-0.01, -0.02, -0.02)))

        key_all_bones(arm_obj, f, prev_q)

    apply_bezier_fcurves(arm_obj, act, key_eases=key_eases)
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'reload_tactical')


def author_reload_empty(arm_obj, lengths):
    """2.35/1.5 s (1.5667 s = 47 frames at 30 fps): drop-free mag, fresh seat, charging handle rack."""
    TOTAL_F = 47.0
    act = create_action(arm_obj, 'reload_empty')
    bpy.ops.object.mode_set(mode='POSE')
    prev_q = {}

    pouch_w = Matrix.Translation((-0.05, 0.34, -0.44)) @ Matrix.Rotation(math.radians(18), 4, 'Z') @ Matrix.Rotation(math.radians(-6), 4, 'X')

    def mag_mat_in_weapon(m_w, offset_bl, rot_euler_bl=(0.0, 0.0, 0.0)):
        m_local = (
            Matrix.Translation(MAG_AT_BL + Vector(offset_bl))
            @ Matrix.Rotation(rot_euler_bl[0], 4, 'X')
            @ Matrix.Rotation(rot_euler_bl[1], 4, 'Y')
            @ Matrix.Rotation(rot_euler_bl[2], 4, 'Z')
        )
        return m_w @ m_local

    # Beats: (p, pos3, rot3, l_mode, mag_loc3, mag_rot3, mn_spec, charge_z3, thumb_p, ease)
    beats = [
        (0.00, HIP_POS_3, HIP_ROT_3, 'hold_l', (0, 0, 0), (0, 0, 0), None, 0.0, 0.0, 'hold'),
        (0.06, (0.165, -0.078, -0.495), (0.20, 0.40, 0.12), 'drop_sweep', (0, 0, 0), (0, 0, 0), None, 0.0, 0.6, 'auto'),
        (0.11, (0.145, -0.088, -0.472), (0.25, 0.48, 0.04), 'drop_sweep', (0, 0, 0), (0, 0, 0), None, 0.0, 1.0, 'out'),
        (0.14, (0.150, -0.082, -0.475), (0.24, 0.46, 0.07), 'pouch_down', (0.0, -0.015, 0.0), (0.05, 0.0, 0.0), None, 0.0, 0.4, 'in'),
        (0.20, (0.155, -0.086, -0.478), (0.24, 0.46, 0.05), 'pouch_down', (-0.01, -0.22, 0.02), (0.22, 0.05, 0.12), None, 0.0, 0.0, 'auto'),
        (0.28, (0.155, -0.090, -0.478), (0.24, 0.46, 0.05), 'pouch_grab_new', (0.0, -0.80, 0.0), (0, 0, 0), pouch_w, 0.0, 0.0, 'out'),
        (0.30, (0.156, -0.088, -0.479), (0.238, 0.455, 0.052), 'mag_new_carry', (0.0, -0.80, 0.0), (0, 0, 0), 'rise_lo', 0.0, 0.0, 'auto'),
        (0.32, (0.158, -0.087, -0.480), (0.235, 0.45, 0.055), 'mag_new_carry', (0.0, -0.80, 0.0), (0, 0, 0), 'rise', 0.0, 0.0, 'auto'),
        (0.36, (0.160, -0.084, -0.482), (0.23, 0.44, 0.06), 'mag_new_carry', (0.0, -0.80, 0.0), (0, 0, 0), 'present', 0.0, 0.0, 'auto'),
        (0.395, (0.161, -0.084, -0.483), (0.225, 0.435, 0.055), 'mag_new_carry', (0.0, -0.80, 0.0), (0, 0, 0), 'mid_align', 0.0, 0.0, 'auto'),
        (0.43, (0.162, -0.084, -0.484), (0.22, 0.43, 0.05), 'mag_new_carry', (0.0, -0.80, 0.0), (0, 0, 0), 'align', 0.0, 0.0, 'in'),
        (0.50, (0.170, -0.054, -0.498), (0.31, 0.40, 0.00), 'mag_new_carry', (0.0, 0.0, 0.0), (0, 0, 0), 'seat', 0.0, 0.0, 'snap'),
        (0.55, (0.166, -0.072, -0.490), (0.23, 0.40, 0.02), 'slap_hit', (0.0, 0.0, 0.0), (0, 0, 0), 'seat', 0.0, 0.0, 'snap'),
        (0.585, (0.164, -0.074, -0.488), (0.22, 0.35, -0.02), 'charge_clear', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'auto'),
        (0.62, (0.163, -0.076, -0.486), (0.21, 0.30, -0.06), 'charge_reach', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'auto'),
        (0.68, (0.158, -0.075, -0.480), (0.21, 0.24, -0.14), 'charge_grab', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'out'),
        (0.78, (0.152, -0.086, -0.468), (0.27, 0.28, -0.18), 'charge_pull', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.058, 0.0, 'snap'),
        (0.83, (0.164, -0.062, -0.492), (0.18, 0.25, -0.08), 'charge_release', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'snap'),
        (0.90, (0.184, -0.066, -0.516), (0.13, 0.27, 0.14), 'return_hg', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'auto'),
        (0.96, (0.178, -0.069, -0.528), (0.10, 0.255, 0.11), 'hold_l', (0.0, 0.0, 0.0), (0, 0, 0), None, 0.0, 0.0, 'out'),
        (1.00, HIP_POS_3, HIP_ROT_3, 'hold_l', (0, 0, 0), (0, 0, 0), None, 0.0, 0.0, 'hold'),
    ]

    key_eases = {}
    for p, pos3, rot3, l_mode, mag_p3, mag_r3, mn_spec, ch_z3, thumb_p, ease in beats:
        f = round(p * TOTAL_F, 2)
        key_eases[f] = ease
        set_root_pose(arm_obj)
        set_weapon_from_three(arm_obj, pos3, rot3, mag_p3, mag_r3, charge_z3=ch_z3)
        m_w = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['weapon'].matrix)

        m_mn = None
        if mn_spec is pouch_w:
            m_mn = pouch_w
        elif mn_spec == 'rise_lo':
            m_mn = (m_w @ Matrix.Translation((-0.095, -0.02, -0.40)) @ Matrix.Rotation(math.radians(18), 4, 'Z') @ Matrix.Rotation(math.radians(-2), 4, 'X'))
        elif mn_spec == 'rise':
            m_mn = (m_w @ Matrix.Translation((-0.085, 0.00, -0.34)) @ Matrix.Rotation(math.radians(17), 4, 'Z') @ Matrix.Rotation(math.radians(2), 4, 'X'))
        elif mn_spec == 'present':
            m_mn = m_w @ Matrix.Translation((-0.075, 0.035, -0.22)) @ Matrix.Rotation(math.radians(16), 4, 'Z') @ Matrix.Rotation(math.radians(10), 4, 'X')
        elif mn_spec == 'mid_align':
            m_mn = mag_mat_in_weapon(m_w, (-0.040, 0.014, -0.092), (0.18, 0.0, 0.08))
        elif mn_spec == 'align':
            m_mn = mag_mat_in_weapon(m_w, (-0.002, 0.006, -0.048), (0.16, 0.0, 0.04))
        elif mn_spec == 'seat':
            m_mn = mag_mat_in_weapon(m_w, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0))

        set_weapon_from_three(arm_obj, pos3, rot3, mag_p3, mag_r3, mag_new_world_rifle=m_mn, charge_z3=ch_z3)
        m_ch = bone_pose_to_world_rifle(arm_obj.matrix_world @ arm_obj.pose.bones['charge'].matrix)

        rt = RIGHT_HOLD['curls']['thumb']
        r_grip = {
            **RIGHT_HOLD,
            'curls': {
                **RIGHT_HOLD['curls'],
                'thumb': (rt[0] + 4.0 * thumb_p, rt[1] + 8.0 * thumb_p, rt[2] + 6.0 * thumb_p),
            },
        }
        apply_gun_grip(arm_obj, lengths, m_w, 'r', r_grip, SH_R_HIP, EL_R_HIP)

        if l_mode == 'hold_l':
            apply_gun_grip(arm_obj, lengths, m_w, 'l', LEFT_HOLD, SH_L_HIP, EL_L_HIP)
        elif l_mode == 'drop_sweep':
            sw_g = {
                **LEFT_HOLD,
                'wrist': Vector((-0.112, 0.09, -0.15)),
                'fingers': Vector((0.35, 0.72, -0.60)).normalized(),
                'curls': {'index': (18, 24, 14), 'middle': (20, 26, 16), 'ring': (22, 28, 16), 'pinky': (24, 28, 18), 'thumb': (6, 12, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_w, 'l', sw_g, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.04, -0.05)))
        elif l_mode == 'pouch_down':
            p_g = {
                **LEFT_MAG_GRIP,
                'wrist': Vector((-0.05, 0.34, -0.42)),
                'fingers': Vector((0.75, 0.58, -0.32)).normalized(),
                'dorsal': Vector((-0.82, 0.15, -0.55)).normalized(),
            }
            apply_frame_grip(arm_obj, lengths, Matrix.Identity(4), 'l', p_g, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.08, -0.10)))
        elif l_mode in ('pouch_grab_new', 'mag_new_carry'):
            apply_frame_grip(arm_obj, lengths, m_mn, 'l', LEFT_MAG_GRIP, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.05, -0.06)))
        elif l_mode == 'slap_hit':
            apply_frame_grip(arm_obj, lengths, m_w, 'l', LEFT_MAG_SLAP, SH_L_HIP, EL_L_HIP + Vector((-0.02, -0.04, -0.05)))
        elif l_mode == 'charge_clear':
            ch_clr = {
                **LEFT_CHARGE_GRIP,
                'wrist': Vector((-0.165, -0.070, -0.195)),
                'fingers': Vector((0.02, 0.90, 0.43)).normalized(),
                'curls': {'index': (16, 22, 14), 'middle': (20, 26, 16), 'ring': (22, 28, 18), 'pinky': (24, 30, 18), 'thumb': (-8, 10, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_w, 'l', ch_clr, SH_L_HIP, EL_L_HIP + Vector((-0.05, -0.06, -0.04)))
        elif l_mode == 'charge_reach':
            ch_pre = {
                **LEFT_CHARGE_GRIP,
                'wrist': LEFT_CHARGE_GRIP['wrist'] + Vector((-0.052, -0.008, -0.055)),
                'fingers': Vector((0.02, 0.96, 0.25)).normalized(),
                'curls': {'index': (18, 24, 14), 'middle': (22, 28, 16), 'ring': (24, 30, 18), 'pinky': (26, 32, 18), 'thumb': (-8, 12, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_ch, 'l', ch_pre, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.06, -0.04)))
        elif l_mode in ('charge_grab', 'charge_pull'):
            apply_frame_grip(arm_obj, lengths, m_ch, 'l', LEFT_CHARGE_GRIP, SH_L_HIP, EL_L_HIP + Vector((-0.05, -0.08, -0.02)))
        elif l_mode == 'charge_release':
            ch_rel = {
                **LEFT_CHARGE_GRIP,
                'wrist': LEFT_CHARGE_GRIP['wrist'] + Vector((-0.032, -0.025, -0.020)),
                'curls': {'index': (18, 24, 14), 'middle': (22, 28, 16), 'ring': (24, 30, 18), 'pinky': (26, 32, 18), 'thumb': (-8, 12, 8)},
            }
            apply_frame_grip(arm_obj, lengths, m_w, 'l', ch_rel, SH_L_HIP, EL_L_HIP + Vector((-0.04, -0.06, -0.02)))
        elif l_mode == 'return_hg':
            ret_g = lerp_grip(LEFT_CHARGE_GRIP, LEFT_HOLD, 0.72)
            ret_g['wrist'] = Vector((-0.120, 0.10, -0.025))
            apply_frame_grip(arm_obj, lengths, m_w, 'l', ret_g, SH_L_HIP, EL_L_HIP + Vector((-0.03, -0.02, -0.02)))

        key_all_bones(arm_obj, f, prev_q)

    apply_bezier_fcurves(arm_obj, act, key_eases=key_eases)
    bpy.ops.object.mode_set(mode='OBJECT')
    push_to_nla(arm_obj, act, 'reload_empty')


# ---------------------------------------------------------------------------
# Camera, lighting, BVH clearance checks, strip rendering, GLB export
# ---------------------------------------------------------------------------
def setup_game_camera(scene):
    cam_data = bpy.data.cameras.new('GameCam')
    cam_data.lens_unit = 'FOV'
    cam_data.sensor_fit = 'VERTICAL'
    cam_data.angle = math.radians(FOV_DEG)
    cam_data.clip_start = 0.01
    cam_data.clip_end = 10.0
    cam_obj = bpy.data.objects.new('GameCam', cam_data)
    cam_obj.location = Vector((0.0, 0.0, 0.0))
    cam_obj.rotation_euler = (math.pi / 2.0, 0.0, 0.0)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    return cam_obj


def setup_render_lighting(scene):
    scene.render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 20
    scene.cycles.use_denoising = True
    scene.cycles.denoiser = 'OPENIMAGEDENOISE'
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.image_settings.file_format = 'PNG'
    scene.display_settings.display_device = 'sRGB'
    scene.view_settings.view_transform = 'AgX'
    scene.view_settings.look = 'AgX - Medium High Contrast'
    scene.view_settings.exposure = 0.35

    world = bpy.data.worlds.new('PreviewWorld')
    world.use_nodes = True
    bg = world.node_tree.nodes.get('Background')
    bg.inputs['Color'].default_value = (0.12, 0.13, 0.14, 1.0)
    bg.inputs['Strength'].default_value = 0.9
    scene.world = world

    def add_dir(name, pos3, energy, color):
        ld = bpy.data.lights.new(name, 'SUN')
        ld.energy = energy
        ld.color = color
        lo = bpy.data.objects.new(name, ld)
        p_bl = Vector((pos3[0], -pos3[2], pos3[1]))
        lo.location = p_bl
        lo.rotation_euler = (-p_bl).to_track_quat('-Z', 'Y').to_euler()
        scene.collection.objects.link(lo)

    add_dir('Key', (-1.3, 2.2, 0.9), 2.8, (1.0, 0.88, 0.72))
    add_dir('Fill', (1.6, -0.4, 1.2), 0.7, (0.75, 0.72, 0.68))
    add_dir('Rim', (1.7, 0.9, -1.6), 1.8, (1.0, 0.92, 0.78))


def eval_bvh_contacts(arm_obj, arm_meshes, ref_map, include_mag=True, include_mag_new=False):
    """Return signed distance stats between hand verts and rifle/mag meshes."""
    deps = bpy.context.evaluated_depsgraph_get()
    bm_r = bmesh.new()
    parts = ['Body', 'Trigger', 'Charge', 'BoltRelease']
    if include_mag:
        parts.append('Mag')
    if include_mag_new:
        parts.append('MagNew')
    for n in parts:
        o = ref_map[n]
        mt = o.to_mesh()
        bt = bmesh.new()
        bt.from_mesh(mt)
        bmesh.ops.transform(bt, matrix=o.matrix_world, verts=bt.verts)
        mt2 = bpy.data.meshes.new('_tmp_bvh')
        bt.to_mesh(mt2)
        bt.free()
        bm_r.from_mesh(mt2)
        bpy.data.meshes.remove(mt2)
        o.to_mesh_clear()
    bm_r.normal_update()
    bvh = BVHTree.FromBMesh(bm_r)

    min_l, min_r = 1e9, 1e9
    max_near_l, max_near_r = -1e9, -1e9
    pen_l, pen_r = 0, 0
    for obj in arm_meshes:
        if obj.name not in ('ArmSkin', 'ArmGlove'):
            continue
        ev = obj.evaluated_get(deps)
        mesh = ev.to_mesh()
        vgs = [vg.name for vg in obj.vertex_groups]
        hand_l = {i for i, n in enumerate(vgs) if n.endswith('_l') and not n.startswith(('upperarm', 'lowerarm'))}
        hand_r = {i for i, n in enumerate(vgs) if n.endswith('_r') and not n.startswith(('upperarm', 'lowerarm'))}
        for v in mesh.vertices:
            is_l = any(g.group in hand_l and g.weight > 0.25 for g in v.groups)
            is_r = any(g.group in hand_r and g.weight > 0.25 for g in v.groups)
            if not (is_l or is_r):
                continue
            loc, nrm, _, dist = bvh.find_nearest(v.co)
            if loc is None or dist > 0.03:
                continue
            s = (v.co - loc).dot(nrm)
            if is_l:
                min_l = min(min_l, s)
                if dist < 0.015:
                    max_near_l = max(max_near_l, s)
                if s < -0.0025:
                    pen_l += 1
            if is_r:
                min_r = min(min_r, s)
                if dist < 0.015:
                    max_near_r = max(max_near_r, s)
                if s < -0.0025:
                    pen_r += 1
        ev.to_mesh_clear()
    bm_r.free()
    return {
        'l_min_mm': round(min_l * 1000.0, 2) if min_l < 1e8 else 999.0,
        'l_max_mm': round(max_near_l * 1000.0, 2) if max_near_l > -1e8 else 999.0,
        'l_pen25': pen_l,
        'r_min_mm': round(min_r * 1000.0, 2) if min_r < 1e8 else 999.0,
        'r_max_mm': round(max_near_r * 1000.0, 2) if max_near_r > -1e8 else 999.0,
        'r_pen25': pen_r,
    }


def check_clip_every_frame(arm_obj, arm_meshes, ref_map, track_name, max_frame, mag_off_range=None, mag_new_range=None):
    """Evaluate an NLA clip on every integer frame and report worst hand-gun / mag-hand BVH numbers."""
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = (tr.name != track_name)
    worst_l = 1e9
    worst_r = 1e9
    max_pen_l = 0
    max_pen_r = 0
    bad_frames = []
    for f in range(0, int(max_frame) + 1):
        bpy.context.scene.frame_set(f)
        p = f / max_frame
        inc_mag = not (mag_off_range and mag_off_range[0] <= p <= mag_off_range[1])
        inc_mn = bool(mag_new_range and mag_new_range[0] <= p <= mag_new_range[1])
        ref_map['Mag'].hide_viewport = not inc_mag
        ref_map['MagNew'].hide_viewport = not inc_mn
        sync_ref_rifle(arm_obj, ref_map)
        st = eval_bvh_contacts(arm_obj, arm_meshes, ref_map, include_mag=inc_mag, include_mag_new=inc_mn)
        worst_l = min(worst_l, st['l_min_mm'])
        worst_r = min(worst_r, st['r_min_mm'])
        max_pen_l = max(max_pen_l, st['l_pen25'])
        max_pen_r = max(max_pen_r, st['r_pen25'])
        if st['l_min_mm'] < -2.8 or st['r_min_mm'] < -2.8:
            bad_frames.append((f, round(p, 3), st['l_min_mm'], st['r_min_mm']))
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = True
    print(f'Clip {track_name:16s} (every frame): L_min={worst_l:+.2f}mm (max>2.5mm verts={max_pen_l}), R_min={worst_r:+.2f}mm (max>2.5mm verts={max_pen_r})')
    if bad_frames:
        print(f'  frames < -2.8mm: {bad_frames}')


def render_reload_strip(scene, arm_obj, ref_map, track_name, max_frame, out_path, mag_off_range, mag_new_range):
    """Render a 6-frame horizontal/grid strip (3x2 at 640x360) for visual reload review."""
    os.makedirs(SHOT_DIR, exist_ok=True)
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = (tr.name != track_name)
    scene.render.resolution_x = 640
    scene.render.resolution_y = 360
    scene.cycles.samples = 14

    fracs = [0.06, 0.20, 0.38, 0.54, 0.68, 0.86] if track_name == 'reload_tactical' else [0.06, 0.16, 0.36, 0.50, 0.78, 0.90]
    tiles = []
    tmp_dir = os.path.join(SHOT_DIR, '_tmp_tiles')
    os.makedirs(tmp_dir, exist_ok=True)
    for i, p in enumerate(fracs):
        f = p * max_frame
        f_int = int(math.floor(f))
        bpy.context.scene.frame_set(f_int, subframe=float(f - f_int))
        inc_mag = not (mag_off_range[0] <= p <= mag_off_range[1])
        inc_mn = (mag_new_range[0] <= p <= mag_new_range[1])
        ref_map['Mag'].hide_render = not inc_mag
        ref_map['MagNew'].hide_render = not inc_mn
        sync_ref_rifle(arm_obj, ref_map)
        tile_path = os.path.join(tmp_dir, f'{track_name}_{i}.png')
        scene.render.filepath = tile_path
        bpy.ops.render.render(write_still=True)
        tiles.append(tile_path)

    # Assemble 3x2 grid using bpy.data.images
    imgs = [bpy.data.images.load(tp) for tp in tiles]
    import numpy as np
    rows = []
    for r in range(2):
        row_arrs = []
        for c in range(3):
            im = imgs[r * 3 + c]
            arr = np.array(im.pixels[:], dtype=np.float32).reshape((360, 640, 4))
            row_arrs.append(arr)
        rows.append(np.concatenate(row_arrs, axis=1))
    # Blender image pixels are bottom-to-top, so row 1 goes on top of row 0 in pixel array
    grid = np.concatenate([rows[1], rows[0]], axis=0)
    out_im = bpy.data.images.new('_strip', width=1920, height=720, alpha=True)
    out_im.pixels[:] = grid.ravel()
    out_im.filepath_raw = out_path
    out_im.file_format = 'PNG'
    out_im.save()
    bpy.data.images.remove(out_im)
    for im in imgs:
        bpy.data.images.remove(im)
    for tp in tiles:
        os.remove(tp)
    if os.path.isdir(tmp_dir) and not os.listdir(tmp_dir):
        os.rmdir(tmp_dir)
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = True


def make_glb_external_textures(glb_path, tex_dir):
    """Rewrite exported GLB so images reference external textures/*.webp cleanly."""
    with open(glb_path, 'rb') as f:
        magic, ver, length = struct.unpack('<III', f.read(12))
        assert magic == 0x46546C67 and ver == 2
        jlen, jtype = struct.unpack('<II', f.read(8))
        gltf = json.loads(f.read(jlen).decode('utf-8'))
        blen, btype = struct.unpack('<II', f.read(8))
        bin_data = f.read(blen)

    tex_files = sorted(
        (f for f in os.listdir(tex_dir) if f.startswith(('arms_', 'escapement_')) and f.endswith('.webp')),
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


def export_animated_glb(arm_obj, export_objs):
    """Export Armature + arms + escapement + 6 NLA animation clips to public/models/vaughn-arms.glb."""
    bpy.context.scene.frame_start = 0
    bpy.ops.object.select_all(action='DESELECT')
    arm_obj.hide_viewport = False
    arm_obj.select_set(True)
    for o in export_objs:
        o.hide_viewport = False
        o.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj

    bpy.ops.export_scene.gltf(
        filepath=ARMS_GLB,
        export_format='GLB',
        use_selection=True,
        export_apply=False,
        export_animations=True,
        export_animation_mode='ACTIONS',
        export_force_sampling=True,
        export_anim_slide_to_zero=True,
        export_optimize_animation_size=True,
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
    make_glb_external_textures(ARMS_GLB, OUT_TEX_DIR)
    print(f'Exported animated GLB: {ARMS_GLB} ({os.path.getsize(ARMS_GLB) / 1024:.1f} KB)')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--skip-strips', action='store_true')
    args, _ = parser.parse_known_args(sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else [])

    t0 = time.time()
    arm_obj, arm_meshes, esc_objs, ref_map = load_assets()
    lengths = add_weapon_bones(arm_obj)
    attach_ref_rifle_to_bones(ref_map)

    scene = bpy.context.scene
    setup_game_camera(scene)
    setup_render_lighting(scene)

    author_hold(arm_obj, lengths)
    author_idle(arm_obj, lengths)
    author_ads(arm_obj, lengths)
    author_sprint(arm_obj, lengths)
    author_reload_tactical(arm_obj, lengths)
    author_reload_empty(arm_obj, lengths)

    # Check HOLD contact stats
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = (tr.name != 'hold')
    bpy.context.scene.frame_set(0)
    ref_map['Mag'].hide_viewport = False
    ref_map['MagNew'].hide_viewport = True
    sync_ref_rifle(arm_obj, ref_map)
    hold_st = eval_bvh_contacts(arm_obj, arm_meshes, ref_map, include_mag=True, include_mag_new=False)
    print('HOLD BVH contact check:', hold_st)
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = False

    # Check every frame of hold, ads, and both reloads
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = (tr.name != 'ads')
    bpy.context.scene.frame_set(0)
    sync_ref_rifle(arm_obj, ref_map)
    print('ADS BVH contact check:', eval_bvh_contacts(arm_obj, arm_meshes, ref_map, include_mag=True, include_mag_new=False))
    for tr in arm_obj.animation_data.nla_tracks:
        tr.mute = False

    check_clip_every_frame(arm_obj, arm_meshes, ref_map, 'reload_tactical', 32.0, mag_off_range=(0.28, 0.64), mag_new_range=(0.38, 0.78))
    check_clip_every_frame(arm_obj, arm_meshes, ref_map, 'reload_empty', 47.0, mag_off_range=(0.14, 0.50), mag_new_range=(0.28, 0.58))

    # Export GLB (do NOT include Ref_* meshes)
    export_animated_glb(arm_obj, arm_meshes + esc_objs)

    if not args.skip_strips:
        # Hide Ref_* when not needed? No, keep Ref_* visible for Blender preview strips!
        render_reload_strip(
            scene, arm_obj, ref_map, 'reload_tactical', 32.0,
            os.path.join(SHOT_DIR, 'blender-reload-tactical.png'),
            mag_off_range=(0.28, 0.64), mag_new_range=(0.38, 0.78),
        )
        render_reload_strip(
            scene, arm_obj, ref_map, 'reload_empty', 47.0,
            os.path.join(SHOT_DIR, 'blender-reload-empty.png'),
            mag_off_range=(0.14, 0.50), mag_new_range=(0.28, 0.58),
        )
        print('Rendered blender reload review strips.')

    print(f'Done in {time.time() - t0:.1f}s')


if __name__ == '__main__':
    main()
