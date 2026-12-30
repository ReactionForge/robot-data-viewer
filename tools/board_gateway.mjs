/* Zero-dependency 3588 LAN board discovery, session proxy, PAX TAR prefix extractor & Range media bridge. */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const DEFAULT_BOARD_PORT = 8080;
const MDNS_IP = '224.0.0.251';
const MDNS_PORT = 5353;
const NEOTEAI_MDNS_SERVICE = '_neoteai._tcp.local.';
const MDNS_WINDOW_MS = 750;
const MDNS_RETRY_MS = 220;
const SUBNET_DIAL_MS = 320;
const SUBNET_WORKERS = 64;
const PROBE_TIMEOUT_MS = 1800;
const DISCOVERY_CACHE_MS = 10000;
const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;
const MAX_BUNDLE_CACHE = 4;
const MAX_BUNDLE_CACHE_BYTES = 320 * 1024 * 1024;

export const BOARD_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range, If-None-Match, If-Modified-Since',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Content-Disposition',
  'Access-Control-Allow-Private-Network': 'true'
};

const VIRTUAL_IFACE_RX = /vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|tailscale|zerotier|loopback|utun|^br-|virbr|^veth|^cni|flannel|^tun\d|^tap\d|^wg\d|npcap|bluetooth|isatap|teredo/i;

export function isPrivateIPv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip || '').trim());
  if (!m) return false;
  const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  return false;
}

export function isAllowedHost(host, allowLoopback = false) {
  const h = String(host || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!h) return false;
  if (net.isIP(h) === 4) {
    if (isPrivateIPv4(h)) return true;
    return allowLoopback && h.startsWith('127.');
  }
  if (net.isIP(h) === 6) {
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    return allowLoopback && h === '::1';
  }
  const clean = h.replace(/\.$/, '');
  if (clean === 'localhost') return allowLoopback;
  return clean.endsWith('.local') || !clean.includes('.');
}

export function normalizeBoardInput(raw, { allowLoopback = false } = {}) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('请输入板卡 IP 或主机名');
  let withScheme = s;
  if (!/^https?:\/\//i.test(withScheme)) {
    withScheme = net.isIP(withScheme) === 6 ? `http://[${withScheme}]` : `http://${withScheme}`;
  }
  let u;
  try { u = new URL(withScheme); } catch { throw new Error('地址格式无效'); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) throw new Error('仅支持 http/https 地址');
  if (u.username || u.password) throw new Error('不支持带认证信息的地址');
  if (!isAllowedHost(u.hostname, allowLoopback)) throw new Error('仅允许连接局域网私有地址或 .local 主机');
  const hasExplicitPort = Boolean(u.port);
  const port = u.port ? Number(u.port) : DEFAULT_BOARD_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口号无效');
  const hostFmt = net.isIP(u.hostname) === 6 ? `[${u.hostname}]` : u.hostname;
  const baseUrl = `${u.protocol}//${hostFmt}${port === 80 && u.protocol === 'http:' ? '' : ':' + port}`;
  const altBaseUrl = (!hasExplicitPort && u.protocol === 'http:') ? `http://${hostFmt}` : null;
  return { baseUrl, altBaseUrl, host: u.hostname, port, hasExplicitPort };
}

export function makeBoardId(baseUrl) {
  const u = new URL(baseUrl);
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  return `${u.hostname}-${port}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

export function deriveBoardLabel(ip, hostname, alias) {
  if (alias && String(alias).trim()) return { label: String(alias).trim(), boardNum: extractBoardNum(ip, hostname) };
  const num = extractBoardNum(ip, hostname);
  if (num != null) return { label: `${num}号板`, boardNum: num };
  const cleanHost = String(hostname || ip || 'Board').replace(/\.local$/i, '');
  return { label: cleanHost, boardNum: null };
}

function extractBoardNum(ip, hostname) {
  const m = /^\d+\.\d+\.\d+\.(\d+)$/.exec(String(ip || '').trim());
  if (m) return Number(m[1]);
  const hm = /(\d{1,3})$/.exec(String(hostname || '').replace(/\.local$/i, ''));
  return hm ? Number(hm[1]) : null;
}

function isReservedOOB(ip) {
  return ip === '192.168.4.1' || ip === '172.31.77.1';
}

function collectLocalSubnets() {
  const ifaces = os.networkInterfaces();
  const selfIPs = new Set();
  const subnets = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || VIRTUAL_IFACE_RX.test(name)) continue;
    for (const a of addrs) {
      if (!a || a.internal || (a.family !== 'IPv4' && a.family !== 4)) continue;
      if (!isPrivateIPv4(a.address)) continue;
      selfIPs.add(a.address);
      if (isReservedOOB(a.address)) continue;
      subnets.push({ name, ip: a.address, netmask: a.netmask || '255.255.255.0' });
    }
  }
  return { subnets, selfIPs };
}

function ipv4ToUint32(ip) {
  const p = ip.split('.').map(Number);
  return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
}

function uint32ToIpv4(n) {
  return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
}

function enumerateSubnetIPs(sn, selfIPs) {
  const ipNum = ipv4ToUint32(sn.ip);
  let maskNum = ipv4ToUint32(sn.netmask);
  const slash24 = 0xffffff00 >>> 0;
  if (maskNum < slash24) maskNum = slash24; // cap /16, /20 to local /24
  const hostMask = (~maskNum) >>> 0;
  if (hostMask <= 1) return [];
  const base = (ipNum & maskNum) >>> 0;
  const maxOffset = Math.min(hostMask - 1, 254);
  const out = [];
  for (let i = 1; i <= maxOffset; i++) {
    const ip = uint32ToIpv4((base + i) >>> 0);
    if (!selfIPs.has(ip)) out.push(ip);
  }
  return out;
}

function readArpNeighborIPs() {
  return new Promise(resolve => {
    const out = new Set();
    if (process.platform === 'linux') {
      try {
        const raw = fs.readFileSync('/proc/net/arp', 'utf8');
        for (const line of raw.split(/\r?\n/).slice(1)) {
          const cols = line.trim().split(/\s+/);
          if (cols.length >= 4 && cols[2] !== '0x0' && isPrivateIPv4(cols[0])) out.add(cols[0]);
        }
      } catch {}
      resolve(out);
      return;
    }
    execFile('arp', ['-a'], { timeout: 1200, windowsHide: true }, (_err, stdout) => {
      if (stdout) {
        for (const m of String(stdout).matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)) {
          if (isPrivateIPv4(m[1])) out.add(m[1]);
        }
      }
      resolve(out);
    });
  });
}

function appendDnsName(parts, name) {
  const trimmed = String(name || '').replace(/\.$/, '');
  if (trimmed) {
    for (const label of trimmed.split('.')) {
      const buf = Buffer.from(label, 'utf8');
      if (buf.length > 0 && buf.length <= 63) {
        parts.push(Buffer.from([buf.length]), buf);
      }
    }
  }
  parts.push(Buffer.from([0]));
}

function buildMdnsPtrQuery(serviceName) {
  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(1, 4); // QDCOUNT = 1
  const parts = [hdr];
  appendDnsName(parts, serviceName);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(12, 0);     // PTR
  tail.writeUInt16BE(0x8001, 2); // IN + unicast-response bit
  parts.push(tail);
  return Buffer.concat(parts);
}

function readDnsName(buf, offset) {
  if (offset < 0 || offset >= buf.length) return null;
  const labels = [];
  let cur = offset, nextOffset = -1, jumped = false;
  for (let hops = 0; hops < 24; hops++) {
    if (cur >= buf.length) return null;
    const len = buf[cur];
    if (len === 0) {
      if (!jumped) nextOffset = cur + 1;
      return { name: labels.join('.'), next: nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (cur + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[cur + 1];
      if (ptr >= buf.length) return null;
      if (!jumped) { nextOffset = cur + 2; jumped = true; }
      cur = ptr;
      continue;
    }
    if ((len & 0xc0) !== 0 || cur + 1 + len > buf.length) return null;
    labels.push(buf.subarray(cur + 1, cur + 1 + len).toString('utf8'));
    cur += 1 + len;
  }
  return null;
}

export function parseMdnsResponse(buf, srcIp, serviceName = NEOTEAI_MDNS_SERVICE) {
  if (!buf || buf.length < 12 || (buf.readUInt16BE(2) & 0x8000) === 0) return [];
  const qd = buf.readUInt16BE(4);
  const totalRRs = Math.min(128, buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10));
  let off = 12;
  for (let i = 0; i < qd; i++) {
    const r = readDnsName(buf, off);
    if (!r || r.next + 4 > buf.length) return [];
    off = r.next + 4;
  }
  const want = serviceName.replace(/\.$/, '').toLowerCase();
  const ptrs = [];
  const srvs = new Map();
  const addrs = new Map();
  for (let i = 0; i < totalRRs; i++) {
    const r = readDnsName(buf, off);
    if (!r || r.next + 10 > buf.length) break;
    const type = buf.readUInt16BE(r.next);
    const rdLen = buf.readUInt16BE(r.next + 8);
    const rdata = r.next + 10;
    if (rdata + rdLen > buf.length) break;
    off = rdata + rdLen;
    const name = r.name.replace(/\.$/, '').toLowerCase();
    if (type === 12 && name === want) {
      const target = readDnsName(buf, rdata);
      if (target) ptrs.push(target.name.replace(/\.$/, '').toLowerCase());
    } else if (type === 33 && rdLen >= 6) {
      const port = buf.readUInt16BE(rdata + 4);
      const target = readDnsName(buf, rdata + 6);
      if (target) srvs.set(name, { target: target.name.replace(/\.$/, '').toLowerCase(), port });
    } else if (type === 1 && rdLen === 4) {
      const ip = `${buf[rdata]}.${buf[rdata + 1]}.${buf[rdata + 2]}.${buf[rdata + 3]}`;
      if (isPrivateIPv4(ip)) addrs.set(name, ip);
    }
  }
  const peers = [];
  for (const inst of ptrs) {
    const srv = srvs.get(inst);
    if (!srv) continue;
    const ip = addrs.get(srv.target) || (isPrivateIPv4(srcIp) ? srcIp : null);
    if (!ip) continue;
    peers.push({ ip, port: srv.port || DEFAULT_BOARD_PORT, mdnsHost: srv.target, source: 'mdns' });
  }
  return peers;
}

function browseMdns(subnets, selfIPs) {
  return new Promise(resolve => {
    const found = new Map();
    const query = buildMdnsPtrQuery(NEOTEAI_MDNS_SERVICE);
    const sockets = [];
    const targets = subnets.length ? subnets.slice(0, 2) : [{ ip: null }];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      for (const s of sockets) { try { s.close(); } catch {} }
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, MDNS_WINDOW_MS);
    for (const sn of targets) {
      try {
        const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        sockets.push(sock);
        sock.on('error', () => {});
        sock.on('message', (msg, rinfo) => {
          for (const p of parseMdnsResponse(msg, rinfo.address, NEOTEAI_MDNS_SERVICE)) {
            if (!selfIPs.has(p.ip)) found.set(p.ip, p);
          }
        });
        sock.bind(0, sn.ip || undefined, () => {
          try { sock.setMulticastTTL(255); } catch {}
          try { sock.send(query, MDNS_PORT, MDNS_IP); } catch {}
          setTimeout(() => { if (!done) { try { sock.send(query, MDNS_PORT, MDNS_IP); } catch {} } }, MDNS_RETRY_MS);
        });
      } catch {}
    }
    if (!sockets.length) { clearTimeout(timer); finish(); }
  });
}

function tcpProbe(ip, port, timeoutMs) {
  return new Promise(resolve => {
    const sock = net.createConnection({ host: ip, port });
    let settled = false;
    const done = ok => { if (settled) return; settled = true; sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function sweepSubnets(subnets, selfIPs) {
  const arp = await readArpNeighborIPs();
  const seen = new Set();
  const prio = [], rest = [];
  for (const sn of subnets.slice(0, 2)) {
    for (const ip of enumerateSubnetIPs(sn, selfIPs)) {
      if (seen.has(ip)) continue;
      seen.add(ip);
      (arp.has(ip) ? prio : rest).push(ip);
    }
  }
  const all = [...prio, ...rest];
  if (!all.length) return [];
  const found = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < all.length) {
      const ip = all[cursor++];
      if (await tcpProbe(ip, DEFAULT_BOARD_PORT, SUBNET_DIAL_MS)) {
        found.push({ ip, port: DEFAULT_BOARD_PORT, mdnsHost: '', source: 'subnet' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SUBNET_WORKERS, all.length) }, worker));
  return found;
}

export function fetchJson(targetUrl, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch (e) { reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeout: timeoutMs
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total <= 2 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function parseTarOctal(buf, off, len) {
  let s = '';
  for (let i = off; i < off + len; i++) {
    const ch = buf[i];
    if (ch === 0) break;
    s += String.fromCharCode(ch);
  }
  s = s.trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

function parsePaxRecords(buf) {
  const out = {};
  const text = buf.toString('utf8');
  let i = 0;
  while (i < text.length) {
    const sp = text.indexOf(' ', i);
    if (sp < 0) break;
    const len = parseInt(text.slice(i, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const nl = text.indexOf('\n', sp);
    const end = nl >= 0 ? nl : text.length;
    const rec = text.slice(sp + 1, end);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i = nl >= 0 ? nl + 1 : text.length;
  }
  return out;
}

function cleanTarRel(raw) {
  const norm = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = norm.split('/').filter(p => p && p !== '.' && p !== '..');
  if (parts.length > 1 && /^episode_/i.test(parts[0])) return parts.slice(1).join('/');
  return parts.join('/');
}

const PREFIX_WANT_RX = /^(?:\.sealed|meta\/info\.json|metadata\.json|meta\/global_frame_manifest\.jsonl|tracker_calibration\.json)$/i;

export function extractTarPrefixFromStream(readable, onAbort) {
  return new Promise((resolve, reject) => {
    const files = Object.create(null);
    let settled = false;
    let buf = Buffer.alloc(0);
    let state = 'header';
    let cur = null;
    let pax = null;
    let gPax = {};
    let totalCollected = 0;

    const finish = () => {
      if (settled) return;
      settled = true;
      try { onAbort?.(); } catch {}
      resolve(files);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      try { onAbort?.(); } catch {}
      reject(err);
    };

    const consume = () => {
      while (!settled) {
        if (state === 'header') {
          if (buf.length < 512) return;
          const hdr = buf.subarray(0, 512);
          buf = buf.subarray(512);
          let allZero = true;
          for (let i = 0; i < 512; i++) if (hdr[i] !== 0) { allZero = false; break; }
          if (allZero) { finish(); return; }
          const rawName = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
          const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
          const type = String.fromCharCode(hdr[156] || 48);
          let size = parseTarOctal(hdr, 124, 12);
          let fullName = prefix ? `${prefix}/${rawName}` : rawName;
          const mergedPax = pax ? { ...gPax, ...pax } : gPax;
          if (type !== 'x' && type !== 'g') {
            if (mergedPax.path) fullName = mergedPax.path;
            if (mergedPax.size != null) {
              const ps = Number(mergedPax.size);
              if (Number.isFinite(ps) && ps >= 0) size = ps;
            }
            pax = null;
          }
          const rel = cleanTarRel(fullName);
          const pad = (512 - (size % 512)) % 512;
          if (type === 'x' || type === 'g') {
            cur = { type, rel, size, remaining: size, pad, keep: true, chunks: [] };
            state = 'body';
            continue;
          }
          // 3588 PAX tar members are sorted alphabetically:
          // .sealed -> meta/* -> metadata.json -> observation.* -> tracker_calibration.json
          // Abort as soon as we hit observation.* so zero video bytes are downloaded!
          if (/^observation\./i.test(rel)) {
            finish();
            return;
          }
          // Skip streaming multi-hundred-MB manifests on ultra-long multi-hour episodes so videos open instantaneously
          if (/^meta\/global_frame_manifest\.jsonl$/i.test(rel) && size > MAX_MANIFEST_BYTES) {
            finish();
            return;
          }
          const keep = (type === '0' || type === '\0') && PREFIX_WANT_RX.test(rel) && (totalCollected + size <= MAX_MANIFEST_BYTES);
          cur = { type, rel, size, remaining: size, pad, keep, chunks: [] };
          state = size > 0 ? 'body' : 'pad';
          if (size === 0 && keep) files[rel.toLowerCase()] = Buffer.alloc(0);
        } else if (state === 'body') {
          if (!buf.length) return;
          const take = Math.min(buf.length, cur.remaining);
          if (cur.keep) {
            cur.chunks.push(buf.subarray(0, take));
            totalCollected += take;
          }
          buf = buf.subarray(take);
          cur.remaining -= take;
          if (cur.remaining === 0) {
            if (cur.keep) {
              const full = Buffer.concat(cur.chunks);
              if (cur.type === 'x') pax = parsePaxRecords(full);
              else if (cur.type === 'g') gPax = { ...gPax, ...parsePaxRecords(full) };
              else files[cur.rel.toLowerCase()] = full;
            }
            state = cur.pad > 0 ? 'pad' : 'header';
          }
        } else if (state === 'pad') {
          if (buf.length < cur.pad) return;
          buf = buf.subarray(cur.pad);
          cur = null;
          state = 'header';
        }
      }
    };

    readable.on('data', chunk => {
      if (settled) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      consume();
    });
    readable.on('end', () => finish());
    readable.on('error', err => {
      if (!settled) fail(err);
    });
  });
}

function parseJsonBuffer(buf) {
  if (!buf || !buf.length) return null;
  try {
    const o = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...BOARD_CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > maxBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('无效 JSON 请求体')); }
    });
    req.on('error', reject);
  });
}

export function createBoardGateway({
  storePath = process.env.RDV_BOARDS_FILE || path.join(os.homedir(), '.neoteai-data-viewer-boards.json'),
  allowLoopback = process.env.RDV_ALLOW_LOOPBACK_BOARDS === '1',
  enableLanScan = process.env.RDV_DISABLE_LAN_SCAN !== '1'
} = {}) {
  const boardsById = new Map();
  const bundleCache = new Map(); // key: `${boardId}/${sessionId}` -> { ... , bytes }
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  let bundleCacheBytes = 0;
  let lastDiscovery = null;
  let discoveryInflight = null;

  function loadManualHosts() {
    try {
      if (!fs.existsSync(storePath)) return [];
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      return Array.isArray(raw) ? raw.filter(x => x && typeof x.baseUrl === 'string') : [];
    } catch {
      return [];
    }
  }

  function saveManualHosts(list) {
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(list, null, 2), 'utf8');
    } catch {}
  }

  function putBundleCache(key, entry) {
    const prev = bundleCache.get(key);
    if (prev) { bundleCacheBytes -= prev.bytes; bundleCache.delete(key); }
    const bytes = entry.manifestBuffer ? entry.manifestBuffer.length : 0;
    entry.bytes = bytes;
    if (bytes > MAX_BUNDLE_CACHE_BYTES) return;
    bundleCache.set(key, entry);
    bundleCacheBytes += bytes;
    while (bundleCache.size > MAX_BUNDLE_CACHE || bundleCacheBytes > MAX_BUNDLE_CACHE_BYTES) {
      const oldestKey = bundleCache.keys().next().value;
      if (!oldestKey || oldestKey === key) break;
      const old = bundleCache.get(oldestKey);
      bundleCacheBytes -= old?.bytes || 0;
      bundleCache.delete(oldestKey);
    }
  }

  async function probeBoard(baseUrl, { source = 'manual', alias = '', mdnsHost = '', strict = false, altBaseUrl = null } = {}) {
    const started = Date.now();
    const tryOne = async url => {
      const [hRes, sRes, nRes, sessRes] = await Promise.allSettled([
        fetchJson(`${url}/api/v1/system/health`, PROBE_TIMEOUT_MS),
        fetchJson(`${url}/api/v1/system/status`, PROBE_TIMEOUT_MS),
        fetchJson(`${url}/api/v1/system/network`, PROBE_TIMEOUT_MS),
        fetchJson(`${url}/api/v1/sessions?limit=1`, PROBE_TIMEOUT_MS)
      ]);
      if (hRes.status !== 'fulfilled') return null;
      const health = hRes.value;
      if (strict && (!health?.domains?.gateway || !health?.state)) return null;
      const status = sRes.status === 'fulfilled' ? sRes.value : null;
      const netInfo = nRes.status === 'fulfilled' ? nRes.value : null;
      const sess = sessRes.status === 'fulfilled' ? sessRes.value : null;
      return { url, health, status, netInfo, sess };
    };

    let hit = await tryOne(baseUrl);
    if (!hit && altBaseUrl) hit = await tryOne(altBaseUrl);
    const effectiveUrl = hit ? hit.url : baseUrl;
    const u = new URL(effectiveUrl);
    const id = makeBoardId(effectiveUrl);

    if (!hit) {
      if (strict) return null;
      const { label, boardNum } = deriveBoardLabel(u.hostname, u.hostname, alias);
      const offline = {
        id, baseUrl: effectiveUrl, host: u.hostname, port: Number(u.port || 80),
        ip: net.isIP(u.hostname) ? u.hostname : '', hostname: u.hostname, mdnsHost,
        label, boardNum, alias: alias || '', source, manual: source === 'manual',
        online: false, sessionCount: 0, state: 'OFFLINE', latencyMs: null
      };
      boardsById.set(id, offline);
      return offline;
    }

    const { health, status, netInfo, sess } = hit;
    const ifaceIp = Array.isArray(netInfo?.interfaces)
      ? (netInfo.interfaces.find(i => i?.ip && isPrivateIPv4(i.ip) && !isReservedOOB(i.ip))?.ip || '')
      : '';
    const ip = net.isIP(u.hostname) ? u.hostname : ifaceIp;
    const hostname = (netInfo?.hostname && String(netInfo.hostname).trim()) || u.hostname;
    const { label, boardNum } = deriveBoardLabel(ip || u.hostname, hostname, alias);
    const sessionCount = Number.isFinite(Number(sess?.total))
      ? Number(sess.total)
      : (Array.isArray(sess?.sessions) ? sess.sessions.length : 0);

    const board = {
      id, baseUrl: effectiveUrl, host: u.hostname, port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
      ip, hostname, mdnsHost: netInfo?.mdns_host || mdnsHost || '',
      label, boardNum, alias: alias || '', source, manual: source === 'manual',
      online: true, sessionCount, state: status?.state || health?.state || 'IDLE',
      topologyMode: status?.topology_mode || '',
      latencyMs: Date.now() - started
    };
    boardsById.set(id, board);
    return board;
  }

  async function discoverBoards(force = false) {
    if (!force && lastDiscovery && (Date.now() - lastDiscovery.at < DISCOVERY_CACHE_MS)) {
      return lastDiscovery;
    }
    if (discoveryInflight) return discoveryInflight;
    discoveryInflight = (async () => {
      const manualList = loadManualHosts();
      const candidates = new Map(); // baseUrl -> opts
      for (const m of manualList) {
        try {
          const norm = normalizeBoardInput(m.baseUrl, { allowLoopback });
          candidates.set(norm.baseUrl, { source: 'manual', alias: m.alias || '', strict: false, altBaseUrl: norm.altBaseUrl });
        } catch {}
      }

      if (enableLanScan) {
        const { subnets, selfIPs } = collectLocalSubnets();
        const [mdnsPeers, sweepPeers] = await Promise.all([
          browseMdns(subnets, selfIPs),
          sweepSubnets(subnets, selfIPs)
        ]);
        for (const p of [...sweepPeers, ...mdnsPeers]) {
          const url = `http://${p.ip}:${p.port || DEFAULT_BOARD_PORT}`;
          const prev = candidates.get(url);
          if (!prev) candidates.set(url, { source: p.source, mdnsHost: p.mdnsHost || '', strict: true });
          else if (p.mdnsHost && !prev.mdnsHost) prev.mdnsHost = p.mdnsHost;
        }
      }

      const firstPass = (await Promise.all(
        [...candidates.entries()].map(([url, opts]) => probeBoard(url, opts))
      )).filter(Boolean);

      // Peer chaining: query /api/v1/system/network/peers on up to 2 online boards
      const byHostKey = new Map();
      for (const b of firstPass) byHostKey.set(b.ip || b.baseUrl, b);
      const onlineSeeds = firstPass.filter(b => b.online).slice(0, 2);
      if (onlineSeeds.length) {
        const peerResponses = await Promise.allSettled(
          onlineSeeds.map(b => fetchJson(`${b.baseUrl}/api/v1/system/network/peers`, 2000))
        );
        const extra = [];
        for (const pr of peerResponses) {
          if (pr.status !== 'fulfilled' || !Array.isArray(pr.value?.peers)) continue;
          for (const p of pr.value.peers) {
            if (!p?.online || !p?.base_url) continue;
            try {
              const norm = normalizeBoardInput(p.base_url, { allowLoopback });
              const key = norm.host;
              if (byHostKey.has(key) || byHostKey.has(norm.baseUrl)) continue;
              byHostKey.set(key, true);
              extra.push(probeBoard(norm.baseUrl, { source: 'peer', mdnsHost: p.mdns_host || '', strict: true, altBaseUrl: norm.altBaseUrl }));
            } catch {}
          }
        }
        if (extra.length) {
          const more = (await Promise.all(extra)).filter(Boolean);
          firstPass.push(...more);
        }
      }

      // Deduplicate by physical board identity (hostname/mdnsHost when distinct from IP, else ip:port).
      // Prefer manual entry, online status, 192.168.x.x LAN IP over virtual/VPN 10.x/172.x, then lower latency.
      const ipRank = ip => (/^192\.168\./.test(ip || '') ? 3 : /^172\./.test(ip || '') ? 2 : /^10\./.test(ip || '') ? 1 : 0);
      const boardKey = b => {
        const h = String(b.mdnsHost || b.hostname || '').replace(/\.local$/i, '').trim().toLowerCase();
        if (h && !net.isIP(h) && h !== 'localhost' && h !== 'rk3588') return `host:${h}:${b.port}`;
        return b.ip ? `ip:${b.ip}:${b.port}` : b.id;
      };
      const isBetter = (cand, prev) => {
        if (cand.online !== prev.online) return cand.online;
        if (cand.manual !== prev.manual) return cand.manual;
        const rDiff = ipRank(cand.ip) - ipRank(prev.ip);
        if (rDiff !== 0) return rDiff > 0;
        return (cand.latencyMs ?? 9999) < (prev.latencyMs ?? 9999);
      };
      const dedup = new Map();
      for (const b of firstPass) {
        const k = boardKey(b);
        const prev = dedup.get(k);
        if (!prev || isBetter(b, prev)) {
          if (prev?.manual) { b.manual = true; if (prev.alias && !b.alias) { b.alias = prev.alias; b.label = prev.alias; } }
          dedup.set(k, b);
        }
      }
      const boards = [...dedup.values()].sort((a, b) => {
        if (a.boardNum != null && b.boardNum != null && a.boardNum !== b.boardNum) return a.boardNum - b.boardNum;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.label.localeCompare(b.label, 'zh-CN');
      });
      boards.forEach(b => boardsById.set(b.id, b));
      lastDiscovery = { ok: true, at: Date.now(), boards };
      return lastDiscovery;
    })();
    try { return await discoveryInflight; } finally { discoveryInflight = null; }
  }

  async function resolveBoard(boardId) {
    let b = boardsById.get(boardId);
    if (b) return b;
    await discoverBoards(false);
    return boardsById.get(boardId) || null;
  }

  async function listBoardSessions(board) {
    const all = [];
    let cursor = '';
    let total = 0;
    for (let page = 0; page < 8; page++) {
      const qs = new URLSearchParams({ limit: '200' });
      if (cursor) qs.set('cursor', cursor);
      const data = await fetchJson(`${board.baseUrl}/api/v1/sessions?${qs}`, 8000);
      if (Array.isArray(data?.sessions)) all.push(...data.sessions);
      if (Number.isFinite(Number(data?.total))) total = Number(data.total);
      if (!data?.next_cursor || data.next_cursor === cursor) break;
      cursor = String(data.next_cursor);
    }
    if (total === 0) total = all.length;
    board.sessionCount = total;
    return { board, total, sessions: all };
  }

  function fetchTarPrefix(board, sessionId) {
    return new Promise((resolve, reject) => {
      const targetUrl = `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/export.tar`;
      const u = new URL(targetUrl);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request(u, { method: 'GET', timeout: 25000 }, res => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        extractTarPrefixFromStream(res, () => {
          try { req.destroy(); } catch {}
        }).then(resolve, err => {
          if (err?.code === 'ECONNRESET' || err?.message === 'aborted') resolve(null);
          else reject(err);
        });
      });
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', err => {
        if (err?.code === 'ECONNRESET') resolve(null);
        else reject(err);
      });
      req.end();
    });
  }

  async function getSessionBundle(board, sessionId) {
    const cacheKey = `${board.id}/${sessionId}`;
    const cached = bundleCache.get(cacheKey);
    if (cached) return cached;
    const detail = await fetchJson(`${board.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`, 8000);
    let prefixFiles = null;
    if (detail?.dataset_status === 'ready') {
      try { prefixFiles = await fetchTarPrefix(board, sessionId); } catch {}
    }
    const meta = parseJsonBuffer(prefixFiles?.['metadata.json']);
    const info = parseJsonBuffer(prefixFiles?.['meta/info.json']);
    const sealed = parseJsonBuffer(prefixFiles?.['.sealed']);
    const calib = parseJsonBuffer(prefixFiles?.['tracker_calibration.json']);
    const manifestBuffer = prefixFiles?.['meta/global_frame_manifest.jsonl'] || null;
    const entry = {
      detail, meta, info, sealed, calib,
      manifestBuffer,
      manifestAvailable: Boolean(manifestBuffer && manifestBuffer.length > 0),
      manifestSize: manifestBuffer ? manifestBuffer.length : 0,
      extractedAt: Date.now()
    };
    if (detail?.dataset_status === 'ready') putBundleCache(cacheKey, entry);
    return entry;
  }

  function proxyStream(req, res, targetUrl) {
    const u = new URL(targetUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const fwdHeaders = {};
    for (const h of ['range', 'if-none-match', 'if-modified-since', 'if-range', 'accept-encoding']) {
      if (req.headers[h]) fwdHeaders[h] = req.headers[h];
    }
    const upReq = mod.request(u, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: fwdHeaders,
      agent: isHttps ? httpsAgent : httpAgent,
      timeout: 120000
    }, upRes => {
      const outHeaders = { ...BOARD_CORS_HEADERS };
      for (const h of ['content-type', 'content-length', 'content-range', 'content-encoding', 'accept-ranges', 'etag', 'cache-control', 'last-modified', 'content-disposition', 'vary']) {
        if (upRes.headers[h] !== undefined) outHeaders[h] = upRes.headers[h];
      }
      res.writeHead(upRes.statusCode || 200, outHeaders);
      if (req.method === 'HEAD') { upRes.resume(); res.end(); return; }
      upRes.pipe(res);
    });
    upReq.on('timeout', () => {
      upReq.destroy();
      if (!res.headersSent) sendJson(res, 504, { ok: false, error: '连接板卡超时' });
    });
    upReq.on('error', err => {
      if (!res.headersSent) sendJson(res, 502, { ok: false, error: `板卡通信失败: ${err.message}` });
      else try { res.end(); } catch {}
    });
    res.on('close', () => { if (!res.writableEnded) upReq.destroy(); });
    upReq.end();
  }

  async function downloadVideoToFile(boardId, sessionId, role, destPath) {
    const board = await resolveBoard(boardId);
    if (!board) throw new Error('未找到指定板卡');
    const targetUrl = `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/videos/${encodeURIComponent(role)}`;
    return new Promise((resolve, reject) => {
      const u = new URL(targetUrl);
      const mod = u.protocol === 'https:' ? https : http;
      const ws = fs.createWriteStream(destPath);
      let bytes = 0;
      const upReq = mod.request(u, { method: 'GET', timeout: 60000 }, upRes => {
        if (upRes.statusCode !== 200) {
          upRes.resume();
          ws.destroy();
          reject(new Error(`拉取板卡视频失败 (HTTP ${upRes.statusCode})`));
          return;
        }
        upRes.on('data', c => { bytes += c.length; });
        upRes.pipe(ws);
        ws.on('finish', () => resolve(bytes));
      });
      upReq.on('timeout', () => { upReq.destroy(); ws.destroy(); reject(new Error('拉取板卡视频超时')); });
      upReq.on('error', err => { ws.destroy(); reject(err); });
      ws.on('error', err => { upReq.destroy(); reject(err); });
      upReq.end();
    });
  }

  async function handleRequest(req, res, url) {
    const p = decodeURIComponent(url.pathname);
    if (!p.startsWith('/api/boards')) return false;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, BOARD_CORS_HEADERS);
      res.end();
      return true;
    }

    if (p === '/api/boards/ping' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, mode: 'online-gateway' });
      return true;
    }

    if (p === '/api/boards' && req.method === 'GET') {
      const force = url.searchParams.get('refresh') === '1';
      try {
        const result = await discoverBoards(force);
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e.message || String(e), boards: [] });
      }
      return true;
    }

    if (p === '/api/boards/manual' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const norm = normalizeBoardInput(body.host || body.ip || body.url, { allowLoopback });
        const alias = typeof body.alias === 'string' ? body.alias.trim().slice(0, 32) : '';
        const board = await probeBoard(norm.baseUrl, { source: 'manual', alias, strict: false, altBaseUrl: norm.altBaseUrl });
        const list = loadManualHosts().filter(x => x.baseUrl !== norm.baseUrl && x.baseUrl !== board.baseUrl);
        list.push({ baseUrl: board.baseUrl, alias: alias || '' });
        saveManualHosts(list);
        lastDiscovery = null;
        sendJson(res, 200, { ok: true, board });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message || String(e) });
      }
      return true;
    }

    const delManual = /^\/api\/boards\/manual\/([^/]+)$/.exec(p);
    if (delManual && req.method === 'DELETE') {
      const targetId = delManual[1];
      const existing = boardsById.get(targetId);
      const list = loadManualHosts().filter(x => {
        try { return makeBoardId(x.baseUrl) !== targetId && (!existing || x.baseUrl !== existing.baseUrl); } catch { return true; }
      });
      saveManualHosts(list);
      boardsById.delete(targetId);
      lastDiscovery = null;
      sendJson(res, 200, { ok: true });
      return true;
    }

    const mSessions = /^\/api\/boards\/([^/]+)\/sessions$/.exec(p);
    if (mSessions && req.method === 'GET') {
      const board = await resolveBoard(mSessions[1]);
      if (!board) { sendJson(res, 404, { ok: false, error: '未找到指定板卡' }); return true; }
      try {
        const data = await listBoardSessions(board);
        sendJson(res, 200, { ok: true, ...data });
      } catch (e) {
        sendJson(res, 502, { ok: false, error: `读取板卡会话失败: ${e.message}` });
      }
      return true;
    }

    const mBundle = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/bundle$/.exec(p);
    if (mBundle && req.method === 'GET') {
      const board = await resolveBoard(mBundle[1]);
      if (!board) { sendJson(res, 404, { ok: false, error: '未找到指定板卡' }); return true; }
      try {
        const b = await getSessionBundle(board, mBundle[2]);
        sendJson(res, 200, {
          ok: true,
          detail: b.detail,
          meta: b.meta,
          info: b.info,
          sealed: b.sealed,
          calib: b.calib,
          manifestAvailable: b.manifestAvailable,
          manifestSize: b.manifestSize
        });
      } catch (e) {
        sendJson(res, 502, { ok: false, error: `读取会话元数据失败: ${e.message}` });
      }
      return true;
    }

    const mManifest = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/manifest$/.exec(p);
    if (mManifest && req.method === 'GET') {
      const board = await resolveBoard(mManifest[1]);
      if (!board) { sendJson(res, 404, { ok: false, error: '未找到指定板卡' }); return true; }
      try {
        const b = await getSessionBundle(board, mManifest[2]);
        if (!b.manifestBuffer) { res.writeHead(404, BOARD_CORS_HEADERS); res.end('No manifest'); return true; }
        res.writeHead(200, {
          ...BOARD_CORS_HEADERS,
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Length': String(b.manifestBuffer.length),
          'Cache-Control': 'private, max-age=300'
        });
        res.end(b.manifestBuffer);
      } catch (e) {
        sendJson(res, 502, { ok: false, error: `读取帧清单失败: ${e.message}` });
      }
      return true;
    }

    const mVideoIdx = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/videos\/([^/]+)\/index$/.exec(p);
    if (mVideoIdx && req.method === 'GET') {
      const board = await resolveBoard(mVideoIdx[1]);
      if (!board) { sendJson(res, 404, { ok: false, error: '未找到指定板卡' }); return true; }
      proxyStream(req, res, `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(mVideoIdx[2])}/videos/${encodeURIComponent(mVideoIdx[3])}/index`);
      return true;
    }

    const mVideo = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/videos\/([^/]+)$/.exec(p);
    if (mVideo && (req.method === 'GET' || req.method === 'HEAD')) {
      const board = await resolveBoard(mVideo[1]);
      if (!board) { res.writeHead(404, BOARD_CORS_HEADERS); res.end('Board not found'); return true; }
      proxyStream(req, res, `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(mVideo[2])}/videos/${encodeURIComponent(mVideo[3])}`);
      return true;
    }

    const mAudio = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/audio\/([^/]+)$/.exec(p);
    if (mAudio && (req.method === 'GET' || req.method === 'HEAD')) {
      const board = await resolveBoard(mAudio[1]);
      if (!board) { res.writeHead(404, BOARD_CORS_HEADERS); res.end('Board not found'); return true; }
      proxyStream(req, res, `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(mAudio[2])}/audio/${encodeURIComponent(mAudio[3])}`);
      return true;
    }

    const mTar = /^\/api\/boards\/([^/]+)\/sessions\/([^/]+)\/export\.tar$/.exec(p);
    if (mTar && (req.method === 'GET' || req.method === 'HEAD')) {
      const board = await resolveBoard(mTar[1]);
      if (!board) { res.writeHead(404, BOARD_CORS_HEADERS); res.end('Board not found'); return true; }
      proxyStream(req, res, `${board.baseUrl}/api/v1/sessions/${encodeURIComponent(mTar[2])}/export.tar`);
      return true;
    }

    sendJson(res, 404, { ok: false, error: '未知板卡接口' });
    return true;
  }

  return {
    discoverBoards,
    resolveBoard,
    listBoardSessions,
    getSessionBundle,
    downloadVideoToFile,
    handleRequest
  };
}
