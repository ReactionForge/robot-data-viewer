/* Unified uPlot charts, LUT tactile renderer, lazy Three.js 3D view, and parallel batch QA. */
(function (global) {
  'use strict';

  const C = global.NeoteCore, M = global.RobotManifest, S = M.sensorFlags;
  const { $, el, clamp } = C;

  /* ── Fast Zero-Set Plot Downsampler (Direct TypedArray Fast Path) ──────── */
  function sampleIndices(timeSec, notableFrames, min, max, lines) {
    const t0 = timeSec[0], n = timeSec.length;
    const first = Math.max(0, M.lowerBound(timeSec, min + t0) - 1);
    const last = Math.min(n, M.lowerBound(timeSec, max + t0) + 1);
    const span = last - first;
    if (span <= 0) return new Int32Array(0);
    if (span <= 5000) {
      const idx = new Int32Array(span);
      for (let i = 0; i < span; i++) idx[i] = first + i;
      return idx;
    }
    const step = Math.ceil(span / 5000), pick = new Uint8Array(span);
    pick[span - 1] = 1;
    let nf = notableFrames ? M.lowerBound(notableFrames, first) : 0;
    const nfLen = notableFrames ? notableFrames.length : 0;
    for (let i = first; i < last; i += step) {
      const end = Math.min(i + step, last);
      pick[i - first] = 1;
      for (let l = 0; l < lines.length; l++) {
        const arr = lines[l].arr, fn = lines[l].values;
        let mnI = -1, mxI = -1, lo = Infinity, hi = -Infinity;
        if (arr) {
          for (let j = i; j < end; j++) { const v = arr[j]; if (v < lo) { lo = v; mnI = j; } if (v > hi) { hi = v; mxI = j; } }
        } else {
          for (let j = i; j < end; j++) { const v = fn(j); if (v < lo) { lo = v; mnI = j; } if (v > hi) { hi = v; mxI = j; } }
        }
        if (mnI >= 0) pick[mnI - first] = 1;
        if (mxI >= 0) pick[mxI - first] = 1;
      }
      while (nf < nfLen && notableFrames[nf] < end) { if (notableFrames[nf] >= first) pick[notableFrames[nf] - first] = 1; nf++; }
    }
    let cnt = 0; for (let i = 0; i < span; i++) cnt += pick[i];
    const idx = new Int32Array(cnt);
    for (let i = 0, k = 0; i < span; i++) if (pick[i]) idx[k++] = first + i;
    return idx;
  }

  function packPlotData(data, lines, bounds) {
    const idx = sampleIndices(data.timeSec, data.notableFrames, bounds.min, bounds.max, lines);
    const m = idx.length, t0 = data.timeSec[0], xs = new Float64Array(m);
    for (let k = 0; k < m; k++) xs[k] = data.timeSec[idx[k]] - t0;
    const out = [xs];
    for (let l = 0; l < lines.length; l++) {
      const arr = lines[l].arr, fn = lines[l].values;
      if (arr) {
        const ys = new Float64Array(m); let hasNan = false;
        for (let k = 0; k < m; k++) { const v = arr[idx[k]]; ys[k] = v; if (v !== v) hasNan = true; }
        if (!hasNan) { out.push(ys); continue; }
        const boxed = new Array(m);
        for (let k = 0; k < m; k++) { const v = ys[k]; boxed[k] = v === v ? v : null; }
        out.push(boxed);
      } else {
        const boxed = new Array(m);
        for (let k = 0; k < m; k++) { const v = fn(idx[k]); boxed[k] = Number.isFinite(v) ? v : null; }
        out.push(boxed);
      }
    }
    return out;
  }

  /* ── 766-Entry Uint32Array LUT Tactile Kernel ──────────────────────────── */
  let turboRgb = null;
  function getTurbo() {
    if (turboRgb) return turboRgb;
    const c = [
      [0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943],
      [0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604],
      [0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973]
    ];
    turboRgb = new Uint8ClampedArray(768);
    for (let i = 0; i < 256; i++) {
      const x = i / 255;
      for (let ch = 0; ch < 3; ch++) { const [a, b, cc, d, e, f] = c[ch]; turboRgb[i * 3 + ch] = 255 * (a + x * (b + x * (cc + x * (d + x * (e + x * f))))); }
    }
    return turboRgb;
  }
  const IS_LE = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;
  function buildTactileLut(mode, gain) {
    const rgba = new Uint32Array(766), inten = new Uint8Array(766), map = mode === 'heat' ? getTurbo() : null, sc = gain / 3;
    for (let s = 0; s <= 765; s++) {
      const v = Math.min(255, Math.round(s * sc));
      inten[s] = v > 8 ? v : 0;
      const r = map ? map[v * 3] : v, g = map ? map[v * 3 + 1] : v, b = map ? map[v * 3 + 2] : v;
      rgba[s] = IS_LE ? ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 255) >>> 0;
    }
    return { rgba, inten };
  }
  function tactileKernel(cur, base, outU32, lut) {
    const { rgba, inten } = lut, n = outU32.length;
    let sum = 0;
    for (let p = 0, i = 0; p < n; p++, i += 4) {
      let dr = cur[i] - base[i]; if (dr < 0) dr = -dr;
      let dg = cur[i + 1] - base[i + 1]; if (dg < 0) dg = -dg;
      let db = cur[i + 2] - base[i + 2]; if (db < 0) db = -db;
      const s = dr + dg + db; sum += inten[s]; outU32[p] = rgba[s];
    }
    return sum;
  }

  /* ── 1. Unified uPlot Panel ────────────────────────────────────────────── */
  function installPlots(app) {
    const { t, setPressed, describe, label, timeText, number } = app;
    const COLORS = ['#3a8d70', '#4d82c7', '#c5784e', '#8d65b2', '#c08f32', '#2b91a0', '#c2658b', '#888c8b'];
    const GCOL = { left: '#287d61', right: '#356fc0' }, GMET = { angleDeg: 'qaPlotAngle', raw: 'qaPlotRaw', angleSpeed: 'qaPlotSpeed' };
    const FMET = { fz: 'qaPlotFz', shear: 'qaPlotShear', fx: 'qaPlotFx', fy: 'qaPlotFy' };
    const PMET = { xyz: 'qaPlotPoseXyz', leftXyz: 'qaPlotPoseLeftXyz', rightXyz: 'qaPlotPoseRightXyz', speed: 'qaPlotPoseSpeed', step: 'qaPlotPoseStep', rel: 'qaPlotPoseRel', leftRpy: 'qaPlotPoseLeftRpy', rightRpy: 'qaPlotPoseRightRpy' };
    const PAXIS = { xyz: 'qaPlotPoseAxisPos', leftXyz: 'qaPlotPoseAxisPos', rightXyz: 'qaPlotPoseAxisPos', speed: 'qaPlotPoseAxisSpd', step: 'qaPlotPoseAxisStep', rel: 'qaPlotPoseAxisRel', leftRpy: 'qaPlotPoseAxisRpy', rightRpy: 'qaPlotPoseAxisRpy' };
    const PDMET = { norm: 'qaPlotPoseDeltaNorm', xyz: 'qaPlotPoseDeltaXyz', left: 'qaPlotPoseDeltaLeft', right: 'qaPlotPoseDeltaRight', rot: 'qaPlotPoseDeltaRot' };
    const PDAXIS = { norm: 'qaPlotPoseDeltaAxisMm', xyz: 'qaPlotPoseDeltaAxisMm', left: 'qaPlotPoseDeltaAxisMm', right: 'qaPlotPoseDeltaAxisMm', rot: 'qaPlotPoseDeltaAxisDeg' };
    const GUNIT = { angleDeg: '°', raw: '', angleSpeed: '°/s' }, LABELS = { offsets: 'qaPlotOffsets', sequence: 'qaPlotSequence', grippers: 'qaPlotGrippers', imu: 'qaPlotImu', force: 'qaPlotForce', pose: 'qaPlotPose', poseDelta: 'qaPlotPoseDelta' };
    const root = el('div', { class: 'qa-plots' }), shell = $('mediaWorkspace'), videoPane = $('cameraView'), handle = $('linkedHandle');
    let ratio = clamp(Number(C.storeGet('rdv.linked.ratio', 75)) || 75, 25, 75);
    const selections = { linked: new Set(['offsets', 'grippers']), analysis: new Set(Object.keys(LABELS)) };
    const hidden = { offsets: new Set(), sequence: new Set(), grippers: new Set(), imu: new Set(), force: new Set(), pose: new Set(), poseDelta: new Set() };
    let viewport = null, active = [], legacy = null, grip = 'angleDeg', forceMetric = 'fz', poseMetric = 'xyz', poseDeltaMetric = 'norm', poseJumpMm = 50, poseJumpDeg = 15, imuMode = 'accel', gripFull = false, env = true, hover = false, zoomMode = false;
    const poseDeltaCache = new WeakMap();
    const getPoseDelta = d => {
      if (!d || !global.NeoteSpatialMath?.computePoseAdjacentDelta) return null;
      let c = poseDeltaCache.get(d);
      if (!c) { c = global.NeoteSpatialMath.computePoseAdjacentDelta(d); poseDeltaCache.set(d, c); }
      return c;
    };
    const hasPoseData = d => Boolean(d?.poseTrace?.left?.min || d?.poseTrace?.right?.min);
    const resolvePlotPoseData = () => {
      const d = app.dataset(), csvD = app.session()?.csvPoseDataset || null;
      if (hasPoseData(d)) return d;
      if (hasPoseData(csvD)) return csvD;
      return d || csvD;
    };

    let lastLinkedH = -1, lastVideoH = -1, layoutRaf = 0;
    function layout(force = false) {
      if (app.view() !== 'linked' || $('session').hidden) return;
      const sc = $('mainScroll'), h = Math.max(422, Math.floor(sc.getBoundingClientRect().bottom - shell.getBoundingClientRect().top + sc.scrollTop - 8));
      const vh = Math.round(h * ratio / 100);
      if (!force && h === lastLinkedH && vh === lastVideoH) return;
      lastLinkedH = h; lastVideoH = vh;
      shell.style.setProperty('--linked-height', h + 'px');
      videoPane.style.setProperty('--linked-video-height', vh + 'px');
      handle.setAttribute('aria-valuenow', Math.round(ratio));
      app.updateGrid();
    }
    const scheduleLayout = () => { if (!layoutRaf) layoutRaf = requestAnimationFrame(() => { layoutRaf = 0; layout(); }); };
    const lo = new ResizeObserver(scheduleLayout); lo.observe($('mainScroll')); lo.observe(document.querySelector('.qa-strip'));
    let dragId = -1;
    handle.addEventListener('pointerdown', e => { if (e.button === 0) { dragId = e.pointerId; handle.setPointerCapture(dragId); } });
    handle.addEventListener('pointermove', e => { if (e.pointerId !== dragId) return; const b = shell.getBoundingClientRect(); if (b.height > 0) { ratio = clamp(100 * (e.clientY - b.top) / b.height, 25, 75); scheduleLayout(); } });
    handle.addEventListener('lostpointercapture', () => { dragId = -1; C.storeSet('rdv.linked.ratio', String(ratio)); });
    handle.addEventListener('keydown', e => { if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return; e.preventDefault(); ratio = clamp(ratio + (e.key === 'ArrowUp' ? -4 : 4), 25, 75); layout(); C.storeSet('rdv.linked.ratio', String(ratio)); });

    const disposeView = v => { if (!v) return; if (v.resizeRaf) cancelAnimationFrame(v.resizeRaf); if (v.tipRaf) cancelAnimationFrame(v.tipRaf); v.resize.disconnect(); v.plot.destroy(); if (v.tracks) v.tracks.canvas.width = v.tracks.canvas.height = 0; };
    const destroyManifest = () => { for (const v of active) disposeView(v); active = []; root.replaceChildren(); };
    const scrollHost = () => (app.view() === 'linked' ? $('linkedPane') : $('mainScroll'));
    function withScrollPin(fn) {
      const sc = scrollHost();
      const top = sc ? sc.scrollTop : 0;
      const prevH = root.offsetHeight;
      if (prevH > 0) root.style.minHeight = prevH + 'px';
      try { fn(); } finally {
        root.style.minHeight = '';
        if (sc) {
          sc.scrollTop = top;
          requestAnimationFrame(() => { if (Math.abs(sc.scrollTop - top) > 1) sc.scrollTop = top; });
        }
      }
    }
    const destroyLegacy = () => { if (legacy) { if (legacy.resizeRaf) cancelAnimationFrame(legacy.resizeRaf); if (legacy.tipRaf) cancelAnimationFrame(legacy.tipRaf); legacy.resize.disconnect(); legacy.plot.destroy(); legacy = null; } $('plot').replaceChildren(); };
    const curRange = () => viewport || { min: 0, max: Math.max(1e-3, app.session()?.qa?.duration || app.session()?.csvPoseDataset?.summary?.duration || app.duration() || 1) };

    function models(kind, d) {
      const at = (name, key, arrOrFn, ex = {}) => typeof arrOrFn === 'function' ? { name, key, values: arrOrFn, ...ex } : { name, key, arr: arrOrFn, values: i => arrOrFn[i], ...ex };
      const cKeys = d.activeCameraKeys || d.cameraKeys;
      const caps = new Map((app.session()?.channels || []).map(c => [M.cameraKey(d, c.key), label(c)]));
      const cName = k => caps.get(k) || (C.resolveRole(k) ? t(C.resolveRole(k).label) : k);
      if (kind === 'offsets') {
        const ls = cKeys.map(k => at(cName(k), k, d.camOffsetMs[k], { title: k, unit: 'ms' }));
        if (env) ls.push(at(t('qaMaxSpanTrace'), 'rawSpan', d.rawSpanMs, { unit: 'ms', color: '#8d948e', dash: [4, 3] }));
        return ls;
      }
      if (kind === 'sequence') return [
        ...cKeys.map(k => at(cName(k), k, i => d.camDeltaValid[k][i] && d.expectedSeqStep[k] != null ? d.camDeltaSeq[k][i] - d.expectedSeqStep[k] : NaN)),
        at('SYNTHETIC', 'SYNTHETIC', i => (d.frameAnomalyBitmask[i] & M.bits.SYNTHETIC) ? 1 : NaN, { points: true, color: '#d94e46' })
      ];
      const l = d.grippers.umi_left, r = d.grippers.umi_right;
      if (kind === 'grippers') {
        const val = (rd, i) => grip === 'raw' && !(rd.flags[i] & S.RAW) ? NaN : rd[grip][i];
        return [['left', 'qaPlotLeft', l], ['right', 'qaPlotRight', r]].flatMap(([s, k, rd]) => [
          at(t(k), s, grip === 'raw' ? i => val(rd, i) : rd[grip], { color: GCOL[s], unit: GUNIT[grip] }),
          at(t(k) + ' gap/bad', s + 'Gap', i => (rd.flags[i] & (S.GAP | S.INVALID)) ? val(rd, i) : NaN, { points: true, color: '#d94e46' })
        ]);
      }
      if (kind === 'force') {
        const chs = (app.session()?.channels || []).filter(c => c.group === 'tactile' && c.force);
        return chs.map(c => {
          const mk = M.cameraKey(d, c.key), vMap = mk ? d.camVideoFrameIdx?.[mk] : null;
          const arr = c.force[forceMetric];
          return at(label(c), c.key, i => {
            const vf = vMap ? vMap[i] : i;
            return vf >= 0 && vf < arr.length ? arr[vf] : NaN;
          }, { unit: 'N', title: c.key + ' (' + c.force.preset + ')' });
        });
      }
      if (kind === 'pose') {
        if (!hasPoseData(d)) return [];
        const hasL = Boolean(d.poseTrace?.left?.min), hasR = Boolean(d.poseTrace?.right?.min);
        const pmL = d.poseValidMask?.left, pmR = d.poseValidMask?.right;
        const pL = d.pose?.left, pR = d.pose?.right;
        const lName = t('qaPlotPoseLeftArm'), rName = t('qaPlotPoseRightArm');
        const axisCols = ['#e06c65', '#4bb87c', '#589be6'];
        const dualCols = { left: ['#2eb88a', '#4da3ff', '#78d6c6'], right: ['#e07b53', '#e6b34d', '#c57be8'] };
        const posVal = (pm, pos, axis) => i => (pm && pm[i] ? pos[i * 3 + axis] : NaN);
        const stepVal = (pm, pos) => i => {
          if (!pm || !pm[i] || i <= 0 || !pm[i - 1]) return NaN;
          const o = i * 3;
          return Math.hypot(pos[o] - pos[o - 3], pos[o + 1] - pos[o - 2], pos[o + 2] - pos[o - 1]);
        };
        const rpyVal = (pm, qArr, axis) => i => {
          if (!pm || !pm[i] || !qArr || !global.NeoteSpatialMath) return NaN;
          const q = global.NeoteSpatialMath.quatXyzwToWxyz(qArr, i * 4);
          return q ? global.NeoteSpatialMath.eulerDegFromQuatWxyz(q)[axis] : NaN;
        };
        if (poseMetric === 'xyz') {
          const out = [];
          if (hasL) for (let a = 0; a < 3; a++) out.push(at(`${lName} ${'XYZ'[a]}`, `l_${'xyz'[a]}`, posVal(pmL, pL.position, a), { unit: 'm', color: dualCols.left[a] }));
          if (hasR) for (let a = 0; a < 3; a++) out.push(at(`${rName} ${'XYZ'[a]}`, `r_${'xyz'[a]}`, posVal(pmR, pR.position, a), { unit: 'm', color: dualCols.right[a] }));
          return out;
        }
        if (poseMetric === 'leftXyz' || poseMetric === 'rightXyz') {
          const isL = poseMetric === 'leftXyz', ok = isL ? hasL : hasR, pm = isL ? pmL : pmR, pos = isL ? pL?.position : pR?.position, nm = isL ? lName : rName;
          return ok ? [0, 1, 2].map(a => at(`${nm} ${'XYZ'[a]}`, `${isL ? 'l' : 'r'}_${'xyz'[a]}`, posVal(pm, pos, a), { unit: 'm', color: axisCols[a] })) : [];
        }
        if (poseMetric === 'speed') {
          const out = [];
          if (hasL && pL.speedMps) out.push(at(lName, 'l_spd', pL.speedMps, { unit: 'm/s', color: '#2eb88a' }));
          if (hasR && pR.speedMps) out.push(at(rName, 'r_spd', pR.speedMps, { unit: 'm/s', color: '#e07b53' }));
          return out;
        }
        if (poseMetric === 'step') {
          const out = [];
          if (hasL) out.push(at(lName, 'l_step', stepVal(pmL, pL.position), { unit: 'm', color: '#2eb88a' }));
          if (hasR) out.push(at(rName, 'r_step', stepVal(pmR, pR.position), { unit: 'm', color: '#e07b53' }));
          return out;
        }
        if (poseMetric === 'rel') {
          if (!hasL || !hasR) return [];
          const out = [0, 1, 2].map(a => at('Δ' + 'XYZ'[a], 'rel_' + 'xyz'[a], i => (pmL[i] && pmR[i] ? pR.position[i * 3 + a] - pL.position[i * 3 + a] : NaN), { unit: 'm', color: axisCols[a] }));
          out.push(at(t('qaPlotPoseBase'), 'rel_dist', i => {
            if (!pmL[i] || !pmR[i]) return NaN;
            const o = i * 3;
            return Math.hypot(pR.position[o] - pL.position[o], pR.position[o + 1] - pL.position[o + 1], pR.position[o + 2] - pL.position[o + 2]);
          }, { unit: 'm', color: '#e6b34d', thick: true }));
          return out;
        }
        if (poseMetric === 'leftRpy' || poseMetric === 'rightRpy') {
          const isL = poseMetric === 'leftRpy', ok = isL ? hasL : hasR, pm = isL ? pmL : pmR, qArr = isL ? pL?.quaternion : pR?.quaternion, nm = isL ? lName : rName;
          return ok && qArr ? ['Roll', 'Pitch', 'Yaw'].map((lbl, a) => at(`${nm} ${lbl}`, `${isL ? 'l' : 'r'}_rpy_${a}`, rpyVal(pm, qArr, a), { unit: '°', color: axisCols[a] })) : [];
        }
        return [];
      }
      if (kind === 'poseDelta') {
        if (!hasPoseData(d)) return [];
        const pd = getPoseDelta(d);
        if (!pd) return [];
        const hasL = Boolean(d.poseTrace?.left?.min), hasR = Boolean(d.poseTrace?.right?.min);
        const lName = t('qaPlotPoseLeftArm'), rName = t('qaPlotPoseRightArm');
        const axisCols = ['#e06c65', '#4bb87c', '#589be6'];
        const dualCols = { left: ['#2eb88a', '#4da3ff', '#78d6c6'], right: ['#e07b53', '#e6b34d', '#c57be8'] };
        if (poseDeltaMetric === 'norm') {
          const out = [];
          if (hasL) out.push(at(`${lName} ‖Δp‖`, 'ld_norm', pd.left.stepMm, { unit: 'mm', digits: 1, color: '#2eb88a' }));
          if (hasR) out.push(at(`${rName} ‖Δp‖`, 'rd_norm', pd.right.stepMm, { unit: 'mm', digits: 1, color: '#e07b53' }));
          out.push(at(t('qaPlotPoseDeltaJump'), 'pd_jump', i => {
            let mx = NaN;
            if (hasL && pd.left.stepMm[i] >= poseJumpMm) mx = pd.left.stepMm[i];
            if (hasR && pd.right.stepMm[i] >= poseJumpMm && !(mx >= pd.right.stepMm[i])) mx = pd.right.stepMm[i];
            return mx;
          }, { points: true, unit: 'mm', digits: 1, color: '#d94e46' }));
          return out;
        }
        if (poseDeltaMetric === 'xyz') {
          const out = [];
          if (hasL) {
            out.push(at(`${lName} ΔX`, 'ld_x', pd.left.dxMm, { unit: 'mm', digits: 1, color: dualCols.left[0] }));
            out.push(at(`${lName} ΔY`, 'ld_y', pd.left.dyMm, { unit: 'mm', digits: 1, color: dualCols.left[1] }));
            out.push(at(`${lName} ΔZ`, 'ld_z', pd.left.dzMm, { unit: 'mm', digits: 1, color: dualCols.left[2] }));
          }
          if (hasR) {
            out.push(at(`${rName} ΔX`, 'rd_x', pd.right.dxMm, { unit: 'mm', digits: 1, color: dualCols.right[0] }));
            out.push(at(`${rName} ΔY`, 'rd_y', pd.right.dyMm, { unit: 'mm', digits: 1, color: dualCols.right[1] }));
            out.push(at(`${rName} ΔZ`, 'rd_z', pd.right.dzMm, { unit: 'mm', digits: 1, color: dualCols.right[2] }));
          }
          return out;
        }
        if (poseDeltaMetric === 'left' || poseDeltaMetric === 'right') {
          const isL = poseDeltaMetric === 'left', ok = isL ? hasL : hasR, sd = isL ? pd.left : pd.right, nm = isL ? lName : rName, px = isL ? 'ld' : 'rd';
          if (!ok) return [];
          return [
            at(`${nm} ΔX`, `${px}_sx`, sd.dxMm, { unit: 'mm', digits: 1, color: axisCols[0] }),
            at(`${nm} ΔY`, `${px}_sy`, sd.dyMm, { unit: 'mm', digits: 1, color: axisCols[1] }),
            at(`${nm} ΔZ`, `${px}_sz`, sd.dzMm, { unit: 'mm', digits: 1, color: axisCols[2] }),
            at(`${nm} ‖Δp‖`, `${px}_sn`, sd.stepMm, { unit: 'mm', digits: 1, color: '#e6b34d', thick: true }),
            at(t('qaPlotPoseDeltaJump'), `${px}_sj`, i => sd.stepMm[i] >= poseJumpMm ? sd.stepMm[i] : NaN, { points: true, unit: 'mm', digits: 1, color: '#d94e46' })
          ];
        }
        if (poseDeltaMetric === 'rot') {
          const out = [];
          if (hasL) out.push(at(`${lName} Δθ`, 'ld_rot', pd.left.rotDeg, { unit: '°', digits: 1, color: '#2eb88a' }));
          if (hasR) out.push(at(`${rName} Δθ`, 'rd_rot', pd.right.rotDeg, { unit: '°', digits: 1, color: '#e07b53' }));
          out.push(at(t('qaPlotPoseDeltaJump'), 'pd_rjump', i => {
            let mx = NaN;
            if (hasL && pd.left.rotDeg[i] >= poseJumpDeg) mx = pd.left.rotDeg[i];
            if (hasR && pd.right.rotDeg[i] >= poseJumpDeg && !(mx >= pd.right.rotDeg[i])) mx = pd.right.rotDeg[i];
            return mx;
          }, { points: true, unit: '°', digits: 1, color: '#d94e46' }));
          return out;
        }
        return [];
      }
      if (imuMode === 'dt') return [
        at(t('qaPlotLeft'), 'leftDt', l.dtMs, { unit: 'ms' }), at(t('qaPlotRight'), 'rightDt', r.dtMs, { unit: 'ms' }), at('IMU', 'imuDt', d.imu.dtMs, { unit: 'ms' }),
        at('gap', 'gapExceeded', i => { let mx = -1; for (const x of [l, r, d.imu]) if (x.flags[i] & S.GAP) mx = Math.max(mx, Number.isFinite(x.dtMs[i]) ? x.dtMs[i] : 0); return mx >= 0 ? mx : NaN; }, { points: true, color: '#d94e46' })
      ];
      return (imuMode === 'accel' ? ['ax', 'ay', 'az', 'accelNorm'] : ['gx', 'gy', 'gz']).map(k => at(k === 'accelNorm' ? '‖a‖' : k, k, d.imu[k], { unit: imuMode === 'accel' ? 'g' : '°/s', thick: k === 'accelNorm' }));
    }

    function setZoom(b) {
      const dur = app.session()?.qa?.duration || app.session()?.csvPoseDataset?.summary?.duration || app.duration(); if (!dur) return;
      viewport = b ? { min: clamp(b.min, 0, dur), max: clamp(b.max, 0, dur) } : null;
      if (viewport && viewport.max - viewport.min < 1e-5) { viewport = null; return; }
      const r = curRange();
      for (const v of active) { v.plot.setData(packPlotData(v.data, v.lines, r), false); v.plot.setScale('x', r); v.resetCursor(); }
      moveCursors(app.clock.current);
    }
    function drawRefs(plot, refs) {
      if (!refs.length) return;
      const ctx = plot.ctx, { left, top, width, height } = plot.bbox;
      ctx.save(); ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip();
      ctx.strokeStyle = '#a78351'; ctx.setLineDash([5, 4]);
      for (const val of refs) { const y = plot.valToPos(val, 'y', true); ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + width, y); ctx.stroke(); }
      ctx.restore();
    }
    function wirePointer(view, onSeek, onZoom, tipFn) {
      const { plot, selection, tooltip } = view, surf = plot.over;
      let drag = null, prev = null, rect = null, tipW = 180, lastTipX = 0;
      view.invalidateRect = () => { rect = null; };
      const getRect = () => rect || (rect = surf.getBoundingClientRect());
      const xOf = e => { const b = getRect(); return b.width > 0 ? clamp(e.clientX - b.left, 0, b.width) : 0; };
      const placeTip = (x, w) => { tooltip.style.transform = 'translateX(' + Math.round(clamp(x, 0, Math.max(0, w - tipW))) + 'px)'; };
      surf.addEventListener('pointerenter', () => { rect = surf.getBoundingClientRect(); });
      surf.addEventListener('pointerdown', e => { if (e.button !== 0) return; rect = surf.getBoundingClientRect(); const x = xOf(e); drag = { id: e.pointerId, start: x, zoom: e.shiftKey || zoomMode }; surf.setPointerCapture(e.pointerId); if (!drag.zoom) onSeek(plot.posToVal(x, 'x'), true); });
      surf.addEventListener('pointermove', e => {
        const b = getRect(), x = b.width > 0 ? clamp(e.clientX - b.left, 0, b.width) : 0;
        if (drag?.id === e.pointerId) {
          if (drag.zoom) { selection.hidden = false; selection.style.left = Math.min(drag.start, x) + 'px'; selection.style.width = Math.abs(drag.start - x) + 'px'; }
          else onSeek(plot.posToVal(x, 'x'), false);
        } else if (hover && !zoomMode && !e.buttons) onSeek(plot.posToVal(x, 'x'), true);
        const k = tipFn(plot.posToVal(x, 'x'), tooltip, prev);
        if (k !== undefined) {
          const changed = k !== prev || tooltip.hidden;
          prev = k; lastTipX = x;
          if (tooltip.hidden) tooltip.hidden = false;
          placeTip(x, b.width);
          if (changed && !view.tipRaf) {
            view.tipRaf = requestAnimationFrame(() => {
              view.tipRaf = 0;
              if (tooltip.hidden) return;
              const w = tooltip.offsetWidth;
              if (w > 0 && w !== tipW) { tipW = w; placeTip(lastTipX, (rect || surf.getBoundingClientRect()).width); }
            });
          }
        }
      });
      surf.addEventListener('pointerup', e => {
        if (drag?.id !== e.pointerId) return;
        const x = xOf(e);
        if (drag.zoom) { Math.abs(x - drag.start) > 7 ? onZoom({ min: plot.posToVal(Math.min(x, drag.start), 'x'), max: plot.posToVal(Math.max(x, drag.start), 'x') }) : onSeek(plot.posToVal(x, 'x'), true); }
        drag = null; selection.hidden = true;
      });
      surf.addEventListener('lostpointercapture', () => { drag = null; selection.hidden = true; });
      surf.addEventListener('pointerleave', () => { tooltip.hidden = true; prev = null; rect = null; });
      surf.addEventListener('dblclick', () => onZoom(null));
      view.tracks?.rails.addEventListener('click', e => { rect = surf.getBoundingClientRect(); onSeek(plot.posToVal(xOf(e), 'x'), true); });
    }
    const axisStyle = () => { const st = getComputedStyle(document.documentElement); const g = st.getPropertyValue('--line').trim(); return { stroke: st.getPropertyValue('--muted').trim(), grid: { stroke: g }, ticks: { stroke: g } }; };

    function mountUplot(opts, plotData, host, h, onSeek, onZoom, tipFn, tracks = null) {
      const plot = new global.uPlot({ width: Math.max(250, host.clientWidth), height: h, cursor: { x: false, y: false, drag: { x: false, y: false, setScale: false }, points: { show: false } }, legend: { show: false, live: false }, ...opts }, plotData, host);
      const vertical = el('i', { class: 'qa-plot-cursor vertical' }), horizontal = el('i', { class: 'qa-plot-cursor horizontal', hidden: true });
      const selection = el('div', { class: 'qa-plot-selection', hidden: true }), tooltip = el('pre', { class: 'qa-plot-tip', hidden: true });
      plot.over.append(vertical, horizontal, selection, tooltip);
      const view = { plot, vertical, horizontal, resize: null, resizeRaf: 0, tipRaf: 0, selection, tooltip, tracks, lastX: NaN, lastY: NaN, lastVis: null, lastHVis: null, lastIdx: -2, invalidateRect: null, resetCursor() { this.lastX = this.lastY = NaN; this.lastVis = this.lastHVis = null; this.lastIdx = -2; } };
      view.resize = new ResizeObserver(() => {
        if (view.resizeRaf) return;
        view.resizeRaf = requestAnimationFrame(() => {
          view.resizeRaf = 0;
          const w = Math.max(250, host.clientWidth);
          if (plot.width !== w) plot.setSize({ width: w, height: h });
          view.invalidateRect?.();
          view.resetCursor();
          moveCursors(app.clock.current);
        });
      });
      view.resize.observe(host);
      wirePointer(view, onSeek, onZoom, tipFn);
      return view;
    }

    function rerenderPlot(kind, data) {
      const oldCard = root.querySelector(`section.qa-plot-card[data-plot="${kind}"]`);
      if (!oldCard) { render(); return; }
      withScrollPin(() => {
        const idx = active.findIndex(v => v.kind === kind);
        if (idx >= 0) { disposeView(active[idx]); active.splice(idx, 1); }
        const next = makePlot(kind, data, oldCard);
        if (next) active.push(next);
        moveCursors(app.clock.current);
      });
    }

    function makePlot(kind, data, replaceNode = null) {
      const card = el('section', { class: 'panel qa-plot-card', dataset: { plot: kind } });
      const head = el('header', {}, el('h3', { text: t(LABELS[kind]) }));
      const addB = (lbl, fn, pr) => { const b = el('button', { type: 'button', class: 'btn', text: t(lbl), on: { click: fn } }); if (pr !== undefined) setPressed(b, pr); head.append(b); };
      if (kind === 'offsets') addB('qaPlotSpan', () => { env = !env; rerenderPlot(kind, data); }, env);
      if (kind === 'grippers') {
        addB(gripFull ? 'qaPlotCompact' : 'qaPlotFull', () => { gripFull = !gripFull; rerenderPlot(kind, data); });
        const sel = el('select', { on: { change: e => { grip = e.target.value; rerenderPlot(kind, data); } } }, ...Object.entries(GMET).map(([k, v]) => el('option', { value: k, text: t(v) })));
        sel.value = grip; describe(sel, t('qaPlotGrippers')); head.append(sel);
      }
      if (kind === 'imu') for (const [m, l] of [['accel', 'qaPlotAccel'], ['gyro', 'qaPlotGyro'], ['dt', 'qaPlotDt']]) addB(l, () => { imuMode = m; rerenderPlot(kind, data); }, imuMode === m);
      if (kind === 'force') {
        const sel = el('select', { on: { change: e => { forceMetric = e.target.value; rerenderPlot(kind, data); } } }, ...Object.entries(FMET).map(([k, v]) => el('option', { value: k, text: t(v) })));
        sel.value = forceMetric; describe(sel, t('qaPlotForce')); head.append(sel);
      }
      if (kind === 'pose') {
        const sel = el('select', { on: { change: e => { poseMetric = e.target.value; rerenderPlot(kind, data); } } }, ...Object.entries(PMET).map(([k, v]) => el('option', { value: k, text: t(v) })));
        sel.value = poseMetric; describe(sel, t('qaPlotPose')); head.append(sel);
      }
      if (kind === 'poseDelta') {
        const pd = getPoseDelta(data);
        const fi = global.NeoteSpatialMath?.resolveFrameInfo?.(app.session(), data);
        const titleBox = el('div', { class: 'qa-plot-head-main' }, head.firstChild);
        if (fi?.openxr) titleBox.append(el('span', { class: 'traj-pill is-pico', text: 'PICO' }));
        head.prepend(titleBox);
        const tools = el('div', { class: 'qa-plot-head-tools' });
        if (pd && hasPoseData(data)) {
          const isRot = poseDeltaMetric === 'rot';
          const useL = Boolean(data.poseTrace?.left?.min) && poseDeltaMetric !== 'right';
          const useR = Boolean(data.poseTrace?.right?.min) && poseDeltaMetric !== 'left';
          const info = global.NeoteSpatialMath.collectPoseJumpFrames(pd, { mode: poseDeltaMetric, thresholdMm: poseJumpMm, thresholdDeg: poseJumpDeg, useLeft: useL, useRight: useR });
          const unit = isRot ? '°' : ' mm';
          const parts = [];
          if (Number.isFinite(info.maxLeft)) parts.push(t('qaPlotPoseLeftArm') + ' ' + number(info.maxLeft, 1) + unit);
          if (Number.isFinite(info.maxRight)) parts.push(t('qaPlotPoseRightArm') + ' ' + number(info.maxRight, 1) + unit);
          if (parts.length) tools.append(el('span', { class: 'qa-pose-delta-stat', text: t('qaPlotPoseDeltaMax') + ' ' + parts.join(' · ') }));
          if (info.frames.length) {
            tools.append(el('button', {
              type: 'button',
              class: 'btn qa-jump-btn',
              text: t('qaPlotPoseDeltaJumpBtn', { n: info.frames.length }),
              on: {
                click: () => {
                  const curIdx = data.isCsvFallback ? M.nearest(data, app.clock.current.time + data.timeSec[0]) : app.clock.current.index;
                  const target = info.frames.find(i => i > curIdx) ?? info.frames[0];
                  if (data.isCsvFallback) { app.pause(); app.seek(M.mediaTime(data, target)); }
                  else app.seekFrame(target, { pause: true });
                }
              }
            }));
          } else {
            tools.append(el('span', { class: 'qa-pose-delta-ok', text: t('qaPlotPoseDeltaNoJump') }));
          }
          const thrOpts = isRot ? [10, 15, 30, 45] : [20, 50, 100, 150];
          const thrSel = el('select', {
            on: { change: e => { if (isRot) poseJumpDeg = Number(e.target.value); else poseJumpMm = Number(e.target.value); rerenderPlot(kind, data); } }
          }, ...thrOpts.map(v => el('option', { value: String(v), text: t('qaPlotPoseDeltaThr') + ' ' + v + (isRot ? '°' : ' mm') })));
          thrSel.value = String(isRot ? poseJumpDeg : poseJumpMm);
          describe(thrSel, t('qaPlotPoseDeltaThr'));
          tools.append(thrSel);
        }
        const sel = el('select', { on: { change: e => { poseDeltaMetric = e.target.value; rerenderPlot(kind, data); } } }, ...Object.entries(PDMET).map(([k, v]) => el('option', { value: k, text: t(v) })));
        sel.value = poseDeltaMetric; describe(sel, t('qaPlotPoseDelta'));
        tools.append(sel);
        head.append(tools);
      }
      if (kind === 'sequence') head.firstChild.textContent += ' · ' + (data.activeCameraKeys || data.cameraKeys).map(k => k + ': Δ=' + (data.expectedSeqStep[k] ?? '—')).join(', ');
      const chart = el('div', { class: 'qa-plot-surface' }), guide = kind === 'grippers' || kind === 'offsets' || kind === 'force' || kind === 'pose' || kind === 'poseDelta';
      card.append(head, guide ? el('p', { class: 'qa-plot-caption', text: t(kind === 'grippers' ? 'qaPlotGripperNote' : kind === 'force' ? 'qaPlotForceNote' : kind === 'pose' ? 'qaPlotPoseNote' : kind === 'poseDelta' ? 'qaPlotPoseDeltaNote' : 'qaPlotOffsetNote') }) : null, chart);

      let tracks = null;
      if (kind === 'grippers') {
        const durT = app.session().qa.duration, lbls = el('div', { class: 'qa-gripper-button-labels' });
        for (const [s, k] of [['left', 'qaPlotLeftButton'], ['right', 'qaPlotRightButton']]) {
          const sp = data.buttonRanges[s]; let sec = 0;
          for (let j = 0; j < sp.length; j += 2) sec += (sp[j + 1] < data.timeSec.length ? M.mediaTime(data, sp[j + 1]) : durT) - M.mediaTime(data, sp[j]);
          const spEl = el('span', { text: t(k) + ' · ' + (sp.length / 2) + ' · ' + sec.toFixed(1) + 's' });
          spEl.style.setProperty('--series-color', GCOL[s]); lbls.append(spEl);
        }
        const canvas = el('canvas', { attrs: { 'aria-hidden': 'true' } }), cursor = el('i', { class: 'qa-plot-cursor vertical' }), rails = el('div', { class: 'qa-gripper-rails' }, canvas, cursor);
        tracks = { group: el('div', { class: 'qa-gripper-buttons', attrs: { role: 'group', 'aria-label': t('qaPlotButtonTracks') } }, lbls, rails), rails, canvas, cursor };
        card.append(tracks.group, el('p', { class: 'qa-gripper-track-note', text: t('qaPlotButtonTracks') }));
      }
      if (replaceNode && replaceNode.parentNode) replaceNode.replaceWith(card);
      else root.append(card);

      const lines = models(kind, data), axis = axisStyle(), thr = app.thresholds(), warnRef = app.session()?.qa?.effectiveWarnMs ?? thr.warnMs, safe = (v, fb) => Number.isFinite(v) ? v : fb;
      if ((kind === 'force' || kind === 'pose' || kind === 'poseDelta') && !lines.length) {
        chart.append(el('p', { class: 'qa-plot-empty', text: t(kind === 'force' ? 'qaForceEmpty' : 'qaPlotPoseEmpty') }));
        return null;
      }
      const refs = kind === 'offsets' ? [-warnRef, warnRef]
        : kind === 'imu' ? (imuMode === 'dt' ? [thr.gripperMs, thr.imuMs] : [imuMode === 'accel' ? 1 : 0])
        : (kind === 'force' || kind === 'pose') ? [0]
        : kind === 'poseDelta' ? (poseDeltaMetric === 'norm' ? [poseJumpMm] : poseDeltaMetric === 'rot' ? [poseJumpDeg] : [0, -poseJumpMm, poseJumpMm])
        : [];
      const y = { auto: true };
      if (kind === 'offsets') y.range = (_, lo, hi) => [Math.min(-warnRef * 1.1, safe(lo, 0)), Math.max(warnRef * 1.1, safe(hi, 0))];
      if (kind === 'grippers' && gripFull && grip === 'angleDeg') y.range = (_, lo, hi) => [0, Math.max(60, safe(hi, 60))];
      if (kind === 'imu' && imuMode !== 'dt') y.range = (_, lo, hi) => { const rf = imuMode === 'accel' ? 1 : 0, a = Math.min(rf, safe(lo, rf)), b = Math.max(rf, safe(hi, rf)), p = (b - a || 1) * 0.05; return [a - p, b + p]; };
      if (kind === 'imu' && imuMode === 'dt') y.range = (_, lo, hi) => [Math.min(0, safe(lo, 0)), Math.max(thr.gripperMs, thr.imuMs, safe(hi, 0)) * 1.1];
      if (kind === 'poseDelta' && (poseDeltaMetric === 'norm' || poseDeltaMetric === 'rot')) {
        const refThr = poseDeltaMetric === 'rot' ? poseJumpDeg : poseJumpMm;
        y.range = (_, lo, hi) => [0, Math.max(refThr * 1.15, safe(hi, refThr) * 1.08)];
      }

      const trackBg = axis.grid.stroke;
      const drawBtns = pl => {
        const w = pl.over.clientWidth; if (w <= 0) return;
        tracks.group.style.setProperty('--track-left', pl.over.offsetLeft + 'px'); tracks.rails.style.width = w + 'px';
        const dpr = global.devicePixelRatio || 1; tracks.canvas.width = Math.round(w * dpr); tracks.canvas.height = Math.round(28 * dpr);
        const ctx = tracks.canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const first = M.lowerBound(data.timeSec, pl.scales.x.min + data.timeSec[0]), last = M.lowerBound(data.timeSec, pl.scales.x.max + data.timeSec[0]);
        const bg = trackBg, durT = app.session().qa.duration;
        for (const [s, r] of [['left', 0], ['right', 1]]) {
          const y0 = r * 14 + 2; ctx.fillStyle = bg; ctx.fillRect(0, y0, w, 10); ctx.fillStyle = GCOL[s];
          const sp = data.buttonRanges[s];
          for (let j = M.lowerBound(sp, first) & ~1; j < sp.length && sp[j] <= last; j += 2) {
            const x0 = Math.max(0, pl.valToPos(M.mediaTime(data, sp[j]), 'x')), x1 = Math.min(w, pl.valToPos(sp[j + 1] < data.timeSec.length ? M.mediaTime(data, sp[j + 1]) : durT, 'x'));
            if (x1 > x0) ctx.fillRect(x0, y0, Math.max(1, x1 - x0), 10);
          }
        }
      };
      const view = mountUplot({
        scales: { x: { time: false }, y },
        axes: [
          { ...axis, size: 36, gap: 6, ...(guide ? { label: t('qaPlotTimeAxis'), labelSize: 16 } : {}), values: (_, ts) => ts.map(v => number(v, 3) + (guide ? '' : ' s')) },
          { ...axis, size: 48, ...(guide ? { label: t(kind === 'offsets' ? 'qaPlotOffsetAxis' : kind === 'force' ? FMET[forceMetric] : kind === 'pose' ? PAXIS[poseMetric] : kind === 'poseDelta' ? PDAXIS[poseDeltaMetric] : GMET[grip]), labelSize: 18 } : kind === 'imu' ? { label: t(imuMode === 'accel' ? 'qaPlotAccel' : imuMode === 'gyro' ? 'qaPlotGyro' : 'qaPlotDt'), labelSize: 18 } : {}) }
        ],
        series: [{}, ...lines.map((l, i) => ({ label: l.name, stroke: l.color || COLORS[i % COLORS.length], width: l.points ? 0 : l.thick ? 2.5 : 1.4, show: !hidden[kind].has(l.key), dash: l.dash, paths: l.points ? () => null : undefined, points: l.points ? { show: true, size: 7, fill: l.color, stroke: l.color } : { show: false } }))],
        hooks: { drawAxes: [inst => drawRefs(inst, refs)], ...(tracks ? { draw: [drawBtns] } : {}) }
      }, packPlotData(data, lines, curRange()), chart, guide ? 190 : 175,
        (sec, p) => {
          const idx = M.nearest(data, sec + data.timeSec[0]);
          if (idx < 0) return;
          if (data.isCsvFallback) { if (p) app.pause(); app.seek(M.mediaTime(data, idx)); return; }
          if (idx !== app.clock.current.index || (p && app.playing())) app.seekFrame(idx, { pause: p });
        },
        setZoom,
        (sec, tip, prev) => {
          const idx = M.nearest(data, sec + data.timeSec[0]); if (idx < 0) return undefined;
          if (idx === prev && !tip.hidden) return idx;
          if (kind === 'sequence') {
            const raw = app.clock.raw(idx);
            tip.textContent = '#' + data.frameIndex[idx] + ' · ' + timeText(M.mediaTime(data, idx), 3) + '\n' + (data.activeCameraKeys || data.cameraKeys).map(k => { const r = raw?.cameras?.[k]; return k + ' seq ' + (r?.sequence ?? '—') + ' Δ ' + (data.camDeltaValid[k][idx] ? data.camDeltaSeq[k][idx] : '—') + (r?.reason ? ' · ' + r.reason : ''); }).join('\n');
          } else {
            let hdr = '#' + data.frameIndex[idx] + ' · ' + timeText(M.mediaTime(data, idx), 3);
            if (kind === 'poseDelta') {
              const pd = getPoseDelta(data);
              if (pd) {
                const gapL = pd.left.frameGap[idx], gapR = pd.right.frameGap[idx];
                const dtL = pd.left.dtMs[idx], dtR = pd.right.dtMs[idx];
                const dtVal = Number.isFinite(dtL) ? dtL : dtR;
                const gapMax = Math.max(gapL || 0, gapR || 0);
                if (Number.isFinite(dtVal)) hdr += ' · Δt ' + number(dtVal, 1) + ' ms';
                if (gapMax > 1) hdr += ' · ' + t('qaPlotPoseDeltaGap', { n: gapMax });
              }
            }
            tip.textContent = hdr + '\n' + lines.filter((_, i) => view.plot.series[i + 1].show).map(l => { const v = l.values(idx); return l.name + '  ' + (Number.isFinite(v) ? number(v, l.digits ?? 3) + (l.unit ? ' ' + l.unit : '') : '—'); }).join('\n');
          }
          return idx;
        }, tracks);
      view.plot.setScale('x', curRange());
      Object.assign(view, { data, lines, kind, card });

      const leg = el('div', { class: 'qa-read-legend', attrs: { role: 'group', 'aria-label': t('qaPlotSeries') } });
      lines.forEach((l, i) => {
        const it = el('button', { type: 'button', class: 'qa-legend-item', text: l.name + (l.unit ? ' (' + l.unit + ')' : ''), title: l.title || l.name });
        it.style.setProperty('--series-color', l.color || COLORS[i % COLORS.length]);
        if (l.dash) it.dataset.stroke = 'dashed';
        setPressed(it, !hidden[kind].has(l.key));
        it.addEventListener('click', () => { const sh = hidden[kind].has(l.key); sh ? hidden[kind].delete(l.key) : hidden[kind].add(l.key); setPressed(it, sh); view.plot.setSeries(i + 1, { show: sh }); view.resetCursor(); moveCursors(app.clock.current); });
        leg.append(it);
      });
      if (refs.length && kind !== 'force' && kind !== 'pose') {
        const refTxt = kind === 'offsets' ? '±' + warnRef + ' ms ' + t('qaWarnRef')
          : kind === 'poseDelta' ? (poseDeltaMetric === 'norm' ? t('qaPlotPoseDeltaThr') + ' ' + poseJumpMm + ' mm' : poseDeltaMetric === 'rot' ? t('qaPlotPoseDeltaThr') + ' ' + poseJumpDeg + '°' : t('qaPlotPoseDeltaThr') + ' ±' + poseJumpMm + ' mm')
          : imuMode === 'dt' ? t('qaGripThreshold') + ' ' + thr.gripperMs + ' · ' + t('qaImuThreshold') + ' ' + thr.imuMs + ' ms'
          : imuMode === 'accel' ? '1.0 g ' + t('qaAccelRef') : '0 °/s ' + t('qaGyroRef');
        const n = el('span', { class: 'qa-legend-item qa-legend-reference', dataset: { stroke: 'dashed' }, text: refTxt });
        n.style.setProperty('--series-color', '#a78351'); leg.append(n);
      }
      chart.before(leg);
      return view;
    }

    function moveCursors(f) {
      const sec = f.time;
      if (legacy) {
        const x = legacy.plot.scales.x, vis = sec >= x.min && sec <= x.max;
        if (vis !== legacy.lastVis) { legacy.lastVis = vis; legacy.vertical.hidden = !vis; }
        if (vis) {
          const qx = Math.round(legacy.plot.valToPos(sec, 'x') * 2) * 0.5;
          if (qx !== legacy.lastX) { legacy.lastX = qx; legacy.vertical.style.transform = 'translateX(' + qx + 'px)'; }
        }
      }
      const idxOf = v => v.data.isCsvFallback ? M.nearest(v.data, sec + v.data.timeSec[0]) : f.index;
      for (let k = 0; k < active.length; k++) {
        const v = active[k], { plot, lines, vertical, horizontal, tracks } = v;
        const curIdx = idxOf(v);
        if (curIdx < 0) continue;
        const x = plot.scales.x, vis = sec >= x.min && sec <= x.max, visCh = vis !== v.lastVis;
        if (visCh) { v.lastVis = vis; vertical.hidden = !vis; if (tracks) tracks.cursor.hidden = !vis; }
        if (vis) {
          const qx = Math.round(plot.valToPos(sec, 'x') * 2) * 0.5;
          if (qx !== v.lastX) {
            v.lastX = qx;
            const tf = 'translateX(' + qx + 'px)';
            vertical.style.transform = tf;
            if (tracks) tracks.cursor.style.transform = tf;
          }
        }
        if (visCh || curIdx !== v.lastIdx) {
          v.lastIdx = curIdx;
          let yVal = NaN;
          if (vis) {
            for (let i = 0; i < lines.length; i++) {
              if (!plot.series[i + 1].show) continue;
              const val = lines[i].arr ? lines[i].arr[curIdx] : lines[i].values(curIdx);
              if (Number.isFinite(val)) { yVal = val; break; }
            }
          }
          const hVis = vis && Number.isFinite(yVal);
          if (hVis !== v.lastHVis) { v.lastHVis = hVis; horizontal.hidden = !hVis; }
          if (hVis) {
            const qy = Math.round(plot.valToPos(yVal, 'y') * 2) * 0.5;
            if (qy !== v.lastY) { v.lastY = qy; horizontal.style.transform = 'translateY(' + qy + 'px)'; }
          }
        }
      }
    }

    function render() {
      destroyManifest();
      const view = app.view(); if ((view !== 'linked' && view !== 'analysis' && view !== 'spatial') || !app.session()) { root.remove(); return; }
      if (view === 'spatial') {
        const pd = resolvePlotPoseData();
        if (!hasPoseData(pd) || !global.uPlot) { root.remove(); return; }
        $('spatialPlotMount').append(root);
        active = [makePlot('pose', pd), makePlot('poseDelta', pd)].filter(Boolean);
        moveCursors(app.clock.current);
        return;
      }
      $(view === 'linked' ? 'linkedPlotMount' : 'analysisPlotMount').append(root); layout(true);
      const d = app.dataset(), pd = resolvePlotPoseData();
      if (!d || !global.uPlot) {
        if (view === 'analysis' && hasPoseData(pd) && global.uPlot) {
          active = [makePlot('pose', pd), makePlot('poseDelta', pd)].filter(Boolean);
          moveCursors(app.clock.current);
          return;
        }
        if (view === 'analysis' && !app.session()?.manifest) { root.remove(); return; }
        root.append(el('p', { class: 'panel qa-plot-empty', text: t(!global.uPlot ? 'qaPlotUnavailable' : app.session()?.qa ? 'qaIndexing' : 'qaPlotNoData') }));
        return;
      }
      const bar = el('div', { class: 'qa-plot-controls' }), set = selections[view];
      for (const k of Object.keys(LABELS)) { const cb = el('input', { type: 'checkbox', checked: set.has(k), on: { change: () => { cb.checked ? set.add(k) : set.delete(k); withScrollPin(render); } } }); bar.append(el('label', {}, cb, t(LABELS[k]))); }
      const hb = el('button', { type: 'button', class: 'btn', text: t('qaPlotHover'), on: { click: () => { hover = !hover; setPressed(hb, hover); } } });
      const zb = el('button', { type: 'button', class: 'btn', text: t('qaPlotZoom'), on: { click: () => { zoomMode = !zoomMode; setPressed(zb, zoomMode); } } });
      setPressed(hb, hover); setPressed(zb, zoomMode);
      bar.append(hb, zb, el('button', { type: 'button', class: 'btn', text: t('qaPlotReset'), on: { click: () => setZoom(null) } }), el('small', { text: t('qaPlotHelp') }));
      root.append(bar);
      if (set.size) active = Object.keys(LABELS).filter(k => set.has(k)).map(k => makePlot(k, (k === 'pose' || k === 'poseDelta') ? pd : d)).filter(Boolean);
      else root.append(el('p', { class: 'panel qa-plot-empty', text: t('qaPlotChoose') }));
      moveCursors(app.clock.current);
    }

    function renderLegacy(model) {
      destroyLegacy(); const host = $('plot'); if (!model?.x.length || !global.uPlot) return;
      const axis = axisStyle(), refs = model.threshold != null ? [model.threshold] : [], xMin = Math.min(0, model.x[0]), xMax = Math.max(xMin + 1e-3, app.duration(), model.x[model.x.length - 1]);
      legacy = mountUplot({
        scales: { x: { time: false, min: xMin, max: xMax }, y: { auto: true } },
        axes: [{ ...axis, size: 34, values: (_, ts) => ts.map(v => number(v, 2) + ' s') }, { ...axis, size: 54 }],
        series: [{}, { stroke: getComputedStyle(document.documentElement).getPropertyValue('--trace').trim() || '#327560', width: 1.5, points: { show: model.x.length === 1, size: 6 } }],
        hooks: { drawAxes: [inst => drawRefs(inst, refs)] }
      }, [model.x, model.y], host, 220, (sec, p) => { if (p) app.pause(); app.seek(sec); }, b => { legacy.plot.setScale('x', b || { min: xMin, max: xMax }); legacy.resetCursor(); moveCursors(app.clock.current); },
        (sec, tip, prev) => {
          const i = clamp(M.lowerBound(model.x, sec), 0, model.x.length - 1), idx = i > 0 && Math.abs(model.x[i - 1] - sec) < Math.abs(model.x[i] - sec) ? i - 1 : i;
          if (idx === prev && !tip.hidden) return idx;
          tip.textContent = (model.x[idx] < 0 ? '−' : '') + timeText(Math.abs(model.x[idx]), 3) + ' · ' + number(model.y[idx], 5) + (model.kind === 'timing' ? ' ms' : '');
          return idx;
        });
      moveCursors(app.clock.current);
    }

    app.on('view', render); app.on('session', render); app.on('data', () => { imuMode = app.session()?.qa?.imuEnabled === false ? 'dt' : 'accel'; if (app.session()?.channels?.some(c => c.force)) selections.linked.add('force'); if (hasPoseData(resolvePlotPoseData())) selections.linked.add('pose'); render(); }); app.on('force', () => { selections.linked.add('force'); selections.analysis.add('force'); render(); }); app.on('locale', render); app.on('theme', render);
    app.on('release', () => { if (layoutRaf) { cancelAnimationFrame(layoutRaf); layoutRaf = 0; } lastLinkedH = lastVideoH = -1; viewport = null; Object.values(hidden).forEach(s => s.clear()); destroyManifest(); destroyLegacy(); root.remove(); });
    app.clock.subscribe(moveCursors);
    return { renderLegacy, destroyLegacy, layout };
  }

  let turboRgba = null;
  function getTurboRgba() {
    if (turboRgba) return turboRgba;
    const rgb = getTurbo();
    turboRgba = new Uint8Array(1024);
    for (let i = 0; i < 256; i++) {
      turboRgba[i * 4] = rgb[i * 3]; turboRgba[i * 4 + 1] = rgb[i * 3 + 1]; turboRgba[i * 4 + 2] = rgb[i * 3 + 2]; turboRgba[i * 4 + 3] = 255;
    }
    return turboRgba;
  }
  function createTactileGl(canvas) {
    let gl;
    try { gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, powerPreference: 'low-power' }); } catch { return null; }
    if (!gl) return null;
    const vsSrc = '#version 300 es\nout vec2 vUv;\nvoid main(){vec2 p=vec2((gl_VertexID&1)*4-1,(gl_VertexID&2)*2-1);vUv=vec2(p.x*0.5+0.5,0.5-p.y*0.5);gl_Position=vec4(p,0.0,1.0);}';
    const fsSrc = '#version 300 es\nprecision mediump float;\nin vec2 vUv;\nuniform sampler2D uCur;\nuniform sampler2D uBase;\nuniform sampler2D uLut;\nuniform float uScale;\nuniform int uHeat;\nout vec4 fragColor;\nvoid main(){vec3 d=abs(texture(uCur,vUv).rgb-texture(uBase,vUv).rgb);float v=clamp((d.r+d.g+d.b)*uScale,0.0,1.0);vec3 rgb=uHeat==1?texture(uLut,vec2((v*255.0+0.5)/256.0,0.5)).rgb:vec3(v);fragColor=vec4(rgb,1.0);}';
    const compile = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : (gl.deleteShader(s), null); };
    const vs = compile(gl.VERTEX_SHADER, vsSrc), fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) { if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs); return null; }
    const prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { gl.deleteProgram(prog); return null; }
    const mkTex = unit => {
      const tx = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tx);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tx;
    };
    const tCur = mkTex(0), tBase = mkTex(1), tLut = mkTex(2);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, getTurboRgba());
    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 'uCur'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'uBase'), 1);
    gl.uniform1i(gl.getUniformLocation(prog, 'uLut'), 2);
    const uScale = gl.getUniformLocation(prog, 'uScale'), uHeat = gl.getUniformLocation(prog, 'uHeat');
    let baseRef = null, disposed = false;
    return {
      setBase(base) {
        if (disposed || baseRef === base) return;
        baseRef = base;
        if (canvas.width !== base.w || canvas.height !== base.h) { canvas.width = base.w; canvas.height = base.h; }
        gl.viewport(0, 0, base.w, base.h);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tBase);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, base.w, base.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, base.px);
      },
      render(src, gain, isHeat) {
        if (disposed || gl.isContextLost()) return false;
        gl.useProgram(prog);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tCur);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
        gl.uniform1f(uScale, gain / 3); gl.uniform1i(uHeat, isHeat ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return true;
      },
      dispose() {
        if (disposed) return; disposed = true; baseRef = null;
        try { gl.deleteTexture(tCur); gl.deleteTexture(tBase); gl.deleteTexture(tLut); gl.deleteProgram(prog); gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
      }
    };
  }

  /* ── 2. Tactile Diff / Turbo Heatmap Engine ────────────────────────────── */
  function installTactile(app) {
    const LIMIT = 320, CW = 32, CH = 18, saved = C.storeJson('rdv.tactile', {}), tools = $('tactileTools');
    let mode = ['raw', 'diff', 'heat'].includes(saved.mode) ? saved.mode : 'raw', gain = Number.isFinite(saved.gain) ? clamp(saved.gain, 1, 8) : 3;
    let lut = buildTactileLut(mode, gain), baseTime = 0, baseFrame = 0, views = [], gen = 0, queue = Promise.resolve(), glDisabled = false;
    let contactCv = null, contactCtx = null;
    const getContactCtx = () => contactCtx || ((contactCv = el('canvas', { width: CW, height: CH })), (contactCtx = contactCv.getContext('2d', { willReadFrequently: true })));
    const bases = new Map(), jobs = new Map(), failed = new Set(), rFail = new Set(), covers = new Map();
    const save = () => { C.storeSaveJson('rdv.tactile', { mode, gain }); lut = buildTactileLut(mode, gain); };
    const mediaReady = (v, evName, check, sig) => sig.aborted ? Promise.reject(sig.reason) : check() ? Promise.resolve() : new Promise((res, rej) => {
      const evs = [...new Set([evName, 'loadeddata', 'seeked', 'canplay'])];
      const done = err => { clearTimeout(tm); sig.removeEventListener('abort', onA); v.removeEventListener('error', onE); v.removeEventListener('emptied', onEm); evs.forEach(e => v.removeEventListener(e, onOk)); err ? rej(err) : res(); };
      const tm = setTimeout(() => done(new Error('timeout')), 15000), onA = () => done(sig.reason), onE = () => done(v.error || new Error('decode')), onEm = () => done(new Error('unloaded')), onOk = () => { if (check()) done(); };
      sig.addEventListener('abort', onA, { once: true }); v.addEventListener('error', onE); v.addEventListener('emptied', onEm); evs.forEach(e => v.addEventListener(e, onOk));
      if (v.error) onE();
    });
    const updateStatus = () => {
      const on = mode !== 'raw'; $('tactileBaseBtn').disabled = $('tactileGain').disabled = !on;
      $('tactileBaseBtn').hidden = $('tactileGainWrap').hidden = !on;
      $('tactileBaseStatus').textContent = !on ? '' : jobs.size ? app.t('qaTactilePending') : failed.size ? app.t('qaTactileUnavailable') : rFail.size ? app.t('qaTactileReadError') : app.t('qaTactileBaseline', { time: app.timeText(baseTime, 3) });
    };
    const clearBases = () => { jobs.forEach(j => j.abort()); jobs.clear(); bases.clear(); failed.clear(); rFail.clear(); };
    const removeViews = () => { for (const v of views) { v.video.removeEventListener('loadeddata', v.refresh); v.video.removeEventListener('seeked', v.refresh); v.gl?.dispose(); v.gl = null; v.overlay.remove(); v.overlay.width = v.overlay.height = 0; if (v.scratch) v.scratch.width = v.scratch.height = 0; v.output = v.outU32 = null; } views = []; };

    function updateContact(v, src, base, now, exact) {
      if (!base.small || (!exact && app.playing() && now - v.lastContactAt < 200)) return;
      v.lastContactAt = now;
      const c = getContactCtx(); c.drawImage(src, 0, 0, CW, CH);
      const cur = c.getImageData(0, 0, CW, CH).data, ref = base.small, inten = lut.inten, n = CW * CH;
      let sum = 0;
      for (let p = 0, i = 0; p < n; p++, i += 4) {
        let dr = cur[i] - ref[i]; if (dr < 0) dr = -dr;
        let dg = cur[i + 1] - ref[i + 1]; if (dg < 0) dg = -dg;
        let db = cur[i + 2] - ref[i + 2]; if (db < 0) db = -db;
        sum += inten[dr + dg + db];
      }
      const pct = Math.round(sum / n / 255 * 100);
      if (v.lastPct !== pct) { v.lastPct = pct; v.card.dataset.contact = String(pct); app.updateTileContact(v.channel.key, pct); }
    }
    function ensure2d(v, base) {
      if (!v.scratch) { v.scratch = el('canvas'); v.inCtx = v.scratch.getContext('2d', { willReadFrequently: true }); }
      if (!v.ctx) {
        const fresh = el('canvas', { class: 'tactile-overlay', hidden: v.overlay.hidden });
        v.overlay.replaceWith(fresh); v.overlay = fresh; v.ctx = fresh.getContext('2d');
      }
      if (!v.output || v.overlay.width !== base.w || v.overlay.height !== base.h) {
        v.overlay.width = v.scratch.width = base.w; v.overlay.height = v.scratch.height = base.h;
        v.output = v.ctx.createImageData(base.w, base.h); v.outU32 = new Uint32Array(v.output.data.buffer);
      }
    }
    function draw(v, exact, force) {
      const base = bases.get(v.channel.key), vid = v.video;
      const prec = v.prec || (v.prec = v.wrap.querySelector('.precision-canvas'));
      const usePrec = !!(prec && v.wrap.classList.contains('precision-active') && prec.width > 0 && prec.height > 0);
      if (!base || (!usePrec && (vid.readyState < 2 || vid.seeking)) || v.wrap.classList.contains('unavailable')) { v.overlay.hidden = true; return; }
      const src = usePrec ? prec : vid, now = performance.now();
      const tag = usePrec ? 'p:' + app.clock.current.index : (vid.getVideoPlaybackQuality?.().totalVideoFrames || vid.currentTime);
      const drawKey = tag + ':' + mode + ':' + gain;
      if (!force && !v.overlay.hidden && v.lastDrawKey === drawKey) return;
      if (!v.gl && !exact && !force && app.playing() && now - v.last2dAt < 41) return;
      v.lastDrawKey = drawKey;
      try {
        if (v.gl) {
          v.gl.setBase(base);
          if (v.gl.render(src, gain, mode === 'heat')) {
            updateContact(v, src, base, now, exact || force);
            if (v.overlay.hidden) v.overlay.hidden = false;
            if (rFail.delete(v.channel.key)) updateStatus();
            return;
          }
          v.gl.dispose(); v.gl = null;
        }
        v.last2dAt = now;
        ensure2d(v, base);
        v.inCtx.drawImage(src, 0, 0, base.w, base.h);
        const sum = tactileKernel(v.inCtx.getImageData(0, 0, base.w, base.h).data, base.px, v.outU32, lut);
        const pct = Math.round(sum / v.outU32.length / 255 * 100);
        if (v.lastPct !== pct) { v.lastPct = pct; v.card.dataset.contact = String(pct); app.updateTileContact(v.channel.key, pct); }
        v.ctx.putImageData(v.output, 0, 0); if (v.overlay.hidden) v.overlay.hidden = false;
        if (rFail.delete(v.channel.key)) updateStatus();
      } catch { v.overlay.hidden = true; rFail.add(v.channel.key); updateStatus(); }
    }
    function sample(v) {
      const key = v.channel.key; if (jobs.has(key) || failed.has(key) || bases.has(key)) return;
      const ac = new AbortController(); jobs.set(key, ac); updateStatus();
      queue = queue.then(async () => {
        if (ac.signal.aborted || jobs.get(key) !== ac) return;
        const m = v.video, tile = app.tiles().find(x => x.video === m);
        if (!tile || app.view() === 'analysis' || app.view() === 'spatial') { jobs.delete(key); updateStatus(); return; }
        const sc = el('canvas'), cov = el('div', { class: 'tactile-baseline-loading', text: app.t('qaTactilePending'), attrs: { role: 'status' } }), rec = { cover: cov, restore: null, key, gen };
        covers.set(m, rec); tile.wrap.append(cov);
        try {
          m._tactileSampling = true; m.pause();
          await mediaReady(m, 'loadedmetadata', () => m.readyState >= 1, ac.signal);
          const tgt = clamp(app.localTime(v.channel, baseTime, baseFrame), 0, Number.isFinite(m.duration) ? Math.max(0, m.duration - 0.002) : Infinity);
          if (Math.abs(m.currentTime - tgt) > 0.001 || m.seeking) m.currentTime = tgt;
          await mediaReady(m, 'seeked', () => !m.seeking && m.readyState >= 2, ac.signal);
          if (ac.signal.aborted || !m.videoWidth || !m.videoHeight) throw 0;
          const k = Math.min(1, LIMIT / Math.max(m.videoWidth, m.videoHeight));
          sc.width = Math.max(1, Math.round(m.videoWidth * k)); sc.height = Math.max(1, Math.round(m.videoHeight * k));
          const ctx = sc.getContext('2d', { willReadFrequently: true }); ctx.drawImage(m, 0, 0, sc.width, sc.height);
          const px = ctx.getImageData(0, 0, sc.width, sc.height).data;
          const cc = getContactCtx(); cc.drawImage(sc, 0, 0, CW, CH);
          const small = cc.getImageData(0, 0, CW, CH).data;
          bases.set(key, { w: sc.width, h: sc.height, px, small });
          const vis = views.find(x => x.channel.key === key); if (vis) draw(vis, true, true);
        } catch { if (!ac.signal.aborted) failed.add(key); }
        finally {
          delete m._tactileSampling;
          if (rec.gen === gen && app.session()?.channels.includes(v.channel)) {
            app.syncMedia(true);
            if (m.isConnected && m.seeking) try { rec.restore = new AbortController(); await mediaReady(m, 'seeked', () => !m.seeking && m.readyState >= 2, rec.restore.signal); } catch {}
          }
          if (covers.get(m) === rec) covers.delete(m);
          cov.remove(); sc.width = sc.height = 0; if (jobs.get(key) === ac) jobs.delete(key); updateStatus();
        }
      }).catch(() => {});
    }
    function resetViews() {
      removeViews();
      tools.hidden = !app.session()?.channels.some(c => c.group === 'tactile');
      const tiles = mode === 'raw' || app.view() === 'analysis' || app.view() === 'spatial' || tools.hidden ? [] : app.tiles().filter(x => x.channel.group === 'tactile');
      const allVis = app.view() === 'analysis' || app.view() === 'spatial' ? [] : app.tiles();
      for (const [k, j] of jobs) if (!tiles.some(x => x.channel.key === k)) { j.abort(); jobs.delete(k); }
      for (const [m, rec] of covers) { const tl = allVis.find(x => x.video === m); if (tl) tl.wrap.append(rec.cover); else { jobs.get(rec.key)?.abort(); jobs.delete(rec.key); rec.restore?.abort(); rec.cover.remove(); } }
      if (!tiles.length) { updateStatus(); return; }
      views = tiles.map(tl => {
        const overlay = el('canvas', { class: 'tactile-overlay', hidden: true });
        const gl = glDisabled ? null : createTactileGl(overlay);
        const v = { ...tl, overlay, gl, scratch: null, inCtx: null, ctx: gl ? null : overlay.getContext('2d'), output: null, outU32: null, prec: null, lastDrawKey: '', lastPct: -1, lastContactAt: 0, last2dAt: 0 };
        if (gl) overlay.addEventListener('webglcontextlost', e => { e.preventDefault(); glDisabled = true; v.gl?.dispose(); v.gl = null; v.lastDrawKey = ''; draw(v, true, true); });
        v.refresh = () => draw(v, true, v.wrap.classList.contains('precision-active')); tl.video.addEventListener('loadeddata', v.refresh); tl.video.addEventListener('seeked', v.refresh); tl.wrap.append(overlay);
        return v;
      });
      for (const v of views) bases.has(v.channel.key) ? draw(v, true, true) : sample(v);
      updateStatus();
    }

    tools.querySelectorAll('[data-tactile]').forEach(b => {
      app.setPressed(b, b.dataset.tactile === mode);
      b.addEventListener('click', () => {
        mode = b.dataset.tactile; tools.querySelectorAll('[data-tactile]').forEach(x => app.setPressed(x, x === b)); save();
        if (mode === 'raw') { clearBases(); app.tiles().forEach(tl => { delete tl.card.dataset.contact; app.updateTileContact(tl.channel.key, null); }); }
        resetViews();
      });
    });
    $('tactileBaseBtn').addEventListener('click', () => { const c = app.clock.current; baseTime = c.time; baseFrame = c.index >= 0 ? c.index : null; clearBases(); resetViews(); });
    $('tactileAutoBtn').addEventListener('click', () => {
      if (mode === 'raw') { mode = 'diff'; tools.querySelectorAll('[data-tactile]').forEach(x => app.setPressed(x, x.dataset.tactile === mode)); save(); }
      const d = app.dataset(); let best = -1, score = Infinity;
      if (d) {
        const end = Math.max(1, Math.ceil(d.timeSec.length * 0.2)), gL = d.grippers.umi_left, gR = d.grippers.umi_right, bad = M.bits.SYNTHETIC | M.bits.CAMERA | M.bits.BUTTON;
        for (let i = 0; i < end; i++) {
          if ((d.frameAnomalyBitmask[i] & bad) || gL.buttonPressed[i] || gR.buttonPressed[i] || ((gL.flags[i] | gR.flags[i]) & S.GAP)) continue;
          const a = gL.angleSpeed[i], b = gR.angleSpeed[i], ha = Number.isFinite(a), hb = Number.isFinite(b);
          const p = Math.max(0, i - 1), nx = Math.min(end - 1, i + 1);
          const sc = (ha || hb) ? (ha ? Math.abs(a) + (Math.abs(gL.angleSpeed[p] || 0) + Math.abs(gL.angleSpeed[nx] || 0)) * 0.5 : 0) + (hb ? Math.abs(b) + (Math.abs(gR.angleSpeed[p] || 0) + Math.abs(gR.angleSpeed[nx] || 0)) * 0.5 : 0) : i;
          if (sc < score) { score = sc; best = i; if (!ha && !hb) break; }
        }
      }
      baseFrame = best >= 0 ? best : (app.clock.current.index >= 0 ? app.clock.current.index : null);
      baseTime = best >= 0 ? M.mediaTime(d, best) : app.clock.current.time;
      clearBases(); resetViews(); app.toast(app.t('qaTactileBaseline', { time: app.timeText(baseTime, 3) }));
    });
    $('tactileGain').value = gain; $('tactileGainValue').textContent = gain + '×';
    $('tactileGain').addEventListener('input', e => { gain = Number(e.target.value); save(); $('tactileGainValue').textContent = gain + '×'; views.forEach(v => draw(v, true, true)); });

    /* ── Tactile Force Bridge Controls & Cache Hydration ─────────────────── */
    const fPreset = $('tactileForcePreset'), fBtn = $('tactileForceBtn'), fExport = $('tactileForceExportBtn'), fStatus = $('tactileForceStatus');
    const isHttp = typeof location !== 'undefined' && /^https?:$/i.test(location.protocol);
    const apiBase = isHttp ? '' : 'http://127.0.0.1:4173';
    let bridgeInfo = null, forceJob = null, forceJobId = '', forceProgressText = '';
    const savedPreset = C.storeGet('rdv.tactile.preset', 'best4');
    if (savedPreset === 'best4' || savedPreset === 'best20') fPreset.value = savedPreset;
    fPreset.addEventListener('change', () => C.storeSet('rdv.tactile.preset', fPreset.value));

    const updateForceUi = () => {
      const s = app.session(), tac = s ? s.channels.filter(c => c.group === 'tactile') : [], loaded = tac.filter(c => c.force).length;
      fExport.hidden = loaded === 0;
      fBtn.textContent = app.t(forceJob ? 'qaForceStop' : 'qaForceInfer');
      app.setPressed(fBtn, !!forceJob);
      fPreset.disabled = !!forceJob;
      if (forceJob) {
        fBtn.disabled = false;
        fStatus.style.cursor = '';
        fStatus.textContent = forceProgressText;
        fStatus.title = '';
        return;
      }
      fBtn.disabled = !tac.length;
      if (!bridgeInfo) {
        fStatus.style.cursor = 'pointer';
        fStatus.textContent = loaded ? app.t('qaForceCached', { n: loaded }) : '';
        return;
      }
      if (bridgeInfo.ok) {
        const dev = bridgeInfo.cuda ? (bridgeInfo.device_name || 'CUDA') : 'CPU';
        fStatus.style.cursor = '';
        fStatus.textContent = loaded ? app.t('qaForceCached', { n: loaded }) : app.t('qaForceReady', { dev });
        fStatus.title = (bridgeInfo.python || '') + ' (' + dev + ')';
      } else {
        fStatus.style.cursor = 'pointer';
        fStatus.textContent = loaded ? app.t('qaForceCached', { n: loaded }) : (bridgeInfo.offline ? app.t('qaForceOffline') : app.t('qaForceNoEnv'));
        fStatus.title = bridgeInfo.error || app.t('qaForceOffline');
      }
    };

    const probeBridge = async (refresh = false) => {
      try {
        const r = await fetch(apiBase + '/api/tactile-force/status' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' });
        bridgeInfo = r.ok ? await r.json() : { ok: false, offline: true, error: 'HTTP ' + r.status };
      } catch {
        bridgeInfo = { ok: false, offline: true, error: app.t('qaForceOffline') };
      }
      updateForceUi();
      return bridgeInfo;
    };
    fStatus.addEventListener('click', () => { if (!forceJob && !bridgeInfo?.ok) probeBridge(true); });

    const sessionForceKey = s => (s?.identity || s?.qa?.key || s?.source || 'session');
    const hydrateCachedForces = async () => {
      const s = app.session(); if (!s || !app.forceStore) { updateForceUi(); return; }
      const tac = s.channels.filter(c => c.group === 'tactile' && !c.force);
      let hit = 0;
      const sk = sessionForceKey(s);
      for (const ch of tac) {
        try {
          const rec = await app.forceStore.get(sk, ch.key);
          if (app.session() !== s) return;
          if (rec?.csv) {
            const parsed = global.RecordingAnalysis.parseTactileForceCsv(rec.csv, ch.frames || 0, { preset: rec.preset, bgStart: rec.bgStart, zeroWarning: rec.zeroWarning, source: 'cache' });
            if (parsed) { ch.force = parsed; hit++; }
          }
        } catch {}
      }
      if (hit > 0 && app.session() === s) app.emit('force');
      updateForceUi();
    };

    const cancelForceJob = () => {
      if (!forceJob) return;
      forceJob.abort();
      if (forceJobId) fetch(apiBase + '/api/tactile-force/cancel?jobId=' + encodeURIComponent(forceJobId), { method: 'POST' }).catch(() => {});
    };

    async function runForceInference() {
      if (forceJob) { cancelForceJob(); return; }
      const s = app.session(); if (!s) return;
      if (!bridgeInfo?.ok) {
        const info = await probeBridge(true);
        if (!info?.ok) { app.toast(info?.error || app.t('qaForceNoEnv'), true); return; }
      }
      const tac = s.channels.filter(c => c.group === 'tactile' && (c.blob || c.segments?.length || c.remoteBoard));
      if (!tac.length) return;
      const ac = new AbortController(); forceJob = ac; forceProgressText = '';
      const preset = fPreset.value || 'best4', d = app.dataset(), sk = sessionForceKey(s);
      let doneCh = 0;
      updateForceUi();
      try {
        for (const ch of tac) {
          if (ac.signal.aborted || app.session() !== s) break;
          const nm = app.label(ch);
          const mk = d ? M.cameraKey(d, ch.key) : null;
          const bf = baseFrame != null && baseFrame >= 0 ? baseFrame : 0;
          const bgStart = (d && mk && d.camVideoFrameIdx?.[mk] && bf < d.camVideoFrameIdx[mk].length && d.camVideoFrameIdx[mk][bf] >= 0) ? d.camVideoFrameIdx[mk][bf] : bf;
          const tf = app.channelTransform ? app.channelTransform(ch.key) : { rotate: false, mirror: false };
          forceJobId = 'tf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
          const qs = new URLSearchParams({
            preset, bgStart: String(bgStart), bgFrames: '20', zeroFrames: '10',
            flip: tf.mirror ? '1' : '0', rotate: tf.rotate ? '180' : '0', jobId: forceJobId
          });
          forceProgressText = app.t('qaForceCalibrating', { name: nm });
          updateForceUi();
          let resp;
          if (!ch.blob && !ch.segments?.length && ch.remoteBoard) {
            qs.set('boardId', ch.remoteBoard.boardId);
            qs.set('sessionId', ch.remoteBoard.sessionId);
            qs.set('role', ch.remoteBoard.role);
            resp = await fetch(apiBase + '/api/tactile-force/run?' + qs.toString(), { method: 'POST', signal: ac.signal });
          } else {
            const bodyBlob = ch.segments?.length ? new Blob(ch.segments, { type: 'video/mp4' }) : ch.blob;
            resp = await fetch(apiBase + '/api/tactile-force/run?' + qs.toString(), { method: 'POST', body: bodyBlob, signal: ac.signal });
          }
          if (!resp.ok) {
            let msg = 'HTTP ' + resp.status;
            try { const ej = await resp.json(); if (ej?.error) msg = ej.error; } catch {}
            app.toast(app.t('qaForceFailed', { name: nm, reason: msg }), true);
            continue;
          }
          const reader = resp.body.getReader(), dec = new TextDecoder();
          let buf = '', gotResult = null;
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let ev; try { ev = JSON.parse(line); } catch { continue; }
              if (ev.type === 'progress') {
                forceProgressText = app.t('qaForceRunning', { name: nm, done: ev.done, total: ev.total || '?' });
                fStatus.textContent = forceProgressText;
              } else if (ev.type === 'result') {
                gotResult = ev;
              } else if (ev.type === 'error') {
                app.toast(app.t('qaForceFailed', { name: nm, reason: ev.message || 'error' }), true);
              }
            }
          }
          if (gotResult?.csv && app.session() === s) {
            const parsed = global.RecordingAnalysis.parseTactileForceCsv(gotResult.csv, ch.frames || gotResult.frames || 0, {
              preset: gotResult.preset || preset, bgStart: gotResult.bg_start ?? bgStart, zeroWarning: !!gotResult.zero_warning, source: 'infer'
            });
            if (parsed) {
              ch.force = parsed; doneCh++;
              app.forceStore?.set(sk, ch.key, { csv: gotResult.csv, preset: parsed.preset, bgStart: parsed.bgStart, zeroWarning: parsed.zeroWarning, updatedAt: Date.now() }).catch(() => {});
              app.emit('force', ch);
              if (gotResult.zero_warning) app.toast(app.t('qaForceZeroWarn', { name: nm }), true);
            }
          }
        }
        if (ac.signal.aborted) app.toast(app.t('qaForceStopped'));
        else if (doneCh > 0) app.toast(app.t('qaForceDone', { n: doneCh }));
      } catch (err) {
        if (ac.signal.aborted) app.toast(app.t('qaForceStopped'));
        else app.toast(app.t('qaForceFailed', { name: 'tactile', reason: err?.message || String(err) }), true);
      } finally {
        if (forceJob === ac) { forceJob = null; forceJobId = ''; forceProgressText = ''; updateForceUi(); }
      }
    }

    fBtn.addEventListener('click', runForceInference);
    fExport.addEventListener('click', () => {
      const s = app.session(); if (!s) return;
      const chs = s.channels.filter(c => c.group === 'tactile' && c.force);
      if (!chs.length) return;
      const d = app.dataset(), total = d ? d.timeSec.length : Math.max(...chs.map(c => c.force.length));
      const hdr = ['frame', 'time_s'];
      for (const c of chs) hdr.push(c.key + '_fx', c.key + '_fy', c.key + '_fz', c.key + '_shear');
      const rows = [hdr];
      for (let i = 0; i < total; i++) {
        const tSec = d ? M.mediaTime(d, i) : (i / (s.fps || 30));
        const row = [d ? d.frameIndex[i] : i, Number.isFinite(tSec) ? tSec.toFixed(4) : ''];
        for (const c of chs) {
          const mk = d ? M.cameraKey(d, c.key) : null;
          const vf = (d && mk && d.camVideoFrameIdx?.[mk] && d.camVideoFrameIdx[mk][i] >= 0) ? d.camVideoFrameIdx[mk][i] : i;
          const f = c.force;
          if (vf >= 0 && vf < f.length && Number.isFinite(f.fz[vf])) {
            row.push(f.fx[vf].toFixed(4), f.fy[vf].toFixed(4), f.fz[vf].toFixed(4), f.shear[vf].toFixed(4));
          } else {
            row.push('', '', '', '');
          }
        }
        rows.push(row);
      }
      app.download(new Blob(['\ufeff', global.RecordingAnalysis.csvText(rows)], { type: 'text/csv;charset=utf-8' }), C.safeFile(s.source) + '-tactile-force.csv');
      app.toast(app.t('exportDone'));
    });

    probeBridge(false);
    app.on('tiles', () => { resetViews(); updateForceUi(); }); app.on('view', resetViews); app.on('locale', () => { updateStatus(); updateForceUi(); });
    app.on('session', hydrateCachedForces); app.on('force', updateForceUi);
    app.on('release', () => { cancelForceJob(); gen++; removeViews(); clearBases(); covers.forEach(r => { r.restore?.abort(); r.cover.remove(); }); covers.clear(); baseTime = baseFrame = 0; updateStatus(); updateForceUi(); });
    app.clock.subscribe(f => { if (mode !== 'raw') for (const v of views) draw(v, f.exact, false); });
  }

  /* ── 3. 3588-Faithful Dual-Arm Spatial Trajectory & IMU Panel ──────────── */
  function installSpatial(app) {
    const { t, number, percent, timeText } = app, root = el('section', { class: 'qa-spatial-wrap' });
    let stage = null, obs = null, expanded = false;
    const clear = () => { obs?.disconnect(); obs = null; stage?.dispose(); stage = null; root.replaceChildren(); root.remove(); };
    const resolvePoseDataset = () => {
      const d = app.dataset(), csvD = app.session()?.csvPoseDataset || null;
      const hasManPose = Boolean(d?.poseTrace?.left?.min || d?.poseTrace?.right?.min);
      if (hasManPose) return d;
      if (csvD && (csvD.poseTrace?.left?.min || csvD.poseTrace?.right?.min)) return csvD;
      return d || csvD;
    };

    function render() {
      clear();
      const s = app.session(), view = app.view();
      if (!s || (view !== 'spatial' && view !== 'analysis' && view !== 'linked')) return;
      const d = resolvePoseDataset();
      const qa = d?.isCsvFallback ? d.summary : (s.qa || d?.summary || null);
      const linked = view === 'linked', isFullTab = view === 'spatial';
      const mountId = isFullTab ? 'spatialStageMount' : linked ? 'linkedPoseMount' : 'analysisPoseMount';
      $(mountId).append(root);

      if (linked) {
        const bar = el('div', { class: 'panel qa-spatial-collapse-bar' },
          el('strong', { text: t('qaSpatial') }),
          el('button', { id: 'spatialToggle', class: 'btn', text: t(expanded ? 'qaSpatialClose' : 'qaSpatialOpen'), attrs: { 'aria-expanded': String(expanded) }, on: { click: () => { expanded = !expanded; render(); } } })
        );
        root.append(bar);
        if (!expanded) return;
      }

      if (qa) {
        const diag = el('div', { class: 'qa-spatial-diagnosis' });
        if (Number.isFinite(qa.meanAccelNorm)) diag.append(el('div', { text: 'IMU ‖a‖: ' + qa.meanAccelNorm.toFixed(2) + ' g' }));
        if (qa.poseEnabled) {
          diag.append(el('div', { text: (app.lang() === 'zh' ? '最大步长: ' : 'Max step: ') + number(qa.maxPoseStepM, 3) + ' m' }));
          if (qa.count?.poseDr) diag.append(el('div', { text: 'IMU-DR: ' + qa.count.poseDr }));
          if (qa.poseJumpCount) diag.append(el('button', { class: 'btn', text: (app.lang() === 'zh' ? 'Pose 跳变' : 'Pose jump') + ' (' + qa.poseJumpCount + ')', on: { click: () => {
            const cur = d?.isCsvFallback ? M.nearest(d, app.clock.current.time + d.timeSec[0]) : app.clock.current.index;
            const target = qa.poseJumpFrames.find(i => i > cur) ?? qa.poseJumpFrames[0];
            if (d?.isCsvFallback) { app.pause(); app.seek(M.mediaTime(d, target)); } else app.seekFrame(target);
          } } }));
          if (qa.count?.poseMissing) diag.append(el('strong', { text: t('qaSpatialNoPose') }));
          for (const sd of ['left', 'right']) {
            const en = sd === 'left' ? qa.poseLeftEnabled : qa.poseRightEnabled;
            const cnt = qa.count?.[sd === 'left' ? 'poseLeft' : 'poseRight'] || 0;
            const lbl = (sd === 'left' ? t('qaLeftArm') : t('qaRightArm')) + ' · ' + (en ? percent(cnt / Math.max(1, qa.frames)) : t('qaUnconfigured'));
            const gaps = d?.poseGaps?.[sd] || [], blk = el('div', { class: 'qa-pose-side' }, el('b', { text: lbl }));
            if (gaps.length) {
              const ul = el('ul'); let k = 0; const mb = el('button', { class: 'btn', text: t('qaSpatialMore') });
              const more = () => { for (const end = Math.min(k + 20, gaps.length); k < end; k++) { const g = gaps[k]; ul.append(el('li', {}, el('button', { class: 'table-link', text: timeText(g.start, 3) + ' → ' + timeText(g.end, 3), on: { click: () => d.isCsvFallback ? app.seek(g.start) : app.seekFrame(g.from) } }))); } mb.hidden = k === gaps.length; };
              mb.addEventListener('click', more); more(); blk.append(el('details', {}, el('summary', { text: t('qaSpatialSegments', { n: gaps.length }) }), ul, mb));
            }
            diag.append(blk);
          }
        }
        if (diag.childNodes.length) root.append(diag);
      }

      if (!global.NeoteSpatialStage) {
        root.append(el('p', { class: 'qa-muted', text: t('qaSpatialUnsupported') }));
        return;
      }
      stage = global.NeoteSpatialStage.createStage(app, root, {
        compact: linked,
        showTelemetry: isFullTab || view === 'analysis',
        getDataset: resolvePoseDataset
      });
      stage.onFrame(app.clock.current);
      obs = new IntersectionObserver(([en]) => {
        if (!stage) return;
        stage.setVisible(en.isIntersecting);
        if (en.isIntersecting) stage.onFrame(app.clock.current);
      });
      obs.observe(stage.root);
    }

    app.on('data', render); app.on('view', render); app.on('locale', render); app.on('theme', () => stage?.refreshTheme?.());
    app.on('release', () => { expanded = false; clear(); });
    app.clock.subscribe(f => stage?.onFrame(f));
  }

  /* ── 4. Parallel Batch QA, Session Store & IndexedDB Annotation Store ──── */
  async function walkDirHandle(dirHandle, prefix = '') {
    const out = [];
    for await (const [name, handle] of dirHandle.entries()) {
      const p = prefix ? prefix + '/' + name : name;
      if (handle.kind === 'file') out.push({ name: p, blob: await handle.getFile() });
      else if (handle.kind === 'directory') out.push(...(await walkDirHandle(handle, p)));
    }
    return out;
  }
  function createSessionStore() {
    const KEY = 'rdv.recentSessions', MAX_BLOB_BYTES = 512 * 1024 * 1024;
    let conn = null, persistent = null;
    const open = () => conn || (conn = new Promise(res => {
      let req;
      try { req = indexedDB.open('robot-data-viewer-sessions', 1); } catch { persistent = false; res(null); return; }
      let done = false;
      const tm = setTimeout(() => fin(null), 1500), fin = db => { if (done) { db?.close(); return; } done = true; clearTimeout(tm); persistent = !!db; res(db); };
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('sessions')) req.result.createObjectStore('sessions', { keyPath: 'id' }); };
      req.onerror = req.onblocked = () => fin(null);
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); conn = null; }; fin(db); };
    }));
    const tx = async (mode, fn) => {
      const db = await open(); if (!db) return null;
      return new Promise((res, rej) => {
        const t = db.transaction('sessions', mode), r = fn(t.objectStore('sessions'));
        t.oncomplete = () => res(r ? r.result : true);
        t.onabort = t.onerror = () => rej(t.error);
      });
    };
    const readRecent = () => { const a = C.storeJson(KEY, []); return Array.isArray(a) ? a : []; };
    const writeRecent = list => C.storeSaveJson(KEY, list.slice(0, 6));
    const pushRecent = rec => {
      const item = { id: rec.id, title: rec.title, source: rec.source, kind: rec.kind, grade: rec.qa?.grade || '', savedAt: rec.savedAt || Date.now() };
      writeRecent([item, ...readRecent().filter(x => x.id !== item.id && x.source !== item.source)]);
    };
    addEventListener('pagehide', e => { if (!e.persisted) conn?.then(db => db?.close()); });
    return {
      async isPersistent() { if (persistent === null) await open(); return !!persistent; },
      async list() {
        try {
          const rows = await tx('readonly', s => s.getAll());
          return Array.isArray(rows) ? rows.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0)) : [];
        } catch { return []; }
      },
      async save(rec) {
        pushRecent(rec);
        try {
          const payload = { id: rec.id, kind: rec.kind, source: rec.source, title: rec.title, time: rec.time || 0, view: rec.view || null, active: !!rec.active, qa: rec.qa || null, savedAt: rec.savedAt || Date.now() };
          if (rec.handle) payload.handle = rec.handle;
          else if (rec.file && rec.file.size <= MAX_BLOB_BYTES) payload.file = rec.file;
          else if (Array.isArray(rec.entries)) {
            let bytes = 0;
            for (const e of rec.entries) bytes += e.blob?.size || 0;
            if (bytes > 0 && bytes <= MAX_BLOB_BYTES) payload.entries = rec.entries.map(e => ({ name: e.name, blob: e.blob }));
            else return false;
          } else return false;
          await tx('readwrite', s => s.put(payload));
          return true;
        } catch { return false; }
      },
      async patch(id, fields) {
        if (!id) return;
        try {
          const db = await open(); if (!db) return;
          await new Promise((res, rej) => {
            const t = db.transaction('sessions', 'readwrite'), st = t.objectStore('sessions'), get = st.get(id);
            get.onsuccess = () => { if (get.result) st.put({ ...get.result, ...fields }); };
            t.oncomplete = () => res(true); t.onabort = t.onerror = () => rej(t.error);
          });
        } catch {}
      },
      async remove(id) {
        if (!id) return;
        writeRecent(readRecent().filter(x => x.id !== id));
        try { await tx('readwrite', s => s.delete(id)); } catch {}
      },
      recent: readRecent,
      clearRecent() { writeRecent([]); }
    };
  }
  function createAnnotationStore() {
    const loc = { get: ep => C.storeJson('rdv.qa.mark.' + M.annotationKey(ep), {}), set: (ep, r) => C.storeSaveJson('rdv.qa.mark.' + M.annotationKey(ep), r) };
    let conn = null;
    const open = () => conn || (conn = new Promise(res => {
      let req; try { req = indexedDB.open('robot-data-viewer-qa', 1); } catch { res(null); return; }
      let done = false; const tm = setTimeout(() => fin(null), 1500), fin = db => { if (done) { db?.close(); return; } done = true; clearTimeout(tm); res(db); };
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('annotations')) req.result.createObjectStore('annotations'); };
      req.onerror = req.onblocked = () => fin(null);
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); conn = null; }; fin(db); };
    }));
    const tx = async (mode, fn) => { const db = await open(); if (!db) throw 0; return new Promise((res, rej) => { const t = db.transaction('annotations', mode), r = fn(t.objectStore('annotations')); t.oncomplete = () => res(r.result); t.onabort = t.onerror = () => rej(t.error); }); };
    addEventListener('pagehide', e => { if (!e.persisted) conn?.then(db => db?.close()); });
    return {
      async get(ep) { try { return (await tx('readonly', s => s.get(M.annotationKey(ep)))) || loc.get(ep); } catch { return loc.get(ep); } },
      async set(ep, r) { try { await tx('readwrite', s => s.put(r, M.annotationKey(ep))); } catch { loc.set(ep, r); } }
    };
  }
  function createForceStore() {
    let conn = null;
    const open = () => conn || (conn = new Promise(res => {
      let req; try { req = indexedDB.open('robot-data-viewer-force', 1); } catch { res(null); return; }
      let done = false; const tm = setTimeout(() => fin(null), 1500), fin = db => { if (done) { db?.close(); return; } done = true; clearTimeout(tm); res(db); };
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('forces')) req.result.createObjectStore('forces'); };
      req.onerror = req.onblocked = () => fin(null);
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); conn = null; }; fin(db); };
    }));
    const tx = async (mode, fn) => { const db = await open(); if (!db) return null; return new Promise((res, rej) => { const t = db.transaction('forces', mode), r = fn(t.objectStore('forces')); t.oncomplete = () => res(r ? r.result : true); t.onabort = t.onerror = () => rej(t.error); }); };
    const keyOf = (sk, ch) => sk + '::' + ch;
    addEventListener('pagehide', e => { if (!e.persisted) conn?.then(db => db?.close()); });
    return {
      async get(sk, ch) { try { return await tx('readonly', s => s.get(keyOf(sk, ch))); } catch { return null; } },
      async set(sk, ch, rec) { try { await tx('readwrite', s => s.put(rec, keyOf(sk, ch))); } catch {} }
    };
  }
  function groupFolder(entries) {
    const groups = new Map(), norm = entries.map(e => ({ ...e, name: e.name.replace(/\\/g, '/') }));
    for (const e of norm) {
      const lo = '/' + e.name.toLowerCase().replace(/^\/+/, ''), isM = lo.endsWith('/meta/global_frame_manifest.jsonl');
      if (!isM && !lo.endsWith('/global_frame_manifest.jsonl')) continue;
      const pfx = e.name.slice(0, Math.max(0, e.name.length - (isM ? 31 : 26)));
      if (!groups.has(pfx) || isM) groups.set(pfx, { manifest: e.blob, files: [], prefix: pfx });
    }
    if (!groups.size) return [];
    for (const e of norm) for (let sl = e.name.lastIndexOf('/');; sl = e.name.lastIndexOf('/', sl - 1)) {
      const g = groups.get(sl >= 0 ? e.name.slice(0, sl) : ''); if (g) { g.files.push(e); break; } if (sl < 0) break;
    }
    return [...groups.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
  }

  function installBatch(app) {
    const { t, describe, number, percent, timeText } = app, dlg = $('qaBatchDialog');
    let res = [], rootName = '', job = null, scanned = 0, total = 0, stopped = false, sortKey = 'grade', desc = true, editing = false;
    const ORD = { ERROR: 4, FAIL: 3, WARN: 2, PASS: 1 }, grade = e => e.qaError ? 'ERROR' : e.qa?.grade || '', qa = (e, k) => e.qa?.[k] ?? null, cnt = (e, k) => e.qa?.count[k] ?? null, cov = (e, s) => e.qa ? e.qa.count[s === 'left' ? 'poseLeft' : 'poseRight'] / e.qa.frames : null;
    const COLS = [['title', 'qaBatchEpisode', e => e.title], ['grade', 'qaBatchGrade', e => ORD[grade(e)] ?? null], ['mark', 'qaMark', e => e.annotation?.mark || ''], ['frames', 'qaFrames', e => qa(e, 'frames')], ['duration', 'duration', e => qa(e, 'duration')], ['max', 'qaSync', e => qa(e, 'maxSpanMs')], ['rate', 'qaWithinLimit', e => qa(e, 'within10Rate')], ['synthetic', 'qaSynthetic', e => cnt(e, 'synthetic')], ['jumps', 'qaSequence', e => cnt(e, 'jumps')], ['pose', 'qaPose', e => e.qa ? (cov(e, 'left') + cov(e, 'right')) / 2 : null], ['gaps', 'qaGaps', e => cnt(e, 'sensorGaps')], ['note', 'qaBatchNote', e => e.annotation?.note || '']];
    const show = () => { if (!dlg.open) { app.pause(); dlg.showModal(); } render(); };
    const updProg = () => { $('qaBatchProgress').hidden = !job && !stopped; $('qaBatchCancelBtn').hidden = !job; $('qaBatchProgress').textContent = job ? t('qaBatchScanning', { done: scanned, total }) : stopped ? t('qaBatchStopped') : ''; };

    async function runBatch(items, name) {
      job?.abort(); const ac = new AbortController(); job = ac; res = []; rootName = name; scanned = 0; total = items.length; stopped = false;
      $('qaBatchGrade').value = $('qaBatchMark').value = ''; show();
      let cur = 0, lp = 0;
      await Promise.all(Array.from({ length: Math.min(C.MAX_POOL, items.length) }, async () => {
        while (cur < items.length && !ac.signal.aborted) {
          const it = items[cur++];
          try {
            let ep = it;
            if (it.tarFile) { const es = await global.TarReader.readTar(it.tarFile), mf = M.manifestEntry(es); ep = { source: it.tarFile.name, title: it.tarFile.name.replace(/\.tar$/i, ''), identity: it.tarFile.name.replace(/\.tar$/i, ''), batchPath: it.tarFile.name, batchFiles: es, manifest: mf?.blob || null, fps: 30, lazy: true }; }
            ep.manifest ? await app.scanEpisode(ep, ac.signal) : (ep.qaError = t('qaNoManifest'));
            if (ac.signal.aborted || job !== ac) return;
            res.push(app.registerEpisode(ep));
          } catch { if (ac.signal.aborted) return; }
          scanned++;
          if (performance.now() - lp > 100) { lp = performance.now(); app.refreshSidebar(); render(); } else updProg();
        }
      }));
      if (job !== ac) return; stopped = ac.signal.aborted; job = null; app.refreshSidebar(); render();
    }
    const filtered = () => {
      const g = $('qaBatchGrade').value, m = $('qaBatchMark').value, val = COLS.find(([k]) => k === sortKey)[2];
      return res.filter(e => (!g || grade(e) === g) && (!m || (e.annotation?.mark || 'unmarked') === m)).sort((a, b) => {
        const x = val(a), y = val(b); if (x == null) return y == null ? 0 : 1; if (y == null) return -1;
        return ((typeof x === 'number' ? x - y : String(x).localeCompare(String(y))) * (desc ? -1 : 1)) || a.title.localeCompare(b.title);
      });
    };
    function render() {
      updProg(); if (!dlg.open) return;
      const sum = $('qaBatchSummary'); sum.replaceChildren();
      if (rootName) {
        const pass = res.filter(e => e.qa?.grade === 'PASS' && !e.qaError).length;
        sum.append(el('strong', { text: t('qaBatchRate', { name: rootName, pass, total: res.length, rate: percent(res.length ? pass / res.length : null) }) }));
        const iss = new Map(); res.forEach(e => { (e.qa?.issues || []).forEach(([k, n]) => iss.set(k, (iss.get(k) || 0) + n)); if (e.qaError) iss.set('incomplete', (iss.get('incomplete') || 0) + 1); });
        if (iss.size) sum.append(el('span', { text: t('qaBatchIssues') + ' · ' + [...iss].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => app.issueLabel(k) + ' ' + number(n, 0)).join(' · ') }));
      }
      const sel = filtered();
      $('qaBatchHeaders').replaceChildren(...COLS.map(([k, l]) => el('th', { scope: 'col', attrs: sortKey === k ? { 'aria-sort': desc ? 'descending' : 'ascending' } : null }, el('button', { type: 'button', text: t(l) + (sortKey === k ? (desc ? ' ↓' : ' ↑') : ''), on: { click: () => { desc = k === sortKey ? !desc : false; sortKey = k; render(); } } }))));
      const frag = document.createDocumentFragment();
      for (const ep of sel) {
        const choose = () => { dlg.close(); app.openEpisode(ep); };
        const open = el('button', { class: 'table-link', text: ep.title, title: ep.qaError || '', on: { click: choose } });
        const st = el('span', { class: 'qa-grade', text: grade(ep) || '—', dataset: { grade: grade(ep) === 'ERROR' ? 'FAIL' : grade(ep) } });
        const mk = el('select', { disabled: !ep.qa }, ...app.markTypes.map(v => el('option', { value: v, text: t(app.markLabel(v)) }))); mk.value = ep.annotation?.mark || '';
        const nt = el('input', { type: 'text', maxLength: 1000, placeholder: t('qaBatchNote'), value: ep.annotation?.note || '', disabled: !ep.qa });
        mk.addEventListener('change', () => app.setMark(ep, mk.value, nt.value.trim()));
        nt.addEventListener('change', () => { editing = true; app.setMark(ep, mk.value, nt.value.trim()); editing = false; });
        nt.addEventListener('keydown', e => { if (e.key === 'Enter') nt.blur(); });
        const dur = qa(ep, 'duration');
        frag.append(el('tr', { on: { click: e => { if (!e.target.closest('input,button,select')) choose(); } } },
          ...[open, st, mk, number(qa(ep, 'frames'), 0), dur == null ? '—' : timeText(dur), number(qa(ep, 'maxSpanMs'), 3), percent(qa(ep, 'within10Rate')), number(cnt(ep, 'synthetic'), 0), number(cnt(ep, 'jumps'), 0), percent(cov(ep, 'left')) + '/' + percent(cov(ep, 'right')), number(cnt(ep, 'sensorGaps'), 0), nt].map(v => el('td', {}, v))));
      }
      $('qaBatchRows').replaceChildren(frag);
      $('qaBatchCsv').disabled = $('qaBatchJson').disabled = !sel.length;
      $('qaBatchEmpty').hidden = !!sel.length || !!job; $('qaBatchEmpty').textContent = t(res.length ? 'qaBatchNoMatches' : 'qaBatchEmpty');
    }

    $('qaBatchCsv').addEventListener('click', () => {
      const rows = [['episode', 'relative_path', 'grade', 'label', 'frames', 'duration_s', 'fps', 'max_span_ms', 'p95_span_ms', 'within_limit_rate', 'synthetic_frames', 'sequence_jumps', 'pose_left_coverage', 'pose_right_coverage', 'sensor_gaps', 'note']];
      for (const e of filtered()) rows.push([e.title, e.batchPath, grade(e), e.annotation?.mark, qa(e, 'frames'), qa(e, 'duration'), qa(e, 'fps'), qa(e, 'maxSpanMs'), qa(e, 'p95SpanMs'), qa(e, 'within10Rate'), cnt(e, 'synthetic'), cnt(e, 'jumps'), cov(e, 'left'), cov(e, 'right'), cnt(e, 'sensorGaps'), e.annotation?.note]);
      app.download(new Blob(['\ufeff', global.RecordingAnalysis.csvText(rows)], { type: 'text/csv;charset=utf-8' }), C.safeFile(rootName || 'episodes') + '-qa.csv');
    });
    $('qaBatchJson').addEventListener('click', () => app.download(new Blob([JSON.stringify({ folder: rootName, filters: { grade: $('qaBatchGrade').value || null, label: $('qaBatchMark').value || null }, episodes: filtered().map(e => ({ name: e.title, relativePath: e.batchPath, grade: grade(e), label: e.annotation?.mark || null, note: e.annotation?.note || '', manifestId: e.qa?.key || null })) }, null, 2) + '\n'], { type: 'application/json' }), C.safeFile(rootName || 'episodes') + '-episodes.json'));
    $('qaBatchBtn').addEventListener('click', show); $('qaBatchClose').addEventListener('click', () => dlg.close());
    $('qaBatchFolderBtn').addEventListener('click', () => $('batchFolderInput').click());
    $('qaBatchTarBtn').addEventListener('click', () => $('batchTarInput').click());
    $('batchTarInput').addEventListener('change', e => { const l = [...e.target.files].filter(f => /\.tar$/i.test(f.name) || f.type === 'application/x-tar').map(f => ({ tarFile: f })); e.target.value = ''; l.length ? runBatch(l, l.length + ' TAR') : app.toast(t('wrongType'), true); });
    $('qaBatchCancelBtn').addEventListener('click', () => job?.abort());
    $('qaBatchGrade').addEventListener('change', render); $('qaBatchMark').addEventListener('change', render);
    app.on('annotation', () => { if (!editing) render(); }); app.on('summary', render); app.on('locale', render);
    addEventListener('pagehide', e => { if (!e.persisted) job?.abort(); });
    return { scanFolder: (es, nm, ex) => { const g = groupFolder(es); if (!ex && g.length < 2) return false; if (!g.length) { show(); app.toast(t('qaBatchMissing'), true); return true; } runBatch(g.map(x => { const s = x.prefix.split('/').at(-1) || nm; return { source: s, title: s, identity: s, batchPath: x.prefix || nm, batchFiles: x.files, manifest: x.manifest, fps: 30, lazy: true }; }), nm); return true; } };
  }

  global.NeotePanels = { sampleIndices, packPlotData, buildTactileLut, tactileKernel, walkDirHandle, createSessionStore, createAnnotationStore, createForceStore, groupFolder, installPlots, installTactile, installSpatial, installBatch };
})(globalThis);
