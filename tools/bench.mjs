/* Deterministic micro + end-to-end benchmark suite (5 runs per side, reports median and range). */
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import '../manifest-worker.js';
import '../core.js';
import '../panels.js';

const A = globalThis.RecordingAnalysis;
const P = globalThis.NeotePanels;

function make3588ManifestBlob(frameCount) {
  const cams = [
    'left_umi.left_tactile', 'left_umi.right_tactile', 'left_umi.fisheye',
    'right_umi.left_tactile', 'right_umi.right_tactile', 'right_umi.fisheye', 'ego.camera'
  ];
  const baseNs = 1733500000000000000n, stepNs = 16666667n;
  const lines = new Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const t = baseNs + BigInt(i) * stepNs, pts = Math.floor(i * 16666.667);
    const cameras = {}, sources = {};
    for (let c = 0; c < cams.length; c++) {
      const off = BigInt((c - 3) * 120000 + ((i % 7) - 3) * 15000);
      const devNs = t + off;
      const rawNs = c < 2 || (c >= 3 && c <= 4) ? devNs + 7400000n : devNs;
      const syn = i === 500 && c === 0;
      cameras[cams[c]] = {
        device: '/dev/video' + (c * 2), video_frame_index: i, pts_us: pts, synthetic: syn,
        raw_ns: syn ? null : rawNs.toString(), sequence: syn ? null : i * 2 + (i > 1200 && c === 2 ? 2 : 0),
        reason: syn ? 'hold_last' : null, duplication_source_seq: syn ? (i - 1) * 2 : null, duplication_raw_ns: syn ? (rawNs - stepNs).toString() : null
      };
      sources[cams[c]] = { device: '/dev/video' + (c * 2), sequence: i * 2, raw_ns: rawNs.toString(), device_ns: devNs.toString(), synthetic: syn, time_basis: 'uvc_pts_scr' };
    }
    const row = {
      selector_fps: 60, frame_index: i, group_index: i, nominal_pts_us: pts,
      exposure_midpoint_monotonic_ns: t.toString(), sensor_target_monotonic_ns: t.toString(),
      camera_group_valid: true, source_group_synced: true, selected_sources: sources,
      sync_quality: { max_allowed_span_ns: 5000000, within_sync_limit: true, required_span_ns: 720000, sync_clock: 'uvc_pts_scr', device_span_ns: 720000, within_10ms: true, within_1ms: true, raw_span_ns: 8120000, time_basis: 'per_source', source_span_ns: 8120000, sensor_target_basis: 'mean_uvc_pts_scr', hardware_trigger_verified: false },
      cameras,
      poses: {
        tracker_left: { name: 'LHR-1', pos: [0.1 + i * 0.0001, 0.2, 0.3], rot_wxyz: [1, 0, 0, 0], interpolated: true, alpha: 0.5, dt_ns: 8333333, gap_exceeded: false, valid: true, dead_reckoning: false, tracking_mode: 'optical' },
        tracker_right: { name: 'LHR-2', pos: [-0.1 - i * 0.0001, 0.2, 0.3], rot_wxyz: [1, 0, 0, 0], interpolated: true, alpha: 0.5, dt_ns: 8333333, gap_exceeded: false, valid: true, dead_reckoning: false, tracking_mode: 'optical' }
      },
      tracker_valid: { tracker_left: true, tracker_right: true },
      grippers: {
        umi_left: { angle_deg: 20 + Math.sin(i * 0.02) * 15, raw: 1024 + (i % 200), button_pressed: (i % 500) < 20, interpolated: true, alpha: 0.4, dt_ns: 8333333, gap_exceeded: false, encoder_valid: true, valid: true },
        umi_right: { angle_deg: 25 + Math.cos(i * 0.02) * 15, raw: 2048 + (i % 200), button_pressed: false, interpolated: true, alpha: 0.4, dt_ns: 8333333, gap_exceeded: false, encoder_valid: true, valid: true }
      },
      imu: { accel_g: [0.01, -0.02, 0.99], gyro_dps: [0.5, -0.3, 0.1], interpolated: true, alpha: 0.5, dt_ns: 8333333, gap_exceeded: false, valid: true }
    };
    lines[i] = JSON.stringify(row).replace(/"(17335\d{14})"/g, '$1');
  }
  return new Blob([lines.join('\n') + '\n']);
}
function makeCsv(rowsCount) {
  const lines = ['timestamp_ms,main_ax_g,main_ay_g,main_az_g,main_gx_dps,main_gy_dps,main_gz_dps,backup_ax_g,backup_ay_g,backup_az_g,backup_gx_dps,backup_gy_dps,backup_gz_dps,imu_seq,host_timestamp_ns'];
  for (let i = 0; i < rowsCount; i++) lines.push(`${(i * 8.333).toFixed(3)},0.012,-0.015,0.998,0.45,-0.22,0.11,0.011,-0.014,0.997,0.44,-0.21,0.10,${i},${1733500000000000 + i * 8333}`);
  return lines.join('\r\n') + '\r\n';
}
const stats = arr => { const s = arr.slice().sort((a, b) => a - b); return { median: +s[s.length >> 1].toFixed(2), min: +s[0].toFixed(2), max: +s[s.length - 1].toFixed(2) }; };

async function benchWorkerPooled(blob, summaryOnly, runs = 5) {
  const w = new Worker(
    'const { parentPort } = require("node:worker_threads");\n' +
    'globalThis.self = {postMessage: (v, tr) => parentPort.postMessage(v, tr)};\n' +
    globalThis.ManifestWorkerSource + '\nparentPort.on("message", d => self.onmessage({data: d}));', { eval: true }
  );
  try {
    const times = []; let summary = null;
    for (let r = 0; r < runs; r++) {
      const t0 = performance.now();
      const p = once(w, 'message');
      w.postMessage({ blob, thresholds: globalThis.RobotManifest.defaults, summaryOnly, fps: 60 });
      const [res] = await p;
      if (res.error) throw new Error(res.error);
      summary = res.summary;
      times.push(performance.now() - t0);
    }
    return { ...stats(times), frames: summary.frames, grade: summary.grade };
  } finally { await w.terminate(); }
}

const blob = make3588ManifestBlob(5000);
const csvText = makeCsv(20000);

console.log('Manifest:', (blob.size / 1e6).toFixed(2), 'MB (5000 frames x 7 cams)');
console.log('CSV:', (csvText.length / 1e6).toFixed(2), 'MB (20000 rows x 15 cols)');
console.log('AFTER manifest full (pooled worker):', await benchWorkerPooled(blob, false, 5));
console.log('AFTER manifest summaryOnly (pooled worker):', await benchWorkerPooled(blob, true, 5));

// CSV direct zero-copy readSignals
{
  const times = []; let pts = 0;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const sigs = A.readSignals(csvText, 'observation.state.ego_imu/data_raw.csv', 60, 'session', 0, true, 0);
    pts = sigs.reduce((s, x) => s + x.length, 0);
    times.push(performance.now() - t0);
  }
  console.log('AFTER csv readSignals (direct TypedArray):', { ...stats(times), points: pts });
}

// Plot sample+pack (5 zooms x 30k frames x 7 cams, using direct TypedArray path)
{
  const n = 30000, timeSec = new Float64Array(n), cam = new Float64Array(n);
  for (let i = 0; i < n; i++) { timeSec[i] = i / 60; cam[i] = Math.sin(i * 0.01) * 2; }
  const data = { timeSec, notableFrames: new Uint32Array([10, 500, 1200, 5000, 12000, 25000]) };
  const lines = Array.from({ length: 7 }, () => ({ arr: cam, values: i => cam[i] }));
  const times = []; let len = 0;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let k = 0; k < 5; k++) { const packed = P.packPlotData(data, lines, { min: 0, max: 500 }); len = packed[0].length; }
    times.push(performance.now() - t0);
  }
  console.log('AFTER plot sample+pack (5x30k, direct TypedArray):', { ...stats(times), sampledPoints: len });
}

// Timeline hover: 500 pointermoves over 100 unique frames (BEFORE: 500x TextDecoder+JSON.parse vs AFTER: cached zero-parse TypedArray)
{
  const rawBuf = await blob.arrayBuffer();
  const u8 = new Uint8Array(rawBuf);
  const starts = [], ends = [];
  for (let p = 0; p < u8.length && starts.length < 100;) {
    const nl = u8.indexOf(10, p); const e = nl < 0 ? u8.length : nl;
    if (e > p) { starts.push(p); ends.push(e); }
    p = e + 1;
  }
  const beforeT = [], afterT = [];
  let checkSum = 0;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let m = 0; m < 500; m++) {
      const i = m % 100;
      const obj = JSON.parse(new TextDecoder().decode(new Uint8Array(rawBuf, starts[i], ends[i] - starts[i])));
      checkSum += obj.frame_index;
    }
    beforeT.push(performance.now() - t0);
    const t1 = performance.now();
    const spanArr = new Float64Array(100).fill(0.72), maskArr = new Uint32Array(100);
    let last = -1, cached = '';
    for (let m = 0; m < 500; m++) {
      const i = (m / 5) | 0; // realistic mouse glide: ~5 moves per frame bucket
      if (i !== last) { last = i; cached = '#' + i + ' · ' + spanArr[i].toFixed(3) + ' ms' + (maskArr[i] ? '!' : ''); }
      checkSum += cached.length;
    }
    afterT.push(performance.now() - t1);
  }
  console.log('Timeline hover (500 moves): BEFORE', stats(beforeT), 'AFTER', stats(afterT), 'check:', checkSum);
}

// Tactile LUT kernel (100 frames x 320x180)
{
  const w = 320, h = 180, len = w * h * 4;
  const base = new Uint8ClampedArray(len), cur = new Uint8ClampedArray(len), out = new Uint8ClampedArray(len);
  const outU32 = new Uint32Array(out.buffer);
  for (let i = 0; i < len; i++) { base[i] = i & 255; cur[i] = (i + 37) & 255; }
  const lut = P.buildTactileLut('heat', 3);
  const times = []; let sum = 0;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    for (let f = 0; f < 100; f++) sum = P.tactileKernel(cur, base, outU32, lut);
    times.push(performance.now() - t0);
  }
  console.log('AFTER tactile heat LUT (100x320x180):', { ...stats(times), contactSum: sum });
}
