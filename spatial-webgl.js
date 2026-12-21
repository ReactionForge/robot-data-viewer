/* 3588 WebGL PBR UMI Gripper + Official HTC Vive Tracker 3.0 Renderer (100% offline, articulated jaws). */
(function (global) {
  'use strict';

  const M = global.NeoteSpatialMath;
  const MOUNT_TILT = (45 * Math.PI) / 180;
  const MC = Math.cos(MOUNT_TILT);
  const MS = Math.sin(MOUNT_TILT);
  const UmiMat = { Body: 0, Metal: 1, Pod: 2, Puck: 3, Dimple: 4, Lens: 5, Badge: 6, Accent: 7, Pad: 8, Bolt: 9 };

  function puckToUmi(p) {
    return [MC * p[0] - MS * p[2], p[1], MS * p[0] + MC * p[2]];
  }

  function pushFlatPoly(b, pts, mat, jaw = 0) {
    const n = pts.length;
    if (n < 3) return;
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) { cx += pts[i][0]; cy += pts[i][1]; cz += pts[i][2]; }
    cx /= n; cy /= n; cz /= n;
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < n; i++) {
      const a = pts[i], c = pts[(i + 1) % n];
      const ax = a[0] - cx, ay = a[1] - cy, az = a[2] - cz;
      const dx = c[0] - cx, dy = c[1] - cy, dz = c[2] - cz;
      nx += ay * dz - az * dy; ny += az * dx - ax * dz; nz += ax * dy - ay * dx;
    }
    const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
    nx *= inv; ny *= inv; nz *= inv;
    const base = b.pos.length / 3;
    if (n <= 4) {
      for (const p of pts) { b.pos.push(p[0], p[1], p[2]); b.norm.push(nx, ny, nz); b.mat.push(mat); b.jaw.push(jaw); }
      for (let i = 1; i + 1 < n; i++) b.idx.push(base, base + i, base + i + 1);
    } else {
      b.pos.push(cx, cy, cz); b.norm.push(nx, ny, nz); b.mat.push(mat); b.jaw.push(jaw);
      for (const p of pts) { b.pos.push(p[0], p[1], p[2]); b.norm.push(nx, ny, nz); b.mat.push(mat); b.jaw.push(jaw); }
      for (let i = 0; i < n; i++) b.idx.push(base, base + 1 + i, base + 1 + ((i + 1) % n));
    }
  }

  function addSmoothLoft(b, rings, mat, capBottom = true, capTop = true, creaseSide = false, jaw = 0) {
    const m = rings.length, n = rings[0].length;
    if (creaseSide) {
      for (let r = 0; r + 1 < m; r++)
        for (let i = 0; i < n; i++) {
          const ni = (i + 1) % n;
          pushFlatPoly(b, [rings[r][i], rings[r][ni], rings[r + 1][ni], rings[r + 1][i]], mat, jaw);
        }
    } else {
      const base = b.pos.length / 3, accN = new Float32Array(m * n * 3);
      for (let r = 0; r < m; r++)
        for (let i = 0; i < n; i++) { const p = rings[r][i]; b.pos.push(p[0], p[1], p[2]); b.mat.push(mat); b.jaw.push(jaw); }
      const accum = (a, c, d) => {
        const ax = b.pos[(base + a) * 3], ay = b.pos[(base + a) * 3 + 1], az = b.pos[(base + a) * 3 + 2];
        const cx = b.pos[(base + c) * 3], cy = b.pos[(base + c) * 3 + 1], cz = b.pos[(base + c) * 3 + 2];
        const dx = b.pos[(base + d) * 3], dy = b.pos[(base + d) * 3 + 1], dz = b.pos[(base + d) * 3 + 2];
        const e1x = cx - ax, e1y = cy - ay, e1z = cz - az, e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        for (const k of [a, c, d]) { accN[k * 3] += nx; accN[k * 3 + 1] += ny; accN[k * 3 + 2] += nz; }
        b.idx.push(base + a, base + c, base + d);
      };
      for (let r = 0; r + 1 < m; r++)
        for (let i = 0; i < n; i++) {
          const ni = (i + 1) % n, v00 = r * n + i, v01 = r * n + ni, v10 = (r + 1) * n + i, v11 = (r + 1) * n + ni;
          accum(v00, v01, v11); accum(v00, v11, v10);
        }
      for (let k = 0; k < m * n; k++) {
        const nx = accN[k * 3], ny = accN[k * 3 + 1], nz = accN[k * 3 + 2], inv = 1 / (Math.hypot(nx, ny, nz) || 1);
        b.norm.push(nx * inv, ny * inv, nz * inv);
      }
    }
    if (capBottom) pushFlatPoly(b, [...rings[0]].reverse(), mat, jaw);
    if (capTop) pushFlatPoly(b, rings[m - 1], mat, jaw);
  }

  function roundedRectRing(x0, x1, y0, y1, z, radius, cornerSteps = 3) {
    const r = Math.min(radius, (x1 - x0) * 0.45, (y1 - y0) * 0.45);
    const corners = [[x1 - r, y0 + r, -Math.PI / 2], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, Math.PI / 2], [x0 + r, y0 + r, Math.PI]];
    const out = [];
    for (const [cx, cy, a0] of corners)
      for (let s = 0; s <= cornerSteps; s++) {
        const a = a0 + (s / cornerSteps) * (Math.PI / 2);
        out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, z]);
      }
    return out;
  }

  function trapezoidRing(xBack, xFront, yHalfBack, yHalfFront, z, r) {
    const out = [];
    const corners = [[xFront - r, -yHalfFront + r, -Math.PI / 2], [xFront - r, yHalfFront - r, 0], [xBack + r, yHalfBack - r, Math.PI / 2], [xBack + r, -yHalfBack + r, Math.PI]];
    for (const [cx, cy, a0] of corners)
      for (let s = 0; s <= 3; s++) {
        const a = a0 + (s / 3) * (Math.PI / 2);
        out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, z]);
      }
    return out;
  }

  function superEllipseRing(cx, cy, z, rx, ry, exp, segs) {
    const out = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
      out.push([cx + Math.sign(ca) * Math.abs(ca) ** exp * rx, cy + Math.sign(sa) * Math.abs(sa) ** exp * ry, z]);
    }
    return out;
  }

  function addBar(b, xA, yA, xB, yB, hw, z0, z1, mat) {
    const dx = xB - xA, dy = yB - yA, inv = 1 / (Math.hypot(dx, dy) || 1);
    const nx = -dy * inv * hw, ny = dx * inv * hw;
    addSmoothLoft(b, [
      [[xA - nx, yA - ny, z0], [xB - nx, yB - ny, z0], [xB + nx, yB + ny, z0], [xA + nx, yA + ny, z0]],
      [[xA - nx, yA - ny, z1], [xB - nx, yB - ny, z1], [xB + nx, yB + ny, z1], [xA + nx, yA + ny, z1]]
    ], mat, true, true, true, 0);
  }

  function addCylinderZ(b, cx, cy, z0, z1, r, segs, mat, jaw = 0) {
    addSmoothLoft(b, [superEllipseRing(cx, cy, z0, r, r, 1, segs), superEllipseRing(cx, cy, z1, r, r, 1, segs)], mat, true, true, false, jaw);
  }

  function decodeTrackerPuckBinary(raw) {
    if (!raw || raw.byteLength < 12) return null;
    const view = new DataView(raw);
    if (view.getUint32(0, true) !== 0x5055434b) return null;
    const vCount = view.getUint32(4, true), iCount = view.getUint32(8, true);
    let off = 12;
    const posBytes = vCount * 6, normBytes = vCount * 3, aoBytes = vCount;
    const pad = (off + posBytes + normBytes + aoBytes) % 2, idxBytes = iCount * 2;
    if (off + posBytes + normBytes + aoBytes + pad + idxBytes > raw.byteLength) return null;
    const positions = new Float32Array(vCount * 3), posI16 = new Int16Array(raw, off, vCount * 3);
    for (let i = 0; i < posI16.length; i++) positions[i] = posI16[i] * 1e-5;
    off += posBytes;
    const normals = new Float32Array(vCount * 3), normI8 = new Int8Array(raw, off, vCount * 3);
    for (let i = 0; i < normI8.length; i++) normals[i] = normI8[i] / 127;
    off += normBytes;
    const ao = new Float32Array(vCount), aoU8 = new Uint8Array(raw, off, vCount);
    for (let i = 0; i < vCount; i++) ao[i] = aoU8[i] / 255;
    off += aoBytes + pad;
    const materials = new Float32Array(vCount); materials.fill(UmiMat.Puck);
    const jaws = new Float32Array(vCount);
    const indices = new Uint16Array(raw.slice(off, off + idxBytes));
    return { positions, normals, materials, ao, jaws, indices, vertexCount: vCount, indexCount: iCount };
  }

  function decodeBase64ToBuffer(b64) {
    if (!b64) return null;
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(b64, 'base64');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    }
    const bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function buildUmiGripperBuffers() {
    const b = { pos: [], norm: [], mat: [], jaw: [], idx: [] };
    addSmoothLoft(b, [
      superEllipseRing(-0.005, 0, -0.161, 0.0170, 0.0155, 0.76, 18),
      superEllipseRing(-0.005, 0, -0.155, 0.0195, 0.0175, 0.76, 18),
      superEllipseRing(-0.006, 0, -0.138, 0.0200, 0.0180, 0.78, 18),
      superEllipseRing(-0.008, 0, -0.116, 0.0208, 0.0185, 0.80, 18),
      superEllipseRing(-0.007, 0, -0.095, 0.0195, 0.0182, 0.78, 18),
      superEllipseRing(-0.006, 0, -0.080, 0.0185, 0.0182, 0.76, 18),
      superEllipseRing(-0.005, 0, -0.068, 0.0220, 0.0200, 0.74, 18)
    ], UmiMat.Body);
    addSmoothLoft(b, [
      trapezoidRing(-0.028, 0.030, 0.050, 0.061, -0.058, 0.008),
      trapezoidRing(-0.034, 0.034, 0.054, 0.065, -0.053, 0.009),
      trapezoidRing(-0.034, 0.034, 0.054, 0.065, -0.041, 0.009),
      trapezoidRing(-0.030, 0.031, 0.051, 0.061, -0.035, 0.008),
      trapezoidRing(-0.024, 0.026, 0.046, 0.055, -0.033, 0.007)
    ], UmiMat.Body);
    addSmoothLoft(b, [
      roundedRectRing(-0.012, 0.031, -0.056, 0.056, -0.075, 0.006, 2),
      roundedRectRing(-0.012, 0.031, -0.056, 0.056, -0.056, 0.006, 2)
    ], UmiMat.Pad, true, true, false);
    for (const s of [-1, 1]) {
      const [py0, py1] = s > 0 ? [0.026, 0.050] : [-0.050, -0.026];
      addSmoothLoft(b, [
        roundedRectRing(0.021, 0.045, py0 + 0.002, py1 - 0.002, -0.108, 0.004, 2),
        roundedRectRing(0.019, 0.047, py0, py1, -0.103, 0.004, 2),
        roundedRectRing(0.019, 0.047, py0, py1, -0.076, 0.004, 2)
      ], UmiMat.Pod);
      const [fy0, fy1] = s > 0 ? [0.026, 0.064] : [-0.064, -0.026];
      addSmoothLoft(b, [roundedRectRing(0.016, 0.048, fy0, fy1, -0.079, 0.002, 1), roundedRectRing(0.016, 0.048, fy0, fy1, -0.074, 0.002, 1)], UmiMat.Pod, true, true, true);
      addBar(b, 0.002, 0.061 * s, 0.052, 0.078 * s, 0.0042, -0.075, -0.055, UmiMat.Metal);
      addBar(b, 0.027, 0.041 * s, 0.049, 0.056 * s, 0.0045, -0.075, -0.055, UmiMat.Metal);
      const platePts = z => { const p = [[0.046, 0.050 * s, z], [0.065, 0.050 * s, z], [0.064, 0.073 * s, z], [0.053, 0.080 * s, z]]; return s > 0 ? p : p.reverse(); };
      addSmoothLoft(b, [platePts(-0.076), platePts(-0.054)], UmiMat.Metal, true, true, true, s);
      const [hy0, hy1] = s > 0 ? [0.051, 0.070] : [-0.070, -0.051];
      addSmoothLoft(b, [roundedRectRing(0.056, 0.067, hy0, hy1, -0.076, 0.002, 1), roundedRectRing(0.056, 0.067, hy0, hy1, -0.054, 0.002, 1)], UmiMat.Bolt, true, true, true, s);
      addCylinderZ(b, 0.053, 0.077 * s, -0.0775, -0.0525, 0.0034, 10, UmiMat.Bolt, s);
      addCylinderZ(b, 0.051, 0.057 * s, -0.077, -0.053, 0.0022, 8, UmiMat.Bolt, s);
      addCylinderZ(b, 0.060, 0.062 * s, -0.077, -0.053, 0.0019, 8, UmiMat.Bolt, s);
      const bladeRing = (x, yIn, yOut, halfH) => {
        const zC = -0.065, [ya, yb] = s > 0 ? [yIn, yOut] : [-yOut, -yIn];
        return [[x, ya, zC - halfH * 0.9], [x, yb - 0.0015, zC - halfH], [x, yb, zC - halfH * 0.45], [x, yb, zC + halfH * 0.45], [x, yb - 0.0015, zC + halfH], [x, ya, zC + halfH * 0.9], [x, ya, zC]];
      };
      addSmoothLoft(b, [
        bladeRing(0.064, 0.049, 0.068, 0.0110), bladeRing(0.074, 0.049, 0.065, 0.0105),
        bladeRing(0.085, 0.049, 0.060, 0.0092), bladeRing(0.095, 0.048, 0.056, 0.0070),
        bladeRing(0.101, 0.047, 0.052, 0.0044), bladeRing(0.104, 0.045, 0.049, 0.0022)
      ], UmiMat.Metal, true, true, false, s);
      const [gA, gB] = s > 0 ? [0.0475, 0.0495] : [-0.0495, -0.0475];
      addSmoothLoft(b, [roundedRectRing(0.067, 0.099, gA, gB, -0.072, 0.001, 1), roundedRectRing(0.067, 0.099, gA, gB, -0.058, 0.001, 1)], UmiMat.Pad, true, true, true, s);
    }
    addSmoothLoft(b, [
      roundedRectRing(-0.024, 0.032, -0.036, 0.036, -0.035, 0.009, 3),
      roundedRectRing(-0.021, 0.036, -0.032, 0.032, -0.026, 0.008, 3),
      roundedRectRing(-0.018, 0.038, -0.029, 0.029, -0.019, 0.007, 3),
      roundedRectRing(-0.016, 0.034, -0.026, 0.026, -0.014, 0.006, 3),
      roundedRectRing(-0.019, 0.019, -0.021, 0.021, -0.001, 0.006, 3).map(p => puckToUmi([p[0], p[1], -0.001]))
    ], UmiMat.Body);
    const addFrontRing = (x, cz, r, segs) => {
      const out = [];
      for (let i = 0; i < segs; i++) { const a = (i / segs) * Math.PI * 2; out.push([x, Math.cos(a) * r, cz + Math.sin(a) * r]); }
      return out;
    };
    addSmoothLoft(b, [addFrontRing(0.0355, -0.021, 0.0098, 16), addFrontRing(0.0380, -0.021, 0.0082, 16)], UmiMat.Pod, false, true);
    addSmoothLoft(b, [addFrontRing(0.0376, -0.021, 0.0072, 16), addFrontRing(0.0398, -0.021, 0.0046, 16)], UmiMat.Lens, false, true);
    pushFlatPoly(b, [[0.0348, -0.010, -0.0115], [0.0348, 0.010, -0.0115], [0.0315, 0.010, -0.0075], [0.0315, -0.010, -0.0075]], UmiMat.Badge);
    pushFlatPoly(b, [[0.0320, -0.0115, -0.0072], [0.0320, 0.0115, -0.0072], [0.0298, 0.0115, -0.0048], [0.0298, -0.0115, -0.0048]], UmiMat.Accent);
    pushFlatPoly(b, [puckToUmi([-0.0078, 0, 0.0230]), puckToUmi([0.0062, -0.0070, 0.0230]), puckToUmi([0.0062, 0.0070, 0.0230])], UmiMat.Accent);

    const vCount = b.pos.length / 3, positions = new Float32Array(vCount * 3), normals = new Float32Array(vCount * 3);
    for (let i = 0; i < vCount; i++) {
      const o = i * 3;
      const hp = M.umiToTrackerHead([b.pos[o], b.pos[o + 1], b.pos[o + 2]]);
      const hn = M.umiToTrackerHead([b.norm[o], b.norm[o + 1], b.norm[o + 2]]);
      positions[o] = hp[0]; positions[o + 1] = hp[1]; positions[o + 2] = hp[2];
      normals[o] = hn[0]; normals[o + 1] = hn[1]; normals[o + 2] = hn[2];
    }
    const ao = new Float32Array(vCount); ao.fill(1);
    return { positions, normals, materials: new Float32Array(b.mat), ao, jaws: new Float32Array(b.jaw), indices: new Uint16Array(b.idx), vertexCount: vCount, indexCount: b.idx.length };
  }

  const VERT_SRC = `
precision highp float;
attribute vec3 aPos;
attribute vec3 aNorm;
attribute float aMat;
attribute float aAo;
attribute float aJaw;
uniform vec3 uObjPos;
uniform mat3 uObjRot;
uniform float uJawSlide;
uniform vec3 uCamCenter;
uniform float uCamRadius;
uniform float uCamScale;
uniform vec2 uViewport;
uniform vec4 uCamTrig;
varying vec3 vWorldNorm;
varying float vMat;
varying float vAo;
void main() {
  vec3 lp = aPos;
  lp.x -= aJaw * uJawSlide;
  vec3 wp = uObjPos + uObjRot * lp;
  vWorldNorm = normalize(uObjRot * aNorm);
  vMat = aMat;
  vAo = aAo;
  vec3 d = wp - uCamCenter;
  float cy = uCamTrig.x, sy = uCamTrig.y, ct = uCamTrig.z, st = uCamTrig.w;
  float radial = d.x * cy + d.y * sy;
  float depth = radial * ct + d.z * st;
  float wClip = max(0.05, 1.0 - depth / (uCamRadius * 8.0));
  float clipX = (2.0 * uCamScale / uViewport.x) * (-d.x * sy + d.y * cy);
  float clipY = -0.04 * wClip + (2.0 * uCamScale / uViewport.y) * (d.z * ct - radial * st);
  float clipZ = (-depth / (uCamRadius * 4.0)) * wClip;
  gl_Position = vec4(clipX, clipY, clipZ, wClip);
}`;

  const FRAG_SRC = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec3 uCamDir;
uniform vec3 uAccent;
uniform float uLedBoost;
varying vec3 vWorldNorm;
varying float vMat;
varying float vAo;
vec3 sampleStudioEnv(vec3 R, float rough) {
  float soft = mix(0.06, 0.42, rough);
  float topBox = smoothstep(0.52 - soft, 0.88 + soft * 0.2, R.z);
  float stripA = smoothstep(0.62 - soft, 0.94, dot(R, normalize(vec3(0.65, 0.62, 0.44))));
  float stripB = smoothstep(0.64 - soft, 0.95, dot(R, normalize(vec3(-0.70, -0.52, 0.49))));
  float stripC = smoothstep(0.58 - soft, 0.92, dot(R, normalize(vec3(-0.35, 0.84, 0.41))));
  float horizon = smoothstep(-0.45, 0.15, R.z) * (1.0 - smoothstep(0.15, 0.55, R.z));
  float floorBounce = smoothstep(-0.95, -0.15, R.z) * 0.08;
  return vec3(0.055 + floorBounce + horizon * 0.06 + topBox * 0.82 + stripA * 0.92 + stripB * 0.64 + stripC * 0.42);
}
void main() {
  vec3 N = normalize(vWorldNorm);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(uCamDir);
  vec3 R = reflect(-V, N);
  float ndv = max(dot(N, V), 0.001);
  int m = int(vMat + 0.5);
  float ao = clamp(vAo, 0.28, 1.0);
  vec3 albedo = vec3(0.015, 0.016, 0.018);
  float metal = 0.0, rough = 0.26, f0Scalar = 0.048;
  vec3 emissive = vec3(0.0);
  if (m == 1) { albedo = vec3(0.30, 0.31, 0.33); metal = 0.86; rough = 0.32; }
  else if (m == 2) { albedo = vec3(0.085, 0.088, 0.094); metal = 0.05; rough = 0.48; f0Scalar = 0.04; }
  else if (m == 3) { albedo = vec3(0.013, 0.014, 0.016); rough = 0.22; f0Scalar = 0.056; }
  else if (m == 5) { albedo = vec3(0.022, 0.024, 0.029); metal = 0.08; rough = 0.12; f0Scalar = 0.075; }
  else if (m == 6) { albedo = vec3(0.62, 0.64, 0.68); metal = 0.40; rough = 0.30; emissive = vec3(0.06); }
  else if (m == 7) { albedo = uAccent * 0.25; rough = 0.22; emissive = uAccent * (0.88 + uLedBoost * 0.85); }
  else if (m == 8) { albedo = vec3(0.028, 0.030, 0.033); rough = 0.64; f0Scalar = 0.03; }
  else if (m == 9) { albedo = vec3(0.11, 0.115, 0.125); metal = 0.80; rough = 0.28; }
  vec3 L1 = normalize(vec3(0.42, 0.36, 0.83));
  vec3 L2 = normalize(vec3(-0.68, -0.40, 0.61));
  float ndl1 = max(dot(N, L1), 0.0), ndl2 = max(dot(N, L2), 0.0);
  vec3 F0 = mix(vec3(f0Scalar), albedo, metal);
  vec3 F = F0 + (max(vec3(1.0 - rough), F0) - F0) * pow(1.0 - ndv, 4.5);
  vec3 kd = (vec3(1.0) - F) * (1.0 - metal);
  vec3 diffuse = kd * albedo * (mix(vec3(0.14), vec3(0.36), 0.5 + 0.5 * N.z) + ndl1 * 0.95 + ndl2 * 0.38) * ao;
  vec3 envSpec = sampleStudioEnv(R, rough);
  vec3 H1 = normalize(L1 + V);
  float directSpec = pow(max(dot(N, H1), 0.0), mix(140.0, 12.0, rough * rough)) * mix(1.25, 0.18, rough);
  vec3 specular = F * (envSpec * mix(1.35, 0.55, rough) + vec3(directSpec)) * ao;
  vec3 silhouette = vec3(pow(1.0 - ndv, 3.6) * (0.095 + 0.055 * max(0.0, N.z)) * ao) * mix(vec3(0.85, 0.90, 0.96), vec3(1.0), metal);
  vec3 col = diffuse + specular + silhouette + emissive;
  vec3 mapped = (col * (2.51 * col + 0.03)) / (col * (2.43 * col + 0.59) + 0.14);
  gl_FragColor = vec4(pow(clamp(mapped, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;

  let cachedBody = null, cachedPuck = null, puckChecked = false;
  function getBodyMesh() { return cachedBody || (cachedBody = buildUmiGripperBuffers()); }
  function getPuckMesh() {
    if (!puckChecked && global.RDVTrackerPuckBase64) {
      puckChecked = true;
      try { cachedPuck = decodeTrackerPuckBinary(decodeBase64ToBuffer(global.RDVTrackerPuckBase64)); } catch {}
    }
    return cachedPuck;
  }

  function hexToRgb(hex) {
    const clean = String(hex || '').replace('#', '');
    if (clean.length !== 6) return [0.13, 0.83, 0.93];
    const n = parseInt(clean, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src); gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) { gl.deleteShader(sh); return null; }
    return sh;
  }

  function uploadGpuMesh(gl, data) {
    const mk = (target, arr) => { const buf = gl.createBuffer(); gl.bindBuffer(target, buf); gl.bufferData(target, arr, gl.STATIC_DRAW); return buf; };
    return {
      pos: mk(gl.ARRAY_BUFFER, data.positions), norm: mk(gl.ARRAY_BUFFER, data.normals),
      mat: mk(gl.ARRAY_BUFFER, data.materials), ao: mk(gl.ARRAY_BUFFER, data.ao),
      jaw: mk(gl.ARRAY_BUFFER, data.jaws), idx: mk(gl.ELEMENT_ARRAY_BUFFER, data.indices),
      indexCount: data.indexCount
    };
  }

  function deleteGpuMesh(gl, mesh) {
    if (!mesh) return;
    for (const k of ['pos', 'norm', 'mat', 'ao', 'jaw', 'idx']) if (mesh[k]) gl.deleteBuffer(mesh[k]);
  }

  function createUmiRenderer(onContextLost) {
    if (typeof document === 'undefined') return null;
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', { alpha: true, antialias: true, depth: true, premultipliedAlpha: true, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    if (!gl) return null;
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC), fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) { if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs); return null; }
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl.deleteProgram(prog); return null; }

    const attrs = { pos: gl.getAttribLocation(prog, 'aPos'), norm: gl.getAttribLocation(prog, 'aNorm'), mat: gl.getAttribLocation(prog, 'aMat'), ao: gl.getAttribLocation(prog, 'aAo'), jaw: gl.getAttribLocation(prog, 'aJaw') };
    const locs = {};
    for (const nm of ['uObjPos', 'uObjRot', 'uJawSlide', 'uCamCenter', 'uCamRadius', 'uCamScale', 'uViewport', 'uCamTrig', 'uCamDir', 'uAccent', 'uLedBoost']) locs[nm] = gl.getUniformLocation(prog, nm);

    const bodyMesh = uploadGpuMesh(gl, getBodyMesh());
    const puckData = getPuckMesh();
    const puckMesh = puckData ? uploadGpuMesh(gl, puckData) : null;
    const rotMat = new Float32Array(9);
    let disposed = false;

    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.clearColor(0, 0, 0, 0);
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); disposed = true; onContextLost?.(); });

    const drawMesh = mesh => {
      const bind = (loc, buf, sz) => { if (loc < 0) return; gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, sz, gl.FLOAT, false, 0, 0); };
      bind(attrs.pos, mesh.pos, 3); bind(attrs.norm, mesh.norm, 3); bind(attrs.mat, mesh.mat, 1); bind(attrs.ao, mesh.ao, 1); bind(attrs.jaw, mesh.jaw, 1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.idx);
      gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_SHORT, 0);
    };

    return {
      canvas,
      get ready() { return !disposed && !gl.isContextLost(); },
      render(cam, arms) {
        if (disposed || gl.isContextLost() || !arms.length) return false;
        const pw = Math.max(1, Math.round(cam.width * cam.dpr)), ph = Math.max(1, Math.round(cam.height * cam.dpr));
        if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
        gl.viewport(0, 0, pw, ph);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.useProgram(prog);
        const cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), ct = Math.cos(cam.tilt), st = Math.sin(cam.tilt);
        gl.uniform3f(locs.uCamCenter, cam.center[0], cam.center[1], cam.center[2]);
        gl.uniform1f(locs.uCamRadius, cam.radius);
        gl.uniform1f(locs.uCamScale, cam.scale);
        gl.uniform2f(locs.uViewport, cam.width, cam.height);
        gl.uniform4f(locs.uCamTrig, cy, sy, ct, st);
        gl.uniform3f(locs.uCamDir, cy * ct, sy * ct, st);
        for (let i = 0; i < arms.length; i++) {
          const arm = arms[i], [qw, qx, qy, qz] = arm.unitQ;
          rotMat[0] = 1 - 2 * (qy * qy + qz * qz); rotMat[1] = 2 * (qx * qy + qw * qz); rotMat[2] = 2 * (qx * qz - qw * qy);
          rotMat[3] = 2 * (qx * qy - qw * qz);     rotMat[4] = 1 - 2 * (qx * qx + qz * qz); rotMat[5] = 2 * (qy * qz + qw * qx);
          rotMat[6] = 2 * (qx * qz + qw * qy);     rotMat[7] = 2 * (qy * qz - qw * qx);     rotMat[8] = 1 - 2 * (qx * qx + qy * qy);
          const [ar, ag, ab] = hexToRgb(arm.accentHex);
          gl.uniform3f(locs.uObjPos, arm.pos[0], arm.pos[1], arm.pos[2]);
          gl.uniformMatrix3fv(locs.uObjRot, false, rotMat);
          gl.uniform3f(locs.uAccent, ar, ag, ab);
          gl.uniform1f(locs.uLedBoost, arm.buttonPressed ? 1.0 : 0.0);
          gl.uniform1f(locs.uJawSlide, Number.isFinite(arm.jawSlideM) ? arm.jawSlideM : 0.0);
          drawMesh(bodyMesh);
          if (puckMesh) { gl.uniform1f(locs.uJawSlide, 0.0); drawMesh(puckMesh); }
        }
        return true;
      },
      dispose() {
        if (disposed) return; disposed = true;
        try { deleteGpuMesh(gl, bodyMesh); deleteGpuMesh(gl, puckMesh); gl.deleteProgram(prog); gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
        canvas.width = canvas.height = 0;
      }
    };
  }

  global.NeoteSpatialWebGL = { buildUmiGripperBuffers, decodeTrackerPuckBinary, decodeBase64ToBuffer, getBodyMesh, getPuckMesh, createUmiRenderer };
})(globalThis);
