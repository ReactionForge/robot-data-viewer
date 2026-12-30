import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  isPrivateIPv4,
  isAllowedHost,
  normalizeBoardInput,
  deriveBoardLabel,
  extractTarPrefixFromStream,
  createBoardGateway
} from '../tools/board_gateway.mjs';

function makeTarHeader(name, size, type = '0') {
  const b = Buffer.alloc(512);
  b.write(name, 0, 100, 'utf8');
  b.write('0000644\0', 100, 8, 'ascii');
  b.write('0000000\0', 108, 8, 'ascii');
  b.write('0000000\0', 116, 8, 'ascii');
  b.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  b.write('00000000000\0', 136, 12, 'ascii');
  b.fill(0x20, 148, 156);
  b.write(type, 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'ascii');
  b.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += b[i];
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

function makeTarMember(name, content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const padLen = (512 - (body.length % 512)) % 512;
  return Buffer.concat([makeTarHeader(name, body.length, '0'), body, Buffer.alloc(padLen)]);
}

test('board host validation and label derivation', () => {
  assert.equal(isPrivateIPv4('192.168.1.201'), true);
  assert.equal(isPrivateIPv4('10.0.0.56'), true);
  assert.equal(isPrivateIPv4('100.64.1.2'), true);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  assert.equal(isAllowedHost('neoteai-201.local', false), true);
  assert.equal(isAllowedHost('example.com', false), false);
  assert.equal(isAllowedHost('127.0.0.1', false), false);
  assert.equal(isAllowedHost('127.0.0.1', true), true);

  const norm = normalizeBoardInput('192.168.31.201');
  assert.equal(norm.baseUrl, 'http://192.168.31.201:8080');
  assert.equal(norm.altBaseUrl, 'http://192.168.31.201');

  assert.throws(() => normalizeBoardInput('8.8.8.8'));
  assert.deepEqual(deriveBoardLabel('192.168.31.201', 'rk3588', ''), { label: '201号板', boardNum: 201 });
  assert.deepEqual(deriveBoardLabel('192.168.31.56', 'rk3588', '实验室主控'), { label: '实验室主控', boardNum: 56 });
});

test('extractTarPrefixFromStream extracts metadata and aborts before video payload', async () => {
  const manifestLine = JSON.stringify({ frame_index: 0, target_time_ns: 1000000, cameras: {} }) + '\n';
  const tarBuf = Buffer.concat([
    makeTarMember('episode_20261229_222239/.sealed', JSON.stringify({ version: 1, sealed: true })),
    makeTarMember('episode_20261229_222239/meta/global_frame_manifest.jsonl', manifestLine),
    makeTarMember('episode_20261229_222239/meta/info.json', JSON.stringify({ session_id: 'episode_20261229_222239', output_fps: 30 })),
    makeTarMember('episode_20261229_222239/metadata.json', JSON.stringify({ task_title: 'Pick cup' })),
    makeTarMember('episode_20261229_222239/observation.image.ego.camera/video.mp4', Buffer.alloc(4096, 0xaa)),
    Buffer.alloc(1024)
  ]);

  let aborted = false;
  let pushed = 0;
  const stream = new Readable({
    read() {
      if (aborted || pushed >= tarBuf.length) { this.push(null); return; }
      const end = Math.min(pushed + 512, tarBuf.length);
      this.push(tarBuf.subarray(pushed, end));
      pushed = end;
    }
  });

  const files = await extractTarPrefixFromStream(stream, () => { aborted = true; });
  assert.equal(aborted, true);
  assert.ok(files['.sealed']);
  assert.ok(files['meta/info.json']);
  assert.ok(files['metadata.json']);
  assert.equal(files['meta/global_frame_manifest.jsonl'].toString('utf8'), manifestLine);
  assert.equal(files['observation.image.ego.camera/video.mp4'], undefined);
  assert.ok(pushed < tarBuf.length, 'should abort before reading video payload');
});

test('board gateway end-to-end manual connect, sessions, bundle, manifest, and Range video streaming', async () => {
  const videoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const manifestLine = JSON.stringify({ frame_index: 0, target_time_ns: 0, cameras: { 'ego.camera': { valid: true } } }) + '\n';
  const tarBuf = Buffer.concat([
    makeTarMember('episode_20261229_222239/.sealed', JSON.stringify({ sealed: true })),
    makeTarMember('episode_20261229_222239/meta/global_frame_manifest.jsonl', manifestLine),
    makeTarMember('episode_20261229_222239/meta/info.json', JSON.stringify({ session_id: 'episode_20261229_222239', trigger_hz: 60, output_fps: 30, valid_for_training: true })),
    makeTarMember('episode_20261229_222239/metadata.json', JSON.stringify({ task_title: 'Online Test' })),
    makeTarMember('episode_20261229_222239/observation.image.ego.camera/video.mp4', videoBytes),
    Buffer.alloc(1024)
  ]);

  const mockBoard = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = obj => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (u.pathname === '/api/v1/system/health') return json({ state: 'IDLE', domains: { gateway: true } });
    if (u.pathname === '/api/v1/system/status') return json({ state: 'IDLE', topology_mode: 'three_board' });
    if (u.pathname === '/api/v1/system/network') return json({ hostname: 'neoteai-201', mdns_host: 'neoteai-201.local', interfaces: [{ name: 'eth0', ip: '192.168.1.201' }] });
    if (u.pathname === '/api/v1/system/network/peers') return json({ peers: [] });
    if (u.pathname === '/api/v1/sessions') {
      return json({
        total: 1,
        next_cursor: null,
        sessions: [{
          session_id: 'episode_20261229_222239',
          episode_id: 'episode_20261229_222239',
          dataset_status: 'ready',
          started_at: '2026-12-29T14:22:39Z',
          duration_s: 12.5,
          camera_count: 1,
          trigger_hz: 60,
          output_fps: 30,
          valid_for_training: true,
          cameras: [{ role: 'ego.camera', required: true, encoded_frames: 375, encoded_fps: 30, filled_frames: 1, size_bytes: videoBytes.length }]
        }]
      });
    }
    if (u.pathname === '/api/v1/sessions/episode_20261229_222239') {
      return json({
        session_id: 'episode_20261229_222239',
        episode_id: 'episode_20261229_222239',
        dataset_status: 'ready',
        duration_s: 12.5,
        trigger_hz: 60,
        output_fps: 30,
        valid_for_training: true,
        cameras: [{ role: 'ego.camera', required: true, encoded_frames: 375, encoded_fps: 30, size_bytes: videoBytes.length }]
      });
    }
    if (u.pathname === '/api/v1/sessions/episode_20261229_222239/export.tar') {
      res.writeHead(200, { 'Content-Type': 'application/x-tar', 'Content-Length': String(tarBuf.length) });
      res.end(tarBuf);
      return;
    }
    if (u.pathname === '/api/v1/sessions/episode_20261229_222239/videos/ego.camera/index') {
      return json({ mode: 'mse_fmp4', fragmented: true, sealed: true, size_bytes: videoBytes.length, duration_s: 12.5, timescale: 15360, fps: 60, width: 3840, height: 1080, codec: 'hev1.1.6.L150.80', init_end: 8, keyframe_aligned: true, fragment_count: 1, offsets: [8, videoBytes.length], times: [0, 15360] });
    }
    if (u.pathname === '/api/v1/sessions/episode_20261229_222239/videos/ego.camera') {
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const start = Number(m[1]), end = m[2] ? Number(m[2]) : videoBytes.length - 1;
        const slice = videoBytes.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${videoBytes.length}`,
          'Content-Length': String(slice.length)
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(videoBytes.length) });
      res.end(videoBytes);
      return;
    }
    res.writeHead(404); res.end('not found');
  });

  await new Promise(r => mockBoard.listen(0, '127.0.0.1', r));
  const boardPort = mockBoard.address().port;
  const tmpStore = path.join(os.tmpdir(), `rdv-boards-test-${Date.now()}.json`);
  const gw = createBoardGateway({ storePath: tmpStore, allowLoopback: true, enableLanScan: false });
  const proxySrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    gw.handleRequest(req, res, u);
  });
  await new Promise(r => proxySrv.listen(0, '127.0.0.1', r));
  const gwBase = `http://127.0.0.1:${proxySrv.address().port}`;

  try {
    const addRes = await fetch(`${gwBase}/api/boards/manual`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host: `127.0.0.1:${boardPort}`, alias: '201号板' })
    });
    const added = await addRes.json();
    assert.equal(added.ok, true);
    assert.equal(added.board.online, true);
    assert.equal(added.board.label, '201号板');
    assert.equal(added.board.sessionCount, 1);

    const bid = added.board.id;
    const sessRes = await fetch(`${gwBase}/api/boards/${bid}/sessions`);
    const sessData = await sessRes.json();
    assert.equal(sessData.ok, true);
    assert.equal(sessData.sessions.length, 1);

    const bundleRes = await fetch(`${gwBase}/api/boards/${bid}/sessions/episode_20261229_222239/bundle`);
    const bundle = await bundleRes.json();
    assert.equal(bundle.ok, true);
    assert.equal(bundle.manifestAvailable, true);
    assert.equal(bundle.meta.task_title, 'Online Test');

    const manRes = await fetch(`${gwBase}/api/boards/${bid}/sessions/episode_20261229_222239/manifest`);
    assert.equal(await manRes.text(), manifestLine);

    const idxRes = await fetch(`${gwBase}/api/boards/${bid}/sessions/episode_20261229_222239/videos/ego.camera/index`);
    const idxData = await idxRes.json();
    assert.equal(idxRes.status, 200);
    assert.equal(idxData.mode, 'mse_fmp4');
    assert.equal(idxData.width, 3840);

    const rangeRes = await fetch(`${gwBase}/api/boards/${bid}/sessions/episode_20261229_222239/videos/ego.camera`, {
      headers: { Range: 'bytes=10-15' }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-15/${videoBytes.length}`);
    assert.equal(rangeRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(await rangeRes.text(), 'ABCDEF');

    const delRes = await fetch(`${gwBase}/api/boards/manual/${bid}`, { method: 'DELETE' });
    assert.equal((await delRes.json()).ok, true);
  } finally {
    proxySrv.close();
    mockBoard.close();
    try { fs.unlinkSync(tmpStore); } catch {}
  }
});
