/* 3588 Spatial Trajectory Math: Vive Z-Up & PICO OpenXR Y-Up transforms, relative pose, and colormaps. */
(function (global) {
  'use strict';

  const MOUNT_TILT = (45 * Math.PI) / 180;
  const MC = Math.cos(MOUNT_TILT);
  const MS = Math.sin(MOUNT_TILT);

  // Exact 3588 DualTracker3DStage constants
  const Q_OPENXR_TO_ZUP = Object.freeze([0.5, 0.5, -0.5, -0.5]); // [w, x, y, z]
  const Q_PICO_LEFT_MOUNT = Object.freeze([0.553938, 0.498459, -0.44298, 0.498459]);
  const Q_PICO_RIGHT_MOUNT = Object.freeze([0.553938, 0.498459, -0.44298, 0.498459]);

  const VIVE_WORLD_AXES = Object.freeze([
    { vec: [1, 0, 0], label: '+X 前', en: '+X Fwd' },
    { vec: [0, 1, 0], label: '+Y 左', en: '+Y Left' },
    { vec: [0, 0, 1], label: '+Z 上', en: '+Z Up' }
  ]);
  const OPENXR_WORLD_AXES = Object.freeze([
    { vec: [0, -1, 0], label: '+X 右', en: '+X Right' },
    { vec: [0, 0, 1], label: '+Y 上', en: '+Y Up' },
    { vec: [1, 0, 0], label: '-Z 前', en: '-Z Fwd' }
  ]);
  const ARM_COLORS = Object.freeze({ left: '#22d3ee', right: '#f472b6' });
  const AXIS_COLORS = Object.freeze(['#ff6b6b', '#4ade80', '#60a5fa']);

  function umiToTrackerHead(p) {
    return [-p[1], -MC * p[0] - MS * p[2], MS * p[0] - MC * p[2]];
  }
  const UMI_BODY_AXES_IN_TRACKER_HEAD = Object.freeze([
    umiToTrackerHead([1, 0, 0]),
    umiToTrackerHead([0, 1, 0]),
    umiToTrackerHead([0, 0, 1])
  ]);

  function toStagePos(p, openxr) {
    return openxr ? [-p[2], -p[0], p[1]] : [p[0], p[1], p[2]];
  }

  function quatUnitWxyz(q) {
    if (!q || q.length < 4) return null;
    const w = q[0], x = q[1], y = q[2], z = q[3];
    const n = Math.hypot(w, x, y, z);
    if (!Number.isFinite(n) || n < 1e-9) return null;
    return [w / n, x / n, y / n, z / n];
  }

  function quatXyzwToWxyz(arr, off = 0) {
    if (!arr || off + 3 >= arr.length) return null;
    const x = arr[off], y = arr[off + 1], z = arr[off + 2], w = arr[off + 3];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(w)) return null;
    return quatUnitWxyz([w, x, y, z]);
  }

  function quatMulWxyz(a, b) {
    return [
      a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
      a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
      a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
      a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]
    ];
  }

  function rotateVec3ByQuat(v, q) {
    const vx = v[0], vy = v[1], vz = v[2];
    const w = q[0], qx = q[1], qy = q[2], qz = q[3];
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + w * tx + (qy * tz - qz * ty),
      vy + w * ty + (qz * tx - qx * tz),
      vz + w * tz + (qx * ty - qy * tx)
    ];
  }

  function eulerDegFromQuatWxyz(q) {
    const w = q[0], x = q[1], y = q[2], z = q[3];
    const r = Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y));
    const p = Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x))));
    const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    const R = 180 / Math.PI;
    return [r * R, p * R, yaw * R];
  }

  function quatAngleDegWxyz(a, b) {
    const qa = quatUnitWxyz(a), qb = quatUnitWxyz(b);
    if (!qa || !qb) return NaN;
    const dot = Math.min(1, Math.abs(qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3]));
    return (2 * Math.acos(dot) * 180) / Math.PI;
  }

  function computePoseAdjacentDelta(dataset) {
    const n = dataset?.timeSec?.length || 0;
    const ts = dataset?.timeSec;
    const buildSide = side => {
      const pm = dataset?.poseValidMask?.[side];
      const pos = dataset?.pose?.[side]?.position;
      const quat = dataset?.pose?.[side]?.quaternion;
      const dx = new Float32Array(n).fill(NaN);
      const dy = new Float32Array(n).fill(NaN);
      const dz = new Float32Array(n).fill(NaN);
      const dxMm = new Float32Array(n).fill(NaN);
      const dyMm = new Float32Array(n).fill(NaN);
      const dzMm = new Float32Array(n).fill(NaN);
      const stepM = new Float32Array(n).fill(NaN);
      const stepMm = new Float32Array(n).fill(NaN);
      const rotDeg = new Float32Array(n).fill(NaN);
      const frameGap = new Int32Array(n);
      const dtMs = new Float32Array(n).fill(NaN);
      let maxStepM = 0, maxStepMm = 0, maxStepIdx = -1;
      let maxRotDeg = 0, maxRotIdx = -1, count = 0;
      if (pm && pos && n > 0) {
        let prevI = -1, prevQ = null;
        for (let i = 0; i < n; i++) {
          if (!pm[i]) continue;
          const o = i * 3;
          const x = pos[o], y = pos[o + 1], z = pos[o + 2];
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
          const curQ = quat ? quatXyzwToWxyz(quat, i * 4) : null;
          if (prevI >= 0) {
            const po = prevI * 3;
            const ddx = x - pos[po], ddy = y - pos[po + 1], ddz = z - pos[po + 2];
            const st = Math.hypot(ddx, ddy, ddz);
            const stMm = st * 1000;
            dx[i] = ddx; dy[i] = ddy; dz[i] = ddz;
            dxMm[i] = ddx * 1000; dyMm[i] = ddy * 1000; dzMm[i] = ddz * 1000;
            stepM[i] = st; stepMm[i] = stMm;
            frameGap[i] = i - prevI;
            if (ts) dtMs[i] = (ts[i] - ts[prevI]) * 1000;
            count++;
            if (st > maxStepM) { maxStepM = st; maxStepMm = stMm; maxStepIdx = i; }
            if (curQ && prevQ) {
              const ang = quatAngleDegWxyz(prevQ, curQ);
              if (Number.isFinite(ang)) {
                rotDeg[i] = ang;
                if (ang > maxRotDeg) { maxRotDeg = ang; maxRotIdx = i; }
              }
            }
          }
          prevI = i;
          prevQ = curQ;
        }
      }
      return {
        dx, dy, dz, dxMm, dyMm, dzMm, stepM, stepMm, rotDeg, frameGap, dtMs,
        maxStepM, maxStepMm, maxStepIdx, maxRotDeg, maxRotIdx, count
      };
    };
    return { length: n, left: buildSide('left'), right: buildSide('right') };
  }

  function collectPoseJumpFrames(delta, opts = {}) {
    if (!delta || !delta.length) return { frames: [], maxLeft: NaN, maxRight: NaN };
    const mode = opts.mode || 'norm';
    const thrMm = Number.isFinite(opts.thresholdMm) ? opts.thresholdMm : 50;
    const thrDeg = Number.isFinite(opts.thresholdDeg) ? opts.thresholdDeg : 15;
    const useL = opts.useLeft !== false && delta.left.count > 0;
    const useR = opts.useRight !== false && delta.right.count > 0;
    const isRot = mode === 'rot';
    const thr = isRot ? thrDeg : thrMm;
    const arrL = useL ? (isRot ? delta.left.rotDeg : delta.left.stepMm) : null;
    const arrR = useR ? (isRot ? delta.right.rotDeg : delta.right.stepMm) : null;
    const frames = [];
    for (let i = 0; i < delta.length; i++) {
      const vl = arrL ? arrL[i] : NaN;
      const vr = arrR ? arrR[i] : NaN;
      if ((Number.isFinite(vl) && vl >= thr) || (Number.isFinite(vr) && vr >= thr)) frames.push(i);
    }
    return {
      frames,
      maxLeft: useL ? (isRot ? delta.left.maxRotDeg : delta.left.maxStepMm) : NaN,
      maxRight: useR ? (isRot ? delta.right.maxRotDeg : delta.right.maxStepMm) : NaN
    };
  }

  function picoMountOffset(serial, side) {
    const s = String(serial || '');
    if (s.includes('PICO_CONTROLLER_LEFT')) return Q_PICO_LEFT_MOUNT;
    if (s.includes('PICO_CONTROLLER_RIGHT')) return Q_PICO_RIGHT_MOUNT;
    if (!s && side === 'left') return Q_PICO_LEFT_MOUNT;
    if (!s && side === 'right') return Q_PICO_RIGHT_MOUNT;
    return null;
  }

  function resolveStageQuat(unitWxyz, openxr, serial, side) {
    if (!unitWxyz) return null;
    if (!openxr) return unitWxyz;
    let q = quatMulWxyz(Q_OPENXR_TO_ZUP, unitWxyz);
    const m = picoMountOffset(serial, side);
    if (m) q = quatMulWxyz(q, m);
    return quatUnitWxyz(q) || q;
  }

  function computeRelativeRightToLeft(lPos, lQuatWxyz, rPos, rQuatWxyz) {
    if (!lPos || !rPos || !lQuatWxyz || !rQuatWxyz) return null;
    const q = quatUnitWxyz(lQuatWxyz);
    const qr = quatUnitWxyz(rQuatWxyz);
    if (!q || !qr) return null;
    const inv = [q[0], -q[1], -q[2], -q[3]];
    const dx = rPos[0] - lPos[0], dy = rPos[1] - lPos[1], dz = rPos[2] - lPos[2];
    const d = [0, dx, dy, dz];
    const local = quatMulWxyz(quatMulWxyz(inv, d), q);
    return {
      valid: true,
      deltaWorldXyz: [dx, dy, dz],
      posInLeftXyz: [local[1], local[2], local[3]],
      baselineM: Math.hypot(dx, dy, dz),
      rotInLeftWxyz: quatMulWxyz(inv, qr)
    };
  }

  function resolveFrameInfo(session, dataset, overrideMode = 'auto') {
    const ti = session?.m3?.trackerInfo || null;
    const autoOpenXR = Boolean(ti?.isOpenXR || ti?.isPico || dataset?.isPicoPose);
    const openxr = overrideMode === 'pico' ? true : overrideMode === 'vive' ? false : autoOpenXR;
    const provider = openxr ? 'pico' : 'vive';
    const calibrated = Boolean(ti?.calibrated);
    const serials = {
      left: dataset?.poseNames?.left || ti?.bindings?.left || '',
      right: dataset?.poseNames?.right || ti?.bindings?.right || ''
    };
    return {
      provider,
      autoProvider: autoOpenXR ? 'pico' : 'vive',
      openxr,
      calibrated,
      originArm: ti?.originArm || '',
      referenceSerial: ti?.referenceSerial || '',
      serials,
      boundChannels: ti?.boundChannels || []
    };
  }

  function lerpRgbHex(stops, t) {
    const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
    const scaled = x * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(scaled));
    const f = scaled - i;
    const a = stops[i], b = stops[i + 1];
    const r = Math.round(a[0] + (b[0] - a[0]) * f);
    const g = Math.round(a[1] + (b[1] - a[1]) * f);
    const bl = Math.round(a[2] + (b[2] - a[2]) * f);
    return 'rgb(' + r + ',' + g + ',' + bl + ')';
  }

  const SPEED_STOPS = [[34, 211, 238], [74, 222, 128], [250, 204, 21], [251, 146, 60], [244, 63, 94]];
  const GRIP_STOPS = [[99, 102, 241], [34, 211, 238], [52, 211, 153], [251, 191, 36]];
  const speedColor = (v, peak = 1.2) => lerpRgbHex(SPEED_STOPS, v / Math.max(0.25, peak));
  const gripColor = (deg, min = 0, max = 60) => lerpRgbHex(GRIP_STOPS, (deg - min) / Math.max(10, max - min));

  global.NeoteSpatialMath = {
    Q_OPENXR_TO_ZUP, Q_PICO_LEFT_MOUNT, Q_PICO_RIGHT_MOUNT,
    VIVE_WORLD_AXES, OPENXR_WORLD_AXES, ARM_COLORS, AXIS_COLORS,
    UMI_BODY_AXES_IN_TRACKER_HEAD, umiToTrackerHead, toStagePos,
    quatUnitWxyz, quatXyzwToWxyz, quatMulWxyz, rotateVec3ByQuat,
    eulerDegFromQuatWxyz, quatAngleDegWxyz, computePoseAdjacentDelta, collectPoseJumpFrames,
    picoMountOffset, resolveStageQuat,
    computeRelativeRightToLeft, resolveFrameInfo, speedColor, gripColor
  };
})(globalThis);
