// Generates the low-poly glTF models used on the globe:
//   public/models/rocket.glb  generic two-stage rocket (origin at its centre, +Y up),
//                             with a "flame" node that the app scales to show/hide
//   public/models/pad.glb     launch mount, flame trench and service tower (origin at ground)
//   public/models/sats/*.glb  station, T-shaped station, flat-panel broadband sat, comsat,
//                             navigation sat, rocket body, debris (+X travel, +Y zenith)
//
// Units are metres. Run with `npm run models`.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models");

// ---------------------------------------------------------------------------
// Geometry helpers (flat-shaded triangles; each part gets one material)
// ---------------------------------------------------------------------------

class Part {
  constructor(material) {
    this.material = material;
    this.positions = [];
    this.normals = [];
  }
  tri(a, b, c) {
    const u = sub(b, a);
    const v = sub(c, a);
    const n = normalize(cross(u, v));
    this.positions.push(...a, ...b, ...c);
    this.normals.push(...n, ...n, ...n);
  }
  quad(a, b, c, d) {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (a) => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Revolves a profile of [radius, y] points around the Y axis. */
function lathe(part, profile, segments = 32, cx = 0, cz = 0) {
  for (let i = 0; i < profile.length - 1; i++) {
    const [r0, y0] = profile[i];
    const [r1, y1] = profile[i + 1];
    for (let s = 0; s < segments; s++) {
      const a0 = (s / segments) * Math.PI * 2;
      const a1 = ((s + 1) / segments) * Math.PI * 2;
      const p = (r, y, a) => [cx + r * Math.cos(a), y, cz + r * Math.sin(a)];
      // Counter-clockwise seen from outside for a profile that runs upwards.
      if (r0 === 0) part.tri(p(r0, y0, a0), p(r1, y1, a0), p(r1, y1, a1));
      else if (r1 === 0) part.tri(p(r0, y0, a0), p(r1, y1, a0), p(r0, y0, a1));
      else part.quad(p(r0, y0, a0), p(r1, y1, a0), p(r1, y1, a1), p(r0, y0, a1));
    }
  }
}

/** Axis-aligned box from min to max corner, optionally rotated about Y by `rotY`. */
function box(part, min, max, rotY = 0) {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  const c = Math.cos(rotY);
  const s = Math.sin(rotY);
  const r = ([x, y, z]) => [x * c + z * s, y, -x * s + z * c];
  const v = [
    [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
    [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
  ].map(r);
  part.quad(v[0], v[3], v[2], v[1]); // -z
  part.quad(v[4], v[5], v[6], v[7]); // +z
  part.quad(v[0], v[4], v[7], v[3]); // -x
  part.quad(v[1], v[2], v[6], v[5]); // +x
  part.quad(v[3], v[7], v[6], v[2]); // +y
  part.quad(v[0], v[1], v[5], v[4]); // -y
}

/** A beam of square cross-section `w` between two points. */
function beam(part, a, b, w) {
  const d = normalize(sub(b, a));
  const ref = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = normalize(cross(d, ref));
  const v = cross(d, u);
  const h = w / 2;
  const corner = (p, su, sv) => [
    p[0] + (u[0] * su + v[0] * sv) * h,
    p[1] + (u[1] * su + v[1] * sv) * h,
    p[2] + (u[2] * su + v[2] * sv) * h,
  ];
  const signs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  const A = signs.map(([su, sv]) => corner(a, su, sv));
  const B = signs.map(([su, sv]) => corner(b, su, sv));
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    part.quad(A[i], A[j], B[j], B[i]);
  }
  part.quad(A[3], A[2], A[1], A[0]);
  part.quad(B[0], B[1], B[2], B[3]);
}

// ---------------------------------------------------------------------------
// GLB writer
// ---------------------------------------------------------------------------

/**
 * nodes: [{ name, parts: Part[], translation?, scale? }]
 * materials: { key: { color: [r,g,b,a], metallic, roughness, emissive?, blend? } }
 */
function writeGlb(file, nodes, materials) {
  const matKeys = Object.keys(materials);
  const gltf = {
    asset: { version: "2.0", generator: "orbit-globe build-models" },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes: [],
    meshes: [],
    materials: matKeys.map((k) => {
      const m = materials[k];
      const mat = {
        name: k,
        pbrMetallicRoughness: {
          baseColorFactor: m.color,
          metallicFactor: m.metallic ?? 0,
          roughnessFactor: m.roughness ?? 0.7,
        },
        // Thin parts (fins, arms) are seen from both sides.
        doubleSided: true,
      };
      if (m.emissive) mat.emissiveFactor = m.emissive;
      if (m.blend) {
        mat.alphaMode = "BLEND";
      }
      return mat;
    }),
    accessors: [],
    bufferViews: [],
    buffers: [],
  };

  const chunks = [];
  let offset = 0;
  const pushView = (f32, target) => {
    const bytes = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
    gltf.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target });
    chunks.push(bytes);
    offset += bytes.length;
    return gltf.bufferViews.length - 1;
  };

  for (const node of nodes) {
    const primitives = [];
    for (const part of node.parts) {
      const pos = new Float32Array(part.positions);
      const nor = new Float32Array(part.normals);
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < pos.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k], pos[i + k]);
          max[k] = Math.max(max[k], pos[i + k]);
        }
      }
      const count = pos.length / 3;
      gltf.accessors.push({ bufferView: pushView(pos, 34962), componentType: 5126, count, type: "VEC3", min, max });
      const posAcc = gltf.accessors.length - 1;
      gltf.accessors.push({ bufferView: pushView(nor, 34962), componentType: 5126, count, type: "VEC3" });
      const norAcc = gltf.accessors.length - 1;
      primitives.push({
        attributes: { POSITION: posAcc, NORMAL: norAcc },
        material: matKeys.indexOf(part.material),
      });
    }
    gltf.meshes.push({ name: node.name, primitives });
    const n = { name: node.name, mesh: gltf.meshes.length - 1 };
    if (node.translation) n.translation = node.translation;
    gltf.nodes.push(n);
  }

  const bin = Buffer.concat(chunks);
  gltf.buffers.push({ byteLength: bin.length });

  const pad4 = (buf, fill) => {
    const extra = (4 - (buf.length % 4)) % 4;
    return extra ? Buffer.concat([buf, Buffer.alloc(extra, fill)]) : buf;
  };
  const json = pad4(Buffer.from(JSON.stringify(gltf)), 0x20);
  const binPadded = pad4(bin, 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + json.length + 8 + binPadded.length, 8);
  const chunkHeader = (len, type) => {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(len, 0);
    b.writeUInt32LE(type, 4);
    return b;
  };
  const out = Buffer.concat([
    header,
    chunkHeader(json.length, 0x4e4f534a), // JSON
    json,
    chunkHeader(binPadded.length, 0x004e4942), // BIN
    binPadded,
  ]);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out);
  console.log(`wrote ${file} (${(out.length / 1024).toFixed(1)} KiB)`);
}

// ---------------------------------------------------------------------------
// Rocket: ~70 m tall, 3.7 m wide, origin at the vertical centre.
// ---------------------------------------------------------------------------

function buildRocket() {
  const H = 35; // half height
  const R = 1.85;
  const white = new Part("white");
  const dark = new Part("dark");
  const metal = new Part("metal");
  const flame = new Part("flame");
  const flameCore = new Part("flameCore");

  // First stage and second stage, separated by a dark interstage band.
  lathe(white, [[0, -H], [R, -H], [R, 9]]);
  lathe(dark, [[R, 9], [R, 15]]);
  lathe(white, [[R, 15], [R, 23.5]]);
  // Payload fairing: flares out a little, then an ogive nose.
  const fairing = [[R, 23.5], [2.6, 25.5], [2.6, 29.5]];
  for (let i = 1; i <= 8; i++) {
    const t = i / 8;
    fairing.push([2.6 * Math.cos((t * Math.PI) / 2) ** 0.8, 29.5 + t * (H - 29.5)]);
  }
  fairing[fairing.length - 1][0] = 0;
  lathe(white, fairing);

  // A dark band near the base and a thin stripe up the side, for readability when it spins.
  lathe(dark, [[R + 0.02, -30], [R + 0.02, -27.5]]);
  box(dark, [R - 0.05, -27.5, -0.35], [R + 0.08, 8.5, 0.35]);

  // Four folded landing legs.
  for (let i = 0; i < 4; i++) {
    const a = Math.PI / 4 + (i * Math.PI) / 2;
    box(dark, [R - 0.1, -H + 0.3, -0.45], [R + 0.35, -H + 12, 0.45], a);
  }
  // Four fins near the top of the first stage.
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    box(metal, [R, 6.5, -0.12], [R + 1.1, 8.5, 0.12], a);
  }

  // Engine bells (one centre, six around).
  const bell = (cx, cz) => lathe(metal, [[0.25, -H], [0.42, -H - 0.8], [0.55, -H - 1.6], [0, -H - 1.6]], 12, cx, cz);
  bell(0, 0);
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    bell(Math.cos(a) * 1.15, Math.sin(a) * 1.15);
  }

  // Exhaust plume: separate node so the app can scale it to zero on the pad.
  lathe(flame, [[1.6, 0], [3.4, -8], [3.0, -22], [1.8, -40], [0, -58]], 24);
  lathe(flameCore, [[1.2, 0.2], [1.8, -5], [1.2, -14], [0, -22]], 16);

  return {
    nodes: [
      { name: "body", parts: [white, dark, metal] },
      { name: "flame", parts: [flame, flameCore], translation: [0, -H - 1.6, 0] },
    ],
    materials: {
      white: { color: [0.93, 0.93, 0.9, 1], roughness: 0.55 },
      dark: { color: [0.08, 0.08, 0.09, 1], roughness: 0.6 },
      metal: { color: [0.42, 0.43, 0.46, 1], metallic: 0.7, roughness: 0.35 },
      flame: { color: [1, 0.55, 0.15, 0.55], emissive: [1, 0.45, 0.1], blend: true },
      flameCore: { color: [1, 0.95, 0.75, 0.9], emissive: [1, 0.9, 0.6], blend: true },
    },
  };
}

// ---------------------------------------------------------------------------
// Pad: concrete apron, flame trench, launch mount and a lattice service tower.
// Origin at ground level, centred on where the rocket stands. +X is east.
// ---------------------------------------------------------------------------

function buildPad() {
  const concrete = new Part("concrete");
  const trench = new Part("trench");
  const steel = new Part("steel");
  const accent = new Part("accent");

  // Apron and mount. The rocket's base sits at y = MOUNT.
  const MOUNT = 6;
  box(concrete, [-45, 0, -45], [45, 0.4, 45]);
  box(trench, [-4, 0.41, -40], [4, 0.45, -6]); // trench opening, runs south
  box(concrete, [-6, 0.4, -6], [6, MOUNT - 0.6, 6]);
  box(steel, [-3.2, MOUNT - 0.6, -3.2], [3.2, MOUNT, 3.2]);
  box(trench, [-2.2, MOUNT - 0.59, -2.2], [2.2, MOUNT + 0.01, 2.2]);
  // Hold-down posts around the base.
  for (let i = 0; i < 4; i++) {
    const a = Math.PI / 4 + (i * Math.PI) / 2;
    const x = Math.cos(a) * 2.6;
    const z = Math.sin(a) * 2.6;
    box(steel, [x - 0.3, MOUNT, z - 0.3], [x + 0.3, MOUNT + 1.4, z + 0.3]);
  }

  // Service tower east of the rocket: 4 legs, 3.5 m square, 82 m tall.
  const tx = 10;
  const half = 1.75;
  const TOP = 82;
  const legs = [
    [tx - half, -half], [tx + half, -half], [tx + half, half], [tx - half, half],
  ];
  for (const [x, z] of legs) beam(steel, [x, 0.4, z], [x, TOP, z], 0.45);
  for (let y = 4; y < TOP; y += 6) {
    for (let i = 0; i < 4; i++) {
      const [x0, z0] = legs[i];
      const [x1, z1] = legs[(i + 1) % 4];
      beam(steel, [x0, y, z0], [x1, y, z1], 0.25);
      // Diagonal bracing up to the next level.
      if (y + 6 < TOP) beam(steel, [x0, y, z0], [x1, y + 6, z1], 0.18);
    }
  }
  box(steel, [tx - half - 0.3, TOP, -half - 0.3], [tx + half + 0.3, TOP + 0.5, half + 0.3]);
  // Lightning mast.
  beam(steel, [tx, TOP, 0], [tx, TOP + 14, 0], 0.3);
  box(accent, [tx - 0.4, TOP + 14, -0.4], [tx + 0.4, TOP + 14.8, 0.4]);

  // Crew/service access arm reaching to the upper stage, plus two umbilical arms.
  const RX = 1.9; // rocket radius + gap
  box(accent, [RX, MOUNT + 59, -1], [tx - half, MOUNT + 61.2, 1]);
  box(steel, [RX + 0.3, MOUNT + 22, -0.35], [tx - half, MOUNT + 22.7, 0.35]);
  box(steel, [RX + 0.3, MOUNT + 44, -0.35], [tx - half, MOUNT + 44.7, 0.35]);

  // Lighting towers at the apron corners.
  for (const [x, z] of [[-38, -38], [38, -38], [-38, 38]]) {
    beam(steel, [x, 0.4, z], [x, 40, z], 0.5);
    box(accent, [x - 1, 40, z - 1], [x + 1, 40.6, z + 1]);
  }

  return {
    nodes: [{ name: "pad", parts: [concrete, trench, steel, accent] }],
    materials: {
      concrete: { color: [0.62, 0.61, 0.58, 1], roughness: 0.95 },
      trench: { color: [0.05, 0.05, 0.05, 1], roughness: 1 },
      steel: { color: [0.34, 0.35, 0.37, 1], metallic: 0.5, roughness: 0.5 },
      accent: { color: [0.78, 0.22, 0.12, 1], roughness: 0.6 },
    },
    mountHeight: MOUNT,
  };
}

// ---------------------------------------------------------------------------
// Satellites. Convention: +X = direction of travel, +Y = away from Earth
// (zenith), +Z = cross-track. Units are metres.
// ---------------------------------------------------------------------------

/** Builds geometry with `build` into a scratch part, then rotates/translates it into `dst`. */
function place(dst, build, { axis = "y", at = [0, 0, 0] } = {}) {
  const tmp = new Part(dst.material);
  build(tmp);
  // Proper rotations mapping the local Y axis onto the requested axis.
  const rot = {
    y: ([x, y, z]) => [x, y, z],
    x: ([x, y, z]) => [y, -x, z],
    z: ([x, y, z]) => [x, -z, y],
    "-y": ([x, y, z]) => [-x, -y, z],
  }[axis];
  for (let i = 0; i < tmp.positions.length; i += 3) {
    const p = rot(tmp.positions.slice(i, i + 3));
    const n = rot(tmp.normals.slice(i, i + 3));
    dst.positions.push(p[0] + at[0], p[1] + at[1], p[2] + at[2]);
    dst.normals.push(...n);
  }
}

/** Closed cylinder of radius r and length len, centred on `at`, along `axis`. */
function cylinder(part, axis, at, r, len, segments = 20) {
  place(part, (t) => lathe(t, [[0, -len / 2], [r, -len / 2], [r, len / 2], [0, len / 2]], segments), { axis, at });
}

/** A solar wing: a thin panel in the X/Z plane with a frame, from z0 to z1. */
function solarWing(cells, frame, { x0, x1, z0, z1, y = 0, gaps = 0 }) {
  const t = 0.06;
  const zs = Math.min(z0, z1);
  const ze = Math.max(z0, z1);
  const n = gaps + 1;
  const seg = (ze - zs) / n;
  for (let i = 0; i < n; i++) {
    const a = zs + i * seg + (gaps ? 0.15 : 0);
    const b = zs + (i + 1) * seg - (gaps ? 0.15 : 0);
    box(cells, [x0, y - t, a], [x1, y + t, b]);
    // Frame rails along the long edges.
    box(frame, [x0 - 0.08, y - t - 0.02, a], [x0, y + t + 0.02, b]);
    box(frame, [x1, y - t - 0.02, a], [x1 + 0.08, y + t + 0.02, b]);
  }
}

const SAT_MATERIALS = {
  cells: { color: [0.1, 0.16, 0.32, 1], metallic: 0.55, roughness: 0.22 },
  cellsGold: { color: [0.72, 0.52, 0.2, 1], metallic: 0.6, roughness: 0.3 },
  frame: { color: [0.78, 0.79, 0.8, 1], metallic: 0.8, roughness: 0.3 },
  foil: { color: [0.86, 0.66, 0.24, 1], metallic: 0.85, roughness: 0.28 },
  white: { color: [0.9, 0.9, 0.88, 1], roughness: 0.6 },
  grey: { color: [0.45, 0.46, 0.48, 1], metallic: 0.5, roughness: 0.45 },
  dark: { color: [0.12, 0.12, 0.13, 1], metallic: 0.3, roughness: 0.5 },
};

function sat(name, build) {
  const parts = Object.fromEntries(Object.keys(SAT_MATERIALS).map((k) => [k, new Part(k)]));
  build(parts);
  const used = Object.values(parts).filter((p) => p.positions.length);
  const materials = Object.fromEntries(used.map((p) => [p.material, SAT_MATERIALS[p.material]]));
  writeGlb(join(outDir, "sats", `${name}.glb`), [{ name, parts: used }], materials);
}

// Large modular station: long truss across track, eight big solar wings at its
// ends, a chain of pressurised modules along the direction of travel.
sat("station", ({ cellsGold, cells, frame, white, grey }) => {
  box(grey, [-1.6, -1.6, -54], [1.6, 1.6, 54]); // main truss
  for (let z = -52; z <= 52; z += 4) box(frame, [-1.75, -1.75, z - 0.25], [1.75, 1.75, z + 0.25]);
  for (const side of [-1, 1]) {
    for (const zc of [38, 50]) {
      const z = side * zc;
      box(grey, [-0.5, -0.5, z - 0.6], [0.5, 0.5, z + 0.6]);
      // Each assembly: two wings fore and aft, 34 m long, 11.5 m wide.
      solarWing(cellsGold, frame, { x0: 1, x1: 35, z0: z - 5.8, z1: z + 5.8, gaps: 1 });
      solarWing(cellsGold, frame, { x0: -35, x1: -1, z0: z - 5.8, z1: z + 5.8, gaps: 1 });
      box(frame, [-35, -0.2, z - 0.2], [35, 0.2, z + 0.2]); // mast
    }
    // Radiators hanging below the truss.
    for (const zc of [16, 22]) box(white, [-1.5, -16, side * zc - 0.15], [1.5, -2, side * zc + 0.15]);
  }
  // Pressurised modules below the truss, running fore (+X) to aft (-X).
  const y = -5;
  cylinder(white, "x", [16, y, 0], 2.2, 9);
  cylinder(white, "x", [8, y, 0], 2.1, 8.5);
  cylinder(white, "x", [0, y, 0], 2.25, 5);
  cylinder(white, "x", [-8, y, 0], 2.05, 12.5);
  cylinder(white, "x", [-19, y, 0], 2.0, 13);
  cylinder(white, "x", [-28.5, y, 0], 1.3, 6);
  cylinder(white, "z", [21, y, 8], 2.2, 11); // lab sticking out to one side
  cylinder(white, "z", [21, y, -5], 2.2, 6.5); // and the other
  cylinder(white, "y", [21, y + 4, 0], 1.6, 4);
  box(grey, [-0.9, -3, -0.9], [0.9, 0, 0.9]); // truss mount
  // Smaller arrays on the aft service module.
  solarWing(cells, frame, { x0: -21, x1: -17, z0: 2.5, z1: 15 });
  solarWing(cells, frame, { x0: -21, x1: -17, z0: -15, z1: -2.5 });
});

// T-shaped station: core module along the direction of travel, two lab modules
// across it, each ending in a long flexible array.
sat("station-t", ({ cells, frame, white, grey }) => {
  cylinder(white, "x", [-3, 0, 0], 2.1, 10);
  cylinder(white, "x", [4.5, 0, 0], 1.4, 5);
  cylinder(white, "x", [8.5, 0, 0], 1.7, 3); // node
  for (const side of [-1, 1]) {
    cylinder(white, "z", [8.5, 0, side * 10.5], 2.1, 17.5);
    const z = side * 18.5;
    box(grey, [7.8, -0.6, z - 0.6], [9.2, 0.6, z + 0.6]);
    solarWing(cells, frame, { x0: 9.5, x1: 37, z0: z - 2.1, z1: z + 2.1 });
    solarWing(cells, frame, { x0: -20, x1: 7.5, z0: z - 2.1, z1: z + 2.1 });
  }
  // Core module arrays.
  solarWing(cells, frame, { x0: -6, x1: -3, z0: 2.4, z1: 12, y: 0 });
  solarWing(cells, frame, { x0: -6, x1: -3, z0: -12, z1: -2.4, y: 0 });
  cylinder(white, "x", [-9.5, 0, 0], 1.4, 3);
  cylinder(white, "x", [-13.5, 0, 0], 1.6, 5); // visiting cargo ship
});

// Flat-panel broadband satellite: a slab bus with one long array.
sat("flat-panel", ({ cells, frame, grey, dark, white }) => {
  box(dark, [-1.4, -0.15, -0.7], [1.4, 0.15, 0.7]);
  box(grey, [-1.3, -0.17, -0.6], [1.3, -0.15, 0.6]); // phased-array face (Earth side)
  for (let i = -1; i <= 1; i++) box(white, [i * 0.8 - 0.25, -0.22, -0.25], [i * 0.8 + 0.25, -0.17, 0.25]);
  box(frame, [-0.08, -0.08, 0.7], [0.08, 0.08, 1.6]); // boom
  solarWing(cells, frame, { x0: -1.25, x1: 1.25, z0: 1.6, z1: 10.5, gaps: 3 });
});

// Communications satellite: gold-foil box, two three-panel wings, Earth-facing dish.
sat("comsat", ({ cells, frame, foil, white, grey }) => {
  box(foil, [-1, -1.5, -1], [1, 1.5, 1]);
  box(white, [-1.02, 1.2, -1.02], [1.02, 1.5, 1.02]); // radiator band
  for (const side of [-1, 1]) {
    box(frame, [-0.06, -0.06, side * 1], [0.06, 0.06, side * 2]); // yoke
    solarWing(cells, frame, { x0: -0.9, x1: 0.9, z0: side * 2, z1: side * 8.6, gaps: 2 });
  }
  // Dish on the Earth-facing side.
  const dish = [];
  for (let i = 0; i <= 8; i++) {
    const r = (i / 8) * 1.3;
    dish.push([r, -1.6 - (r * r) / 2.4]);
  }
  place(white, (t) => lathe(t, dish, 24), { axis: "y", at: [0.4, 0, 0] });
  box(grey, [0.35, -1.65, -0.05], [0.45, -1.5, 0.05]);
  cylinder(grey, "y", [-0.5, -1.75, 0.5], 0.12, 0.5, 8); // horn
  cylinder(grey, "y", [0.6, 1.9, -0.5], 0.05, 0.8, 6); // omni antenna
});

// Navigation satellite: boxy bus, Earth-facing antenna array of helices, two wings.
sat("gnss", ({ cells, frame, white, grey, foil }) => {
  box(white, [-1.2, -1.2, -1], [1.2, 1.2, 1]);
  box(foil, [-1.22, -0.6, -1.02], [1.22, 1.0, 1.02]);
  box(grey, [-1.1, -1.32, -0.9], [1.1, -1.2, 0.9]); // antenna panel
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const r = i % 2 ? 0.55 : 0.8;
    cylinder(white, "y", [Math.cos(a) * r, -1.62, Math.sin(a) * r * 0.9], 0.07, 0.6, 6);
  }
  for (const side of [-1, 1]) {
    box(frame, [-0.06, -0.06, side * 1], [0.06, 0.06, side * 1.8]);
    solarWing(cells, frame, { x0: -1.1, x1: 1.1, z0: side * 1.8, z1: side * 8.5, gaps: 2 });
  }
});

// Spent upper stage.
sat("rocket-body", ({ white, dark, grey }) => {
  cylinder(white, "x", [0, 0, 0], 1.85, 9, 24);
  cylinder(dark, "x", [4.8, 0, 0], 1.86, 0.6, 24);
  place(grey, (t) => lathe(t, [[0.4, 0], [0.9, -1.4], [1.1, -2.6], [0, -2.6]], 16), { axis: "x", at: [-4.5, 0, 0] });
});

// Debris: a crumpled chunk plus a torn panel. Seeded so the output is stable.
sat("debris", ({ grey, foil, cells, frame }) => {
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const t = (1 + Math.sqrt(5)) / 2;
  const v = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t],
    [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((p) => p.map((c) => c * (0.25 + rand() * 0.22)));
  const f = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6],
    [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  f.forEach(([a, b, c], i) => (i % 3 ? grey : foil).tri(v[a], v[b], v[c]));
  place(cells, (p) => box(p, [-0.5, -0.03, -0.35], [0.4, 0.03, 0.3], 0.5), { axis: "y", at: [0.7, 0.3, 0.2] });
  place(frame, (p) => box(p, [-0.03, -0.03, -0.6], [0.03, 0.03, 0.2]), { axis: "x", at: [-0.5, -0.4, 0.3] });
});

const rocket = buildRocket();
writeGlb(join(outDir, "rocket.glb"), rocket.nodes, rocket.materials);
const pad = buildPad();
writeGlb(join(outDir, "pad.glb"), pad.nodes, pad.materials);
