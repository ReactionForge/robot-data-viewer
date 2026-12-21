/* Single-pass columnar manifest worker (self-contained for offline Blob URL execution). */
(function (global) {
  'use strict';

  function workerMain() {
    const B = { SYNC_FAIL: 1, SYNC_WARN: 2, SYNTHETIC: 4, SEQUENCE: 8, CAMERA: 16, GRIPPER: 32, IMU: 64, POSE: 128, BUTTON: 256 };
    const S = { PRESENT: 1, VALID: 2, GAP: 4, INTERPOLATED: 8, ENCODER: 16, LATE: 32, INVALID: 64, RAW: 128 };
    const EMPTY = -2147483648, SAFE = 9007199254740991;
    const dec = new TextDecoder(), own = () => Object.create(null);

    const finite = v => typeof v === 'number' ? (Number.isFinite(v) ? v : NaN)
      : typeof v === 'string' && v.length ? (Number.isFinite(+v) ? +v : NaN) : NaN;
    const isIntStr = s => {
      if (typeof s !== 'string' || !s.length) return false;
      let i = s.charCodeAt(0) === 45 ? 1 : 0;
      if (i === s.length) return false;
      for (; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 48 || c > 57) return false; }
      return true;
    };
    function extractBigInt(line, key, from) {
      let p = line.indexOf('"' + key + '"', from);
      if (p < 0) return null;
      p += key.length + 2;
      while (p < line.length && (line.charCodeAt(p) <= 32 || line.charCodeAt(p) === 58)) p++;
      if (line.charCodeAt(p) === 34) p++;
      const s = p;
      if (line.charCodeAt(p) === 45) p++;
      while (p < line.length) { const c = line.charCodeAt(p); if (c < 48 || c > 57) break; p++; }
      return p > s ? BigInt(line.slice(s, p)) : null;
    }
    function nsDiff(a, b, line, tb, baseOff, camKey, field) {
      if (a == null || b == null) return NaN;
      if (typeof a === 'string' && typeof b === 'string' && isIntStr(a) && isIntStr(b)) return Number(BigInt(a) - BigInt(b));
      const na = finite(a), nb = finite(b);
      if (!Number.isFinite(na) || !Number.isFinite(nb)) return NaN;
      if (Math.abs(na) <= SAFE && Math.abs(nb) <= SAFE) return na - nb;
      if (tb !== null && line) {
        const cp = line.indexOf('"' + camKey + '"', baseOff);
        const ta = cp >= 0 ? extractBigInt(line, field, cp) : null;
        if (ta !== null) return Number(ta - tb);
      }
      return na - nb;
    }
    const vec3 = v => {
      if (!v) return null;
      const a = Array.isArray(v) ? [finite(v[0]), finite(v[1]), finite(v[2])] : [finite(v.x), finite(v.y), finite(v.z)];
      return a.length === 3 && Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]) ? a : null;
    };
    const vec4 = (v, wxyz) => {
      if (!v) return null;
      const a = Array.isArray(v)
        ? (v.length === 4 ? (wxyz ? [finite(v[1]), finite(v[2]), finite(v[3]), finite(v[0])] : [finite(v[0]), finite(v[1]), finite(v[2]), finite(v[3])]) : null)
        : [finite(v.x), finite(v.y), finite(v.z), finite(v.w)];
      return a && Number.isFinite(a[0]) && Number.isFinite(a[1]) && Number.isFinite(a[2]) && Number.isFinite(a[3]) ? a : null;
    };
    function poseParts(v) {
      if (!v || v.valid === false || v.gap_exceeded === true) return null;
      const ms = Array.isArray(v) ? v : v.matrix ?? v.matrix4x4 ?? v.matrix_4x4 ?? v.transform ?? v.T;
      let m = null;
      if (Array.isArray(ms)) {
        const fl = ms.length === 4 && Array.isArray(ms[0]) ? ms.flat() : ms;
        if (fl.length === 16) {
          m = new Float64Array(16);
          for (let i = 0; i < 16; i++) { m[i] = finite(fl[i]); if (!Number.isFinite(m[i])) { m = null; break; } }
          if (m && (v.matrix_order === 'column_major' || (Math.hypot(m[3], m[7], m[11]) < 1e-8 && Math.hypot(m[12], m[13], m[14]) >= 1e-8))) {
            const tr = new Float64Array(16);
            for (let i = 0; i < 16; i++) tr[i] = m[(i & 3) * 4 + (i >> 2)];
            m = tr;
          }
        }
      }
      let pos = vec3(v.pos ?? v.position ?? v.translation);
      let q = vec4(v.quaternion ?? v.rot_xyzw ?? v.quat ?? v.orientation, false) || vec4(v.rot_wxyz ?? v.quat_wxyz, true);
      if (m) {
        if (!pos) pos = [m[3], m[7], m[11]];
        if (!q) {
          const tr = m[0] + m[5] + m[10];
          if (tr > 0) { const s = 2 * Math.sqrt(tr + 1); q = [(m[9] - m[6]) / s, (m[2] - m[8]) / s, (m[4] - m[1]) / s, s / 4]; }
          else {
            const k = m[0] > m[5] && m[0] > m[10] ? 0 : m[5] > m[10] ? 1 : 2, n1 = (k + 1) % 3, n2 = (k + 2) % 3;
            const s = 2 * Math.sqrt(Math.max(0, 1 + m[k * 5] - m[n1 * 5] - m[n2 * 5]));
            if (s > 0) { q = [0, 0, 0, 0]; q[k] = s / 4; q[n1] = (m[k * 4 + n1] + m[n1 * 4 + k]) / s; q[n2] = (m[k * 4 + n2] + m[n2 * 4 + k]) / s; q[3] = (m[n2 * 4 + n1] - m[n1 * 4 + n2]) / s; }
          }
        }
      }
      if (!pos) return null;
      const len = q ? Math.hypot(q[0], q[1], q[2], q[3]) : 0;
      return { pos, quat: len > 0 ? [q[0] / len, q[1] / len, q[2] / len, q[3] / len] : null };
    }
    const sFlag = (v, dt, lim, raw) => !v || typeof v !== 'object' ? 0
      : S.PRESENT | (v.valid === false || v.encoder_valid === false ? S.INVALID : S.VALID) |
        (v.gap_exceeded === true ? S.GAP : 0) | (v.interpolated === true ? S.INTERPOLATED : 0) |
        (v.encoder_valid === false ? S.ENCODER : 0) | (dt > lim ? S.LATE : 0) | (raw ? S.RAW : 0);
    const quantile = (a, q) => !a.length ? null : a[Math.floor((a.length - 1) * q)] + (a[Math.ceil((a.length - 1) * q)] - a[Math.floor((a.length - 1) * q)]) * ((a.length - 1) * q % 1);
    const modeStep = map => {
      let step = null, freq = 0;
      for (const [d, c] of map) if (c > freq || (c === freq && (step === null || (d > 0 && step <= 0) || ((d > 0) === (step > 0) && Math.abs(d) < Math.abs(step))))) { freq = c; step = d; }
      return step;
    };
    function fnvHash(buf, len) {
      let h = 2166136261;
      const w = new Uint32Array(buf, 0, len >>> 2), tail = new Uint8Array(buf, w.length << 2);
      for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w[i], 16777619);
      for (let i = 0; i < tail.length; i++) h = Math.imul(h ^ tail[i], 16777619);
      return (h >>> 0).toString(36) + '-' + len.toString(36);
    }
    function gapRanges(mask, ts, dur) {
      const out = [];
      for (let i = 0; i < mask.length;) {
        if (mask[i]) { i++; continue; }
        const f = i; while (i < mask.length && !mask[i]) i++;
        out.push({ from: f, to: i - 1, start: ts[f] - ts[0], end: i < mask.length ? ts[i] - ts[0] : dur });
      }
      return out;
    }
    function trajectory(mask, pos, grip) {
      const n = mask.length, stride = Math.max(1, Math.ceil(n / 5500)), trace = [], angles = [];
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity, amn = Infinity, amx = -Infinity, prev = -1;
      for (let i = 0; i < n; i++) {
        if (!mask[i]) { prev = -1; continue; }
        const o = i * 3, x = pos[o], y = pos[o + 1], z = pos[o + 2], a = grip.angleDeg[i];
        if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; if (z < mnz) mnz = z; if (z > mxz) mxz = z;
        if (Number.isFinite(a)) { if (a < amn) amn = a; if (a > amx) amx = a; }
        if (prev < 0) prev = i;
        else if (i - prev >= stride || !mask[i + 1]) { const po = prev * 3; trace.push(pos[po], pos[po + 1], pos[po + 2], x, y, z); angles.push(grip.angleDeg[prev], a); prev = i; }
      }
      return { position: Float32Array.from(trace), angle: Float32Array.from(angles), min: Number.isFinite(mnx) ? [mnx, mny, mnz] : null, max: Number.isFinite(mxx) ? [mxx, mxy, mxz] : null, angleMin: Number.isFinite(amn) ? amn : null, angleMax: Number.isFinite(amx) ? amx : null };
    }
    function imuAttitude(imu, ts) {
      const n = ts.length, ori = new Float32Array(n * 3).fill(NaN), sc = Math.PI / 180;
      const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
      let r = 0, p = 0, y = 0, init = false, has = false;
      for (let i = 0; i < n; i++) {
        const fl = imu.flags[i]; if (!(fl & S.VALID) || (fl & S.GAP)) continue;
        const dt = i ? Math.max(0, Math.min(0.25, ts[i] - ts[i - 1])) : 0;
        const gAcc = imu.accelNorm[i] >= 0.5 && imu.accelNorm[i] <= 1.6, hGyr = Number.isFinite(imu.gx[i]);
        if (hGyr) { r = wrap(r + imu.gx[i] * sc * dt); p = wrap(p + imu.gy[i] * sc * dt); y = wrap(y + imu.gz[i] * sc * dt); }
        if (gAcc) { const tr = Math.atan2(imu.ay[i], imu.az[i]), tp = Math.atan2(-imu.ax[i], Math.hypot(imu.ay[i], imu.az[i])), bl = init ? 1 - Math.exp(-dt / 0.45) : 1; r = wrap(r + bl * wrap(tr - r)); p = wrap(p + bl * wrap(tp - p)); }
        if (!gAcc && !hGyr) continue;
        init = has = true; ori[i * 3] = r; ori[i * 3 + 1] = p; ori[i * 3 + 2] = y;
      }
      return { orientation: ori, hasOrientation: has };
    }

    async function analyze(blob, thr, sumOnly, fallbackFps) {
      const buf = await blob.arrayBuffer(), data = new Uint8Array(buf), total = data.length;
      const ByteIdx = total > 0xffffffff ? Float64Array : Uint32Array;
      const nl0 = data.indexOf(10);
      let cap = Math.max(64, Math.ceil(total / (nl0 > 64 ? nl0 + 1 : 2048)) + 16);
      const reg = [];
      const addCol = (holder, key, Ctor, fill, stride = 1) => {
        const arr = new Ctor(cap * stride);
        if (fill !== undefined) arr.fill(fill);
        holder[key] = arr;
        reg.push({ holder, key, fill, stride });
      };
      const growAll = need => {
        if (need <= cap) return;
        cap = Math.max(need, cap * 2);
        for (const c of reg) {
          const prev = c.holder[c.key], nxt = new prev.constructor(cap * c.stride);
          if (c.fill !== undefined) nxt.fill(c.fill, prev.length);
          nxt.set(prev); c.holder[c.key] = nxt;
        }
      };

      const core = own();
      addCol(core, 'timeSec', Float64Array); addCol(core, 'frameIndex', Int32Array, EMPTY);
      addCol(core, 'rawSpanMs', Float64Array, NaN); addCol(core, 'mask', Uint32Array);
      addCol(core, 'knownSync', Uint8Array); addCol(core, 'gapMask', Uint8Array);
      if (!sumOnly) { addCol(core, 'rawStart', ByteIdx); addCol(core, 'rawEnd', ByteIdx); }

      const cameraKeys = [], camSeen = own(), camPresent = own();
      const camOffsetMs = own(), camPtsSec = own(), camPtsOrigin = own(), camPtsFirst = own(), camVideoFrameIdx = own();
      const camSeq = own(), camSeqValid = own(), camSyntheticMask = own();
      const ensureCam = k => {
        if (camSeen[k]) return; camSeen[k] = 1; camPresent[k] = 0; cameraKeys.push(k);
        addCol(camSeq, k, Int32Array, EMPTY); addCol(camSeqValid, k, Uint8Array); addCol(camSyntheticMask, k, Uint8Array);
        if (!sumOnly) { addCol(camOffsetMs, k, Float64Array, NaN); addCol(camPtsSec, k, Float64Array, NaN); addCol(camVideoFrameIdx, k, Int32Array, -1); camPtsOrigin[k] = camPtsFirst[k] = NaN; }
      };

      const grippers = { umi_left: own(), umi_right: own() };
      for (const k of ['umi_left', 'umi_right']) {
        addCol(grippers[k], 'buttonPressed', Uint8Array); addCol(grippers[k], 'flags', Uint8Array);
        if (!sumOnly) {
          for (const f of ['angleDeg', 'angleSpeed', 'dtMs', 'alpha']) addCol(grippers[k], f, Float32Array, NaN);
          addCol(grippers[k], 'raw', Int32Array, EMPTY);
        }
      }
      const imu = own(); addCol(imu, 'flags', Uint8Array);
      if (!sumOnly) for (const f of ['ax', 'ay', 'az', 'gx', 'gy', 'gz', 'accelNorm', 'dtMs', 'alpha']) addCol(imu, f, Float32Array, NaN);
      const poseValidMask = own(), pose = { left: own(), right: own() };
      for (const s of ['left', 'right']) {
        addCol(poseValidMask, s, Uint8Array); addCol(pose[s], 'position', Float32Array, NaN, 3);
        if (!sumOnly) {
          addCol(pose[s], 'quaternion', Float32Array, NaN, 4);
          addCol(pose[s], 'drMask', Uint8Array);
          addCol(pose[s], 'interpMask', Uint8Array);
        }
      }

      const count = { syncFail: 0, syncWarn: 0, valid10: 0, known10: 0, synthetic: 0, syntheticFrames: 0, jumps: 0, jumpFrames: 0, cameraInvalid: 0, sensorGaps: 0, sensorWarnings: 0, sensorLates: 0, poseLeft: 0, poseRight: 0, poseMissing: 0, poseDr: 0, hardwareFalse: 0, hardwareTrue: 0, buttonEdges: 0 };
      const poseNames = { left: null, right: null };
      let n = 0, invalidLines = 0, unsorted = false, prevTime = -Infinity, syncClock = null, syncLimitMs = 10, accSum = 0, accCnt = 0, imuPresent = 0, isPicoPose = false;
      const gripPresent = [0, 0];

      for (let cur = 0; cur < total;) {
        const start = cur; let end = data.indexOf(10, start); if (end === -1) end = total; cur = end + 1;
        let blank = true; for (let p = start; p < end; p++) if (data[p] > 32) { blank = false; break; }
        if (blank) continue;
        const line = dec.decode(data.subarray(start, end));
        let row; try { row = JSON.parse(line); if (!row || typeof row !== 'object' || Array.isArray(row)) throw 0; } catch { invalidLines++; continue; }

        growAll(n + 1);
        const i = n++, pts = finite(row.nominal_pts_us), fIdx = finite(row.frame_index);
        const tSec = Number.isFinite(pts) ? pts / 1e6 : (Number.isInteger(fIdx) ? fIdx : i) / fallbackFps;
        if (tSec < prevTime) unsorted = true; prevTime = tSec;
        core.timeSec[i] = tSec; core.frameIndex[i] = Number.isInteger(fIdx) ? fIdx : i;
        if (!sumOnly) { core.rawStart[i] = start; core.rawEnd[i] = end; }

        let m = 0; const q = row.sync_quality || {}, isUvc = q.sync_clock === 'uvc_pts_scr';
        if (isUvc) syncClock = 'uvc_pts_scr';
        if (finite(q.max_allowed_span_ns) > 0) syncLimitMs = q.max_allowed_span_ns / 1e6;
        const dSp = finite(q.device_span_ns) / 1e6, reqSp = finite(q.required_span_ns) / 1e6, rSp = finite(q.raw_span_ns) / 1e6;
        const preSpan = isUvc ? (Number.isFinite(dSp) ? dSp : reqSp) : (Number.isFinite(rSp) ? rSp : reqSp);
        const needOff = !sumOnly || !Number.isFinite(preSpan);

        const cams = row.cameras; let loO = Infinity, hiO = -Infinity, oCnt = 0;
        if (cams && typeof cams === 'object') {
          const srcs = row.selected_sources;
          let tb = null, sOff = 0, cOff = 0;
          if (needOff && Math.abs(finite(row.sensor_target_monotonic_ns)) > SAFE) {
            tb = extractBigInt(line, 'sensor_target_monotonic_ns', 0);
            if (isUvc && srcs) { const p = line.indexOf('"selected_sources"'); if (p > 0) sOff = p; }
            const p2 = line.indexOf('"cameras"', sOff); if (p2 > 0) cOff = p2;
          }
          for (const k in cams) {
            ensureCam(k); const cam = cams[k]; if (!cam) continue;
            camPresent[k]++;
            if (needOff) {
              const sDev = isUvc ? srcs?.[k]?.device_ns : null;
              const off = (sDev != null ? nsDiff(sDev, row.sensor_target_monotonic_ns, line, tb, sOff, k, 'device_ns') : nsDiff(cam.raw_ns, row.sensor_target_monotonic_ns, line, tb, cOff, k, 'raw_ns')) / 1e6;
              if (!sumOnly) camOffsetMs[k][i] = off;
              if (Number.isFinite(off) && cam.synthetic !== true) { if (off < loO) loO = off; if (off > hiO) hiO = off; oCnt++; }
            }
            if (!sumOnly) {
              const cp = finite(cam.pts_us) / 1e6; camPtsSec[k][i] = cp;
              const vfi = finite(cam.video_frame_index);
              if (Number.isInteger(vfi) && vfi >= 0 && vfi <= 0x7fffffff) camVideoFrameIdx[k][i] = vfi;
              if (Number.isFinite(cp)) { if (vfi === 0) camPtsOrigin[k] = cp; if (!Number.isFinite(camPtsFirst[k])) camPtsFirst[k] = cp; }
            }
            const seq = finite(cam.sequence);
            if (Number.isInteger(seq) && seq >= 0 && seq <= 0xffffffff) { camSeq[k][i] = seq | 0; camSeqValid[k][i] = 1; }
            if (cam.synthetic === true) { camSyntheticMask[k][i] = 1; m |= B.SYNTHETIC; count.synthetic++; }
          }
        }
        if (m & B.SYNTHETIC) count.syntheticFrames++;

        const calcSpan = oCnt >= 2 ? hiO - loO : NaN;
        const span = Number.isFinite(preSpan) ? preSpan : Number.isFinite(calcSpan) ? calcSpan : (!isUvc ? finite(q.source_span_ns) / 1e6 : NaN);
        core.rawSpanMs[i] = span;
        const ok10 = typeof q.within_sync_limit === 'boolean' ? q.within_sync_limit : typeof q.within_10ms === 'boolean' ? q.within_10ms : Number.isFinite(span) ? span <= syncLimitMs : null;
        if (ok10 !== null) { core.knownSync[i] = 1; count.known10++; if (ok10) count.valid10++; }
        const warnLim = isUvc && thr.warnMs === 1 ? Math.min(syncLimitMs, Math.max(1, syncLimitMs * 0.8)) : thr.warnMs;
        if (span > thr.failMs || ok10 === false) { m |= B.SYNC_FAIL; count.syncFail++; }
        if (span > warnLim || (!Number.isFinite(span) && !isUvc && q.within_1ms === false) || (m & B.SYNC_FAIL)) { m |= B.SYNC_WARN; if (!(m & B.SYNC_FAIL)) count.syncWarn++; }
        if (!isUvc) { if (q.hardware_trigger_verified === false) count.hardwareFalse++; if (q.hardware_trigger_verified === true) count.hardwareTrue++; }
        if (row.camera_group_valid === false) { m |= B.CAMERA; count.cameraInvalid++; }

        for (let gi = 0; gi < 2; gi++) {
          const gk = gi ? 'umi_right' : 'umi_left', g = row.grippers?.[gk], col = grippers[gk], dt = finite(g?.dt_ns) / 1e6, rv = finite(g?.raw);
          const vRaw = Number.isInteger(rv) && rv >= EMPTY && rv <= 0x7fffffff, fl = sFlag(g, dt, thr.gripperMs, vRaw);
          col.flags[i] = fl; col.buttonPressed[i] = g?.button_pressed === true ? 1 : 0;
          if (!sumOnly) { col.angleDeg[i] = finite(g?.angle_deg); if (vRaw) col.raw[i] = rv; col.dtMs[i] = dt; col.alpha[i] = finite(g?.alpha); }
          if (fl & S.PRESENT) {
            gripPresent[gi]++;
            if (fl & S.GAP) { count.sensorGaps++; core.gapMask[i] = 1; }
            if ((fl & (S.LATE | S.GAP | S.INVALID)) === S.LATE) count.sensorLates++;
            if (fl & (S.GAP | S.INVALID | S.LATE)) { m |= B.GRIPPER; count.sensorWarnings++; }
          }
        }
        const u = row.imu, idt = finite(u?.dt_ns) / 1e6, ifl = sFlag(u, idt, thr.imuMs, false);
        imu.flags[i] = ifl;
        if (!sumOnly) {
          const acc = vec3(u?.accel_g), gyr = vec3(u?.gyro_dps);
          if (acc) { imu.ax[i] = acc[0]; imu.ay[i] = acc[1]; imu.az[i] = acc[2]; const nm = Math.hypot(acc[0], acc[1], acc[2]); imu.accelNorm[i] = nm; accSum += nm; accCnt++; }
          if (gyr) { imu.gx[i] = gyr[0]; imu.gy[i] = gyr[1]; imu.gz[i] = gyr[2]; }
          imu.dtMs[i] = idt; imu.alpha[i] = finite(u?.alpha);
        }
        if (ifl & S.PRESENT) {
          imuPresent++;
          if (ifl & S.GAP) { count.sensorGaps++; core.gapMask[i] = 1; }
          if ((ifl & (S.LATE | S.GAP | S.INVALID)) === S.LATE) count.sensorLates++;
          if (ifl & (S.GAP | S.INVALID | S.LATE)) { m |= B.IMU; count.sensorWarnings++; }
        }

        if (row.poses) for (let si = 0; si < 2; si++) {
          const side = si ? 'right' : 'left', pl = row.poses[si ? 'tracker_right' : 'tracker_left'];
          if (!pl) continue;
          if (!poseNames[side] && typeof pl.name === 'string' && pl.name.trim()) poseNames[side] = pl.name.trim();
          if (pl.tracking_mode === 'pico_pose' || (typeof pl.name === 'string' && /pico/i.test(pl.name))) isPicoPose = true;
          if (pl.gap_exceeded === true) { count.sensorGaps++; core.gapMask[i] = 1; }
          const isDr = pl.dead_reckoning === true || pl.tracking_mode === 'imu_dr';
          if (isDr) count.poseDr++;
          const rd = poseParts(pl); if (!rd) continue;
          poseValidMask[side][i] = 1;
          pose[side].position.set(rd.pos, i * 3);
          if (!sumOnly) {
            if (rd.quat && pose[side].quaternion) pose[side].quaternion.set(rd.quat, i * 4);
            pose[side].drMask[i] = isDr ? 1 : 0;
            pose[side].interpMask[i] = pl.interpolated === true ? 1 : 0;
          }
          if (si) count.poseRight++; else count.poseLeft++;
        }
        core.mask[i] = m;
      }
      if (!n) throw new Error('Manifest contains no readable frame records');

      const ord = unsorted ? Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => core.timeSec[a] - core.timeSec[b]) : null;
      for (const c of reg) {
        const a = c.holder[c.key];
        if (!ord) { c.holder[c.key] = a.slice(0, n * c.stride); continue; }
        const out = new a.constructor(n * c.stride);
        if (c.stride === 1) for (let i = 0; i < n; i++) out[i] = a[ord[i]];
        else for (let i = 0; i < n; i++) for (let k = 0; k < c.stride; k++) out[i * c.stride + k] = a[ord[i] * c.stride + k];
        c.holder[c.key] = out;
      }
      if (!sumOnly) for (const k of cameraKeys) camPtsOrigin[k] = Number.isFinite(camPtsOrigin[k]) ? camPtsOrigin[k] : (Number.isFinite(camPtsFirst[k]) ? camPtsFirst[k] : 0);

      const { timeSec, frameIndex, rawSpanMs, mask: frameAnomalyBitmask, knownSync, gapMask: sensorGapMask } = core;
      const gL = grippers.umi_left, gR = grippers.umi_right;
      for (let i = 0; i < n; i++) {
        if (((i ? gL.buttonPressed[i - 1] : 0) !== gL.buttonPressed[i]) || ((i ? gR.buttonPressed[i - 1] : 0) !== gR.buttonPressed[i])) { frameAnomalyBitmask[i] |= B.BUTTON; count.buttonEdges++; }
        if (!sumOnly && i > 0) {
          const dt = timeSec[i] - timeSec[i - 1];
          if (dt > 0) {
            if ((gL.flags[i] & S.VALID) && (gL.flags[i - 1] & S.VALID) && !((gL.flags[i] | gL.flags[i - 1]) & S.GAP)) gL.angleSpeed[i] = (gL.angleDeg[i] - gL.angleDeg[i - 1]) / dt;
            if ((gR.flags[i] & S.VALID) && (gR.flags[i - 1] & S.VALID) && !((gR.flags[i] | gR.flags[i - 1]) & S.GAP)) gR.angleSpeed[i] = (gR.angleDeg[i] - gR.angleDeg[i - 1]) / dt;
          }
        }
      }

      const camDeltaSeq = own(), camDeltaValid = own(), camJumpMask = own(), expectedSeqStep = own();
      for (const k of cameraKeys) {
        const seq = camSeq[k], sv = camSeqValid[k], dSeq = new Int32Array(n).fill(EMPTY), dVal = new Uint8Array(n), jMask = new Uint8Array(n), modes = new Map();
        for (let i = 1; i < n; i++) if (sv[i] && sv[i - 1]) { const d = ((seq[i] >>> 0) - (seq[i - 1] >>> 0)) | 0; dSeq[i] = d; dVal[i] = 1; if (d) modes.set(d, (modes.get(d) || 0) + 1); }
        const step = expectedSeqStep[k] = modeStep(modes);
        if (step !== null) for (let i = 1; i < n; i++) if (dVal[i] && dSeq[i] !== step && frameIndex[i] > 0) { jMask[i] = 1; frameAnomalyBitmask[i] |= B.SEQUENCE; count.jumps++; }
        if (!sumOnly) { camDeltaSeq[k] = dSeq; camDeltaValid[k] = dVal; camJumpMask[k] = jMask; }
      }
      for (let i = 0; i < n; i++) if (frameAnomalyBitmask[i] & B.SEQUENCE) count.jumpFrames++;

      let poseJumpCount = 0, maxPoseStepM = 0; const poseJumpFrames = [];
      const pL = pose.left.position, pR = pose.right.position, mL = poseValidMask.left, mR = poseValidMask.right;
      const poseTotalDistM = { left: 0, right: 0 }, posePeakSpeedMps = { left: 0, right: 0 };
      for (const s of ['left', 'right']) {
        const pm = poseValidMask[s], pos = pose[s].position;
        const cum = sumOnly ? null : new Float32Array(n);
        const spd = sumOnly ? null : new Float32Array(n).fill(NaN);
        const seg = sumOnly ? null : new Int32Array(n).fill(-1);
        let dist = 0, peak = 0, segId = 0, prevI = -1;
        for (let i = 0; i < n; i++) {
          if (!pm[i]) {
            if (prevI >= 0) { segId++; prevI = -1; }
            if (cum) cum[i] = dist;
            continue;
          }
          if (prevI >= 0) {
            const o = i * 3, po = prevI * 3;
            const st = Math.hypot(pos[o] - pos[po], pos[o + 1] - pos[po + 1], pos[o + 2] - pos[po + 2]);
            const dt = timeSec[i] - timeSec[prevI];
            dist += st;
            if (dt > 0) {
              const v = st / dt;
              if (spd) spd[i] = v;
              if (v > peak && st <= 0.5) peak = v;
            }
          } else if (spd) spd[i] = 0;
          prevI = i;
          if (cum) cum[i] = dist;
          if (seg) seg[i] = segId;
        }
        poseTotalDistM[s] = dist; posePeakSpeedMps[s] = peak;
        if (!sumOnly) { pose[s].cumulativeM = cum; pose[s].speedMps = spd; pose[s].segment = seg; }
      }
      for (let i = 1; i < n; i++) {
        let jmp = false; const dt = timeSec[i] - timeSec[i - 1];
        for (const [pm, pos] of [[mL, pL], [mR, pR]]) if (pm[i] && pm[i - 1]) {
          const o = i * 3, st = Math.hypot(pos[o] - pos[o - 3], pos[o + 1] - pos[o - 2], pos[o + 2] - pos[o - 1]);
          if (st > maxPoseStepM) maxPoseStepM = st;
          if (dt > 0 && st > 0.15 && st / dt > 3) jmp = true;
        }
        if (jmp) { poseJumpCount++; if (poseJumpFrames.length < 50) poseJumpFrames.push(i); }
      }
      const poseLeftEnabled = count.poseLeft > 0, poseRightEnabled = count.poseRight > 0, poseEnabled = poseLeftEnabled || poseRightEnabled;
      if (poseEnabled) for (let i = 0; i < n; i++) if ((poseLeftEnabled && !mL[i]) || (poseRightEnabled && !mR[i])) { frameAnomalyBitmask[i] |= B.POSE; count.poseMissing++; }
      const gripLeftEnabled = gripPresent[0] > 0, gripRightEnabled = gripPresent[1] > 0, imuEnabled = imuPresent > 0;
      if (gripLeftEnabled || gripRightEnabled || imuEnabled) for (let i = 0; i < n; i++) {
        if (gripLeftEnabled && !(gL.flags[i] & S.PRESENT)) { frameAnomalyBitmask[i] |= B.GRIPPER; count.sensorWarnings++; }
        if (gripRightEnabled && !(gR.flags[i] & S.PRESENT)) { frameAnomalyBitmask[i] |= B.GRIPPER; count.sensorWarnings++; }
        if (imuEnabled && !(imu.flags[i] & S.PRESENT)) { frameAnomalyBitmask[i] |= B.IMU; count.sensorWarnings++; }
      }

      const elapsed = timeSec[n - 1] - timeSec[0], fps = n > 1 && elapsed > 0 ? (n - 1) / elapsed : null;
      const duration = Math.max(1e-3, elapsed + 1 / (fps || fallbackFps)), syntheticPct = 100 * count.syntheticFrames / n;
      const hardware = syncClock === 'uvc_pts_scr' ? true : count.hardwareFalse ? false : count.hardwareTrue ? true : null;
      const effectiveWarnMs = syncClock === 'uvc_pts_scr' && thr.warnMs === 1 ? Math.min(syncLimitMs, Math.max(1, syncLimitMs * 0.8)) : thr.warnMs;
      const activeCameraKeys = cameraKeys.filter(k => camPresent[k] > 0);
      const sBuf = new Float64Array(n); let sLen = 0, maxSp = -Infinity, maxSpanFrame = -1;
      for (let i = 0; i < n; i++) { const v = rawSpanMs[i]; if (Number.isFinite(v)) { sBuf[sLen++] = v; if (v > maxSp) { maxSp = v; maxSpanFrame = i; } } }
      const spans = sBuf.subarray(0, sLen).sort();
      const issues = [['syncFail', count.syncFail], ['cameraInvalid', count.cameraInvalid], ['sensorGaps', count.sensorGaps], ['synthetic', count.syntheticFrames], ['sequence', count.jumpFrames], ['pose', count.poseMissing], ['hardware', count.hardwareFalse], ['syncWarn', count.syncWarn], ['sensorWarnings', count.sensorWarnings], ['incomplete', invalidLines + n - count.known10 + (hardware === null ? 1 : 0)]].filter(([, v]) => v > 0);
      const grade = count.syncFail || count.cameraInvalid || count.sensorGaps || syntheticPct > thr.syntheticPct ? 'FAIL' : issues.length ? 'WARN' : 'PASS';
      const summary = { frames: n, duration, fps, poseEnabled, poseLeftEnabled, poseRightEnabled, gripLeftEnabled, gripRightEnabled, imuEnabled, cameraCount: activeCameraKeys.length || cameraKeys.length, syncClock, syncLimitMs, effectiveWarnMs, maxSpanMs: sLen ? spans[sLen - 1] : null, maxSpanFrame, p95SpanMs: quantile(spans, 0.95), within10Rate: count.known10 ? count.valid10 / count.known10 : null, hardware, grade, syntheticPct, count, issues, poseJumpCount, maxPoseStepM, poseJumpFrames, poseNames, isPicoPose, poseTotalDistM, posePeakSpeedMps, meanAccelNorm: accCnt ? accSum / accCnt : null, invalidLines, key: fnvHash(buf, total) };
      if (sumOnly) return { summary };

      Object.assign(imu, imuAttitude(imu, timeSec));
      const cols = Math.min(n, 4096), timeline = new Uint8Array(cols * 4), notable = [], btnL = [], btnR = [];
      let pLB = -1, pRB = -1; const t0 = timeSec[0], invD = cols / duration, NB = B.SYNC_FAIL | B.SYNTHETIC | B.SEQUENCE | B.CAMERA | B.GRIPPER | B.IMU | B.POSE | B.BUTTON, ST = S.GAP | S.INVALID;
      for (let i = 0; i < n; i++) {
        const px = Math.min(cols - 1, Math.max(0, Math.floor((timeSec[i] - t0) * invD))) * 4, m = frameAnomalyBitmask[i];
        if (m & NB) notable.push(i);
        const lp = gL.buttonPressed[i], rp = gR.buttonPressed[i];
        if (lp && pLB < 0) pLB = i; if (pLB >= 0 && (!lp || i === n - 1)) { btnL.push(pLB, lp ? n : i); pLB = -1; }
        if (rp && pRB < 0) pRB = i; if (pRB >= 0 && (!rp || i === n - 1)) { btnR.push(pRB, rp ? n : i); pRB = -1; }
        timeline[px] = Math.max(timeline[px], (m & B.SYNC_FAIL) ? 3 : (m & B.SYNC_WARN) ? 2 : knownSync[i] ? 1 : 0);
        timeline[px + 1] = Math.max(timeline[px + 1], (m & B.SYNTHETIC) ? 3 : (m & B.SEQUENCE) ? 2 : (m & B.CAMERA) ? 1 : 0);
        timeline[px + 2] |= lp | (rp << 1);
        const lf = gL.flags[i], rf = gR.flags[i], imf = imu.flags[i];
        const missSens = (gripLeftEnabled && !(lf & S.PRESENT)) || (gripRightEnabled && !(rf & S.PRESENT)) || (imuEnabled && !(imf & S.PRESENT));
        timeline[px + 3] = Math.max(timeline[px + 3], ((lf | rf | imf) & ST) ? 3 : ((m & B.POSE) || missSens) ? 2 : (m & (B.GRIPPER | B.IMU)) ? 1 : 0);
      }
      return {
        summary, dataset: {
          cameraKeys, activeCameraKeys: activeCameraKeys.length ? activeCameraKeys : cameraKeys, camPresent, timeSec, frameIndex, rawSpanMs, camOffsetMs, camPtsSec, camPtsOrigin, camVideoFrameIdx, camSeq, camDeltaSeq, expectedSeqStep,
          camSyntheticMask, camSeqValid, camDeltaValid, camJumpMask, grippers, imu, pose, poseValidMask, poseNames, isPicoPose,
          poseTrace: { left: trajectory(mL, pL, gL), right: trajectory(mR, pR, gR) },
          poseGaps: { left: poseLeftEnabled ? gapRanges(mL, timeSec, duration) : [], right: poseRightEnabled ? gapRanges(mR, timeSec, duration) : [] },
          timeline, frameAnomalyBitmask, sensorGapMask, notableFrames: Uint32Array.from(notable),
          buttonRanges: { left: Uint32Array.from(btnL), right: Uint32Array.from(btnR) },
          raw: { buffer: buf, start: core.rawStart, end: core.rawEnd }
        }
      };
    }

    function transfers(res) {
      const f = new Set();
      (function v(x) { if (ArrayBuffer.isView(x)) f.add(x.buffer); else if (x instanceof ArrayBuffer) f.add(x); else if (x && typeof x === 'object') for (const k in x) v(x[k]); })(res);
      return [...f];
    }
    self.onmessage = async ({ data }) => {
      try { const res = await analyze(data.blob, data.thresholds, data.summaryOnly, data.fps || 30); self.postMessage(res, transfers(res)); }
      catch (e) { self.postMessage({ error: e.message || String(e) }); }
    };
  }
  global.ManifestWorkerSource = '(' + workerMain.toString() + ')();';
})(globalThis);
