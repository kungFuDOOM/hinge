/*
 * SECOND HAND test court (greybox). Coordinates in metres; -z is "forward" from the start.
 * Each box: [timeline, kind, cx, cz, w (x), d (z), h, baseY]
 *   timeline: 'both' | 'then' | 'now'
 *
 * Route: YARD (movement + range, start in THEN) -> DOOR (open only in NOW) -> COURT with the
 * GATEHOUSE STAIR (half-flights alternate THEN / NOW / THEN, mission 2 set piece) -> TERRACE
 * -> the GAP (bridge stands only in THEN; NOW has two broken stubs) -> FAR PLATFORM.
 * Teaching spots: the DENIAL PAD (a THEN-only block on hazard stripes: stand there in NOW,
 * shift, get refused) and the CLEARANCE PILLARS (thin THEN-only pillars: shift inside one,
 * get pushed out < 0.6 m).
 */
export const BOUNDS = { minX: -13.6, maxX: 13.6, minZ: -49.6, maxZ: 41.6 };

const stairs = [];
// flight 1, THEN only: 5 steps of 0.3 m going -z along the left wall
for (let i = 0; i < 5; i++) stairs.push(['then', 'stair', -10, -1.5 - i, 3, 1, 0.3 * (i + 1)]);
stairs.push(['both', 'terrace', -10, -7.5, 3, 3, 1.5]); // landing 1
// flight 2, NOW only: 5 steps going +x
for (let i = 0; i < 5; i++) stairs.push(['now', 'stair', -8.05 + 0.9 * i, -7.5, 0.9, 3, 1.5 + 0.3 * (i + 1)]);
stairs.push(['both', 'terrace', -2.5, -7.5, 3, 3, 3.0]); // landing 2
// flight 3, THEN only: 5 steps going -z up to the terrace
for (let i = 0; i < 5; i++) stairs.push(['then', 'stair', -2.5, -9.5 - i, 3, 1, 3.0 + 0.3 * (i + 1)]);

const pillars = [];
for (let ix = 0; ix < 2; ix++) for (let iz = 0; iz < 3; iz++) pillars.push(['then', 'pillar', 7.5 + ix * 2.2, 29 + iz * 2.2, 0.4, 0.4, 3.2]);

export const LEVEL = [
  // shell
  ['both', 'floor', 0, 14, 28, 56, 1, -1], // yard + court floor, top at y=0
  ['both', 'terrace', 0, -19, 28, 10, 14.5, -10], // terrace, top 4.5
  ['both', 'terrace', 0, -43, 28, 14, 14.5, -10], // far platform, top 4.5
  ['both', 'pit', 0, -30, 28, 12, 1, -11], // pit floor at -10 (falling resets you)
  ['both', 'wall', -14.25, -4, 0.5, 92.5, 21, -10],
  ['both', 'wall', 14.25, -4, 0.5, 92.5, 21, -10],
  ['both', 'wall', 0, 42.25, 29, 0.5, 9, -1],
  ['both', 'wall', 0, -50.25, 29, 0.5, 21, -10],

  // door wall at z=0: the doorway is open in NOW, sealed by a lapis door in THEN
  ['both', 'wall', -7.6, 0, 12.8, 0.6, 5.5],
  ['both', 'wall', 7.6, 0, 12.8, 0.6, 5.5],
  ['both', 'accent', 0, 0, 2.4, 0.6, 2.5, 3.0], // lintel
  ['then', 'door', 0, 0, 2.4, 0.3, 3.0],

  // yard: movement toys (both timelines)
  ['both', 'crate', -4, 30, 1, 1, 1],
  ['both', 'crate', -5.1, 30, 1, 1, 1],
  ['both', 'crate', -4.55, 30, 1, 1, 1, 1],
  ['both', 'accent', -9.5, 35, 2, 2, 0.5],
  ['both', 'accent', -9.5, 32.5, 2, 2, 1.0],
  ['both', 'accent', -9.5, 30, 2, 2, 1.5],
  ['both', 'wall', -3.5, 21, 4, 0.5, 1.1], // low cover, off the centre lane
  ['both', 'crate', 3, 12, 1.2, 1.2, 1.2],
  // yard: one-timeline geometry
  ['then', 'crate', -10.5, 20, 2, 1.2, 1.0], // market stall (THEN)
  ['then', 'crate', -10.5, 23, 2, 1.2, 1.0],
  ['now', 'rubble', -6, 16, 2.5, 1.5, 0.6], // collapse rubble (NOW)
  ['now', 'rubble', 5, 24, 1.6, 1.6, 0.9],
  ['now', 'rubble', 1.5, 6, 3, 1, 0.5],
  ...pillars,
  ['then', 'accent', 9, 18, 2.6, 2.6, 3], // the DENIAL block: solid in THEN, nothing in NOW

  // court
  ['both', 'crate', 6, -4, 1, 1, 1],
  ['both', 'crate', 7.1, -4.3, 1, 1, 1],
  ['then', 'wall', 5, -8, 6, 0.5, 3], // THEN-only wall
  ['now', 'rubble', 10, -2, 1.5, 1.5, 2.5], // NOW-only scaffold tower
  ...stairs,

  // the gap: bridge in THEN only; NOW keeps two broken stubs
  ['then', 'bridge', 0, -30, 3, 12, 0.4, 4.1],
  ['now', 'rubble', 0, -24.75, 3, 1.5, 0.4, 4.1],
  ['now', 'rubble', 0.2, -35.4, 3, 1.2, 0.4, 4.1],

  // far platform dressing
  ['both', 'accent', -6, -44, 1, 1, 3, 4.5],
  ['both', 'accent', 6, -44, 1, 1, 3, 4.5],
];

/** [lines, x, y, z, rotationY, width] */
export const SIGNS = [
  [['SECOND HAND TEST COURT', 'Q · MOUSE4 · LB  =  SHIFT'], -13.98, 2.4, 33, Math.PI / 2],
  [['SEALED IN THEN', 'OPEN IN NOW'], -3.6, 2.2, 0.31, 0],
  [['DENIAL TEST', 'STAND ON THE STRIPES IN NOW', 'THEN SHIFT'], 13.98, 2.2, 18, -Math.PI / 2],
  [['CLEARANCE PILLARS', 'SHIFT INSIDE ONE FROM NOW'], 13.98, 2.2, 31, -Math.PI / 2],
  [['THE STAIR ALTERNATES', 'SHIFT ON EACH LANDING'], 4, 2.6, -13.98, 0],
  [['THE BRIDGE STANDS IN THEN'], 5.5, 6.0, -22.5, 0, 3.6],
  [['FAR PLATFORM', 'SPAM-SHIFT HERE'], 0, 6.5, -49.98, 0],
];

/** Shared floor stripes: [x, z, w, d, y] */
export const HAZARDS = [[9, 18, 3.2, 3.2]];

/** Where a fall puts you back. */
export const CHECKPOINTS = [
  { minZ: -36, pos: [0, 4.5, -17], yaw: 0 },
  { minZ: -1e9, pos: [0, 4.5, -40], yaw: 0 },
];

/** Target dummies: [x, z, timeline, strafe amplitude, baseY] */
export const DUMMIES = [
  [-8, 10, 'both', 0], [-4.5, 5, 'both', 0], [-11, 4, 'both', 0], [-7, 12.5, 'both', 2.2],
  [8, -11, 'then', 0], [3, -11, 'now', 0],
  [-4, -46, 'both', 0, 4.5], [4, -46, 'both', 1.5, 4.5],
];
