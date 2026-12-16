import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import '../manifest-worker.js';
import '../core.js';
import '../panels.js';

const M = globalThis.RobotManifest;
const C = globalThis.NeoteCore;
const A = globalThis.RecordingAnalysis;
const T = globalThis.TarReader;
const P = globalThis.NeotePanels;

function frame(index, sequence) {
  return {
    frame_index: index, nominal_pts_us: index * 33333, sensor_target_monotonic_ns: '1000000000000000000',
    camera_group_valid: true, sync_quality: { raw_span_ns: 500000, within_10ms: true, hardware_trigger_verified: true },
    cameras: { custom: { sequence, raw_ns: '1000000000000499500', pts_us: 1000000 + index * 33333, video_frame_index: index } },
    grippers: { umi_left: { valid: true, raw: 1, button_pressed: index === 0 }, umi_right: { valid: true } },
    imu: { accel_g: [0, 0, 1], gyro_dps: [0, 0, 0], valid: true },
    poses: {
      tracker_left: { pos: [1, 2, 3], rot_wxyz: [1, 0, 0, 0] },
      tracker_right: { matrix: [1, 0, 0, 4, 0, 1, 0, 5, 0, 0, 1, 6, 0, 0, 0, 1] }
    }
  };
}

async function analyze(rows, options = {}) {
  const worker = new Worker(
    'const { parentPort } = require("node:worker_threads");\n' +
    'globalThis.self = {postMessage: (value, transfers) => parentPort.postMessage(value, transfers)};\n' +
    globalThis.ManifestWorkerSource + '\nparentPort.on("message", data => self.onmessage({data}));', { eval: true }
  );
  try {
    const result = once(worker, 'message');
    worker.postMessage({
      blob: new Blob(rows.map(row => (typeof row === 'string' ? row : JSON.stringify(row)) + '\r\n')),
      thresholds: M.defaults, ...options
    });
    return (await result)[0];
  } finally {
    await worker.terminate();
  }
}

function makeTarHeader(name, size, type = '0') {
  const h = new Uint8Array(512);
  const enc = new TextEncoder();
  h.set(enc.encode(name).subarray(0, 100), 0);
  h.set(enc.encode(size.toString(8).padStart(11, '0') + '\0'), 124);
  h[156] = type.charCodeAt(0);
  h.set(enc.encode('ustar\x0000'), 257);
  return h;
}
function pad512(bytes) {
  const rem = bytes.length % 512;
  if (!rem) return bytes;
  const out = new Uint8Array(bytes.length + (512 - rem));
  out.set(bytes);
  return out;
}
function paxRecord(key, val) {
  const body = ` ${key}=${val}\n`;
  let len = body.length + String(body.length).length;
  while (`${len}${body}`.length !== len) len = `${len}${body}`.length;
  return new TextEncoder().encode(`${len}${body}`);
}

test('worker transfers typed columns, normalized pose and byte-indexed raw JSON', async () => {
  const values = [frame(0, 4294967294), frame(1, 0), frame(2, 2), frame(3, 6), frame(4, 8)];
  values[3].cameras.custom.reason = '校验';
  const { summary, dataset } = await analyze([values[1], values[0], ...values.slice(2), '{bad']);
  assert.equal(summary.grade, 'WARN');
  assert.equal(summary.invalidLines, 1);
  assert.equal(summary.count.jumps, 1);
  assert.equal(dataset.expectedSeqStep.custom, 2);
  assert.deepEqual([...dataset.camDeltaSeq.custom.slice(1)], [2, 2, 4, 2]);
  assert.equal(dataset.camOffsetMs.custom[0], 0.4995);
  assert.equal(dataset.camPtsOrigin.custom, 1);
  assert.equal(dataset.camPtsSec.custom[3], 1.099999);
  assert.ok(dataset.frameAnomalyBitmask[0] & M.bits.BUTTON);
  assert.ok(dataset.frameAnomalyBitmask[3] & M.bits.SEQUENCE);
  assert.ok(dataset.timeSec instanceof Float64Array);
  assert.ok(dataset.camSeq.custom instanceof Int32Array);
  assert.ok(dataset.camSyntheticMask.custom instanceof Uint8Array);
  assert.ok(dataset.grippers.umi_left.angleDeg instanceof Float32Array);
  assert.ok(dataset.grippers.umi_left.raw instanceof Int32Array);
  assert.ok(dataset.imu.accelNorm instanceof Float32Array);
  assert.ok(dataset.frameAnomalyBitmask instanceof Uint32Array);
  assert.ok(dataset.timeline instanceof Uint8Array);
  assert.equal(dataset.timeline.length, 4 * summary.frames);
  assert.deepEqual([...dataset.buttonRanges.left], [0, 1]);
  assert.deepEqual([...dataset.pose.right.position.subarray(0, 3)], [4, 5, 6]);
  assert.deepEqual([...dataset.pose.left.quaternion.subarray(0, 4)], [0, 0, 0, 1]);
  assert.ok(dataset.imu.hasOrientation);
  assert.ok(dataset.imu.orientation.every(value => value === 0));
  const clock = M.clock();
  let index;
  clock.subscribe(f => { index = f.index; });
  clock.publish(dataset, .1, false, true);
  assert.equal(index, 3);
  assert.equal(clock.raw().cameras.custom.reason, '校验');
  clock.publish(dataset, .1, false, true, 2);
  assert.equal(clock.current.index, 2);
  clock.publish(dataset, .06, true, false);
  assert.equal(clock.current.index, 1);
  clock.publish(null, 0, false, true);
  assert.equal(clock.raw(), null);
});

test('summary-only worker applies critical thresholds and keeps sensor counters distinct', async () => {
  const values = [frame(0, 0), frame(1, 2), frame(2, 4)];
  values[1].sync_quality.raw_span_ns = 12e6;
  values[1].sync_quality.within_10ms = false;
  values[1].sync_quality.hardware_trigger_verified = false;
  values[1].poses = { tracker_left: null, tracker_right: null };
  values[2].grippers.umi_left.gap_exceeded = true;
  values[2].cameras.custom.synthetic = true;
  const { summary, dataset } = await analyze(values, { summaryOnly: true });
  assert.equal(dataset, undefined);
  assert.equal(summary.grade, 'FAIL');
  assert.equal(summary.hardware, false);
  assert.equal(summary.within10Rate, 2 / 3);
  assert.equal(summary.count.sensorGaps, 1);
  assert.equal(summary.count.poseLeft, 2);
  assert.equal(summary.count.synthetic, 1);
});

test('normal input passes and dt warning responds to threshold changes', async () => {
  const values = [frame(0, 1), frame(1, 3)];
  assert.equal((await analyze(values)).summary.grade, 'PASS');
  values[1].imu.dt_ns = 26e6;
  const late = await analyze(values);
  assert.equal(late.summary.grade, 'WARN');
  assert.equal(late.summary.count.sensorLates, 1);
  assert.equal(late.dataset.timeline[7], 1);
  assert.equal((await analyze(values, { thresholds: { ...M.defaults, imuMs: 30 } })).summary.grade, 'PASS');
});

test('pose outage and trajectory never connect a lost segment', async () => {
  const values = Array.from({ length: 6 }, (_, i) => frame(i, i * 2));
  values[2].poses.tracker_left = null;
  values[3].poses.tracker_left.gap_exceeded = true;
  const { summary, dataset } = await analyze(values);
  assert.equal(summary.grade, 'FAIL');
  assert.equal(summary.count.sensorGaps, 1);
  assert.deepEqual(dataset.poseGaps.left, [{ from: 2, to: 3, start: .066666, end: .133332 }]);
  assert.equal(dataset.poseTrace.left.position.length, 12);
  assert.notEqual(M.annotationKey({ source: 'one', qa: summary }), M.annotationKey({ source: 'two', qa: summary }));
});

test('disabled pose is not an anomaly, while a partial outage is', async () => {
  const values = Array.from({ length: 3 }, (_, i) => frame(i, i * 2));
  for (const value of values) value.poses = {};
  let result = await analyze(values);
  assert.equal(result.summary.poseEnabled, false);
  assert.equal(result.summary.count.poseMissing, 0);
  assert.ok(!result.summary.issues.some(([name]) => name === 'pose'));
  assert.ok([...result.dataset.frameAnomalyBitmask].every(mask => !(mask & M.bits.POSE)));
  assert.deepEqual(result.dataset.poseGaps.left, []);
  values[0].poses = frame(0, 0).poses;
  values[2].poses = frame(2, 4).poses;
  result = await analyze(values);
  assert.equal(result.summary.poseEnabled, true);
  assert.ok(result.dataset.frameAnomalyBitmask[1] & M.bits.POSE);
  assert.deepEqual(result.dataset.poseGaps.left, [{ from: 1, to: 1, start: .033333, end: .066666 }]);
});

test('pose jumps require consecutive valid frames and sufficient step and speed', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => frame(i, i));
  rows[1].poses.tracker_left.pos = [1.2, 2, 3];
  rows[2].poses.tracker_left = null;
  rows[3].poses.tracker_left.pos = [4, 2, 3];
  rows[4].poses.tracker_left.pos = [4, 2, 3];
  const { summary } = await analyze(rows);
  assert.equal(summary.poseJumpCount, 1);
  assert.deepEqual(summary.poseJumpFrames, [1]);
  assert.ok(Math.abs(summary.maxPoseStepM - 0.2) < 1e-6);
  assert.equal(summary.grade, 'WARN');
});

test('3588 V3 uvc_pts_scr manifest passes with 5ms limit, exact 64-bit ns diff, and single-arm pose', async () => {
  const lines = [0, 1, 2].map(i => {
    const t = 1733500000000000000n + BigInt(i) * 16666667n;
    const row = {
      selector_fps: 60, frame_index: i, group_index: i, nominal_pts_us: Math.floor(i * 16666.667),
      exposure_midpoint_monotonic_ns: t.toString(), sensor_target_monotonic_ns: t.toString(),
      camera_group_valid: true, source_group_synced: true,
      selected_sources: {
        'ego.camera': { sequence: i, raw_ns: (t + 250000n).toString(), device_ns: (t + 250000n).toString(), synthetic: false, time_basis: 'uvc_pts_scr' },
        'left_umi.left_tactile': { sequence: i, raw_ns: (t + 7650000n).toString(), device_ns: (t - 150000n).toString(), synthetic: false, time_basis: 'uvc_pts_scr' }
      },
      sync_quality: {
        max_allowed_span_ns: 5000000, within_sync_limit: true, required_span_ns: 400000,
        sync_clock: 'uvc_pts_scr', device_span_ns: 400000, within_10ms: true, within_1ms: true,
        raw_span_ns: 7400000, source_span_ns: 7400000, hardware_trigger_verified: false
      },
      cameras: {
        'ego.camera': { video_frame_index: i, pts_us: Math.floor(i * 16666.667), synthetic: false, raw_ns: (t + 250000n).toString(), sequence: i },
        'left_umi.left_tactile': { video_frame_index: i, pts_us: Math.floor(i * 16666.667), synthetic: false, raw_ns: (t + 7650000n).toString(), sequence: i }
      },
      poses: {
        tracker_left: { pos: [0.1, 0.2, 0.3], rot_wxyz: [1, 0, 0, 0], valid: true, dead_reckoning: i === 1, tracking_mode: i === 1 ? 'imu_dr' : 'optical' },
        tracker_right: null
      },
      grippers: { umi_left: { angle_deg: 20, valid: true, dt_ns: 8333333 }, umi_right: { angle_deg: 20, valid: true, dt_ns: 8333333 } },
      imu: { accel_g: [0, 0, 1], gyro_dps: [0, 0, 0], valid: true, dt_ns: 8333333 }
    };
    return JSON.stringify(row).replace(/"(17335\d{14})"/g, '$1');
  });
  const { summary, dataset } = await analyze(lines);
  assert.equal(summary.grade, 'PASS');
  assert.equal(summary.syncClock, 'uvc_pts_scr');
  assert.equal(summary.syncLimitMs, 5);
  assert.equal(summary.count.poseMissing, 0);
  assert.equal(summary.count.poseDr, 1);
  assert.ok(Math.abs(dataset.camOffsetMs['ego.camera'][0] - 0.25) < 1e-6);
  assert.ok(Math.abs(dataset.camOffsetMs['left_umi.left_tactile'][0] - (-0.15)) < 1e-6);
  assert.equal(M.cameraKey(dataset, 'third_view'), 'ego.camera');
  assert.equal(M.cameraKey(dataset, 'left_wrist_left_tactile'), 'left_umi.left_tactile');
});

test('PAX TAR reader handles PAX path/size overrides, global headers, and blocks traversal', async () => {
  const payload = new TextEncoder().encode('hello-3588-pax');
  const paxData = new Uint8Array([...paxRecord('path', 'ep_001/meta/very_long_' + 'x'.repeat(110) + '.json'), ...paxRecord('size', String(payload.length))]);
  const badPayload = new TextEncoder().encode('evil');
  const parts = [
    makeTarHeader('PaxHeader/meta', paxData.length, 'x'), pad512(paxData),
    makeTarHeader('truncated', 0, '0'), pad512(payload),
    makeTarHeader('../escape.txt', badPayload.length, '0'), pad512(badPayload),
    new Uint8Array(1024)
  ];
  const entries = await T.readTar(new Blob(parts));
  assert.equal(entries.length, 1);
  assert.ok(entries[0].name.startsWith('ep_001/meta/very_long_'));
  assert.equal(entries[0].size, payload.length);
  assert.equal(await entries[0].blob.text(), 'hello-3588-pax');
});

test('3588 metadata normalization, stereo detection, and fast CSV/timing engine', () => {
  assert.equal(C.isStereoSize(3840, 1080), true);
  assert.equal(C.isStereoSize(1280, 480), true);
  assert.equal(C.isStereoSize(1920, 1080), false);
  const m = C.parseSessionMeta(
    { trigger_hz: 60, output_fps: 30, valid_for_training: true, quality: { labels: [] } },
    { schema: 'refactor.k7c.dataset.v1', camera_alignment: { max_allowed_span_ns: 5000000 }, cameras: [{ role: 'left_umi.left_tactile', media_fps: 30, raw_fps: 60, media_samples: 900, pts_offset_ms: 7.4 }] },
    { status: 'sealed', valid_for_training: true }, null
  );
  assert.equal(m.is3588V3, true);
  assert.equal(m.cadence, '60→30');
  assert.equal(m.syncLimitMs, 5);
  assert.equal(m.cameras.left_wrist_left_tactile.ptsOffsetMs, 7.4);

  const csv = 'timestamp_ms,is_new\r\n0.000,1\r\n16.667,1\r\n33.333,2\r\n66.667,0\r\n';
  const { timing } = A.readTiming(csv, 60, { version: 5, unit: 'ms' });
  assert.equal(timing.valid, 4);
  assert.equal(timing.flags.captured, 2);
  assert.equal(timing.flags.synthetic, 1);
  assert.equal(timing.flags.dropped, 1);
  assert.equal(timing.gaps, 1);

  const sigCsv = 'timestamp_ms,angle_deg,btn\r\n0,10,0\r\n100,20,1\r\n200,30,0\r\n';
  const sigs = A.readSignals(sigCsv, 'observation.state.umi_left/data.csv', 30, 'session', 0, true);
  assert.equal(sigs.length, 2);
  assert.equal(sigs[0].mean, 20);
  assert.equal(sigs[0].length, 3);
  assert.equal(A.csvText([['=SUM(A1)', 'a,"b"']]), `'=SUM(A1),"a,""b"""\r\n`);
});

test('fast plot downsampler and LUT tactile kernel match reference behavior', () => {
  const n = 12000, ts = new Float64Array(n), ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { ts[i] = i / 60; ys[i] = i === 7777 ? 99 : Math.sin(i * 0.01); }
  const idx = P.sampleIndices(ts, new Uint32Array([42, 7777]), 0, 200, [{ values: i => ys[i] }]);
  assert.ok(idx.includes(42) && idx.includes(7777));
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i] > idx[i - 1]);

  const base = new Uint8ClampedArray([10, 20, 30, 255, 100, 100, 100, 255]);
  const cur = new Uint8ClampedArray([10, 20, 30, 255, 130, 160, 190, 255]);
  const out = new Uint8ClampedArray(8), outU32 = new Uint32Array(out.buffer);
  const lut = P.buildTactileLut('diff', 3);
  const sum = P.tactileKernel(cur, base, outU32, lut);
  assert.equal(out[0], 0);
  assert.equal(out[4], 180);
  assert.equal(out[7], 255);
  assert.equal(sum, 180);
});

test('3588 optional-delivery (missing ego/IMU, null device_span_ns, within_10ms=false) computes span and avoids false alarms', async () => {
  const mkRow = (i, { reqSpan = 2650000, valid = true } = {}) => {
    const t = 1733500000000000000n + BigInt(i) * 16666667n;
    const offs = {
      'left_umi.left_tactile': 783000n, 'left_umi.right_tactile': 794000n, 'left_umi.fisheye': -1727000n,
      'right_umi.left_tactile': 829000n, 'right_umi.right_tactile': 923000n, 'right_umi.fisheye': -1601000n
    };
    const selected_sources = { 'ego.camera': null }, cameras = { 'ego.camera': null };
    for (const [k, d] of Object.entries(offs)) {
      selected_sources[k] = { sequence: 100 + i, raw_ns: (t + d + (k.includes('tactile') ? 7400000n : 0n)).toString(), device_ns: (t + d).toString(), synthetic: false, time_basis: 'uvc_pts_scr' };
      cameras[k] = { video_frame_index: i, pts_us: Math.floor(i * 16666.667), synthetic: false, raw_ns: selected_sources[k].raw_ns, sequence: 100 + i };
    }
    const row = {
      selector_fps: 60, frame_index: i, group_index: i, nominal_pts_us: Math.floor(i * 16666.667),
      exposure_midpoint_monotonic_ns: t.toString(), sensor_target_monotonic_ns: t.toString(),
      camera_group_valid: valid, source_group_synced: false, selected_sources, cameras,
      sync_quality: {
        max_allowed_span_ns: 5000000, within_sync_limit: valid, required_span_ns: reqSpan,
        sync_clock: 'uvc_pts_scr', device_span_ns: null, within_10ms: false, within_1ms: false,
        raw_span_ns: null, source_span_ns: 9900000, hardware_trigger_verified: false
      },
      grippers: { umi_left: { angle_deg: 10, valid: true, dt_ns: 8330000 }, umi_right: { angle_deg: 20, valid: true, dt_ns: 8230000 } },
      imu: null,
      poses: { tracker_left: { pos: [0.3, 0, 0.2], rot_wxyz: [1, 0, 0, 0], valid: true }, tracker_right: null }
    };
    return JSON.stringify(row).replace(/"(17335\d{14})"/g, '$1');
  };
  const rows = [mkRow(0, { reqSpan: 2650000, valid: true }), mkRow(1, { reqSpan: null, valid: true }), mkRow(2, { reqSpan: null, valid: false })];
  const { summary, dataset } = await analyze(rows, { thresholds: { ...M.defaults, warnMs: 1, failMs: 20 } });
  assert.ok(Math.abs(dataset.rawSpanMs[0] - 2.65) < 1e-4);
  assert.ok(Math.abs(dataset.rawSpanMs[1] - 2.65) < 1e-4);
  assert.equal(dataset.frameAnomalyBitmask[0], 0);
  assert.equal(dataset.frameAnomalyBitmask[1], 0);
  assert.ok(dataset.frameAnomalyBitmask[2] & M.bits.SYNC_FAIL);
  assert.equal(summary.count.syncFail, 1);
  assert.equal(summary.count.syncWarn, 0);
  assert.equal(summary.count.sensorWarnings, 0);
  assert.equal(summary.imuEnabled, false);
  assert.equal(summary.effectiveWarnMs, 4);
  assert.ok(Math.abs(summary.maxSpanMs - 2.65) < 1e-4);
  assert.equal(dataset.activeCameraKeys.includes('ego.camera'), false);
  assert.equal(dataset.timeline[3], 0);
  const sumOnly = (await analyze(rows, { summaryOnly: true, thresholds: { ...M.defaults, warnMs: 1, failMs: 20 } })).summary;
  assert.equal(sumOnly.count.syncFail, 1);
  assert.equal(sumOnly.count.syncWarn, 0);
  assert.equal(sumOnly.count.sensorWarnings, 0);
  assert.ok(Math.abs(sumOnly.maxSpanMs - 2.65) < 1e-4);
});
