import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import '../manifest-worker.js';
import '../core.js';
import '../vendor/tracker-puck-mesh.js';
import '../spatial-math.js';
import '../spatial-webgl.js';

const C = globalThis.NeoteCore;
const M = globalThis.RobotManifest;
const SM = globalThis.NeoteSpatialMath;
const SW = globalThis.NeoteSpatialWebGL;

async function analyze(rows) {
  const worker = new Worker(
    'const { parentPort } = require("node:worker_threads");\n' +
    'globalThis.self = {postMessage: (value, transfers) => parentPort.postMessage(value, transfers)};\n' +
    globalThis.ManifestWorkerSource + '\nparentPort.on("message", data => self.onmessage({data}));', { eval: true }
  );
  try {
    const result = once(worker, 'message');
    worker.postMessage({
      blob: new Blob(rows.map(row => JSON.stringify(row) + '\r\n')),
      thresholds: M.defaults, fps: 30
    });
    return (await result)[0];
  } finally {
    await worker.terminate();
  }
}

test('PICO OpenXR Y-up coordinate mapping matches 3588 DualTracker3DStage exactly', () => {
  // OpenXR (+X right, +Y up, -Z forward) -> stage Z-up (+X fwd, +Y left, +Z up)
  assert.deepEqual(SM.toStagePos([1, 2, -3], true), [3, -1, 2]);
  assert.deepEqual(SM.toStagePos([1, 2, 3], false), [1, 2, 3]);

  // Verify Q_OPENXR_TO_ZUP rotates OpenXR +X (1,0,0) -> (0,-1,0), +Y (0,1,0) -> (0,0,1), -Z (0,0,-1) -> (1,0,0)
  const rX = SM.rotateVec3ByQuat([1, 0, 0], SM.Q_OPENXR_TO_ZUP);
  const rY = SM.rotateVec3ByQuat([0, 1, 0], SM.Q_OPENXR_TO_ZUP);
  const rNegZ = SM.rotateVec3ByQuat([0, 0, -1], SM.Q_OPENXR_TO_ZUP);
  const close = (a, b) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-6, `${v} vs ${b[i]}`));
  close(rX, [0, -1, 0]);
  close(rY, [0, 0, 1]);
  close(rNegZ, [1, 0, 0]);

  const qL = SM.resolveStageQuat([1, 0, 0, 0], true, 'tracker:PICO_CONTROLLER_LEFT', 'left');
  assert.ok(qL && Math.abs(Math.hypot(...qL) - 1) < 1e-6);
  const qV = SM.resolveStageQuat([1, 0, 0, 0], false, 'LHR-1234', 'left');
  assert.deepEqual(qV, [1, 0, 0, 0]);
});

test('ComputeRelativeRightToLeft matches 3588 Go math', () => {
  // Left arm rotated 90 deg around +Z (facing +Y), right arm at (0, 0.5, 0.1) relative to left at (0, 0, 0)
  const qLeft = [Math.SQRT1_2, 0, 0, Math.SQRT1_2];
  const rel = SM.computeRelativeRightToLeft([0, 0, 0], qLeft, [0, 0.5, 0.1], [1, 0, 0, 0]);
  assert.ok(rel && rel.valid);
  assert.deepEqual(rel.deltaWorldXyz, [0, 0.5, 0.1]);
  assert.ok(Math.abs(rel.posInLeftXyz[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(rel.posInLeftXyz[1] - 0) < 1e-6);
  assert.ok(Math.abs(rel.posInLeftXyz[2] - 0.1) < 1e-6);
  assert.ok(Math.abs(rel.baselineM - Math.hypot(0.5, 0.1)) < 1e-6);
});

test('parseSessionMeta resolves PICO and Vive tracker_calibration from standalone or embedded info', () => {
  const picoCal = {
    calibration: { calibrated: false, source: 'pico_episode_v1' },
    pico_calibration: { calibrated: true, origin_arm: 'left', reference_serial: 'PICO_CONTROLLER_LEFT' },
    coordinate_frame: 'pico_raw_meters_xyzw',
    provider: 'pico',
    bindings: { left: 'tracker:PICO_CONTROLLER_LEFT', right: 'tracker:PICO_CONTROLLER_RIGHT' }
  };
  const mPico = C.parseSessionMeta({}, { tracker_calibration: picoCal }, null, null);
  assert.equal(mPico.trackerInfo.provider, 'pico');
  assert.equal(mPico.trackerInfo.isOpenXR, true);
  assert.equal(mPico.trackerInfo.calibrated, true);
  assert.equal(mPico.trackerInfo.originArm, 'left');

  const viveCal = {
    calibration: { calibrated: true, origin_arm: 'right', reference_serial: 'LHR-AABBCCDD' },
    coordinate_frame: 'right_handed_z_up',
    bound_channels: [1, 2]
  };
  const mVive = C.parseSessionMeta(null, null, null, viveCal);
  assert.equal(mVive.trackerInfo.provider, 'vive');
  assert.equal(mVive.trackerInfo.isOpenXR, false);
  assert.equal(mVive.trackerInfo.calibrated, true);
  assert.deepEqual(mVive.trackerInfo.boundChannels, [1, 2]);
});

test('manifest worker computes PICO detection, cumulative distance, speed, segment breaks, and DR mask', async () => {
  const mk = (i, lx, dr = false, hasLeft = true) => ({
    frame_index: i, nominal_pts_us: i * 100000, sensor_target_monotonic_ns: String(1000000000 + i * 100000000),
    camera_group_valid: true, sync_quality: { raw_span_ns: 200000, within_10ms: true, hardware_trigger_verified: true },
    cameras: { 'ego.camera': { sequence: i, raw_ns: String(1000000000 + i * 100000000), pts_us: i * 100000, video_frame_index: i } },
    grippers: { umi_left: { angle_deg: 25, valid: true }, umi_right: { angle_deg: 35, valid: true } },
    imu: { accel_g: [0, 0, 1], gyro_dps: [0, 0, 0], valid: true },
    poses: {
      tracker_left: hasLeft ? { name: 'tracker:PICO_CONTROLLER_LEFT', pos: [lx, 0, 0], rot_wxyz: [1, 0, 0, 0], valid: true, dead_reckoning: dr, tracking_mode: dr ? 'imu_dr' : 'pico_pose' } : null,
      tracker_right: { name: 'tracker:PICO_CONTROLLER_RIGHT', pos: [0, 0.3, 0], rot_wxyz: [1, 0, 0, 0], valid: true, tracking_mode: 'pico_pose' }
    }
  });
  const rows = [mk(0, 0), mk(1, 0.1), mk(2, 0.2, false, false), mk(3, 0.5, true), mk(4, 0.6)];
  const { summary, dataset } = await analyze(rows);
  assert.equal(summary.isPicoPose, true);
  assert.equal(dataset.isPicoPose, true);
  assert.equal(dataset.poseNames.left, 'tracker:PICO_CONTROLLER_LEFT');
  assert.equal(dataset.pose.left.segment[0], 0);
  assert.equal(dataset.pose.left.segment[1], 0);
  assert.equal(dataset.pose.left.segment[2], -1);
  assert.equal(dataset.pose.left.segment[3], 1);
  assert.equal(dataset.pose.left.drMask[3], 1);
  // Distance should accumulate 0.1 (0->1) + 0.1 (3->4) = 0.2, skipping the gap 1->3
  assert.ok(Math.abs(dataset.pose.left.cumulativeM[4] - 0.2) < 1e-5);
  assert.ok(Math.abs(dataset.pose.left.speedMps[1] - 1.0) < 1e-4);
});

test('parsePoseCsvDataset parses 3588 tracker CSV and raw PICO CSV', () => {
  const leftCsv = [
    'timestamp_ms,pos_x,pos_y,pos_z,rot_qx,rot_qy,rot_qz,rot_qw,valid,source_id,step_m,cumulative_m,tracking_mode,tracker_valid',
    '0,0,0,0,0,0,0,1,1,tracker_left,0,0,optical,1',
    '100,0.1,0,0,0,0,0,1,1,tracker_left,0.1,0.1,optical,1'
  ].join('\r\n');
  const ds = C.parsePoseCsvDataset(leftCsv, null, 10);
  assert.ok(ds && ds.isCsvFallback);
  assert.equal(ds.poseValidMask.left[1], 1);
  assert.ok(Math.abs(ds.pose.left.cumulativeM[1] - 0.1) < 1e-5);

  const picoCsv = [
    'receipt_ns,status,x,y,z,qx,qy,qz,qw',
    '1000000000,stale,9,9,9,0,0,0,1',
    '1050000000,pose,0.2,1.1,-0.3,0,0,0,1',
    '1150000000,pose,0.2,1.1,-0.4,0,0,0,1',
    '1200000000,pose,0.5,1.1,-0.4,0,0,0,1'
  ].join('\n');
  const pds = C.parsePoseCsvDataset(picoCsv, null, 10);
  assert.equal(pds.isPicoPose, true);
  assert.equal(pds.timeSec.length, 3);
  assert.ok(Math.abs(pds.pose.left.cumulativeM[1] - 0.1) < 1e-5);
  assert.ok(Math.abs(pds.summary.maxPoseStepM - 0.3) < 1e-5);
  assert.equal(pds.summary.poseJumpCount, 1);
  assert.deepEqual(pds.summary.poseJumpFrames, [2]);
});

test('computePoseAdjacentDelta detects PICO position/rotation jumps across gaps and ignores quaternion sign flips', async () => {
  assert.ok(Math.abs(SM.quatAngleDegWxyz([1, 0, 0, 0], [-1, 0, 0, 0])) < 1e-6);
  assert.ok(Math.abs(SM.quatAngleDegWxyz([1, 0, 0, 0], [Math.SQRT1_2, 0, 0, Math.SQRT1_2]) - 90) < 1e-5);

  const deg30 = 30 * Math.PI / 180;
  const q30 = [Math.cos(deg30 / 2), 0, 0, Math.sin(deg30 / 2)];
  const mk = (i, posL, qL, hasL = true) => ({
    frame_index: i, nominal_pts_us: i * 33333, sensor_target_monotonic_ns: String(1000000000 + i * 33333333),
    camera_group_valid: true, sync_quality: { raw_span_ns: 200000, within_10ms: true, hardware_trigger_verified: true },
    cameras: { 'ego.camera': { sequence: i, raw_ns: String(1000000000 + i * 33333333), pts_us: i * 33333, video_frame_index: i } },
    grippers: { umi_left: { angle_deg: 20, valid: true }, umi_right: { angle_deg: 20, valid: true } },
    imu: { accel_g: [0, 0, 1], gyro_dps: [0, 0, 0], valid: true },
    poses: {
      tracker_left: hasL ? { name: 'tracker:PICO_CONTROLLER_LEFT', pos: posL, rot_wxyz: qL, valid: true, tracking_mode: 'pico_pose' } : null,
      tracker_right: { name: 'tracker:PICO_CONTROLLER_RIGHT', pos: [0, 0.3, 0], rot_wxyz: [1, 0, 0, 0], valid: true, tracking_mode: 'pico_pose' }
    }
  });
  const rows = [
    mk(0, [0, 0, 0], [1, 0, 0, 0]),
    mk(1, [0.01, 0, 0], [-1, 0, 0, 0]),       // 10mm step + double-cover sign flip (0 deg rotation)
    mk(2, [0, 0, 0], [1, 0, 0, 0], false),   // dropped sample
    mk(3, [0.11, 0, 0], q30),                // 100mm jump across 1-frame gap + 30 deg rotation jump
    mk(4, [0.12, 0.01, 0], q30)              // normal ~14.1mm step, 0 deg rotation
  ];
  const { dataset } = await analyze(rows);
  const delta = SM.computePoseAdjacentDelta(dataset);
  assert.ok(Number.isNaN(delta.left.stepMm[0]));
  assert.ok(Math.abs(delta.left.stepMm[1] - 10) < 1e-3);
  assert.ok(Math.abs(delta.left.rotDeg[1]) < 1e-4, 'quaternion sign flip must not trigger rotation jump');
  assert.equal(delta.left.frameGap[1], 1);
  assert.ok(Number.isNaN(delta.left.stepMm[2]));
  assert.ok(Math.abs(delta.left.stepMm[3] - 100) < 1e-3);
  assert.ok(Math.abs(delta.left.dxMm[3] - 100) < 1e-3);
  assert.ok(Math.abs(delta.left.rotDeg[3] - 30) < 1e-3);
  assert.equal(delta.left.frameGap[3], 2);
  assert.ok(Math.abs(delta.left.dtMs[3] - 66.667) < 0.2);

  const posJumps = SM.collectPoseJumpFrames(delta, { mode: 'norm', thresholdMm: 50 });
  assert.deepEqual(posJumps.frames, [3]);
  assert.ok(Math.abs(posJumps.maxLeft - 100) < 1e-3);

  const rotJumps = SM.collectPoseJumpFrames(delta, { mode: 'rot', thresholdDeg: 15 });
  assert.deepEqual(rotJumps.frames, [3]);
  assert.ok(Math.abs(rotJumps.maxLeft - 30) < 1e-3);
});

test('offline HTC Vive Tracker 3.0 mesh decodes cleanly and UMI mesh tags articulated jaws', () => {
  const puck = SW.getPuckMesh();
  assert.ok(puck, 'puck mesh should decode from RDVTrackerPuckBase64');
  assert.equal(puck.vertexCount, 2489);
  assert.equal(puck.indexCount, 10659);
  const body = SW.getBodyMesh();
  assert.ok(body.vertexCount > 500 && body.indexCount > 1000);
  let posJaw = 0, negJaw = 0;
  for (let i = 0; i < body.jaws.length; i++) {
    if (body.jaws[i] > 0) posJaw++;
    else if (body.jaws[i] < 0) negJaw++;
  }
  assert.ok(posJaw > 0 && negJaw > 0 && posJaw === negJaw, 'both left and right jaw fingers should be symmetrically tagged');
});
