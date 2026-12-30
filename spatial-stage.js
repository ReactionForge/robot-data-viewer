/* 3588-Faithful Dual-Arm Spatial Trajectory Stage (Vive Z-Up + PICO OpenXR Y-Up, 1000x Replay). */
(function (global) {
  'use strict';

  const C = global.NeoteCore;
  const M = global.RobotManifest;
  const SM = global.NeoteSpatialMath;
  const SW = global.NeoteSpatialWebGL;
  const { el, clamp } = C;

  const SIDES = ['left', 'right'];
  const SVG_ICONS = {
    world: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20 12 12V3M4 20h16M12 12l8 8"/></svg>',
    body: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3v16h16"/><path d="m5 19 6-6"/><path d="m2 6 3-3 3 3"/><path d="m18 16 3 3-3 3"/></svg>',
    reset: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
    export: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>'
  };

  function computePoseBounds(d, openxr, startIdx, endIdx) {
    const min = [0, 0, 0], max = [0, 0, 0];
    let count = 0;
    const n = d?.timeSec?.length || 0;
    const lo = clamp(startIdx, 0, Math.max(0, n - 1)), hi = clamp(endIdx, lo, Math.max(0, n - 1));
    const step = Math.max(1, Math.floor((hi - lo + 1) / 1800));
    for (const s of SIDES) {
      const pm = d?.poseValidMask?.[s], pos = d?.pose?.[s]?.position;
      if (!pm || !pos) continue;
      for (let i = lo; i <= hi; i += step) {
        if (!pm[i]) continue;
        const o = i * 3, sp = SM.toStagePos([pos[o], pos[o + 1], pos[o + 2]], openxr);
        if (!Number.isFinite(sp[0]) || !Number.isFinite(sp[1]) || !Number.isFinite(sp[2])) continue;
        for (let k = 0; k < 3; k++) { if (sp[k] < min[k]) min[k] = sp[k]; if (sp[k] > max[k]) max[k] = sp[k]; }
        count++;
      }
      if (hi >= 0 && hi < n && pm[hi]) {
        const o = hi * 3, sp = SM.toStagePos([pos[o], pos[o + 1], pos[o + 2]], openxr);
        if (Number.isFinite(sp[0])) {
          for (let k = 0; k < 3; k++) { if (sp[k] < min[k]) min[k] = sp[k]; if (sp[k] > max[k]) max[k] = sp[k]; }
          count++;
        }
      }
    }
    const center = [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5];
    const radius = Math.max(0.42, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) * 0.5);
    return { center, radius, count };
  }

  function readStagePalette() {
    const cs = typeof getComputedStyle === 'function' && typeof document !== 'undefined'
      ? getComputedStyle(document.documentElement) : null;
    const v = (name, fb) => (cs && cs.getPropertyValue(name).trim()) || fb;
    return {
      grid: v('--spatial-grid', '#2c382f'),
      arm: {
        left: v('--spatial-arm-left', SM.ARM_COLORS.left),
        right: v('--spatial-arm-right', SM.ARM_COLORS.right)
      },
      axis: [
        v('--spatial-axis-x', SM.AXIS_COLORS[0]),
        v('--spatial-axis-y', SM.AXIS_COLORS[1]),
        v('--spatial-axis-z', SM.AXIS_COLORS[2])
      ],
      hudBg: v('--spatial-hud-bg', 'rgba(24, 30, 25, 0.88)'),
      hudLine: v('--spatial-hud-line', '#47534a'),
      hudText: v('--spatial-hud-text', '#f0f2e9'),
      hudMuted: v('--spatial-hud-muted', '#b2bdaf'),
      outline: v('--spatial-outline', 'rgba(16, 22, 18, 0.86)'),
      originFill: v('--spatial-origin-fill', '#181d19'),
      originStroke: v('--spatial-origin-stroke', '#cedec3'),
      hoverRing: v('--spatial-hover-ring', '#f0f2e9'),
      imuWire: v('--spatial-imu-wire', '#87c9ae')
    };
  }

  function drawImuInset(ctx, d, idx, x0, y0, size, isZh, pal) {
    const ori = d?.imu?.orientation;
    if (!ori || idx < 0 || idx * 3 + 2 >= ori.length) return;
    const r = ori[idx * 3], p = ori[idx * 3 + 1], y = ori[idx * 3 + 2];
    const ok = Number.isFinite(r) && Number.isFinite(p) && Number.isFinite(y);
    ctx.save();
    ctx.fillStyle = pal.hudBg;
    ctx.strokeStyle = pal.hudLine;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x0, y0, size, size + 24, 8);
    ctx.fill();
    ctx.stroke();

    const cx = x0 + size * 0.5, cy = y0 + size * 0.48, sc = size * 0.34;
    if (ok) {
      const cr = Math.cos(r), sr = Math.sin(r), cp = Math.cos(p), sp = Math.sin(p), cyw = Math.cos(y), syw = Math.sin(y);
      const R = [
        cyw * cp, cyw * sp * sr - syw * cr, cyw * sp * cr + syw * sr,
        syw * cp, syw * sp * sr + cyw * cr, syw * sp * cr - cyw * sr,
        -sp, cp * sr, cp * cr
      ];
      const rot = v => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
      const proj = v => {
        const yawC = 0.72, tiltC = 0.38;
        const c1 = Math.cos(yawC), s1 = Math.sin(yawC), c2 = Math.cos(tiltC), s2 = Math.sin(tiltC);
        const rad = v[0] * c1 + v[1] * s1;
        return [cx + sc * (-v[0] * s1 + v[1] * c1), cy - sc * (v[2] * c2 - rad * s2)];
      };
      const hw = 0.62, hd = 0.44, hh = 0.22;
      const verts = [
        [-hw, -hd, -hh], [hw, -hd, -hh], [hw, hd, -hh], [-hw, hd, -hh],
        [-hw, -hd, hh], [hw, -hd, hh], [hw, hd, hh], [-hw, hd, hh]
      ].map(v => proj(rot(v)));
      const edges = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
      ctx.strokeStyle = pal.imuWire; ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (const [a, b] of edges) { ctx.moveTo(verts[a][0], verts[a][1]); ctx.lineTo(verts[b][0], verts[b][1]); }
      ctx.stroke();
      const o2 = proj([0, 0, 0]);
      const ax = [[0.95, 0, 0], [0, 0.95, 0], [0, 0, 0.95]];
      for (let k = 0; k < 3; k++) {
        const pt = proj(rot(ax[k]));
        ctx.strokeStyle = pal.axis[k]; ctx.lineWidth = 1.7;
        ctx.beginPath(); ctx.moveTo(o2[0], o2[1]); ctx.lineTo(pt[0], pt[1]); ctx.stroke();
      }
    }
    const RAD = 180 / Math.PI;
    ctx.fillStyle = pal.hudText; ctx.font = '600 10px system-ui, -apple-system, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(isZh ? 'Ego IMU 姿态' : 'Ego IMU', cx, y0 + 13);
    ctx.fillStyle = pal.hudMuted; ctx.font = '500 9.5px Consolas, monospace';
    ctx.fillText(ok ? (r * RAD).toFixed(0) + '° / ' + (p * RAD).toFixed(0) + '° / ' + (y * RAD).toFixed(0) + '°' : '—', cx, y0 + size + 14);
    ctx.restore();
  }

  function createStage(app, host, opts = {}) {
    const { t, number, percent, timeText } = app;
    const compact = !!opts.compact;
    const showTelemetry = opts.showTelemetry !== false;

    const st = {
      providerOverride: 'auto', // 'auto' | 'vive' | 'pico'
      replayMode: 'replay',     // 'replay' | 'full' | 'tail'
      colorMode: 'arm',         // 'arm' | 'speed' | 'grip'
      showWorldAxes: true,
      showBodyAxes: true,
      showGhost: true,
      autoFrame: true,
      trailAnchor: 0,
      yaw: 2.75, tilt: 0.42, zoom: 1, pan: [0, 0, 0],
      velYaw: 0, velTilt: 0,
      viewReady: false, viewCenter: [0, 0, 0], viewRadius: 0.42,
      curIdx: -1, hoverHit: null, lastHoverCheck: 0,
      active: true, disposed: false, raf: 0, lastMs: 0,
      drag: null, downPt: null, moved: false,
      w: 0, h: 0, dpr: 1,
      webgl: null, webglFailed: false,
      palette: readStagePalette(),
      screenCache: [], // for click-to-seek / hover picking
      boundsCacheKey: '', boundsCache: null
    };

    const wrapper = el('div', { class: 'spatial-shell' + (compact ? ' is-compact' : '') });
    const stageCard = el('section', { class: 'trajectory-stage' + (compact ? ' compact' : '') });
    const head = el('header', { class: 'traj-head' });
    const titleEl = el('strong', { text: t('qaSpatial') });
    const badgeWrap = el('div', { class: 'traj-badges' });
    const providerBadge = el('span', { class: 'traj-pill' });
    const frameBadge = el('span', { class: 'traj-pill is-muted' });
    badgeWrap.append(providerBadge, frameBadge);

    const provSwitch = el('div', { class: 'traj-switch', attrs: { role: 'group', 'aria-label': t('qaSpatialAuto') } });
    const provBtns = [['auto', t('qaSpatialAuto')], ['vive', 'Vive'], ['pico', 'PICO']].map(([id, lbl]) => {
      const b = el('button', { type: 'button', class: 'traj-switch-btn', text: lbl, dataset: { mode: id }, on: { click: () => { st.providerOverride = id; st.viewReady = false; st.boundsCacheKey = ''; syncUi(); schedule(); } } });
      provSwitch.append(b);
      return b;
    });

    const distWrap = el('div', { class: 'traj-dists' });
    const distLeft = el('span', { class: 'traj-dist is-left' });
    const distRight = el('span', { class: 'traj-dist is-right' });
    distWrap.append(distLeft, distRight);
    head.append(titleEl, badgeWrap, provSwitch, distWrap);

    const toolbar = el('div', { class: 'traj-toolbar' });
    const mkSeg = (items, getVal, setVal) => {
      const g = el('div', { class: 'traj-seg' });
      const bs = items.map(([id, k]) => {
        const b = el('button', { type: 'button', text: t(k), dataset: { val: id }, on: { click: () => { setVal(id); syncUi(); schedule(); } } });
        g.append(b);
        return b;
      });
      return { g, sync: () => bs.forEach(b => b.classList.toggle('active', b.dataset.val === getVal())) };
    };
    const segReplay = mkSeg([['replay', 'qaSpatialModeReplay'], ['full', 'qaSpatialModeFull'], ['tail', 'qaSpatialModeTail']], () => st.replayMode, v => { st.replayMode = v; st.boundsCacheKey = ''; });
    const segColor = mkSeg([['arm', 'qaSpatialColorArm'], ['speed', 'qaSpatialColorSpeed'], ['grip', 'qaSpatialColorGrip']], () => st.colorMode, v => { st.colorMode = v; });

    const camBar = el('div', { class: 'traj-cam-presets' });
    const setCam = (y, ti, z = 1) => { st.yaw = y; st.tilt = ti; st.zoom = z; st.pan = [0, 0, 0]; st.velYaw = st.velTilt = 0; schedule(); };
    camBar.append(
      el('button', { type: 'button', class: 'traj-mini-btn', text: t('qaSpatialCam3d'), on: { click: () => setCam(2.75, 0.42, 1) } }),
      el('button', { type: 'button', class: 'traj-mini-btn', text: t('qaSpatialCamTop'), on: { click: () => setCam(Math.PI, 1.50, 1) } }),
      el('button', { type: 'button', class: 'traj-mini-btn', text: t('qaSpatialCamFront'), on: { click: () => setCam(Math.PI, 0.08, 1) } }),
      el('button', { type: 'button', class: 'traj-mini-btn', text: t('qaSpatialCamSide'), on: { click: () => setCam(Math.PI * 0.5, 0.08, 1) } })
    );
    const ghostBtn = el('button', { type: 'button', class: 'traj-mini-btn axis-toggle', text: t('qaSpatialGhost'), on: { click: () => { st.showGhost = !st.showGhost; syncUi(); schedule(); } } });
    const autoFitBtn = el('button', { type: 'button', class: 'traj-mini-btn axis-toggle', text: t('qaSpatialAutoFrame'), on: { click: () => { st.autoFrame = !st.autoFrame; st.viewReady = false; syncUi(); schedule(); } } });
    toolbar.append(segReplay.g, segColor.g, camBar, ghostBtn, autoFitBtn);

    const canvasWrap = el('div', { class: 'traj-canvas-wrap' });
    const canvas = el('canvas', { class: 'traj-canvas', attrs: { 'aria-label': t('qaSpatialSeekHint') } });
    const hoverTip = el('div', { class: 'traj-hover-tip', hidden: true });
    const colorBar = el('div', { class: 'traj-colorbar', hidden: true });
    const emptyHint = el('div', { class: 'traj-empty-hint', text: t('qaSpatialEmptyHint'), hidden: true });
    canvasWrap.append(canvas, hoverTip, colorBar, emptyHint);

    const foot = el('footer', { class: 'traj-foot' });
    const coordLbl = el('span', { class: 'traj-coord' });
    const worldBtn = el('button', { type: 'button', class: 'traj-btn axis-toggle active', html: SVG_ICONS.world + '<span>' + t('qaSpatialWorldAxes') + '</span>', on: { click: () => { st.showWorldAxes = !st.showWorldAxes; syncUi(); schedule(); } } });
    const bodyBtn = el('button', { type: 'button', class: 'traj-btn axis-toggle active', html: SVG_ICONS.body + '<span>' + t('qaSpatialBodyAxes') + '</span>', on: { click: () => { st.showBodyAxes = !st.showBodyAxes; syncUi(); schedule(); } } });
    const resetBtn = el('button', { type: 'button', class: 'traj-btn', html: SVG_ICONS.reset + '<span>' + t('qaSpatialReset') + '</span>', on: { click: resetView } });
    const clearBtn = el('button', { type: 'button', class: 'traj-btn', html: SVG_ICONS.trash + '<span>' + t('qaSpatialClear') + '</span>', on: { click: toggleClearTrail } });
    const exportBtn = el('button', { type: 'button', class: 'traj-btn', html: SVG_ICONS.export + '<span>' + t('qaSpatialExport') + '</span>', on: { click: exportCsv } });
    foot.append(coordLbl, worldBtn, bodyBtn, resetBtn, clearBtn, exportBtn);

    stageCard.append(head, toolbar, canvasWrap, foot);
    wrapper.append(stageCard);

    // Optional Live Dual-Arm Telemetry Deck + Right-to-Left Relative Pose (matches 3588 TrackerView)
    const teleCards = {};
    let relBar = null, relDeltaEl = null, relLocalEl = null, relBaseEl = null;
    if (showTelemetry) {
      const deck = el('div', { class: 'traj-telemetry-deck' });
      for (const side of SIDES) {
        const badge = el('span', { class: 'traj-arm-pill' });
        const card = el('article', { class: 'traj-arm-card is-' + side });
        const h = el('header', {}, el('h4', { text: side === 'left' ? t('qaLeftArm') : t('qaRightArm') }), badge);
        const dl = el('dl');
        const mkRow = lbl => { const dd = el('dd', { text: '—' }); dl.append(el('dt', { text: lbl }), dd); return dd; };
        const rows = {
          xyz: mkRow(t('qaSpatialWorldXyz')),
          quat: mkRow(t('qaSpatialQuatWxyz')),
          euler: mkRow(t('qaSpatialEuler')),
          speed: mkRow(t('qaSpatialSpeed')),
          step: mkRow(t('qaSpatialAdjStep')),
          grip: mkRow(side === 'left' ? t('qaLeftGripName') : t('qaRightGripName'))
        };
        card.append(h, dl);
        deck.append(card);
        teleCards[side] = { card, badge, rows };
      }
      relDeltaEl = el('strong', { text: '—' });
      relLocalEl = el('strong', { text: '—' });
      relBaseEl = el('strong', { text: '—' });
      relBar = el('section', { class: 'traj-rel-bar' },
        el('div', { class: 'traj-rel-title', text: t('qaSpatialRelTitle') }),
        el('div', { class: 'traj-rel-grid' },
          el('div', {}, el('small', { text: t('qaSpatialRelDelta') }), relDeltaEl),
          el('div', {}, el('small', { text: t('qaSpatialRelLocal') }), relLocalEl),
          el('div', {}, el('small', { text: t('qaSpatialRelBase') }), relBaseEl)
        )
      );
      wrapper.append(deck, relBar);
    }
    host.append(wrapper);

    const deltaCache = new WeakMap();
    function getData() { return opts.getDataset ? opts.getDataset() : app.dataset(); }
    function getDelta(d) {
      if (!d || !SM.computePoseAdjacentDelta) return null;
      let c = deltaCache.get(d);
      if (!c) { c = SM.computePoseAdjacentDelta(d); deltaCache.set(d, c); }
      return c;
    }
    function getFrameInfo() { return SM.resolveFrameInfo(app.session(), getData(), st.providerOverride); }
    function ensureWebGL() {
      if (st.webglFailed) return null;
      if (!st.webgl) {
        st.webgl = SW.createUmiRenderer(() => { st.webglFailed = true; st.webgl = null; schedule(); });
        if (!st.webgl) st.webglFailed = true;
      }
      return st.webgl && st.webgl.ready ? st.webgl : null;
    }

    function resetView() {
      st.yaw = 2.75; st.tilt = 0.42; st.zoom = 1; st.pan = [0, 0, 0];
      st.velYaw = st.velTilt = 0; st.viewReady = false; st.boundsCacheKey = '';
      schedule();
    }

    function toggleClearTrail() {
      const d = getData();
      if (!d || !d.timeSec?.length) return;
      if (st.trailAnchor > 0) {
        st.trailAnchor = 0;
      } else {
        const cur = clamp(st.curIdx >= 0 ? st.curIdx : 0, 0, d.timeSec.length - 1);
        st.trailAnchor = cur > 0 ? cur : 0;
        if (st.trailAnchor > 0) app.toast(t('qaSpatialClearNotice'));
      }
      st.boundsCacheKey = '';
      syncUi(); schedule();
    }

    function exportCsv() {
      const d = getData();
      if (!d || !d.timeSec?.length) return;
      const t0 = d.timeSec[0], n = d.timeSec.length;
      const rows = ['timestamp_ms,frame_index,arm,segment,x_m,y_m,z_m,qx,qy,qz,qw,speed_mps,angle_deg,tracking_mode'];
      for (const s of SIDES) {
        const pm = d.poseValidMask?.[s], p = d.pose?.[s];
        const g = d.grippers?.[s === 'left' ? 'umi_left' : 'umi_right'];
        if (!pm || !p) continue;
        for (let i = st.trailAnchor; i < n; i++) {
          if (!pm[i]) continue;
          const o = i * 3, qo = i * 4;
          const tMs = ((d.timeSec[i] - t0) * 1000).toFixed(3);
          const seg = p.segment ? p.segment[i] : 0;
          const spd = p.speedMps && Number.isFinite(p.speedMps[i]) ? p.speedMps[i].toFixed(4) : '';
          const ang = g?.angleDeg && Number.isFinite(g.angleDeg[i]) ? g.angleDeg[i].toFixed(2) : '';
          const mode = p.drMask?.[i] ? 'imu_dr' : p.interpMask?.[i] ? 'interpolated' : (d.isPicoPose ? 'pico_pose' : 'optical');
          const q = p.quaternion;
          const qStr = q && Number.isFinite(q[qo]) ? [q[qo], q[qo + 1], q[qo + 2], q[qo + 3]].map(v => v.toFixed(6)).join(',') : ',,,';
          rows.push([tMs, d.frameIndex[i], s, seg, p.position[o].toFixed(6), p.position[o + 1].toFixed(6), p.position[o + 2].toFixed(6), qStr, spd, ang, mode].join(','));
        }
      }
      const name = C.safeFile(app.session()?.title || 'session') + '_dual_tracker_trajectory.csv';
      app.download(new Blob([rows.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }), name);
      app.toast(t('qaSpatialExportDone'));
    }

    function syncUi() {
      const fi = getFrameInfo(), d = getData();
      const hasPose = Boolean(d?.poseTrace?.left?.min || d?.poseTrace?.right?.min);
      providerBadge.textContent = fi.openxr ? 'PICO' : 'Vive';
      providerBadge.className = 'traj-pill ' + (fi.openxr ? 'is-pico' : 'is-vive');
      frameBadge.textContent = fi.openxr ? t(fi.calibrated ? 'qaSpatialOpenXrCal' : 'qaSpatialOpenXrRaw') : t(fi.calibrated ? 'qaSpatialViveCal' : 'qaSpatialViveRaw');
      frameBadge.className = 'traj-pill ' + (fi.calibrated ? 'is-ok' : 'is-muted');
      provBtns.forEach(b => b.classList.toggle('active', b.dataset.mode === st.providerOverride));
      segReplay.sync(); segColor.sync();
      worldBtn.classList.toggle('active', st.showWorldAxes); worldBtn.setAttribute('aria-pressed', String(st.showWorldAxes));
      bodyBtn.classList.toggle('active', st.showBodyAxes); bodyBtn.setAttribute('aria-pressed', String(st.showBodyAxes));
      ghostBtn.classList.toggle('active', st.showGhost); ghostBtn.hidden = st.replayMode === 'full';
      autoFitBtn.classList.toggle('active', st.autoFrame);
      clearBtn.querySelector('span').textContent = t(st.trailAnchor > 0 ? 'qaSpatialRestoreTrail' : 'qaSpatialClear');
      clearBtn.classList.toggle('active', st.trailAnchor > 0);
      exportBtn.disabled = !hasPose;
      coordLbl.textContent = fi.openxr ? '+X 右 · +Y 上 · -Z 前 (OpenXR)' : '+X 前 · +Y 左 · +Z 上';
      if (st.colorMode === 'speed') {
        colorBar.hidden = false;
        colorBar.innerHTML = '<span>0 m/s</span><i class="bar-speed"></i><span>' + number(Math.max(0.5, app.session()?.qa?.posePeakSpeedMps?.left || 0, app.session()?.qa?.posePeakSpeedMps?.right || 0, 1.2), 1) + ' m/s</span>';
      } else if (st.colorMode === 'grip') {
        colorBar.hidden = false;
        colorBar.innerHTML = '<span>0°</span><i class="bar-grip"></i><span>60°</span>';
      } else {
        colorBar.hidden = true;
      }
      emptyHint.hidden = hasPose || Boolean(d?.imu?.hasOrientation);
    }

    function updateTelemetry(d, idx, fi) {
      const n = d?.timeSec?.length || 0;
      const okIdx = idx >= 0 && idx < n;
      const distAt = s => {
        const cum = d?.pose?.[s]?.cumulativeM;
        if (!cum || !n) return 0;
        const endI = st.replayMode === 'full' ? n - 1 : (okIdx ? idx : 0);
        const a = st.trailAnchor < n ? cum[st.trailAnchor] : 0;
        return Math.max(0, (cum[endI] || 0) - a);
      };
      distLeft.textContent = '● ' + t('qaSpatialLeftShort') + ' · ' + distAt('left').toFixed(2) + ' m';
      distRight.textContent = '● ' + t('qaSpatialRightShort') + ' · ' + distAt('right').toFixed(2) + ' m';
      if (!showTelemetry) return;

      const curPos = { left: null, right: null }, curQuat = { left: null, right: null };
      const delta = getDelta(d);
      for (const s of SIDES) {
        const tc = teleCards[s], valid = okIdx && d?.poseValidMask?.[s]?.[idx] === 1;
        const p = d?.pose?.[s], g = d?.grippers?.[s === 'left' ? 'umi_left' : 'umi_right'];
        if (valid) {
          const o = idx * 3, pos = [p.position[o], p.position[o + 1], p.position[o + 2]];
          const qWxyz = SM.quatXyzwToWxyz(p.quaternion, idx * 4);
          curPos[s] = pos; curQuat[s] = qWxyz;
          const eul = qWxyz ? SM.eulerDegFromQuatWxyz(qWxyz) : null;
          const spd = p.speedMps && Number.isFinite(p.speedMps[idx]) ? p.speedMps[idx].toFixed(2) + ' m/s' : '—';
          const isDr = p.drMask?.[idx] === 1, isInt = p.interpMask?.[idx] === 1;
          tc.badge.textContent = isDr ? t('qaSpatialDrMode') : isInt ? t('qaSpatialInterp') : (fi.openxr ? t('qaSpatialPicoPose') : t('qaSpatialOptical'));
          tc.badge.className = 'traj-arm-pill ' + (isDr ? 'is-warn' : 'is-ok');
          tc.rows.xyz.textContent = pos.map(v => v.toFixed(3)).join('   ');
          tc.rows.quat.textContent = qWxyz ? qWxyz.map(v => v.toFixed(3)).join('   ') : '—';
          tc.rows.euler.textContent = eul ? eul.map(v => v.toFixed(1)).join(' / ') : '—';
          tc.rows.speed.textContent = spd + '  ·  ' + distAt(s).toFixed(2) + ' m';
          const sd = delta?.[s], stMm = sd?.stepMm?.[idx], rDeg = sd?.rotDeg?.[idx], gap = sd?.frameGap?.[idx] || 0;
          if (Number.isFinite(stMm)) {
            const gapTag = gap > 1 ? ` (×${gap})` : '';
            tc.rows.step.textContent = stMm.toFixed(1) + ' mm' + gapTag + (Number.isFinite(rDeg) ? '  ·  ' + rDeg.toFixed(1) + '°' : '');
            tc.rows.step.classList.toggle('is-warn', stMm >= 50 || (Number.isFinite(rDeg) && rDeg >= 15));
          } else {
            tc.rows.step.textContent = '—';
            tc.rows.step.classList.remove('is-warn');
          }
        } else {
          tc.badge.textContent = t('qaSpatialOffline');
          tc.badge.className = 'traj-arm-pill is-muted';
          tc.rows.xyz.textContent = tc.rows.quat.textContent = tc.rows.euler.textContent = tc.rows.step.textContent = '—';
          tc.rows.step.classList.remove('is-warn');
          tc.rows.speed.textContent = '—  ·  ' + distAt(s).toFixed(2) + ' m';
        }
        const ang = okIdx && g?.angleDeg && Number.isFinite(g.angleDeg[idx]) ? g.angleDeg[idx].toFixed(1) + '°' : '—';
        const btn = okIdx && g?.buttonPressed?.[idx] ? (app.lang() === 'zh' ? ' · 侧键按下' : ' · BTN') : '';
        tc.rows.grip.textContent = ang + btn;
      }
      const rel = SM.computeRelativeRightToLeft(curPos.left, curQuat.left, curPos.right, curQuat.right);
      if (rel) {
        relDeltaEl.textContent = rel.deltaWorldXyz.map(v => v.toFixed(3)).join('   ');
        relLocalEl.textContent = rel.posInLeftXyz.map(v => v.toFixed(3)).join('   ');
        relBaseEl.textContent = rel.baselineM.toFixed(3) + ' m';
      } else {
        relDeltaEl.textContent = relLocalEl.textContent = relBaseEl.textContent = '—';
      }
    }

    function pickNearestPoint(mx, my) {
      let best = null, bestD2 = 16 * 16;
      const sc = st.screenCache;
      for (let i = 0; i < sc.length; i += 4) {
        const dx = sc[i] - mx, dy = sc[i + 1] - my, d2 = dx * dx + dy * dy;
        if (d2 < bestD2) { bestD2 = d2; best = { x: sc[i], y: sc[i + 1], frameIdx: sc[i + 2], side: sc[i + 3] ? 'right' : 'left' }; }
      }
      return best;
    }

    function updateHoverTip() {
      const hit = st.hoverHit, d = getData();
      if (!hit || !d || hit.frameIdx < 0 || hit.frameIdx >= d.timeSec.length) { hoverTip.hidden = true; return; }
      const i = hit.frameIdx, s = hit.side, o = i * 3, p = d.pose[s].position;
      const spd = d.pose[s].speedMps?.[i], g = d.grippers?.[s === 'left' ? 'umi_left' : 'umi_right'];
      const ang = g?.angleDeg?.[i];
      const sd = getDelta(d)?.[s], stMm = sd?.stepMm?.[i], rDeg = sd?.rotDeg?.[i], gap = sd?.frameGap?.[i] || 0;
      const stepLine = Number.isFinite(stMm)
        ? '\nΔp: ' + stMm.toFixed(1) + ' mm' + (gap > 1 ? ` (×${gap})` : '') + (Number.isFinite(rDeg) ? ' · Δθ: ' + rDeg.toFixed(1) + '°' : '')
        : '';
      hoverTip.hidden = false;
      hoverTip.textContent = (s === 'left' ? t('qaSpatialLeftShort') : t('qaSpatialRightShort')) +
        ' · #' + d.frameIndex[i] + ' · ' + timeText(d.timeSec[i] - d.timeSec[0], 2) +
        '\nXYZ: ' + p[o].toFixed(3) + ', ' + p[o + 1].toFixed(3) + ', ' + p[o + 2].toFixed(3) + ' m' +
        (Number.isFinite(spd) ? ' · ' + spd.toFixed(2) + ' m/s' : '') +
        (Number.isFinite(ang) ? ' · ' + ang.toFixed(1) + '°' : '') +
        stepLine;
      const tx = clamp(hit.x + 14, 6, Math.max(6, st.w - 220));
      const ty = clamp(hit.y - 46, 6, Math.max(6, st.h - 54));
      hoverTip.style.transform = 'translate(' + Math.round(tx) + 'px,' + Math.round(ty) + 'px)';
    }

    function drawFrame(nowMs) {
      st.raf = 0;
      if (st.disposed || !st.active) return;
      const rect = canvasWrap.getBoundingClientRect();
      const w = Math.max(180, Math.floor(rect.width)), h = Math.max(160, Math.floor(rect.height));
      if (!w || !h) return;
      const dpr = Math.min(Math.max(global.devicePixelRatio || 1, 1), 2);
      if (w !== st.w || h !== st.h || dpr !== st.dpr) {
        st.w = w; st.h = h; st.dpr = dpr;
        canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const dt = st.lastMs > 0 ? Math.min(0.05, Math.max(0.001, (nowMs - st.lastMs) * 0.001)) : 0.016;
      st.lastMs = nowMs;
      let keepAnimating = false;
      if (!st.drag && (Math.abs(st.velYaw) > 1e-5 || Math.abs(st.velTilt) > 1e-5)) {
        st.yaw += st.velYaw;
        st.tilt = clamp(st.tilt + st.velTilt, 0.04, 1.52);
        const dec = Math.exp(-10 * dt);
        st.velYaw *= dec; st.velTilt *= dec;
        if (Math.abs(st.velYaw) < 1e-5) st.velYaw = 0;
        if (Math.abs(st.velTilt) < 1e-5) st.velTilt = 0;
        keepAnimating = true;
      }

      const d = getData(), fi = getFrameInfo(), openxr = fi.openxr;
      const n = d?.timeSec?.length || 0;
      const curIdx = n ? clamp(st.curIdx >= 0 ? st.curIdx : 0, 0, n - 1) : -1;
      const fps = app.session()?.qa?.fps || app.session()?.fps || 30;
      const tailFrames = Math.max(30, Math.round(fps * 3));
      const drawStart = n ? (st.replayMode === 'tail' ? Math.max(st.trailAnchor, curIdx - tailFrames) : st.trailAnchor) : 0;
      const drawEnd = n ? (st.replayMode === 'full' ? n - 1 : curIdx) : -1;

      const bKey = (d ? d.timeSec.length : 0) + ':' + openxr + ':' + st.trailAnchor + ':' + (st.autoFrame && st.replayMode !== 'full' ? drawEnd : n - 1);
      if (st.boundsCacheKey !== bKey) {
        st.boundsCacheKey = bKey;
        st.boundsCache = n ? computePoseBounds(d, openxr, st.trailAnchor, st.autoFrame ? Math.max(st.trailAnchor, drawEnd) : n - 1) : { center: [0, 0, 0], radius: 0.42, count: 0 };
      }
      const { center: tgtC, radius: tgtR, count: totalPts } = st.boundsCache;
      if (!st.viewReady || totalPts === 0) {
        st.viewCenter = [...tgtC]; st.viewRadius = tgtR; st.viewReady = true;
      } else if (st.autoFrame) {
        const damp = 0.16;
        for (let k = 0; k < 3; k++) st.viewCenter[k] += (tgtC[k] - st.viewCenter[k]) * damp;
        st.viewRadius += (tgtR - st.viewRadius) * damp;
        if (Math.hypot(tgtC[0] - st.viewCenter[0], tgtC[1] - st.viewCenter[1], tgtC[2] - st.viewCenter[2]) > 0.002 || Math.abs(tgtR - st.viewRadius) > 0.002) keepAnimating = true;
      }

      const center = [st.viewCenter[0] + st.pan[0], st.viewCenter[1] + st.pan[1], st.viewCenter[2] + st.pan[2]];
      const radius = st.viewRadius;
      const scale = (Math.min(w, h) * 0.39 * st.zoom) / radius;
      const cy = Math.cos(st.yaw), sy = Math.sin(st.yaw), ct = Math.cos(st.tilt), stt = Math.sin(st.tilt);
      const project = p => {
        const x = p[0] - center[0], y = p[1] - center[1], z = p[2] - center[2];
        const radial = x * cy + y * sy, depth = radial * ct + z * stt;
        const k = scale / Math.max(0.05, 1 - depth / (radius * 8));
        return [w * 0.5 + k * (-x * sy + y * cy), h * 0.52 - k * (z * ct - radial * stt)];
      };
      const line3 = (a, b, color, width = 1) => {
        const pa = project(a), pb = project(b);
        ctx.beginPath(); ctx.moveTo(pa[0], pa[1]); ctx.lineTo(pb[0], pb[1]);
        ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
      };

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const pal = st.palette || (st.palette = readStagePalette());

      // 1. Reference ground grid (theme-aware)
      const step = 2 ** Math.floor(Math.log2(radius / 3)), extent = step * 12;
      for (let i = -12; i <= 12; i++) {
        line3([-extent, i * step, 0], [extent, i * step, 0], pal.grid, 1);
        line3([i * step, -extent, 0], [i * step, extent, 0], pal.grid, 1);
      }

      // 2. Trajectories (optional ghost preview + active glowing trails + IMU-DR dashed overlay) + ground shadows
      st.screenCache.length = 0;
      const glArms = [], fallbackDots = [];
      const peakSpd = Math.max(0.5, app.session()?.qa?.posePeakSpeedMps?.left || 0, app.session()?.qa?.posePeakSpeedMps?.right || 0, 1.2);
      const drawTrailRange = (s, sIdx, from, to, isGhost) => {
        const pm = d.poseValidMask[s], p = d.pose[s], pos = p.position, seg = p.segment, dr = p.drMask;
        const g = d.grippers?.[s === 'left' ? 'umi_left' : 'umi_right'];
        const color = pal.arm[s];
        const span = to - from + 1;
        if (span <= 1) return;
        const stride = Math.max(1, Math.ceil(span / (isGhost ? 600 : 1800)));
        const pts = [];
        for (let i = from; i <= to; i += stride) if (pm[i]) pts.push(i);
        if (pm[to] && pts[pts.length - 1] !== to) pts.push(to);
        if (pts.length < 2) return;
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        if (isGhost) {
          ctx.beginPath();
          let prevI = -1;
          for (let j = 0; j < pts.length; j++) {
            const idx = pts[j], o = idx * 3;
            const pr = project(SM.toStagePos([pos[o], pos[o + 1], pos[o + 2]], openxr));
            const connected = prevI >= 0 && (!seg || seg[idx] === seg[prevI]);
            if (connected) ctx.lineTo(pr[0], pr[1]); else ctx.moveTo(pr[0], pr[1]);
            prevI = idx;
          }
          ctx.strokeStyle = color; ctx.globalAlpha = 0.14; ctx.lineWidth = 1.5; ctx.stroke(); ctx.globalAlpha = 1;
          return;
        }
        const pickStep = Math.max(1, Math.floor(pts.length / 450));
        const bucket = st.colorMode === 'arm' ? Math.max(1, Math.ceil(pts.length / 16)) : Math.max(1, Math.ceil(pts.length / 96));
        for (let bStart = 1; bStart < pts.length; bStart += bucket) {
          const bEnd = Math.min(bStart + bucket, pts.length);
          let prevIdx = pts[bStart - 1], po = prevIdx * 3;
          let p0 = project(SM.toStagePos([pos[po], pos[po + 1], pos[po + 2]], openxr));
          ctx.beginPath(); ctx.moveTo(p0[0], p0[1]);
          for (let j = bStart; j < bEnd; j++) {
            const idx = pts[j], o = idx * 3;
            const pr = project(SM.toStagePos([pos[o], pos[o + 1], pos[o + 2]], openxr));
            if (!seg || seg[idx] === seg[prevIdx]) ctx.lineTo(pr[0], pr[1]); else ctx.moveTo(pr[0], pr[1]);
            if (j % pickStep === 0 || j === pts.length - 1) st.screenCache.push(pr[0], pr[1], idx, sIdx);
            prevIdx = idx;
          }
          const op = st.replayMode === 'full' ? 0.92 : (0.15 + 0.85 * Math.min(1, bEnd / pts.length));
          const midIdx = pts[Math.min(pts.length - 1, (bStart + bEnd) >>> 1)];
          const strokeCol = st.colorMode === 'speed' ? SM.speedColor(p.speedMps?.[midIdx] || 0, peakSpd)
            : st.colorMode === 'grip' && g?.angleDeg ? SM.gripColor(g.angleDeg[midIdx], 0, 60) : color;
          ctx.strokeStyle = strokeCol;
          ctx.lineWidth = 6; ctx.globalAlpha = op * 0.18; ctx.stroke();
          ctx.lineWidth = 2.4; ctx.globalAlpha = op; ctx.stroke();
        }
        // Subtle dashed amber overlay on IMU-DR frames
        if (dr) {
          ctx.save(); ctx.setLineDash([4, 4]); ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 2.2; ctx.globalAlpha = 0.85;
          ctx.beginPath(); let inDr = false, prevIdx = -1;
          for (let j = 0; j < pts.length; j++) {
            const idx = pts[j];
            if (!dr[idx]) { inDr = false; prevIdx = idx; continue; }
            const o = idx * 3, pr = project(SM.toStagePos([pos[o], pos[o + 1], pos[o + 2]], openxr));
            if (inDr && (!seg || seg[idx] === seg[prevIdx])) ctx.lineTo(pr[0], pr[1]); else ctx.moveTo(pr[0], pr[1]);
            inDr = true; prevIdx = idx;
          }
          ctx.stroke(); ctx.restore();
        }
        ctx.globalAlpha = 1;
      };

      if (d && n > 0) {
        for (let sIdx = 0; sIdx < 2; sIdx++) {
          const s = SIDES[sIdx];
          if (!d.poseValidMask?.[s] || !d.pose?.[s]) continue;
          if (st.showGhost && st.replayMode !== 'full') drawTrailRange(s, sIdx, st.trailAnchor, n - 1, true);
          if (drawEnd >= drawStart) drawTrailRange(s, sIdx, drawStart, drawEnd, false);

          if (curIdx >= 0 && d.poseValidMask[s][curIdx] === 1) {
            const p = d.pose[s], o = curIdx * 3;
            const rawPos = [p.position[o], p.position[o + 1], p.position[o + 2]];
            if (Number.isFinite(rawPos[0]) && Number.isFinite(rawPos[1]) && Number.isFinite(rawPos[2])) {
              const stagePos = SM.toStagePos(rawPos, openxr);
              const color = pal.arm[s], ground = [stagePos[0], stagePos[1], 0];
              const gp = project(ground);
              ctx.fillStyle = color + '38';
              ctx.beginPath(); ctx.ellipse(gp[0], gp[1], 10, 3.2, 0, 0, Math.PI * 2); ctx.fill();
              ctx.setLineDash([3, 4]); line3(ground, stagePos, color + '80', 1); ctx.setLineDash([]);
              const qWxyz = SM.quatXyzwToWxyz(p.quaternion, curIdx * 4);
              const unitQ = SM.resolveStageQuat(qWxyz, openxr, fi.serials[s], s);
              const g = d.grippers?.[s === 'left' ? 'umi_left' : 'umi_right'];
              const ang = g?.angleDeg?.[curIdx];
              const jawSlideM = Number.isFinite(ang) ? clamp((ang - 30) / 30, -1, 1) * 0.016 : 0;
              const btn = g?.buttonPressed?.[curIdx] === 1;
              if (unitQ) glArms.push({ pos: stagePos, unitQ, accentHex: color, jawSlideM, buttonPressed: btn });
              else fallbackDots.push({ pos: stagePos, color });
            }
          }
        }
      }

      // 3. Hardware WebGL Z-buffered PBR UMI Gripper + Vive Tracker 3.0 models
      if (glArms.length > 0) {
        const renderer = ensureWebGL();
        if (renderer && renderer.render({ width: w, height: h, dpr, center, radius, scale, yaw: st.yaw, tilt: st.tilt }, glArms)) {
          ctx.drawImage(renderer.canvas, 0, 0, w, h);
        } else {
          for (const arm of glArms) fallbackDots.push({ pos: arm.pos, color: arm.accentHex });
        }
      }
      for (const dot of fallbackDots) {
        const dp = project(dot.pos);
        ctx.fillStyle = dot.color; ctx.beginPath(); ctx.arc(dp[0], dp[1], 4.8, 0, Math.PI * 2); ctx.fill();
      }

      // 4. Optional per-gripper body coordinate axes (exact 3588 style)
      if (st.showBodyAxes && glArms.length > 0) {
        const bodyLabels = ['x', 'y', 'z'];
        ctx.lineCap = 'round'; ctx.font = '600 10px system-ui, -apple-system, sans-serif';
        for (const arm of glArms) {
          const bp = project(arm.pos);
          for (let i = 0; i < 3; i++) {
            const ba = SM.UMI_BODY_AXES_IN_TRACKER_HEAD[i];
            const dir = SM.rotateVec3ByQuat([ba[0] * 0.085, ba[1] * 0.085, ba[2] * 0.085], arm.unitQ);
            const ep = project([arm.pos[0] + dir[0], arm.pos[1] + dir[1], arm.pos[2] + dir[2]]);
            ctx.beginPath(); ctx.moveTo(bp[0], bp[1]); ctx.lineTo(ep[0], ep[1]);
            ctx.strokeStyle = pal.outline; ctx.lineWidth = 3.2; ctx.stroke();
            ctx.strokeStyle = pal.axis[i]; ctx.lineWidth = 1.6; ctx.stroke();
            ctx.fillStyle = pal.axis[i]; ctx.fillText(bodyLabels[i], ep[0] + 3, ep[1] - 2);
          }
        }
      }

      // 5. Optional prominent world coordinate axes drawn ON TOP (theme-aware)
      if (st.showWorldAxes) {
        const op = project([0, 0, 0]), axisLen = radius * 0.56;
        const worldAxes = openxr ? SM.OPENXR_WORLD_AXES : SM.VIVE_WORLD_AXES;
        const isEn = app.lang() === 'en';
        ctx.lineCap = 'round'; ctx.font = '600 11.5px system-ui, -apple-system, sans-serif';
        worldAxes.forEach((ax, i) => {
          const ep = project([ax.vec[0] * axisLen, ax.vec[1] * axisLen, ax.vec[2] * axisLen]);
          const col = pal.axis[i];
          ctx.beginPath(); ctx.moveTo(op[0], op[1]); ctx.lineTo(ep[0], ep[1]);
          ctx.strokeStyle = pal.outline; ctx.lineWidth = 5; ctx.stroke();
          ctx.strokeStyle = col; ctx.lineWidth = 2.6; ctx.stroke();
          const ang = Math.atan2(ep[1] - op[1], ep[0] - op[0]), head = 8.5;
          ctx.beginPath(); ctx.moveTo(ep[0], ep[1]);
          ctx.lineTo(ep[0] - head * Math.cos(ang - 0.42), ep[1] - head * Math.sin(ang - 0.42));
          ctx.lineTo(ep[0] - head * Math.cos(ang + 0.42), ep[1] - head * Math.sin(ang + 0.42));
          ctx.closePath(); ctx.fillStyle = col; ctx.fill();
          const lbl = isEn ? ax.en : ax.label, tw = ctx.measureText(lbl).width;
          const lx = ep[0] + Math.cos(ang) * 14 - tw / 2, ly = ep[1] + Math.sin(ang) * 14 + 4;
          ctx.fillStyle = pal.hudBg; ctx.strokeStyle = col + '99'; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.roundRect(lx - 4, ly - 11, tw + 8, 15, 4); ctx.fill(); ctx.stroke();
          ctx.fillStyle = col; ctx.fillText(lbl, lx, ly);
        });
        ctx.beginPath(); ctx.arc(op[0], op[1], 4.2, 0, Math.PI * 2);
        ctx.fillStyle = pal.originFill; ctx.fill(); ctx.strokeStyle = pal.originStroke; ctx.lineWidth = 2; ctx.stroke();
        ctx.fillStyle = pal.hudText; ctx.font = '600 10.5px system-ui, -apple-system, sans-serif';
        ctx.fillText('(0,0,0)', op[0] + 7, op[1] + 12);
      }

      // 6. Hover target crosshair ring
      if (st.hoverHit) {
        const col = pal.arm[st.hoverHit.side];
        ctx.beginPath(); ctx.arc(st.hoverHit.x, st.hoverHit.y, 7, 0, Math.PI * 2);
        ctx.strokeStyle = pal.hoverRing; ctx.lineWidth = 2; ctx.stroke();
        ctx.beginPath(); ctx.arc(st.hoverHit.x, st.hoverHit.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = col; ctx.fill();
      }

      // 7. Compact Ego IMU 3D Attitude Inset (when IMU exists)
      if (d?.imu?.hasOrientation && w >= 260 && h >= 180) {
        const sz = Math.min(112, Math.floor(h * 0.34));
        drawImuInset(ctx, d, curIdx, w - sz - 12, 10, sz, app.lang() !== 'en', pal);
      }

      updateTelemetry(d, curIdx, fi);
      if (keepAnimating) schedule(); else st.lastMs = 0;
    }

    function schedule() {
      if (st.disposed || !st.active || st.raf) return;
      st.raf = requestAnimationFrame(drawFrame);
    }

    canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0 && e.button !== 2) return;
      canvas.setPointerCapture(e.pointerId);
      st.velYaw = st.velTilt = 0; st.moved = false;
      st.downPt = { x: e.clientX, y: e.clientY };
      st.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey };
    });
    canvas.addEventListener('pointermove', e => {
      if (st.drag && e.pointerId === st.drag.id) {
        const dx = e.clientX - st.drag.x, dy = e.clientY - st.drag.y;
        if (Math.hypot(e.clientX - st.downPt.x, e.clientY - st.downPt.y) > 4) st.moved = true;
        if (st.drag.pan) {
          const factor = st.viewRadius / (Math.min(st.w || 400, st.h || 300) * 0.39 * st.zoom);
          const cy = Math.cos(st.yaw), sy = Math.sin(st.yaw);
          st.pan[0] -= (-dx * sy) * factor; st.pan[1] -= (dx * cy) * factor; st.pan[2] += dy * factor;
        } else {
          const dYaw = -dx * 0.009, dTilt = dy * 0.007;
          st.yaw += dYaw; st.tilt = clamp(st.tilt + dTilt, 0.04, 1.52);
          st.velYaw = dYaw * 0.42; st.velTilt = dTilt * 0.42;
        }
        st.drag.x = e.clientX; st.drag.y = e.clientY;
        st.hoverHit = null; hoverTip.hidden = true;
        schedule(); return;
      }
      const now = performance.now();
      if (now - st.lastHoverCheck < 28) return;
      st.lastHoverCheck = now;
      const b = canvas.getBoundingClientRect();
      const hit = pickNearestPoint(e.clientX - b.left, e.clientY - b.top);
      const changed = (hit?.frameIdx ?? -1) !== (st.hoverHit?.frameIdx ?? -1) || hit?.side !== st.hoverHit?.side;
      st.hoverHit = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      updateHoverTip();
      if (changed) schedule();
    });
    const endDrag = e => {
      if (!st.drag || (e && e.pointerId !== st.drag.id)) return;
      const wasClick = !st.moved && !st.drag.pan;
      st.drag = null;
      if (wasClick && e) {
        const b = canvas.getBoundingClientRect();
        const hit = pickNearestPoint(e.clientX - b.left, e.clientY - b.top);
        if (hit) {
          const d = getData();
          if (d?.isCsvFallback) app.seek(d.timeSec[hit.frameIdx]);
          else app.seekFrame(hit.frameIdx);
        }
      }
      schedule();
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('lostpointercapture', () => { st.drag = null; });
    canvas.addEventListener('pointerleave', () => { if (st.hoverHit) { st.hoverHit = null; hoverTip.hidden = true; schedule(); } });
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('dblclick', resetView);
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      st.zoom = clamp(st.zoom * Math.exp(-e.deltaY * 0.001), 0.22, 8);
      schedule();
    }, { passive: false });

    const ro = new ResizeObserver(() => schedule());
    ro.observe(canvasWrap);

    syncUi();
    return {
      root: wrapper,
      setVisible(v) { st.active = !!v; if (v) schedule(); },
      refresh() { st.palette = readStagePalette(); st.boundsCacheKey = ''; st.viewReady = false; syncUi(); schedule(); },
      refreshTheme() { st.palette = readStagePalette(); schedule(); },
      onFrame(f) {
        const d = getData();
        if (!d || !d.timeSec?.length) { st.curIdx = -1; schedule(); return; }
        let idx = f?.index ?? -1;
        if (d.isCsvFallback) idx = M.nearest(d, (f?.time ?? 0) + d.timeSec[0]);
        if (idx !== st.curIdx || f?.exact) { st.curIdx = idx; schedule(); }
      },
      dispose() {
        st.disposed = true;
        if (st.raf) cancelAnimationFrame(st.raf);
        ro.disconnect();
        st.webgl?.dispose(); st.webgl = null;
        wrapper.remove();
      }
    };
  }

  global.NeoteSpatialStage = { createStage, computePoseBounds };
})(globalThis);
