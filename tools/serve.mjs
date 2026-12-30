/* Zero-dependency offline local server for NeoteAI Data Viewer (with optional local tactile-force bridge API). */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBoardGateway } from './board_gateway.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 4173;
const HOST = '127.0.0.1';
const AUTO_OPEN = process.argv.includes('--open') || process.env.OPEN_BROWSER === '1';
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Private-Network': 'true'
};
const INFER_DIR = process.env.TACTILE_INFER_DIR
  ? path.resolve(process.env.TACTILE_INFER_DIR)
  : path.join(ROOT, 'tools', 'tactile_infer');
const BRIDGE_SCRIPT = path.join(INFER_DIR, 'infer_bridge.py');
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm'
};

const activeJobs = new Map();
let cachedProbe = null;
const boardGateway = createBoardGateway();

function pythonCandidates() {
  const isWin = process.platform === 'win32';
  const home = os.homedir();
  const list = [];
  const push = p => { if (p && !list.includes(p)) list.push(p); };
  if (process.env.TACTILE_PYTHON) push(process.env.TACTILE_PYTHON);
  if (isWin) {
    push(path.join(INFER_DIR, '.venv', 'Scripts', 'python.exe'));
    push(path.join(ROOT, '.venv', 'Scripts', 'python.exe'));
    for (const base of ['miniforge3', 'miniconda3', 'anaconda3']) {
      push(path.join(home, base, 'envs', 'pressure', 'python.exe'));
    }
    push('python');
  } else {
    push(path.join(INFER_DIR, '.venv', 'bin', 'python'));
    push(path.join(ROOT, '.venv', 'bin', 'python'));
    for (const base of ['miniforge3', 'miniconda3', 'anaconda3']) {
      push(path.join(home, base, 'envs', 'pressure', 'bin', 'python'));
    }
    push('python3');
    push('python');
  }
  return list;
}

function probeCandidate(pyCmd) {
  if (path.isAbsolute(pyCmd) && !fs.existsSync(pyCmd)) return null;
  const r = spawnSync(pyCmd, [BRIDGE_SCRIPT, '--probe'], {
    cwd: INFER_DIR,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true
  });
  if (r.error) return null;
  const lines = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') {
        return { ...parsed, command: pyCmd };
      }
    } catch {}
  }
  return null;
}

function probeTactileEnv(force = false) {
  if (cachedProbe && !force) return cachedProbe;
  if (!fs.existsSync(BRIDGE_SCRIPT)) {
    cachedProbe = {
      ok: false,
      bridgeExists: false,
      inferDir: INFER_DIR,
      presets: [],
      error: `未找到推理桥接脚本: ${BRIDGE_SCRIPT}`
    };
    return cachedProbe;
  }
  let fallback = null;
  let best = null;
  for (const cmd of pythonCandidates()) {
    const res = probeCandidate(cmd);
    if (!res) continue;
    if (!fallback) fallback = res;
    if (res.ok) {
      best = res;
      if (res.cuda) break;
    }
  }
  cachedProbe = best || fallback || {
    ok: false,
    bridgeExists: true,
    inferDir: INFER_DIR,
    presets: [],
    error: '未找到可用的 Python 解释器（请安装 Python 及 torch / opencv-python / PyYAML，或设置环境变量 TACTILE_PYTHON）'
  };
  cachedProbe.bridgeExists = true;
  cachedProbe.inferDir = INFER_DIR;
  return cachedProbe;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function openBrowser(targetUrl) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', targetUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [targetUrl], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch {}
}

function killJob(jobId) {
  if (jobId) {
    const job = activeJobs.get(jobId);
    if (!job) return 0;
    activeJobs.delete(jobId);
    try { job.child?.kill('SIGTERM'); } catch {}
    safeUnlink(job.tmpPath);
    return 1;
  }
  let n = 0;
  for (const [id, job] of activeJobs) {
    activeJobs.delete(id);
    try { job.child?.kill('SIGTERM'); } catch {}
    safeUnlink(job.tmpPath);
    n++;
  }
  return n;
}

function handleTactileRun(req, res, url) {
  const env = probeTactileEnv(false);
  if (!env.ok) {
    sendJson(res, 503, { ok: false, error: env.error || '触觉力推理环境未就绪', probe: env });
    return;
  }
  const q = url.searchParams;
  const preset = q.get('preset') === 'best20' ? 'best20' : 'best4';
  const side = q.get('side') === 'right' ? 'right' : 'left';
  const bgStart = Math.max(0, Math.floor(Number(q.get('bgStart') || 0) || 0));
  const bgFrames = Math.max(1, Math.min(300, Math.floor(Number(q.get('bgFrames') || 20) || 20)));
  const zeroFrames = Math.max(1, Math.min(120, Math.floor(Number(q.get('zeroFrames') || 10) || 10)));
  const flip = q.get('flip') === '1' || q.get('flip') === 'true';
  const noCorrect = q.get('noCorrect') === '1' || q.get('noCorrect') === 'true';
  const noMask = q.get('noMask') === '1' || q.get('noMask') === 'true';
  const cpu = q.get('cpu') === '1' || q.get('cpu') === 'true';
  const maxFrames = Math.max(0, Math.floor(Number(q.get('maxFrames') || 0) || 0));
  const rawRot = Number(q.get('rotate') || 0) || 0;
  const rotate = [0, 90, 180, 270].includes(((rawRot % 360) + 360) % 360) ? ((rawRot % 360) + 360) % 360 : 0;
  const jobId = (q.get('jobId') || crypto.randomBytes(8).toString('hex')).slice(0, 64);
  const remoteBoardId = q.get('boardId') || '';
  const remoteSessionId = q.get('sessionId') || '';
  const remoteRole = q.get('role') || '';

  const tmpPath = path.join(os.tmpdir(), `rdv-tactile-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.mp4`);
  let bytes = 0;
  let aborted = false;
  const job = { child: null, tmpPath };
  activeJobs.set(jobId, job);

  const cleanup = () => {
    activeJobs.delete(jobId);
    if (job.child && !job.child.killed) {
      try { job.child.kill('SIGTERM'); } catch {}
    }
    safeUnlink(tmpPath);
  };

  const startPythonInference = () => {
    if (aborted) return;
    if (bytes === 0) {
      cleanup();
      sendJson(res, 400, { ok: false, error: '未收到视频数据' });
      return;
    }

    res.writeHead(200, {
      ...CORS_HEADERS,
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Tactile-Job-Id': jobId
    });
    const writeEvent = obj => {
      if (!res.writableEnded && !aborted) {
        res.write(JSON.stringify(obj) + '\n');
      }
    };
    writeEvent({ type: 'started', jobId, bytes, preset });

    const pyArgs = [
      BRIDGE_SCRIPT,
      '--video', tmpPath,
      '--preset', preset,
      '--side', side,
      '--bg-start-frame', String(bgStart),
      '--bg-frames', String(bgFrames),
      '--zero-frames', String(zeroFrames),
      '--rotate', String(rotate)
    ];
    if (flip) pyArgs.push('--flip-horizontal');
    if (noCorrect) pyArgs.push('--no-correct');
    if (noMask) pyArgs.push('--no-mask');
    if (cpu) pyArgs.push('--cpu');
    if (maxFrames > 0) pyArgs.push('--max-frames', String(maxFrames));

    const child = spawn(env.command, pyArgs, {
      cwd: INFER_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    job.child = child;

    let stdoutBuf = '';
    let stderrTail = '';
    let sawResultOrError = false;

    res.on('close', () => {
      if (!res.writableEnded) {
        aborted = true;
        cleanup();
      }
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (aborted) return;
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.type === 'result' || parsed.type === 'error') sawResultOrError = true;
          writeEvent(parsed);
        } catch {
          // Ignore non-JSON stdout noise
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderrTail = (stderrTail + chunk).slice(-4000);
    });

    child.on('error', err => {
      writeEvent({ type: 'error', message: `启动 Python 失败: ${err.message}` });
      cleanup();
      if (!res.writableEnded) res.end();
    });

    child.on('close', code => {
      if (stdoutBuf.trim()) {
        try {
          const parsed = JSON.parse(stdoutBuf.trim());
          if (parsed.type === 'result' || parsed.type === 'error') sawResultOrError = true;
          writeEvent(parsed);
        } catch {}
      }
      if (!sawResultOrError && !aborted) {
        writeEvent({
          type: 'error',
          message: code === 0 ? '推理未返回结果' : `Python 推理异常退出 (code ${code}): ${stderrTail.trim().slice(-400)}`
        });
      }
      cleanup();
      if (!res.writableEnded) res.end();
    });
  };

  if (remoteBoardId && remoteSessionId && remoteRole) {
    req.resume();
    req.on('aborted', () => { aborted = true; cleanup(); });
    boardGateway.downloadVideoToFile(remoteBoardId, remoteSessionId, remoteRole, tmpPath).then(n => {
      bytes = n;
      startPythonInference();
    }).catch(err => {
      if (aborted) return;
      aborted = true;
      cleanup();
      if (!res.headersSent) sendJson(res, 502, { ok: false, error: err.message || String(err) });
    });
    return;
  }

  const ws = fs.createWriteStream(tmpPath);

  req.on('aborted', () => {
    aborted = true;
    ws.destroy();
    cleanup();
  });

  req.on('data', chunk => {
    if (aborted) return;
    bytes += chunk.length;
    if (bytes > MAX_UPLOAD_BYTES) {
      aborted = true;
      ws.destroy();
      cleanup();
      sendJson(res, 413, { ok: false, error: '视频超过 1 GiB 上限' });
      req.resume();
    }
  });

  ws.on('error', err => {
    if (aborted) return;
    aborted = true;
    cleanup();
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: `写入临时视频失败: ${err.message}` });
  });

  req.pipe(ws);
  ws.on('finish', startPythonInference);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}`);
  const urlPath = decodeURIComponent(url.pathname);

  if (urlPath.startsWith('/api/boards')) {
    try {
      await boardGateway.handleRequest(req, res, url);
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
    return;
  }

  if (urlPath.startsWith('/api/tactile-force/') && req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }
  if (urlPath === '/api/tactile-force/status' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    sendJson(res, 200, probeTactileEnv(force));
    return;
  }
  if (urlPath === '/api/tactile-force/run' && req.method === 'POST') {
    handleTactileRun(req, res, url);
    return;
  }
  if (urlPath === '/api/tactile-force/cancel' && req.method === 'POST') {
    const killed = killJob(url.searchParams.get('jobId') || '');
    sendJson(res, 200, { ok: true, killed });
    return;
  }

  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = path.resolve(ROOT, rel);
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not Found'); return; }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(full).pipe(res);
  });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    if (AUTO_OPEN) {
      const existingUrl = `http://${HOST}:${PORT}/`;
      const req = http.get(`${existingUrl}api/tactile-force/status`, res => {
        res.resume();
        if (res.statusCode === 200) {
          console.log(`NeoteAI Data Viewer is already running at ${existingUrl}`);
          openBrowser(existingUrl);
          process.exit(0);
        } else {
          server.listen(0, HOST);
        }
      });
      req.on('error', () => server.listen(0, HOST));
      req.setTimeout(1500, () => { req.destroy(); server.listen(0, HOST); });
      return;
    }
    server.listen(0, HOST);
  } else {
    console.error(err);
    process.exit(1);
  }
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const baseUrl = `http://${HOST}:${addr.port}/`;
  const env = probeTactileEnv(true);
  console.log(`NeoteAI Data Viewer running at ${baseUrl}`);
  if (env.ok) {
    console.log(`Tactile force bridge ready: ${env.python} (${env.cuda ? env.device_name || 'CUDA' : 'CPU'}, presets: ${env.presets.join(', ')})`);
  } else {
    console.log(`Tactile force bridge standby: ${env.error}`);
  }
  if (AUTO_OPEN) openBrowser(baseUrl);
});
