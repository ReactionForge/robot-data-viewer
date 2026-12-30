/* NeoteAI offline viewer core: 3588 domain model, PAX TAR reader, fast CSV engine, worker pool, clock bus, i18n. */
(function (global) {
  'use strict';

  const ROLES = [
    { role: 'ego.camera', channel: 'third_view', slot: 6, group: 'main', arm: 0, label: 'overview' },
    { role: 'left_umi.fisheye', channel: 'left_wrist_view', slot: 2, group: 'main', arm: 1, label: 'wristLeft' },
    { role: 'left_umi.left_tactile', channel: 'left_wrist_left_tactile', slot: 0, group: 'tactile', arm: 1, label: 'tactileLL' },
    { role: 'left_umi.right_tactile', channel: 'left_wrist_right_tactile', slot: 1, group: 'tactile', arm: 1, label: 'tactileLR' },
    { role: 'right_umi.fisheye', channel: 'right_wrist_view', slot: 5, group: 'main', arm: 2, label: 'wristRight' },
    { role: 'right_umi.left_tactile', channel: 'right_wrist_left_tactile', slot: 3, group: 'tactile', arm: 2, label: 'tactileRL' },
    { role: 'right_umi.right_tactile', channel: 'right_wrist_right_tactile', slot: 4, group: 'tactile', arm: 2, label: 'tactileRR' }
  ];
  const ROLE_MAP = Object.create(null);
  ROLES.forEach((s, i) => { s.order = i; ROLE_MAP[s.role] = ROLE_MAP[s.channel] = ROLE_MAP[s.role.replace(/\./g, '_')] = s; });
  ROLE_MAP.ego_camera = ROLE_MAP['ego.camera'];

  function resolveRole(name) {
    const bare = String(name || '').replace(/^observation\.image\./i, '');
    if (ROLE_MAP[bare]) return ROLE_MAP[bare];
    const norm = bare.replace(/[._-]/g, '').toLowerCase();
    return ROLES.find(r => r.role.replace(/\./g, '') === norm || r.channel.replace(/_/g, '') === norm) || null;
  }
  const isOverviewKey = k => { const s = resolveRole(k); return s ? s.arm === 0 : !/(left|right)[_.]?(umi|wrist)/i.test(k) && /^(third_view)$|ego|fisheye|overview/i.test(k); };
  const isStereoSize = (w, h) => !!w && !!h && (Math.abs(w / h - 32 / 9) <= 0.4 || Math.abs(w / h - 8 / 3) <= 0.2);

  /* ── Helpers ───────────────────────────────────────────────────────────── */
  const $ = id => document.getElementById(id);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const positive = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  const safeFile = s => String(s || 'episode').replace(/\.tar$/i, '').replace(/[<>:"/\\|?*]/g, '_');
  const storeGet = (k, fb) => { try { const v = localStorage.getItem(k); return v == null ? fb : v; } catch { return fb; } };
  const storeSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const storeJson = (k, fb) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : fb; } catch { return fb; } };
  const storeSaveJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const k in props) {
      const v = props[k]; if (v == null) continue;
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else if (k === 'html') n.innerHTML = v;
      else if (k === 'on') for (const ev in v) n.addEventListener(ev, v[ev]);
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k === 'attrs') for (const a in v) n.setAttribute(a, v[a]);
      else n[k] = v;
    }
    for (const c of kids) if (c != null && c !== false) n.append(c);
    return n;
  }
  function safeBigIntDiff(a, b) {
    if (a == null || b == null) return NaN;
    const sa = String(a).trim(), sb = String(b).trim();
    if (/^-?\d+$/.test(sa) && /^-?\d+$/.test(sb)) return Number(BigInt(sa) - BigInt(sb));
    const na = Number(a), nb = Number(b);
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : NaN;
  }

  /* ── Streaming PAX / USTAR / GNU TAR Reader ────────────────────────────── */
  const BLOCK = 512, utf8 = new TextDecoder();
  const tarStr = b => { const e = b.indexOf(0); return utf8.decode(e === -1 ? b : b.subarray(0, e)); };
  function tarNum(b) {
    if (!b.length) return 0;
    if (b[0] & 0x80) {
      let v = BigInt(b[0] & 0x3f);
      for (let i = 1; i < b.length; i++) v = (v << 8n) | BigInt(b[i]);
      return Number(b[0] & 0x40 ? -v : v);
    }
    let val = 0, seen = false;
    for (let i = 0; i < b.length; i++) {
      if (b[i] === 0 || b[i] === 32) { if (seen) break; continue; }
      if (b[i] < 48 || b[i] > 55) return NaN;
      val = val * 8 + (b[i] - 48); seen = true;
    }
    return seen ? val : 0;
  }
  function parsePax(b) {
    const out = Object.create(null);
    for (let i = 0; i < b.length;) {
      const sp = b.indexOf(32, i); if (sp < 0) break;
      let len = 0;
      for (let k = i; k < sp; k++) { const c = b[k]; if (c < 48 || c > 57) { len = -1; break; } len = len * 10 + (c - 48); }
      if (len <= 0 || i + len <= sp || i + len > b.length) break;
      const rec = utf8.decode(b.subarray(sp + 1, i + len)); i += len;
      const eq = rec.indexOf('=');
      if (eq > 0) out[rec.slice(0, eq)] = rec.endsWith('\n') ? rec.slice(eq + 1, -1) : rec.slice(eq + 1);
    }
    return out;
  }
  function cleanTarPath(raw) {
    const out = [];
    for (const p of raw.replace(/\\/g, '/').replace(/^\.\//, '').split('/')) {
      if (!p || p === '.') continue;
      if (p === '..') return null;
      out.push(p);
    }
    return out.join('/');
  }
  async function readTar(file, onProgress) {
    const entries = [], total = file.size;
    let off = 0, longName = null, fPax = null, gPax = null, n = 0;
    while (off + BLOCK <= total) {
      const h = new Uint8Array(await file.slice(off, off + BLOCK).arrayBuffer());
      let zero = true; for (let z = 0; z < BLOCK; z++) if (h[z]) { zero = false; break; }
      if (zero) break;
      const type = String.fromCharCode(h[156] || 48);
      const pfx = tarStr(h.subarray(345, 500));
      const name = (pfx ? pfx + '/' : '') + tarStr(h.subarray(0, 100));
      let size = tarNum(h.subarray(124, 136));
      if (!'xgLK'.includes(type)) { const ps = fPax?.size ?? gPax?.size; if (ps !== undefined && /^\d+$/.test(ps)) size = Number(ps); }
      const dOff = off + BLOCK;
      if (!Number.isFinite(size) || size < 0 || dOff + size > total) throw new Error('TAR 头部损坏：成员 "' + name + '" 大小无效');
      if (type === 'L') longName = tarStr(new Uint8Array(await file.slice(dOff, dOff + size).arrayBuffer())).replace(/\n$/, '');
      else if (type === 'x') fPax = parsePax(new Uint8Array(await file.slice(dOff, dOff + size).arrayBuffer()));
      else if (type === 'g') gPax = Object.assign(gPax || Object.create(null), parsePax(new Uint8Array(await file.slice(dOff, dOff + size).arrayBuffer())));
      else if (type !== 'K') {
        if (type === '0' || type === '\0' || type === ' ' || type === '7') {
          const final = cleanTarPath(fPax?.path || gPax?.path || longName || name);
          if (final) entries.push({ name: final, size, type, blob: file.slice(dOff, dOff + size) });
        }
        longName = fPax = null;
      }
      off = dOff + Math.ceil(size / BLOCK) * BLOCK;
      if (onProgress && (++n & 15) === 0) onProgress(Math.min(1, off / total));
    }
    if (onProgress) onProgress(1);
    if (!entries.length) throw new Error('TAR 中没有找到任何文件');
    return entries;
  }

  /* ── Fast Zero-Copy CSV & Timing Engine ────────────────────────────────── */
  const colKey = h => h.toLowerCase().replace(/[\s-]+/g, '_');
  const parseNum = s => { if (s == null) return null; const t = s.trim(); if (!t) return null; const n = Number(t); return Number.isFinite(n) ? n : null; };
  const growF64 = (a, cap) => { const n = new Float64Array(cap); n.set(a); return n; };
  function sortPair(xs, ys, n, sorted) {
    let x = xs.subarray(0, n), y = ys.subarray(0, n);
    if (!sorted && n > 1) {
      const ord = Int32Array.from({ length: n }, (_, i) => i).sort((a, b) => x[a] - x[b]);
      const sx = new Float64Array(n), sy = new Float64Array(n);
      for (let i = 0; i < n; i++) { sx[i] = x[ord[i]]; sy[i] = y[ord[i]]; }
      x = sx; y = sy;
    }
    return [x, y];
  }
  function parseCsv(text) {
    const rows = [], len = text.length;
    for (let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0; pos < len;) {
      let nl = text.indexOf('\n', pos); if (nl === -1) nl = len;
      let end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (end > pos) {
        const line = text.slice(pos, end);
        if (line.indexOf('"') === -1) {
          const p = line.split(',').map(s => s.trim());
          if (p.some(Boolean)) rows.push(p);
        } else {
          let fEnd = end, q = 0;
          for (let i = pos; i < fEnd; i++) if (text.charCodeAt(i) === 34) q++;
          while ((q & 1) && nl < len) {
            nl = text.indexOf('\n', nl + 1); if (nl === -1) nl = len;
            fEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
            for (let i = end; i < fEnd; i++) if (text.charCodeAt(i) === 34) q++;
            end = fEnd;
          }
          const row = []; let field = '', inQ = false;
          for (let i = pos; i < fEnd; i++) {
            const c = text.charCodeAt(i);
            if (c === 34) { if (inQ && text.charCodeAt(i + 1) === 34) { field += '"'; i++; } else if (inQ || !field) inQ = !inQ; else field += '"'; }
            else if (c === 44 && !inQ) { row.push(field.trim()); field = ''; }
            else field += text[i];
          }
          if (inQ) throw new Error('Unclosed CSV field');
          row.push(field.trim());
          if (row.some(Boolean)) rows.push(row);
        }
      }
      pos = nl + 1;
    }
    return rows;
  }
  function timeColumn(headers) {
    const names = headers.map(colKey);
    let idx = names.findIndex(n => /^(?:(?:capture_|monotonic_|unix_)?timestamp|time|t|elapsed|relative_time)(?:_(?:ms|us|µs|μs|ns|s|sec|seconds))?$/.test(n));
    if (idx !== -1) return { index: idx, name: names[idx] };
    idx = names.findIndex(n => /^(?:frame(?:_?(?:index|idx|id|number|no))?|index)$/.test(n));
    return idx === -1 ? null : { index: idx, frame: true };
  }
  function timeReader(col, fps, sessionClock = false) {
    if (col.frame) return v => { const n = parseNum(v); return n === null || n < 0 || !Number.isInteger(n) || !fps ? null : { ms: 1000 * n / fps, clock: 'frame' }; };
    const nm = col.name, suf = nm.match(/_(ms|us|µs|μs|ns|s|sec|seconds)$/)?.[1];
    const sc = { ms: 1, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ns: 1e-6, s: 1000, sec: 1000, seconds: 1000 }[suf];
    const rel = /^(elapsed|relative_time)/.test(nm) || nm === 't' || nm.startsWith('t_'), hasTs = nm.includes('timestamp');
    return v => {
      const n = parseNum(v);
      if (n === null) { if (!v || v.indexOf('T') < 0) return null; const ms = Date.parse(v); return Number.isFinite(ms) ? { ms, clock: 'epoch' } : null; }
      const mag = Math.abs(n), ms = n * (sc || (mag >= 1e17 ? 1e-6 : mag >= 1e14 ? 1e-3 : mag >= 1e11 ? 1 : 1000));
      if (!Number.isFinite(ms)) return null;
      const clock = rel ? 'relative' : ms >= 946684800000 && ms < 4102444800000 ? 'epoch' : sessionClock && nm === 'timestamp_ms' ? 'session' : hasTs ? 'capture' : 'relative';
      return clock === 'session' && ms < 0 ? null : { ms, clock };
    };
  }
  const quantile = (a, q) => !a.length ? null : a[Math.floor((a.length - 1) * q)] + (a[Math.ceil((a.length - 1) * q)] - a[Math.floor((a.length - 1) * q)]) * ((a.length - 1) * q % 1);

  function scanUnquotedRows(text, start, maxCol, onRow) {
    const len = text.length, st = new Int32Array(maxCol + 1), en = new Int32Array(maxCol + 1);
    for (let p = start; p < len;) {
      let nl = text.indexOf('\n', p); if (nl === -1) nl = len;
      const le = nl > p && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (le > p) {
        let ci = 0, cs = p;
        while (ci <= maxCol && cs <= le) {
          const cm = text.indexOf(',', cs), ce = cm === -1 || cm > le ? le : cm;
          st[ci] = cs; en[ci] = ce; ci++;
          if (cm === -1 || cm >= le) break;
          cs = cm + 1;
        }
        onRow(st, en, ci);
      }
      p = nl + 1;
    }
  }
  function readTiming(text, nominal, schema = null) {
    const pos0 = text.charCodeAt(0) === 0xfeff ? 1 : 0, nl = text.indexOf('\n', pos0);
    const hdrEnd = nl === -1 ? text.length : (nl > pos0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
    const headers = hdrEnd > pos0 ? text.slice(pos0, hdrEnd).split(',').map(s => s.trim().replace(/^"|"$/g, '')) : [];
    const col = timeColumn(headers), dataStart = nl === -1 ? text.length : nl + 1;
    const keepText = headers.length > 2 || (headers.length === 2 && !headers.some(h => colKey(h) === 'is_new'));
    if (!col || col.frame) return { table: { headers, text: keepText ? text : null }, timing: null };

    const sample = [];
    for (let p = dataStart; p < text.length && sample.length < 120;) {
      let e = text.indexOf('\n', p); if (e === -1) e = text.length;
      const le = e > p && text.charCodeAt(e - 1) === 13 ? e - 1 : e;
      if (le > p) {
        const line = text.slice(p, le), v = parseNum(col.index === 0 ? (line.indexOf(',') < 0 ? line : line.slice(0, line.indexOf(','))) : line.split(',')[col.index]);
        if (v !== null) sample.push(v);
      }
      p = e + 1;
    }
    const ds = []; for (let i = 1; i < sample.length; i++) if (sample[i] > sample[i - 1]) ds.push(sample[i] - sample[i - 1]);
    ds.sort((a, b) => a - b);
    const med = quantile(ds, 0.5), expNom = nominal ? 1000 / nominal : null;
    const legacyMs = !schema && col.name === 'timestamp_ms' && ds.length >= 3 && med >= 1e6 && (expNom ? Math.abs(med / 1e6 / expNom - 1) < 0.5 : med >= 4e6 && med <= 250e6);
    const effCol = legacyMs ? { ...col, name: 'timestamp_ns' } : col, reader = timeReader(effCol, null, !!schema);
    const fIdx = schema ? headers.findIndex(h => colKey(h) === 'is_new') : -1;
    const flags = fIdx !== -1 ? { captured: 0, synthetic: 0, dropped: 0, unknown: 0 } : null;

    let cap = Math.max(64, Math.ceil((text.length - dataStart) / 14)), pLen = 0, fLen = 0, sorted = true;
    let px = new Float64Array(cap), py = new Float64Array(cap), fwd = new Float64Array(cap);
    let first = null, clock = null, prev = null, endMs = null, valid = 0, invalid = 0, duplicates = 0, reversed = 0;
    const feed = (tsStr, flStr) => {
      if (flags) { const f = flStr?.trim(); flags[f === '1' ? 'captured' : f === '2' ? 'synthetic' : f === '0' ? 'dropped' : 'unknown']++; }
      const st = reader(tsStr);
      if (!st || (clock !== null && st.clock !== clock)) { invalid++; return; }
      const ms = st.ms; if (first === null) { first = ms; clock = st.clock; }
      valid++; if (endMs === null || ms > endMs) endMs = ms;
      if (prev !== null && Number.isFinite(ms - prev)) {
        const iv = ms - prev;
        if (pLen === cap) { cap *= 2; px = growF64(px, cap); py = growF64(py, cap); fwd = growF64(fwd, cap); }
        if (pLen > 0 && ms < px[pLen - 1]) sorted = false;
        px[pLen] = ms; py[pLen] = iv; pLen++;
        if (iv > 0) fwd[fLen++] = iv; else if (iv === 0) duplicates++; else reversed++;
      }
      prev = ms;
    };
    if (text.indexOf('"', dataStart) === -1) {
      scanUnquotedRows(text, dataStart, Math.max(col.index, fIdx), (st, en, ci) => {
        if (col.index < ci) feed(text.slice(st[col.index], en[col.index]), fIdx >= 0 && fIdx < ci ? text.slice(st[fIdx], en[fIdx]) : '');
      });
    } else for (const r of parseCsv(text).slice(1)) feed(r[col.index], fIdx >= 0 ? r[fIdx] : '');

    const fwdS = fwd.subarray(0, fLen).sort(), median = quantile(fwdS, 0.5), expected = nominal ? 1000 / nominal : median;
    let gaps = null; if (expected) { gaps = 0; for (let i = 0; i < fLen; i++) if (fwdS[i] > expected * 1.5) gaps++; }
    const [x, y] = sortPair(px, py, pLen, sorted);
    const timing = { first, clock, end: endMs, x, y, length: pLen, valid, invalid, duplicates, reversed, median, expected, gaps, legacyMs, p95: quantile(fwdS, 0.95), max: fLen ? fwdS[fLen - 1] : null, hz: median ? 1000 / median : null };
    if (flags) timing.flags = flags;
    return { table: { headers, text: keepText ? text : null, column: legacyMs ? effCol : null }, timing };
  }

  function readSignals(src, name, fps, clock, origin, sessionClock = false, relStart = 0) {
    const isStr = typeof src === 'string', text = isStr ? src : src.text;
    let headers = isStr ? null : src.headers, rows = isStr ? null : src.rows, dataStart = 0;
    if (!rows && text) {
      const s0 = text.charCodeAt(0) === 0xfeff ? 1 : 0, nl = text.indexOf('\n', s0);
      const end = nl === -1 ? text.length : (nl > s0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl);
      if (!headers) headers = text.slice(s0, end).split(',').map(s => s.trim().replace(/^"|"$/g, ''));
      dataStart = nl === -1 ? text.length : nl + 1;
    }
    if (!headers?.length) return [];
    const col = (!isStr && src.column) || timeColumn(headers); if (!col) return [];
    const reader = timeReader(col, fps, sessionClock), sIdx = headers.findIndex(h => colKey(h) === 'source_id');
    const cols = headers.map((l, i) => ({ label: l, index: i })).filter(c => c.label && c.index !== col.index && c.index !== sIdx && !/^(?:index|is_new|host_timestamp_ns|frame(?:_?(?:index|idx|id|number|no))?)$/.test(colKey(c.label)));
    if (!cols.length) return [];
    const est = text ? Math.max(64, Math.ceil((text.length - dataStart) / 48)) : Math.max(64, rows.length);
    const groups = new Map();
    const getG = (source, st) => {
      let g = groups.get(source);
      if (!g) {
        const anc = st.clock === 'session' || (origin !== null && st.clock === clock);
        const base = st.clock === 'session' || st.clock === 'frame' ? 0 : anc ? origin : st.ms;
        g = { base, anc, clock: st.clock, sigs: cols.map(c => ({ label: c.label, index: c.index, x: new Float64Array(est), y: new Float64Array(est), len: 0, cap: est, min: Infinity, max: -Infinity, sum: 0, sorted: true })) };
        groups.set(source, g);
      }
      return g;
    };
    const push = (sig, sec, v) => {
      const n = sig.len;
      if (n === sig.cap) { sig.cap *= 2; sig.x = growF64(sig.x, sig.cap); sig.y = growF64(sig.y, sig.cap); }
      if (n > 0 && sec < sig.x[n - 1]) sig.sorted = false;
      sig.x[n] = sec; sig.y[n] = v; sig.len = n + 1;
      if (v < sig.min) sig.min = v; if (v > sig.max) sig.max = v; sig.sum += v;
    };
    if (!rows && text && text.indexOf('"', dataStart) === -1) {
      scanUnquotedRows(text, dataStart, Math.max(col.index, sIdx, ...cols.map(c => c.index)), (st, en, ci) => {
        if (col.index >= ci) return;
        const stamp = reader(text.slice(st[col.index], en[col.index])); if (!stamp) return;
        const g = getG(sIdx >= 0 && sIdx < ci ? text.slice(st[sIdx], en[sIdx]).trim() : '', stamp);
        if (stamp.clock !== g.clock) return;
        const sec = (stamp.ms - g.base) / 1000 + (g.anc ? 0 : relStart); if (!Number.isFinite(sec)) return;
        for (let k = 0; k < g.sigs.length; k++) {
          const sig = g.sigs[k], idx = sig.index;
          if (idx >= ci || st[idx] === en[idx]) continue;
          const v = Number(text.slice(st[idx], en[idx]));
          if (Number.isFinite(v)) push(sig, sec, v);
        }
      });
    } else {
      for (const r of rows || parseCsv(text).slice(1)) {
        const stamp = reader(r[col.index]); if (!stamp) continue;
        const g = getG(sIdx >= 0 ? (r[sIdx] || '') : '', stamp);
        if (stamp.clock !== g.clock) continue;
        const sec = (stamp.ms - g.base) / 1000 + (g.anc ? 0 : relStart); if (!Number.isFinite(sec)) continue;
        for (const sig of g.sigs) { const v = parseNum(r[sig.index]); if (v !== null) push(sig, sec, v); }
      }
    }
    const out = [];
    for (const [source, g] of groups) for (const sig of g.sigs) {
      if (!sig.len) continue;
      const [x, y] = sortPair(sig.x, sig.y, sig.len, sig.sorted);
      out.push({ label: sig.label, index: sig.index, name, source, clock: g.clock, anchored: g.anc, x, y, length: sig.len, min: sig.min, max: sig.max, mean: sig.sum / sig.len });
    }
    return out;
  }

  function alignChannels(channels) {
    const meas = channels.filter(c => c.timing?.first != null);
    const ref = ['session', 'epoch', 'capture'].map(clock => ({ clock, ch: meas.filter(c => c.timing.clock === clock) })).sort((a, b) => b.ch.length - a.ch.length)[0];
    const ok = ref.ch.length > 0 && (ref.clock !== 'capture' || ref.ch.some(c => c.timing.first !== 0));
    const origin = !ok ? null : ref.clock === 'session' ? 0 : Math.min(...ref.ch.map(c => c.timing.first));
    for (const c of channels) c.offset = origin !== null && ref.ch.includes(c) ? (c.timing.first - origin) / 1000 : null;
    return { origin, clock: ok ? ref.clock : null, measured: meas.length };
  }

  function parseTactileForceCsv(text, expectedFrames = 0, meta = {}) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const clean = text.replace(/^\uFEFF/, '');
    const nl = clean.indexOf('\n');
    const hdrLine = (nl >= 0 ? clean.slice(0, nl) : clean).replace(/\r$/, '');
    const headers = hdrLine.split(',').map(h => h.trim().toLowerCase());
    const idxOf = (...names) => { for (const nm of names) { const j = headers.indexOf(nm); if (j >= 0) return j; } return -1; };
    const iFrame = idxOf('frame', 'frame_index', 'video_frame_index');
    const iFx = idxOf('fx'), iFy = idxOf('fy'), iFz = idxOf('fz'), iShear = idxOf('shear', 'shear_n', 'ft');
    const iValid = idxOf('valid'), iPreset = idxOf('preset'), iTime = idxOf('time_s', 'timestamp_ms');
    if (iFz < 0 && iShear < 0 && iFx < 0 && iFy < 0) return null;
    const rows = [];
    let maxFrame = Math.max(0, (Number(expectedFrames) || 0) - 1);
    let preset = meta.preset || '';
    let seq = 0;
    const lines = nl >= 0 ? clean.slice(nl + 1).split(/\r?\n/) : [];
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li].trim();
      if (!line) continue;
      const cols = line.split(',');
      const num = idx => { if (idx < 0) return NaN; const s = cols[idx]?.trim(); return s ? Number(s) : NaN; };
      const f = iFrame >= 0 ? Math.round(num(iFrame)) : seq;
      seq++;
      if (!Number.isFinite(f) || f < 0) continue;
      const fx = num(iFx), fy = num(iFy), fz = num(iFz);
      let shear = num(iShear);
      if (!Number.isFinite(shear) && Number.isFinite(fx) && Number.isFinite(fy)) shear = Math.hypot(fx, fy);
      const vRaw = num(iValid);
      const valid = iValid >= 0 && Number.isFinite(vRaw) ? (vRaw ? 1 : 0) : 1;
      if (!preset && iPreset >= 0 && cols[iPreset]) preset = cols[iPreset].trim();
      if (f > maxFrame) maxFrame = f;
      rows.push([f, fx, fy, fz, shear, valid]);
    }
    if (!rows.length) return null;
    const len = maxFrame + 1;
    const fx = new Float32Array(len).fill(NaN);
    const fy = new Float32Array(len).fill(NaN);
    const fz = new Float32Array(len).fill(NaN);
    const shear = new Float32Array(len).fill(NaN);
    const valid = new Uint8Array(len);
    let validCount = 0, peakFz = 0, peakShear = 0;
    for (let k = 0; k < rows.length; k++) {
      const [f, x, y, z, s, v] = rows[k];
      fx[f] = x; fy[f] = y; fz[f] = z; shear[f] = s; valid[f] = v;
      if (v) {
        validCount++;
        if (Number.isFinite(z)) peakFz = Math.max(peakFz, Math.abs(z));
        if (Number.isFinite(s)) peakShear = Math.max(peakShear, Math.abs(s));
      }
    }
    return {
      length: len, count: rows.length, validCount, fx, fy, fz, shear, valid,
      peakFz, peakShear, preset: preset || 'best4',
      source: meta.source || (iTime >= 0 ? 'csv' : 'infer'),
      bgStart: meta.bgStart ?? 0,
      zeroWarning: !!meta.zeroWarning,
      csv: text
    };
  }
  const lowerBound = (a, v) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >>> 1; if (a[m] < v) lo = m + 1; else hi = m; } return lo; };
  const csvText = rows => rows.map(r => r.map(v => { if (v == null) return ''; let s = String(v); if (typeof v === 'string' && /^[\s\r\n]*[=+@-]/.test(s)) s = "'" + s; return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',')).join('\r\n') + '\r\n';

  /* ── 3588 Metadata & Dataset Normalization ─────────────────────────────── */
  function parseTrackerInfo(calib) {
    if (!calib || typeof calib !== 'object') return null;
    const cal = calib.calibration && typeof calib.calibration === 'object' ? calib.calibration : null;
    const picoCal = calib.pico_calibration && typeof calib.pico_calibration === 'object' ? calib.pico_calibration : null;
    const bindings = calib.bindings && typeof calib.bindings === 'object' ? calib.bindings : null;
    const serialHint = [bindings?.left, bindings?.right, calib.reference_serial, cal?.reference_serial, picoCal?.reference_serial].filter(Boolean).join(' ');
    const isPico = calib.provider === 'pico' || calib.coordinate_frame === 'pico_raw_meters_xyzw' || cal?.source === 'pico_episode_v1' || !!picoCal || /pico/i.test(serialHint);
    const activeCal = isPico ? (picoCal || cal) : cal;
    return {
      provider: isPico ? 'pico' : (calib.provider || 'vive'),
      isPico,
      isOpenXR: isPico || calib.coordinate_frame === 'pico_raw_meters_xyzw',
      coordinateFrame: calib.coordinate_frame || (isPico ? 'pico_raw_meters_xyzw' : 'right_handed_z_up'),
      calibrated: Boolean(activeCal?.calibrated),
      originArm: activeCal?.origin_arm || calib.origin_arm || '',
      referenceSerial: activeCal?.reference_serial || calib.reference_serial || '',
      bindings,
      boundChannels: Array.isArray(calib.bound_channels) ? calib.bound_channels : [],
      picoState: calib.pico_state || null,
      picoEpisodeId: calib.pico_episode_id || null,
      calibration: activeCal,
      raw: calib
    };
  }
  function parsePoseCsvDataset(leftText, rightText, fallbackFps = 30) {
    const parseSide = text => {
      if (!text) return null;
      const rows = parseCsv(text);
      if (rows.length < 2) return null;
      const hdr = rows[0].map(colKey);
      const col = (...names) => names.map(n => hdr.indexOf(n)).find(i => i >= 0) ?? -1;
      const iT = col('timestamp_ms', 'receipt_ns', 'time_s', 't');
      const iX = col('pos_x', 'x', 'px'), iY = col('pos_y', 'y', 'py'), iZ = col('pos_z', 'z', 'pz');
      const iQX = col('rot_qx', 'qx'), iQY = col('rot_qy', 'qy'), iQZ = col('rot_qz', 'qz'), iQW = col('rot_qw', 'qw');
      const iVal = col('valid', 'tracker_valid'), iStat = col('status'), iMode = col('tracking_mode'), iSrc = col('source_id', 'name', 'serial');
      if (iT < 0 || iX < 0 || iY < 0 || iZ < 0) return null;
      const isNs = hdr[iT] === 'receipt_ns', isSec = hdr[iT] === 'time_s' || hdr[iT] === 't';
      const pts = []; let name = null, isPico = false;
      for (let r = 1; r < rows.length; r++) {
        const row = rows[r];
        if (iStat >= 0 && row[iStat] && row[iStat].trim() !== 'pose') continue;
        const tv = parseNum(row[iT]); if (tv === null) continue;
        const tSec = isNs ? tv / 1e9 : isSec ? tv : tv / 1e3;
        const x = parseNum(row[iX]), y = parseNum(row[iY]), z = parseNum(row[iZ]);
        const valid = (iVal < 0 || row[iVal] === '' || row[iVal] === '1' || row[iVal] === 'true') && x !== null && y !== null && z !== null;
        const qx = iQX >= 0 ? parseNum(row[iQX]) : null, qy = iQY >= 0 ? parseNum(row[iQY]) : null;
        const qz = iQZ >= 0 ? parseNum(row[iQZ]) : null, qw = iQW >= 0 ? parseNum(row[iQW]) : null;
        const mode = iMode >= 0 ? (row[iMode] || '').trim() : '';
        const src = iSrc >= 0 ? (row[iSrc] || '').trim() : '';
        if (!name && src) name = src;
        if (mode === 'pico_pose' || /pico/i.test(src) || isNs) isPico = true;
        pts.push({ tSec, valid, pos: valid ? [x, y, z] : null, quat: valid && qx !== null && qy !== null && qz !== null && qw !== null ? [qx, qy, qz, qw] : null, dr: mode === 'imu_dr', interp: mode === 'interpolated' });
      }
      if (!pts.length) return null;
      pts.sort((a, b) => a.tSec - b.tSec);
      return { pts, name, isPico };
    };
    const l = parseSide(leftText), r = parseSide(rightText);
    if (!l && !r) return null;
    const base = (l && (!r || l.pts.length >= r.pts.length)) ? l.pts : r.pts;
    const n = base.length, t0 = Math.min(l ? l.pts[0].tSec : Infinity, r ? r.pts[0].tSec : Infinity);
    const timeSec = new Float64Array(n), frameIndex = new Int32Array(n);
    for (let i = 0; i < n; i++) { timeSec[i] = base[i].tSec - t0; frameIndex[i] = i; }
    const poseValidMask = { left: new Uint8Array(n), right: new Uint8Array(n) };
    const pose = {};
    const poseTotalDistM = { left: 0, right: 0 }, posePeakSpeedMps = { left: 0, right: 0 };
    const poseTrace = {}, poseGaps = {};
    let poseLeft = 0, poseRight = 0, poseDr = 0;
    for (const [side, src] of [['left', l], ['right', r]]) {
      const pos = new Float32Array(n * 3).fill(NaN), quat = new Float32Array(n * 4).fill(NaN);
      const cum = new Float32Array(n), spd = new Float32Array(n).fill(NaN), seg = new Int32Array(n).fill(-1);
      const drMask = new Uint8Array(n), interpMask = new Uint8Array(n);
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      const trace = [];
      if (src) {
        const sp = src.pts; let j = 0, dist = 0, peak = 0, segId = 0, prevI = -1;
        for (let i = 0; i < n; i++) {
          const tgt = timeSec[i] + t0;
          while (j + 1 < sp.length && Math.abs(sp[j + 1].tSec - tgt) <= Math.abs(sp[j].tSec - tgt)) j++;
          const pt = sp[j];
          const ok = pt && pt.valid && Math.abs(pt.tSec - tgt) <= 0.12;
          if (!ok) { if (prevI >= 0) { segId++; prevI = -1; } cum[i] = dist; continue; }
          poseValidMask[side][i] = 1;
          pos.set(pt.pos, i * 3);
          if (pt.quat) {
            const ln = Math.hypot(pt.quat[0], pt.quat[1], pt.quat[2], pt.quat[3]);
            if (ln > 0) quat.set([pt.quat[0] / ln, pt.quat[1] / ln, pt.quat[2] / ln, pt.quat[3] / ln], i * 4);
          }
          drMask[i] = pt.dr ? 1 : 0; interpMask[i] = pt.interp ? 1 : 0;
          if (pt.dr) poseDr++;
          if (side === 'left') poseLeft++; else poseRight++;
          const [x, y, z] = pt.pos;
          if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; if (z < mnz) mnz = z; if (z > mxz) mxz = z;
          if (prevI >= 0) {
            const po = prevI * 3, st = Math.hypot(x - pos[po], y - pos[po + 1], z - pos[po + 2]), dt = timeSec[i] - timeSec[prevI];
            dist += st;
            if (dt > 0) { const v = st / dt; spd[i] = v; if (v > peak && st <= 0.5) peak = v; }
            trace.push(pos[po], pos[po + 1], pos[po + 2], x, y, z);
          } else spd[i] = 0;
          prevI = i; cum[i] = dist; seg[i] = segId;
        }
        poseTotalDistM[side] = dist; posePeakSpeedMps[side] = peak;
      }
      pose[side] = { position: pos, quaternion: quat, cumulativeM: cum, speedMps: spd, segment: seg, drMask, interpMask };
      poseTrace[side] = { position: Float32Array.from(trace), angle: new Float32Array(trace.length / 3).fill(NaN), min: Number.isFinite(mnx) ? [mnx, mny, mnz] : null, max: Number.isFinite(mxx) ? [mxx, mxy, mxz] : null, angleMin: null, angleMax: null };
      poseGaps[side] = [];
      if (src) {
        for (let i = 0; i < n;) {
          if (poseValidMask[side][i]) { i++; continue; }
          const f = i; while (i < n && !poseValidMask[side][i]) i++;
          poseGaps[side].push({ from: f, to: i - 1, start: timeSec[f], end: i < n ? timeSec[i] : timeSec[n - 1] });
        }
      }
    }
    const elapsed = n > 1 ? timeSec[n - 1] - timeSec[0] : 0;
    const fps = n > 1 && elapsed > 0 ? (n - 1) / elapsed : fallbackFps;
    const duration = Math.max(1e-3, elapsed + 1 / fps);
    let poseJumpCount = 0, maxPoseStepM = 0; const poseJumpFrames = [];
    for (let i = 1; i < n; i++) {
      let jmp = false; const dt = timeSec[i] - timeSec[i - 1];
      for (const side of ['left', 'right']) {
        const pm = poseValidMask[side], pos = pose[side].position;
        if (pm[i] && pm[i - 1]) {
          const o = i * 3, st = Math.hypot(pos[o] - pos[o - 3], pos[o + 1] - pos[o - 2], pos[o + 2] - pos[o - 1]);
          if (st > maxPoseStepM) maxPoseStepM = st;
          if (dt > 0 && st > 0.15 && st / dt > 3) jmp = true;
        }
      }
      if (jmp) { poseJumpCount++; if (poseJumpFrames.length < 50) poseJumpFrames.push(i); }
    }
    const poseNames = { left: l?.name || null, right: r?.name || null };
    const isPicoPose = Boolean(l?.isPico || r?.isPico);
    const emptyGrip = () => ({ angleDeg: new Float32Array(n).fill(NaN), buttonPressed: new Uint8Array(n), flags: new Uint8Array(n) });
    return {
      isCsvFallback: true,
      timeSec, frameIndex, pose, poseValidMask, poseTrace, poseGaps, poseNames, isPicoPose,
      grippers: { umi_left: emptyGrip(), umi_right: emptyGrip() },
      imu: { hasOrientation: false, orientation: new Float32Array(0), accelNorm: new Float32Array(0), ax: new Float32Array(0), ay: new Float32Array(0), az: new Float32Array(0), flags: new Uint8Array(0) },
      summary: {
        frames: n, duration, fps, poseEnabled: poseLeft > 0 || poseRight > 0, poseLeftEnabled: poseLeft > 0, poseRightEnabled: poseRight > 0,
        count: { poseLeft, poseRight, poseMissing: 0, poseDr }, poseJumpCount, maxPoseStepM, poseJumpFrames,
        poseNames, isPicoPose, poseTotalDistM, posePeakSpeedMps, meanAccelNorm: null
      }
    };
  }
  function parseSessionMeta(meta, info, sealed, calib) {
    const cameras = Object.create(null);
    const add = (k, r) => { if (!k || !r) return; const sp = resolveRole(k); cameras[k] = r; if (sp) cameras[sp.role] = cameras[sp.channel] = r; };
    if (meta?.modalities) for (const k in meta.modalities) { const m = meta.modalities[k]; add(k.replace(/^observation\.image\./i, ''), { hz: positive(m.hz_nominal ?? m.fps), rawHz: positive(m.raw_hz_nominal), frames: positive(m.frames) }); }
    const list = info?.cameras || meta?.cameras;
    if (Array.isArray(list)) for (const c of list) add(c.role, { role: c.role, required: c.required !== false, hz: positive(c.media_fps ?? c.mp4_fps ?? c.encoded_fps ?? info?.output_fps ?? meta?.output_fps), rawHz: positive(c.raw_fps), frames: positive(c.media_samples ?? c.mp4_frames ?? c.real_frames), realFrames: c.real_frames, syntheticFrames: c.synthetic_frames ?? c.filled_frames, droppedFrames: c.dropped_frames, ptsOffsetMs: c.pts_offset_ms });
    const triggerHz = positive(info?.trigger_hz ?? meta?.trigger_hz), outputFps = positive(info?.output_fps ?? meta?.output_fps ?? meta?.fps_config ?? meta?.fps);
    const align = info?.camera_alignment || meta?.camera_alignment || null;
    const validForTraining = typeof info?.valid_for_training === 'boolean' ? info.valid_for_training : typeof meta?.valid_for_training === 'boolean' ? meta.valid_for_training : typeof sealed?.valid_for_training === 'boolean' ? sealed.valid_for_training : null;
    const resolvedCalib = calib || info?.tracker_calibration || meta?.tracker_calibration || null;
    return {
      cameras, triggerHz, outputFps, align, syncLimitMs: align?.max_allowed_span_ns ? align.max_allowed_span_ns / 1e6 : null,
      validForTraining, qualityLabels: info?.quality?.labels || meta?.quality?.labels || [],
      cadence: triggerHz && outputFps ? triggerHz + '→' + outputFps : null, rfWindow: info?.rf_window || meta?.rf_window || null,
      sealStatus: sealed?.status || null, trackerCalib: resolvedCalib, trackerInfo: parseTrackerInfo(resolvedCalib),
      is3588V3: info?.schema === 'refactor.k7c.dataset.v1' || !!align?.max_allowed_span_ns || Array.isArray(list)
    };
  }

  /* ── Manifest Worker Pool & Clock Bus ──────────────────────────────────── */
  const bits = Object.freeze({ SYNC_FAIL: 1, SYNC_WARN: 2, SYNTHETIC: 4, SEQUENCE: 8, CAMERA: 16, GRIPPER: 32, IMU: 64, POSE: 128, BUTTON: 256 });
  const sensorFlags = Object.freeze({ PRESENT: 1, VALID: 2, GAP: 4, INTERPOLATED: 8, ENCODER: 16, LATE: 32, INVALID: 64, RAW: 128 });
  const defaults = Object.freeze({ warnMs: 1, failMs: 10, gripperMs: 15, imuMs: 25, syntheticPct: 1 });
  const MAX_POOL = Math.min(4, Math.max(2, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 2));
  const pool = []; let workerUrl = null;
  const acquireW = () => pool.length ? pool.pop() : new Worker(workerUrl || (workerUrl = URL.createObjectURL(new Blob([global.ManifestWorkerSource], { type: 'text/javascript' }))), { name: 'neoteai-manifest' });
  const releaseW = (w, drop) => { if (!w) return; w.onmessage = w.onerror = w.onmessageerror = null; if (drop || pool.length >= MAX_POOL) w.terminate(); else pool.push(w); };
  if (typeof addEventListener === 'function') addEventListener('pagehide', e => { if (!e.persisted) { while (pool.length) pool.pop().terminate(); if (workerUrl) { URL.revokeObjectURL(workerUrl); workerUrl = null; } } });

  const manifestEntry = entries => entries.find(e => /(?:^|\/)meta\/global_frame_manifest\.jsonl$/i.test(e.name.replace(/\\/g, '/'))) || entries.find(e => /(?:^|\/)global_frame_manifest\.jsonl$/i.test(e.name.replace(/\\/g, '/'))) || null;
  function loadThresholds() {
    const s = storeJson('rdv.qa.thresholds', {}), v = { ...defaults };
    for (const k in v) if (Number.isFinite(s[k]) && s[k] > 0) v[k] = s[k];
    if (s.syntheticPct === 0) v.syntheticPct = 0;
    return v.warnMs > v.failMs ? { ...defaults } : { ...v, syntheticPct: Math.min(100, v.syntheticPct) };
  }
  function run(blob, { thresholds = loadThresholds(), summaryOnly = false, fps = 30, signal } = {}) {
    return new Promise((res, rej) => {
      if (signal?.aborted) { rej(signal.reason); return; }
      let w; try { w = acquireW(); } catch (e) { rej(e); return; }
      const done = (drop, fn, arg) => { signal?.removeEventListener('abort', onA); releaseW(w, drop); w = null; fn(arg); };
      const onA = () => done(true, rej, signal.reason);
      signal?.addEventListener('abort', onA, { once: true });
      w.onmessage = ({ data }) => data.error ? done(false, rej, new Error(data.error)) : done(false, res, data);
      w.onerror = ev => { ev.preventDefault(); done(true, rej, new Error(ev.message || 'Manifest worker failed')); };
      w.onmessageerror = () => done(true, rej, new Error('Unable to transfer manifest columns'));
      try { w.postMessage({ blob, thresholds, summaryOnly, fps }); } catch (e) { done(true, rej, e); }
    });
  }
  function cameraKey(d, name) {
    if (!d) return null;
    if (d.cameraKeys.includes(name)) return name;
    const sp = resolveRole(name);
    if (sp) { if (d.cameraKeys.includes(sp.role)) return sp.role; if (d.cameraKeys.includes(sp.channel)) return sp.channel; }
    const norm = name.replace(/^observation\.image\./i, '').replace(/[._-]/g, '').toLowerCase();
    return d.cameraKeys.find(k => k.replace(/^observation\.image\./i, '').replace(/[._-]/g, '').toLowerCase() === norm) ?? null;
  }
  const nearest = (d, t) => { const v = d.timeSec; if (!v.length) return -1; const i = lowerBound(v, t); return i === 0 || i === v.length ? Math.min(i, v.length - 1) : (t - v[i - 1] <= v[i] - t ? i - 1 : i); };
  const frameAtTime = (d, t) => { const v = d.timeSec; if (!v.length) return -1; const i = lowerBound(v, t); return v[i] === t ? i : Math.max(0, i - 1); };
  const mediaTime = (d, i) => d.timeSec[i] - d.timeSec[0];
  const annotationKey = ep => (ep.identity || ep.source.replace(/\.tar$/i, '')) + ':' + ep.qa.key;
  const rawAt = (d, i) => !d?.raw?.buffer || i < 0 || i >= d.timeSec.length ? null : JSON.parse(utf8.decode(new Uint8Array(d.raw.buffer, d.raw.start[i], d.raw.end[i] - d.raw.start[i])));
  function clock() {
    const subs = new Set(), ev = { data: null, index: -1, time: 0, playing: false, exact: true };
    let lastD = null, rIdx = -1, rCache = null;
    return {
      get current() { return ev; },
      publish(data, time, playing, exact, index) {
        if (lastD !== data) { lastD = data; rIdx = -1; rCache = null; }
        ev.data = data; ev.index = data ? (index ?? (playing ? frameAtTime : nearest)(data, time + data.timeSec[0])) : -1;
        ev.time = time; ev.playing = playing; ev.exact = exact;
        for (const fn of subs) fn(ev);
      },
      subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
      raw(i = ev.index) { if (!ev.data || i < 0 || i >= ev.data.timeSec.length) return null; if (i !== rIdx) { rCache = rawAt(ev.data, i); rIdx = i; } return rCache; }
    };
  }

  /* ── Unified Bilingual Strings (zh / en) ───────────────────────────────── */
  const ViewerStrings = {
    offline: ['本地离线', 'Offline'], openFolder: ['打开文件夹', 'Open folder'], openTar: ['导入 TAR', 'Import TAR'],
    chooseTar: ['选择 TAR 文件', 'Choose TAR files'], sessions: ['录制会话', 'Recordings'], search: ['查找会话', 'Find recording'],
    shortcuts: ['键盘快捷键', 'Shortcuts'], privacy: ['文件仅在当前浏览器读取', 'Files stay local'],
    sidebarToggle: ['切换侧栏', 'Toggle sidebar'], toggleTheme: ['切换主题', 'Toggle theme'],
    noSessions: ['导入的录制会显示在这里。', 'Imported recordings appear here.'], noMatches: ['没有匹配的会话。', 'No matching recordings.'],
    welcomeTitle: ['NeoteAI 录制分析工作台', 'NeoteAI Recording Workspace'],
    welcomeDesc: ['多路相机同步回放、时间同步质检、触觉热力与 3D 轨迹分析。', 'Multi-camera playback, sync QA, tactile heatmaps and 3D diagnostics.'],
    startTitle: ['打开一段录制', 'Open a recording'], startDesc: ['拖入设备导出的 .tar，或打开已解压的会话目录。', 'Drop device-exported .tar files or open an extracted folder.'],
    featureVideo: ['多路同步回放', 'Multi-camera playback'], featureVideoDesc: ['支持双目拆分、双腕鱼眼与触觉热力差分。', 'Stereo split, dual wrist fisheye and tactile heatmaps.'],
    featureTiming: ['时间同步质检', 'Sync & timing QA'], featureTimingDesc: ['自动统计每帧最大时间差、跳帧补帧与训练可用性。', 'Auto per-frame sync spread, drops, fills and training checks.'],
    featureSignals: ['联动曲线与 3D 空间', 'Linked plots & 3D space'], featureSignalsDesc: ['夹爪、IMU 与机械臂轨迹同步缩放，异常一键跳转。', 'Synchronized gripper, IMU and pose plots with anomaly jump.'],
    closeSession: ['关闭会话', 'Close'], cameraViews: ['相机回放', 'Cameras'], analysis: ['数据分析', 'Analysis'],
    allCameras: ['全部', 'All'], mainCameras: ['主相机', 'Main'], tactileCameras: ['触觉', 'Tactile'], custom: ['自定义', 'Custom'],
    layout: ['布局', 'Layout'], layoutClear: ['清晰', 'Clear'], layoutCompact: ['紧凑', 'Compact'], layoutSingle: ['单屏', 'One screen'], layoutAuto: ['自适应', 'Auto'],
    alignment: ['对齐', 'Align'], byCapture: ['采集时间', 'Capture time'], byVideo: ['视频起点', 'Video start'],
    split: ['拆分双眼', 'Split stereo'], merge: ['合并双眼', 'Merge stereo'], splitUnavailable: ['仅支持双目总览视频（32:9 或 8:3）', 'Requires stereo overview (32:9 or 8:3)'],
    selectAll: ['全选', 'All'], none: ['清空', 'Clear'], gridColumns: ['列数', 'Cols'], apply: ['应用', 'Apply'], noVisible: ['当前没有显示相机。', 'No cameras visible.'],
    overview: ['总览 (Ego)', 'Overview (Ego)'], wristLeft: ['左腕鱼眼', 'Left wrist'], wristRight: ['右腕鱼眼', 'Right wrist'],
    tactileLL: ['左手·左触觉', 'Left·L tactile'], tactileLR: ['左手·右触觉', 'Left·R tactile'], tactileRL: ['右手·左触觉', 'Right·L tactile'], tactileRR: ['右手·右触觉', 'Right·R tactile'],
    qaLeftArm: ['左臂 / 左手', 'Left arm'], qaRightArm: ['右臂 / 右手', 'Right arm'], eyeLeft: ['左眼', 'Left eye'], eyeRight: ['右眼', 'Right eye'],
    channels: ['{n} 路相机', '{n} cams'], focus: ['聚焦 {name}', 'Focus {name}'], noTimestamp: ['无时间戳', 'No timestamp'], preparing: ['读取视频…', 'Loading…'],
    beforeStart: ['尚未到达起点', 'Not started'], afterEnd: ['已结束', 'Ended'], videoError: ['无法播放此视频（检查 HEVC 支持）。', 'Cannot play video (check HEVC).'],
    videoBlocked: ['浏览器阻止了播放，请点击重试。', 'Playback blocked; click Play.'], duration: ['会话时长', 'Duration'], timingCoverage: ['时间戳覆盖', 'Coverage'],
    startSpread: ['起始偏移', 'Start spread'], gapCount: ['长间隔', 'Long gaps'], timelineAnalysis: ['时间序列', 'Time series'],
    chartDescription: ['拖动定位，Shift+拖动缩放，双击重置。', 'Drag to seek, Shift-drag to zoom, dbl-click to reset.'],
    intervals: ['帧间隔', 'Intervals'], signals: ['数据曲线', 'Signals'], selectTrack: ['选择通道', 'Select trace'],
    noIntervals: ['无帧间隔数据。', 'No intervals.'], noSignals: ['未找到数值 CSV。', 'No numeric CSV.'],
    intervalMeta: ['跨度 {span} · 参考 {expected} · P95 {p95} · 最大 {max}', 'Span {span} · Exp {expected} · P95 {p95} · Max {max}'],
    signalMeta: ['{n} 样本 · 最小 {min} · 均值 {mean} · 最大 {max} · {clock}', '{n} pts · Min {min} · Mean {mean} · Max {max} · {clock}'],
    signalAnchored: ['采集时钟', 'Capture clock'], signalRelative: ['相对起点', 'Relative'], signalFrame: ['帧率换算', 'Frame rate'],
    channelQuality: ['通道质量', 'Channel quality'], gapDefinition: ['长间隔指超过参考间隔 1.5 倍。', 'Long gap exceeds 1.5x expected interval.'],
    exportCsv: ['导出 CSV', 'Export CSV'], exportDone: ['已导出 CSV。', 'CSV exported.'], noAlignment: ['按视频起点对齐。', 'Aligned to video start.'],
    captureAlignment: ['偏移相对最早采集时间。', 'Offsets relative to earliest capture.'], sessionAlignment: ['时间戳以会话起点为零。', 'Relative to session start.'],
    videoAlignment: ['回放按视频起点对齐。', 'Playback aligned to video start.'], partialAlignment: ['{n} 路按视频起点。', '{n} cams use video start.'],
    legacyTiming: ['{n} 路旧时间戳按纳秒换算。', '{n} legacy ns converted.'], malformedData: ['{n} 个文件解析失败。', '{n} malformed files.'],
    channel: ['通道', 'Channel'], resolution: ['分辨率', 'Res'], timestampSource: ['时间戳源', 'Source'], rawTiming: ['原始采集', 'Raw'], encodedTiming: ['编码帧', 'Encoded'],
    synthetic: ['补帧', 'Syn'], confirmedDrop: ['丢帧', 'Drop'], offset: ['起始偏移', 'Offset'], sampleCount: ['有效行', 'Rows'], effectiveRate: ['实测 Hz', 'Hz'],
    p95: ['P95', 'P95'], maxInterval: ['最大', 'Max'], duplicates: ['重复', 'Dup'], reversed: ['倒序', 'Rev'], invalid: ['无效', 'Bad'],
    metadata: ['会话元数据', 'Metadata'], legacyCharts: ['原始采集间隔与附加曲线', 'Raw intervals & extra CSV'],
    seek: ['进度', 'Progress'], backFive: ['后退 5s', 'Back 5s'], forwardFive: ['前进 5s', 'Fwd 5s'], frameBack: ['上一帧 (,)', 'Prev (,)'], frameForward: ['下一帧 (.)', 'Next (.)'],
    frameLabel: ['{now} / {total} 帧', '{now} / {total}'], frameHint: ['点击输入帧号或时间跳转 (G) · {name}', 'Click to jump to frame/time (G) · {name}'],
    jumpPrompt: ['输入帧号（如 1691）或时间（如 28.2 或 00:28.2）', 'Jump to frame # (e.g. 1691) or time (e.g. 28.2 / 00:28.2)'],
    jumpInvalid: ['无法识别的帧号或时间。', 'Invalid frame or time.'],
    setLoopA: ['设 A 点', 'Set A'], setLoopB: ['设 B 点', 'Set B'], clearLoop: ['清除循环', 'Clear loop'], invalidLoop: ['B 需晚于 A 至少一帧。', 'B must follow A.'],
    loopSet: ['{marker} = {time}', '{marker} = {time}'], speed: ['倍速', 'Speed'], fullscreen: ['全屏', 'Fullscreen'], fullscreenUnavailable: ['无法全屏。', 'No fullscreen.'],
    play: ['播放', 'Play'], pause: ['暂停', 'Pause'], close: ['关闭', 'Close'], fit: ['适应', 'Fit'], panHint: ['放大后拖动平移', 'Drag to pan'],
    togglePlayback: ['播放/暂停', 'Play/pause'], stepFrame: ['逐帧步进', 'Step frame'], dropTitle: ['释放导入 TAR', 'Drop TAR files'],
    loadingTitle: ['正在读取…', 'Loading…'], wrongType: ['请选择 .tar 文件。', 'Select .tar files.'], noVideo: ['未找到相机视频。', 'No camera videos found.'],
    importFailed: ['导入 {name} 失败：{reason}', 'Failed {name}: {reason}'], importDone: ['已打开 {n} 段录制。', 'Opened {n} recording(s).'],
    qaFilter: ['质检筛选', 'QA filter'], qaAll: ['全部', 'All'], qaAbnormal: ['异常', 'Issues'], qaNormal: ['正常', 'Pass'], qaReview: ['待复核', 'Review'],
    qaBatch: ['批量质检总览', 'Batch QA'], qaTitle: ['会话质检', 'Episode QA'], qaThresholds: ['阈值', 'Thresholds'], qaMark: ['打标', 'Label'],
    qaAccepted: ['合格', 'Accepted'], qaDiscard: ['废弃', 'Discard'], qaUnmarked: ['未标', 'Unlabeled'], qaFrames: ['帧数', 'Frames'],
    qaSync: ['最大/P95 同步差', 'Max/P95 sync'], qaHardware: ['时钟源', 'Clock'], qaHardwareYes: ['硬触发', 'HW sync'], qaHardwareNo: ['未验证', 'Unverified'],
    qaClockUvc: ['设备时钟', 'Device clock'], qaUnknown: ['未知', 'Unknown'], qaSynthetic: ['补帧', 'Fill'], qaSequence: ['跳帧/丢帧', 'Frame jump'],
    qaPose: ['轨迹 L/R', 'Pose L/R'], qaGaps: ['断流', 'Gaps'], qaCamera: ['相机缺组', 'Incomplete group'], qaMissingPose: ['轨迹丢失', 'Pose lost'],
    qaSyncCritical: ['同步超限', 'Sync fail'], qaSyncWarning: ['同步告警', 'Sync warn'], qaSensor: ['外设告警', 'Sensor warn'], qaIncomplete: ['记录不完整', 'Incomplete'],
    qaNoManifest: ['无帧清单', 'No manifest'], qaManifestError: ['清单读取失败', 'Manifest error'], qaIndexing: ['读取帧清单…', 'Indexing…'],
    qaWarnMs: ['同步告警线 (ms)', 'Warn (ms)'], qaFailMs: ['同步超限线 (ms)', 'Fail (ms)'], qaGripMs: ['夹爪间隔 (ms)', 'Gripper (ms)'], qaImuMs: ['IMU 间隔 (ms)', 'IMU (ms)'],
    qaSyntheticPct: ['补帧占比 (%)', 'Fill (%)'], qaThresholdHint: ['录制自带的同步限值判定（within_sync_limit=false）仍会标为超限。', 'Recorded sync_limit=false still marks a failure.'],
    qaThresholdInvalid: ['告警线须 ≤ 超限线。', 'Warn must be ≤ fail.'], qaReset: ['恢复默认', 'Reset'], qaJumpHint: ['点击跳转到对应帧', 'Click to jump to frame'],
    qaTrainValid: ['训练可用', 'Trainable'], qaTrainYes: ['可用', 'Valid'], qaTrainNo: ['不可用', 'Invalid'], qaCadence: ['帧率模式', 'FPS mode'],
    qaEgoDriftHint: ['60 Hz 档位 Ego 读出 16.711ms 存在 ~2.65ms/s 漂移，严格同步建议 30→30', '60 Hz Ego readout drifts ~2.65 ms/s; use 30→30 for strict sync'],
    qaLowLight: ['暗光增亮', 'Low-light'], qaContact: ['接触', 'Contact'], qaTrackSync: ['同步', 'Sync'], qaTrackCam: ['相机', 'Cam'], qaTrackBtn: ['按键', 'Btn'], qaTrackSensor: ['外设', 'Sens'],
    qaDiagnosis: ['本帧结论', 'Summary'], qaClockDetails: ['底层时钟字段', 'Clock details'], qaStatus: ['状态', 'Status'], qaStateNormal: ['正常', 'OK'],
    qaUnconfigured: ['未配置', 'Not equipped'], qaNoFrame: ['缺帧', 'No frame'], qaSpanRange: ['最早→最晚相机', 'Earliest→latest'], qaSyncLimitFail: ['未通过同步限值', 'Exceeded sync limit'],
    qaSyntheticShort: ['补帧', 'Fill'], qaJump: ['跳帧', 'Jump'], qaRepeat: ['重复', 'Rep'], qaPoseDisabled: ['未启用轨迹', 'Pose off'],
    qaHealthy: ['本帧正常', 'Frame healthy'], qaHealthySpan: ['本帧正常 · 相机最大时间差 {span} ms', 'Healthy · max camera spread {span} ms'],
    qaLate: ['采样偏慢', 'Slow'], qaInvalid: ['断流/异常', 'Gap/bad'], qaSyncSpan: ['相机最大时间差', 'Max camera spread'],
    qaWithin: ['≤1ms / ≤限值', '≤1ms / ≤lim'], qaWithinLimit: ['达标率', 'Within limit'], qaExposure: ['曝光中心偏差(ms)', 'Exp offset(ms)'], qaGroupValid: ['本帧相机齐全', 'All cams valid'],
    qaAngle: ['开合角(°)', 'Angle(°)'], qaRawCode: ['编码器值', 'Raw'], qaButton: ['侧键按下', 'Button'], qaAlpha: ['插值系数', 'Interp'], qaSampleInterval: ['采样间隔(ms)', 'Interval(ms)'],
    qaSensorState: ['状态', 'State'], qaSensorOk: ['正常', 'OK'], qaSensorInterp: ['正常（插值）', 'OK (interp)'], qaSensorGap: ['异常：断流超时', 'Gap exceeded'], qaSensorEnc: ['异常：编码器失效', 'Encoder bad'], qaSensorBad: ['异常：数据无效', 'Invalid'],
    qaAcceleration: ['加速度(g)', 'Accel(g)'], qaAngularVelocity: ['角速度(°/s)', 'Gyro(°/s)'], qaPosePos: ['位置 (m)', 'Pos (m)'], qaPoseQuat: ['姿态 (四元数)', 'Quat'], qaPoseDr: ['纯IMU推算', 'IMU-DR'],
    qaLeftGripName: ['左夹爪', 'Left gripper'], qaRightGripName: ['右夹爪', 'Right gripper'], qaOSD: ['画面角标', 'Overlay'], qaRotate: ['旋转 180°', 'Rotate 180°'],
    qaMirror: ['水平镜像', 'Mirror'], qaInspector: ['单帧详情', 'Frame info'], qaFrameInspectorToggle: ['单帧详情 (D)', 'Frame info (D)'],
    qaInspectEmpty: ['导入含帧清单的录制即可查看逐帧详情。', 'Load a manifest to inspect frames.'], qaSyncDetails: ['时间同步', 'Sync'], qaCameraDetails: ['各路相机', 'Cameras'],
    qaSensorDetails: ['夹爪与 IMU', 'Grippers & IMU'], qaCopyFrame: ['复制本帧', 'Copy'], qaSaveMosaic: ['保存拼图', 'Mosaic'],
    qaCopied: ['已复制。', 'Copied.'], qaCopyError: ['剪贴板不可用。', 'Clipboard error.'], qaNoImage: ['无画面', 'No image'], qaScreenshotError: ['截图失败。', 'Mosaic failed.'],
    qaTimeline: ['异常时间轴（点击定位，悬停预览）', 'Timeline (click to seek, hover to preview)'], qaPrevAnomaly: ['上一异常 ([)', 'Prev ([)'], qaNextAnomaly: ['下一异常 (])', 'Next (])'],
    qaAnomalyTypes: ['筛选', 'Filter'], qaNoAnomaly: ['无匹配异常帧。', 'No matching anomaly.'], qaSensorHealth: ['外设', 'Sensors'],
    qaGripIssue: ['夹爪异常', 'Gripper'], qaImuIssue: ['IMU 异常', 'IMU'], qaButtonEdge: ['按键切换', 'Button'], qaLoopToggle: ['循环 (L)', 'Loop (L)'],
    qaSetLoopFirst: ['请先设 A 和 B。', 'Set A & B first.'], qaSound: ['主相机声音', 'Audio'], qaJumpHelp: ['异常跳转', 'Jump anomaly'], qaGotoHelp: ['跳转指定帧', 'Jump to frame'],
    qaFrameHelp: ['步进 1/10 帧', 'Step 1/10'], qaLoopHelp: ['A/B 循环', 'A/B loop'], qaMarkHelp: ['质检打标（再按取消）', 'Label (press again to clear)'],
    qaPlotAccel: ['加速度(g)', 'Accel(g)'], qaPlotGyro: ['角速度(°/s)', 'Gyro(°/s)'], qaPlotCompact: ['自适应', 'Auto'], qaPlotFull: ['全量程', 'Full'],
    qaWarnRef: ['告警线', 'warn'], qaGripThreshold: ['夹爪', 'Grip'], qaImuThreshold: ['IMU', 'IMU'], qaAccelRef: ['1g 参考', '1g'], qaGyroRef: ['零点', '0'],
    qaLinked: ['联动分析', 'Linked'], qaSplitHandle: ['拖动调整高度', 'Resize'], qaPlotOffsets: ['相机时间同步', 'Camera sync'],
    qaPlotSequence: ['丢帧与补帧', 'Drops & fills'], qaPlotGrippers: ['夹爪与按键', 'Grippers'], qaPlotImu: ['IMU 与外设间隔', 'IMU & intervals'],
    qaPlotHelp: ['拖动定位，Shift+拖动缩放，双击重置。', 'Drag seek, Shift-drag zoom, dbl-click reset.'],
    qaPlotHover: ['悬停跟随', 'Hover'], qaPlotZoom: ['框选缩放', 'Zoom'], qaPlotReset: ['重置缩放', 'Reset'], qaPlotSpan: ['显示最大时间差', 'Show max spread'],
    qaPlotAngle: ['开合角(°)', 'Angle'], qaPlotRaw: ['编码器值', 'Raw'], qaPlotSpeed: ['开合速度(°/s)', 'Speed'], qaPlotDt: ['采样间隔(ms)', 'Interval(ms)'],
    qaPlotLeft: ['左夹爪', 'Left'], qaPlotRight: ['右夹爪', 'Right'], qaPlotLeftButton: ['左侧键', 'L btn'], qaPlotRightButton: ['右侧键', 'R btn'],
    qaPlotButtonTracks: ['色带表示按键按下区间。', 'Colored bars show button presses.'], qaPlotGripperNote: ['左右夹爪开合角随时间变化。', 'Left vs right gripper over time.'],
    qaPlotOffsetNote: ['各路相机相对本帧中心时间的快慢（ms，越近 0 越同步）；虚线为最大时间差。', 'Per-camera offset from frame center (ms, closer to 0 = tighter sync); dashed = max spread.'],
    qaPlotTimeAxis: ['时间 (s)', 'Time (s)'], qaPlotOffsetAxis: ['偏差 / 时间差 (ms)', 'Offset / spread (ms)'], qaPlotSeries: ['曲线开关', 'Traces'],
    qaPlotNoData: ['暂无帧清单曲线。', 'No manifest traces.'], qaPlotChoose: ['请至少勾选一张图。', 'Select a chart.'], qaPlotUnavailable: ['图表库不可用。', 'Chart unavailable.'],
    qaTactileAuto: ['自动选静帧基准', 'Auto baseline'], qaTactile: ['触觉增强', 'Tactile'], qaTactileRaw: ['原图', 'Raw'], qaTactileDiff: ['差分', 'Diff'], qaTactileHeat: ['热力', 'Heat'],
    qaTactileBase: ['以当前帧为基准', 'Use current'], qaTactileGain: ['灵敏度', 'Gain'], qaTactilePending: ['采样基准…', 'Sampling…'], qaTactileBaseline: ['基准帧 {time}', 'Base {time}'],
    qaTactileUnavailable: ['部分触觉基准读取失败。', 'Some baselines failed.'], qaTactileReadError: ['触觉读取失败。', 'Tactile read failed.'],
    qaPlotForce: ['触觉力 (N)', 'Tactile force (N)'],
    qaPlotForceNote: ['4 路触觉估计三维力（单位 N）；支持读取会话内 force.csv 或通过本地 infer.zip 模型一键解析。', 'Estimated 3D tactile forces (N) from session force.csv or local infer.zip bridge.'],
    qaPlotFz: ['法向力 Fz (N)', 'Normal Fz (N)'], qaPlotShear: ['切向合力 |Shear| (N)', 'Shear |S| (N)'],
    qaPlotFx: ['切向 Fx (N)', 'Shear Fx (N)'], qaPlotFy: ['切向 Fy (N)', 'Shear Fy (N)'],
    qaForceEmpty: ['暂无触觉力数据：可在触觉工具栏点击「解析触觉力」，或将 force.csv 放入触觉目录。', 'No tactile force data yet: click "Infer force" in Tactile tools or place force.csv in the tactile channel folder.'],
    qaForceInfer: ['解析触觉力', 'Infer force'], qaForceStop: ['停止解析', 'Stop'], qaForceExport: ['导出力 CSV', 'Export force'],
    qaForcePreset: ['触觉力模型', 'Force model'],
    qaForceReady: ['力模型就绪 ({dev})', 'Force ready ({dev})'],
    qaForceOffline: ['未连本地服务（请双击「启动工作台.bat」后点击重试）', 'Local server offline (run 启动工作台.bat, then click to reconnect)'],
    qaForceNoEnv: ['Python 推理环境未就绪（点击重试）', 'Python bridge unavailable (click to retry)'],
    qaForceRunning: ['解析 {name} ({done}/{total})…', 'Inferring {name} ({done}/{total})…'],
    qaForceCalibrating: ['标定 {name} 空载零点…', 'Calibrating {name} baseline…'],
    qaForceDone: ['已完成 {n} 路触觉力解析。', 'Inferred tactile force for {n} channel(s).'],
    qaForceStopped: ['已取消触觉力解析。', 'Tactile force inference cancelled.'],
    qaForceZeroWarn: ['{name} 零点力偏大，建议先切到空载静帧点「以当前帧为基准」后重试。', '{name} zero-point force is high; select an unloaded baseline frame and retry.'],
    qaForceFailed: ['{name} 解析失败：{reason}', '{name} inference failed: {reason}'],
    qaForceDetails: ['触觉力 (N)', 'Tactile force (N)'],
    qaForceCached: ['已加载 {n} 路触觉力数据', '{n} tactile force channel(s) loaded'],
    qaPlotPose: ['双臂轨迹', 'Dual-Arm Pose'],
    qaPlotPoseNote: ['双臂 3D 位置、速度、单帧步长、相对位移与姿态角随时间变化；点击图例开关单轴，拖动定位、Shift+拖动缩放。', 'Dual-arm 3D position, speed, step, relative delta and Euler angles over time; toggle axes via legend, drag to seek, Shift-drag to zoom.'],
    qaPlotPoseEmpty: ['当前录制无双臂轨迹数据。', 'No dual-arm trajectory data in session.'],
    qaPlotPoseXyz: ['双臂位置 XYZ (m)', 'Dual-Arm XYZ (m)'],
    qaPlotPoseLeftXyz: ['左臂位置 XYZ (m)', 'Left Arm XYZ (m)'],
    qaPlotPoseRightXyz: ['右臂位置 XYZ (m)', 'Right Arm XYZ (m)'],
    qaPlotPoseSpeed: ['实时速度 (m/s)', 'Speed (m/s)'],
    qaPlotPoseStep: ['单帧步长 (m)', 'Step Size (m)'],
    qaPlotPoseRel: ['相对位移 ΔXYZ (m)', 'Relative ΔXYZ (m)'],
    qaPlotPoseLeftRpy: ['左臂姿态 R/P/Y (°)', 'Left R/P/Y (°)'],
    qaPlotPoseRightRpy: ['右臂姿态 R/P/Y (°)', 'Right R/P/Y (°)'],
    qaPlotPoseAxisPos: ['位置 (m)', 'Position (m)'],
    qaPlotPoseAxisSpd: ['速度 (m/s)', 'Speed (m/s)'],
    qaPlotPoseAxisStep: ['步长 (m)', 'Step (m)'],
    qaPlotPoseAxisRel: ['相对位移 (m)', 'Delta (m)'],
    qaPlotPoseAxisRpy: ['姿态角 (°)', 'Angle (°)'],
    qaPlotPoseLeftArm: ['左臂', 'Left'],
    qaPlotPoseRightArm: ['右臂', 'Right'],
    qaPlotPoseBase: ['双臂基线 |Δ|', 'Baseline |Δ|'],
    qaPlotPoseDelta: ['位姿相邻采样位移', 'Pose Adjacent Step'],
    qaPlotPoseDeltaNote: ['相邻有效采样间的位姿位移与姿态角变化，用于快速排查 PICO / 追踪跳变；点击图例开关曲线，拖动定位、Shift+拖动缩放。', 'Pose position and rotation delta between adjacent valid samples for spotting PICO/tracking jumps; toggle series via legend, drag to seek, Shift-drag to zoom.'],
    qaPlotPoseDeltaNorm: ['双臂位移 ‖Δp‖ (mm)', 'Dual-Arm ‖Δp‖ (mm)'],
    qaPlotPoseDeltaXyz: ['双臂轴向 ΔXYZ (mm)', 'Dual-Arm ΔXYZ (mm)'],
    qaPlotPoseDeltaLeft: ['左臂 ΔXYZ / ‖Δp‖ (mm)', 'Left ΔXYZ / ‖Δp‖ (mm)'],
    qaPlotPoseDeltaRight: ['右臂 ΔXYZ / ‖Δp‖ (mm)', 'Right ΔXYZ / ‖Δp‖ (mm)'],
    qaPlotPoseDeltaRot: ['姿态角变化 Δθ (°)', 'Rotation Step Δθ (°)'],
    qaPlotPoseDeltaAxisMm: ['相邻位移 (mm)', 'Step (mm)'],
    qaPlotPoseDeltaAxisDeg: ['姿态角变化 (°)', 'ΔAngle (°)'],
    qaPlotPoseDeltaJump: ['超阈跳变', 'Jump > thr'],
    qaPlotPoseDeltaThr: ['跳变阈值', 'Jump threshold'],
    qaPlotPoseDeltaNoJump: ['无超阈跳变', 'No jumps'],
    qaPlotPoseDeltaJumpBtn: ['跳变 {n} 处', '{n} jump(s)'],
    qaPlotPoseDeltaMax: ['最大', 'Max'],
    qaPlotPoseDeltaGap: ['跨 {n} 帧', 'gap {n}f'],
    qaSpatialAdjStep: ['相邻采样 Δp / Δθ', 'Adj. Step Δp / Δθ'],
    qaSpatial: ['双臂空间轨迹', 'Dual-Arm Trajectory'], qaSpatialTab: ['3D 轨迹', '3D Trajectory'],
    qaSpatialOpen: ['展开 3D 轨迹', 'Show 3D'], qaSpatialClose: ['收起 3D', 'Hide 3D'],
    qaSpatialReset: ['复位视角', 'Reset view'], qaSpatialLoading: ['加载 3D 舞台…', 'Loading 3D stage…'], qaSpatialUnsupported: ['WebGL 不可用，已切换 2D 投影。', 'WebGL unavailable; 2D fallback active.'],
    qaSpatialWorldAxes: ['世界坐标轴', 'World axes'], qaSpatialBodyAxes: ['单体坐标系', 'Body axes'],
    qaSpatialClear: ['清空轨迹', 'Clear trail'], qaSpatialRestoreTrail: ['恢复全程', 'Full trail'], qaSpatialExport: ['导出轨迹', 'Export CSV'],
    qaSpatialAuto: ['自动识别', 'Auto'], qaSpatialModeReplay: ['回放累积', 'Replay'], qaSpatialModeFull: ['完整轨迹', 'Full path'], qaSpatialModeTail: ['滑动拖尾', 'Tail 3s'],
    qaSpatialColorArm: ['双臂配色', 'Arms'], qaSpatialColorSpeed: ['速度热力', 'Speed'], qaSpatialColorGrip: ['夹爪开合', 'Gripper'],
    qaSpatialCam3d: ['3D 默认', '3D'], qaSpatialCamTop: ['顶视', 'Top'], qaSpatialCamFront: ['正视', 'Front'], qaSpatialCamSide: ['侧视', 'Side'],
    qaSpatialAutoFrame: ['自动框选', 'Auto-fit'], qaSpatialGhost: ['全程预览', 'Ghost'],
    qaSpatialLeftShort: ['左臂', 'Left'], qaSpatialRightShort: ['右臂', 'Right'],
    qaSpatialOpenXrCal: ['OpenXR · 已标定', 'OpenXR · Calibrated'], qaSpatialOpenXrRaw: ['OpenXR · 原始空间', 'OpenXR · Raw Space'],
    qaSpatialViveCal: ['右手系 Z 轴向上 · 已标定', 'Z-Up · Calibrated'], qaSpatialViveRaw: ['右手系 Z 轴向上 · 原始基站系', 'Z-Up · Raw Lighthouse'],
    qaSpatialWorldXyz: ['世界 XYZ (m)', 'World XYZ (m)'], qaSpatialQuatWxyz: ['四元数 w x y z', 'Quat w x y z'],
    qaSpatialEuler: ['横滚 / 俯仰 / 偏航 (°)', 'Roll / Pitch / Yaw (°)'], qaSpatialSpeed: ['实时速度 / 累计里程', 'Speed / Distance'],
    qaSpatialRelTitle: ['右手相对左手实时位姿', 'Right-to-Left Relative Pose'],
    qaSpatialRelDelta: ['世界 ΔX / ΔY / ΔZ (m)', 'World ΔXYZ (m)'], qaSpatialRelLocal: ['左手系 XYZ (m)', 'In Left Frame (m)'], qaSpatialRelBase: ['双臂基线', 'Baseline'],
    qaSpatialSeekHint: ['拖拽旋转 · Shift/右键平移 · 滚轮缩放 · 点击轨迹跳转帧', 'Drag orbit · Shift/Right-drag pan · Wheel zoom · Click trail to seek'],
    qaSpatialExportDone: ['已导出 3588 双臂轨迹 CSV。', 'Exported dual-arm trajectory CSV.'],
    qaSpatialClearNotice: ['已从当前帧重新累积轨迹，再次点击恢复全程。', 'Trail anchored at current frame; click again to restore full path.'],
    qaSpatialNoPose: ['当前录制无空间追踪位姿。', 'No spatial tracker pose in session.'],
    qaSpatialNoImu: ['当前录制无 3D 轨迹或 IMU 姿态数据。', 'No 3D trajectory or IMU orientation data.'],
    qaSpatialSegments: ['{n} 段轨迹中断', '{n} pose gap(s)'], qaSpatialMore: ['显示更多', 'More'],
    qaSpatialImuHint: ['Ego IMU 实时三维姿态（加速度校正倾角，偏航为相对估计）', 'Ego IMU live 3D orientation (accel tilt, relative yaw)'],
    qaSpatialGripColor: ['颜色映射：双臂默认采用 3588 冰蓝/粉红，可切换速度热力或夹爪开合角。', 'Colors: 3588 Cyan/Pink default, or switch to Speed / Gripper heatmaps.'],
    qaSpatialCalibInfo: ['标定信息', 'Calibration'], qaSpatialDrMode: ['IMU-DR 推算', 'IMU-DR'], qaSpatialOptical: ['光学锁定', 'Optical'], qaSpatialPicoPose: ['PICO 6DoF', 'PICO 6DoF'], qaSpatialInterp: ['插值', 'Interp'], qaSpatialOffline: ['丢失/无信号', 'Lost / Offline'],
    qaSpatialEmptyHint: ['导入包含 Vive 或 PICO 轨迹数据的 3588 会话即可完整复现三维空间轨迹。', 'Open a 3588 session with Vive or PICO pose data to replay full 3D trajectories.'],
    qaCamSeqCol: ['帧号/步进', 'Seq/Δ'], qaCamOffCol: ['偏差(ms)', 'Offset(ms)'], qaMaxSpanTrace: ['最大时间差', 'Max spread'],
    qaBatchFolder: ['扫描文件夹', 'Scan folder'], qaBatchTar: ['批量 TAR', 'Batch TAR'], qaBatchCancel: ['停止', 'Stop'], qaBatchGrade: ['分级', 'Grade'],
    qaBatchAllGrades: ['全部分级', 'All grades'], qaBatchAllLabels: ['全部标签', 'All labels'], qaBatchExportList: ['导出 JSON', 'Export JSON'],
    qaBatchEpisode: ['会话', 'Episode'], qaBatchNote: ['备注', 'Note'], qaBatchEmpty: ['选择目录或批量 TAR，点击行打开。', 'Pick folder or TARs; click row to open.'],
    qaBatchNoMatches: ['无匹配会话。', 'No matches.'], qaBatchRate: ['{name} · 合格率 {rate} · {pass}/{total}', '{name} · Pass {rate} · {pass}/{total}'],
    qaBatchIssues: ['主要异常', 'Top issues'], qaBatchScanning: ['并行扫描 {done}/{total}', 'Scanning {done}/{total}'], qaBatchStopped: ['已停止。', 'Stopped.'],
    qaBatchMissing: ['未找到帧清单。', 'No manifests found.'], qaBatchOpenEpisode: ['打开 {name}', 'Open {name}'],
    sessionRestoreTitle: ['上次会话', 'Previous session'],
    sessionRestoreBtn: ['恢复上次会话', 'Restore session'],
    sessionClickRestore: ['点击恢复授权', 'Click to restore'],
    sessionRestoreDenied: ['未授予文件读取权限，无法恢复该会话。', 'Read permission was denied; could not restore session.'],
    sessionRestored: ['已恢复上次导入的 {n} 个会话。', 'Restored {n} previously imported session(s).'],
    sessionFileOriginNote: ['当前通过 file:// 直接打开，浏览器安全策略会阻止刷新后自动读取本地文件；可重新选择，或运行 npm start 通过本地服务打开以在刷新后自动保留会话。', 'Opened via file:// — browser security blocks re-reading local files after reload. Re-open below, or run npm start for automatic session persistence.'],
    sessionClearRecent: ['清除记录', 'Clear'],
    onlineReady: ['在线直连', 'Online'],
    boardRefresh: ['扫描局域网板卡', 'Scan LAN boards'],
    boardAddIp: ['+ 手动连IP', '+ Add IP'],
    boardLocalMode: ['本地文件', 'Local files'],
    boardSessionsTitle: ['{name} 会话', '{name} Sessions'],
    boardScanning: ['扫描板卡中…', 'Scanning boards…'],
    boardNoneFound: ['未发现局域网板卡', 'No LAN boards found'],
    boardCountUnit: ['{n}条', '{n}'],
    boardOffline: ['离线', 'Offline'],
    boardSortNewest: ['最新优先', 'Newest'],
    boardSortOldest: ['最早优先', 'Oldest'],
    boardSortDuration: ['时长最长', 'Longest'],
    boardLoadingSessions: ['正在读取板卡会话…', 'Loading board sessions…'],
    boardNoSessions: ['该板卡暂无录制会话。', 'No recordings on this board.'],
    boardSessionLoadFail: ['读取板卡会话失败：{reason}', 'Failed to load board sessions: {reason}'],
    boardOpenFail: ['打开在线会话失败：{reason}', 'Failed to open online session: {reason}'],
    boardConnectTitle: ['手动连接 3588 板卡', 'Connect to 3588 Board'],
    boardHostLabel: ['板卡 IP 或主机名', 'Board IP or hostname'],
    boardHostPlaceholder: ['如 192.168.1.201 或 192.168.1.201:8080', 'e.g. 192.168.1.201 or 192.168.1.201:8080'],
    boardAliasLabel: ['显示名称（可选）', 'Display name (optional)'],
    boardAliasPlaceholder: ['留空自动按 IP 命名（如 201号板）', 'Auto-named from IP if blank (e.g. Board 201)'],
    boardConnectBtn: ['连接并保存', 'Connect'],
    boardConnectHint: ['支持局域网 IP（默认端口 8080）或 .local 主机名；连接成功后自动加入顶部板卡栏。', 'Enter a LAN IP (default port 8080) or .local host; saved boards appear in the top bar.'],
    boardConnected: ['已连接 {name}（{n} 条会话）', 'Connected to {name} ({n} sessions)'],
    boardAddedOffline: ['已保存 {name}，当前离线（可稍后点击刷新）', 'Saved {name} (currently offline)'],
    boardSavedList: ['已保存的手动板卡', 'Saved manual boards'],
    boardRemove: ['移除', 'Remove'],
    boardRemoved: ['已移除板卡。', 'Board removed.'],
    boardDownloadTar: ['下载 TAR', 'Download TAR'],
    boardProjecting: ['封装中', 'Projecting'],
    boardIncomplete: ['未封存', 'Unsealed'],
    boardFilled: ['+{n} 补帧', '+{n} fill'],
    boardStartHint: ['需先运行「启动工作台.bat」或 npm start 才可直连局域网板卡。', 'Run 启动工作台.bat or npm start to connect to LAN boards.']
  };

  /* ── Zero-Dependency MP4 / fMP4 Sample Indexer & WebCodecs Frame Engine ── */
  const mp4U16 = (b, o) => (b[o] << 8) | b[o + 1];
  const mp4U32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const mp4I32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
  const mp4U64 = (b, o) => mp4U32(b, o) * 4294967296 + mp4U32(b, o + 4);
  const mp4I64 = (b, o) => mp4I32(b, o) * 4294967296 + mp4U32(b, o + 4);
  const mp4Tag = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function mp4BoxHdr(b, pos, end) {
    if (pos + 8 > end) return null;
    let size = mp4U32(b, pos), hlen = 8;
    const type = mp4Tag(b, pos + 4);
    if (size === 1) {
      if (pos + 16 > end) return null;
      size = mp4U64(b, pos + 8);
      hlen = 16;
    } else if (size === 0) size = end - pos;
    if (size < hlen || pos + size > end) return null;
    return { type, start: pos, data: pos + hlen, end: pos + size, size };
  }

  function mp4ForEachBox(b, start, end, fn) {
    for (let pos = start; pos + 8 <= end;) {
      const box = mp4BoxHdr(b, pos, end);
      if (!box) break;
      fn(box);
      pos = box.end;
    }
  }

  function bitReverse32(v) {
    let r = 0;
    for (let i = 0; i < 32; i++) { r = (r << 1) | (v & 1); v >>>= 1; }
    return r >>> 0;
  }

  function buildHevcCodec(desc, prefix = 'hvc1') {
    if (!desc || desc.length < 13) return null;
    const b1 = desc[1], space = (b1 >>> 6) & 3, tier = (b1 >>> 5) & 1 ? 'H' : 'L', pidc = b1 & 0x1f;
    const sp = space === 1 ? 'A' : space === 2 ? 'B' : space === 3 ? 'C' : '';
    const compat = bitReverse32(mp4U32(desc, 2)).toString(16).toUpperCase();
    let nz = 11;
    while (nz >= 6 && desc[nz] === 0) nz--;
    let cons = '';
    for (let i = 6; i <= nz; i++) cons += '.' + desc[i].toString(16).toUpperCase();
    return `${prefix}.${sp}${pidc}.${compat}.${tier}${desc[12]}${cons}`;
  }

  function buildAvcCodec(desc, prefix = 'avc1') {
    if (!desc || desc.length < 4) return null;
    const h2 = v => v.toString(16).padStart(2, '0');
    return `${prefix}.${h2(desc[1])}${h2(desc[2])}${h2(desc[3])}`;
  }

  function parseMoovVideo(b, start, end) {
    let mvhdScale = 1000;
    const trexByTrack = new Map();
    const traks = [];
    mp4ForEachBox(b, start, end, box => {
      if (box.type === 'mvhd') {
        const ver = b[box.data];
        if (ver === 0 && box.data + 16 <= box.end) mvhdScale = mp4U32(b, box.data + 12) || 1000;
        else if (ver === 1 && box.data + 24 <= box.end) mvhdScale = mp4U32(b, box.data + 20) || 1000;
      } else if (box.type === 'mvex') {
        mp4ForEachBox(b, box.data, box.end, t => {
          if (t.type === 'trex' && t.data + 24 <= t.end) {
            const tid = mp4U32(b, t.data + 4);
            trexByTrack.set(tid, {
              sdi: mp4U32(b, t.data + 8), dur: mp4U32(b, t.data + 12),
              size: mp4U32(b, t.data + 16), flags: mp4U32(b, t.data + 20)
            });
          }
        });
      } else if (box.type === 'trak') traks.push(box);
    });

    for (const trak of traks) {
      let trackId = 0, tkW = 0, tkH = 0, handler = '', timescale = 0;
      let width = 0, height = 0, codecTag = '', codec = '', description = null;
      let sttsBox = null, cttsBox = null, stscBox = null, stszBox = null, stcoBox = null, co64Box = null, stssBox = null, elstBox = null;

      mp4ForEachBox(b, trak.data, trak.end, box => {
        if (box.type === 'tkhd') {
          const ver = b[box.data];
          if (ver === 0 && box.data + 84 <= box.end) {
            trackId = mp4U32(b, box.data + 12);
            tkW = mp4U32(b, box.data + 76) >>> 16; tkH = mp4U32(b, box.data + 80) >>> 16;
          } else if (ver === 1 && box.data + 96 <= box.end) {
            trackId = mp4U32(b, box.data + 20);
            tkW = mp4U32(b, box.data + 88) >>> 16; tkH = mp4U32(b, box.data + 92) >>> 16;
          }
        } else if (box.type === 'edts') {
          mp4ForEachBox(b, box.data, box.end, e => { if (e.type === 'elst') elstBox = e; });
        } else if (box.type === 'mdia') {
          mp4ForEachBox(b, box.data, box.end, m => {
            if (m.type === 'mdhd') {
              const ver = b[m.data];
              if (ver === 0 && m.data + 16 <= m.end) timescale = mp4U32(b, m.data + 12);
              else if (ver === 1 && m.data + 24 <= m.end) timescale = mp4U32(b, m.data + 20);
            } else if (m.type === 'hdlr' && m.data + 12 <= m.end) {
              handler = mp4Tag(b, m.data + 8);
            } else if (m.type === 'minf') {
              mp4ForEachBox(b, m.data, m.end, mi => {
                if (mi.type !== 'stbl') return;
                mp4ForEachBox(b, mi.data, mi.end, s => {
                  if (s.type === 'stsd' && s.data + 16 <= s.end) {
                    const entry = mp4BoxHdr(b, s.data + 8, s.end);
                    if (entry && entry.start + 86 <= entry.end) {
                      codecTag = entry.type;
                      width = mp4U16(b, entry.start + 32);
                      height = mp4U16(b, entry.start + 34);
                      mp4ForEachBox(b, entry.start + 86, entry.end, cfg => {
                        if (cfg.type === 'hvcC') {
                          description = b.slice(cfg.data, cfg.end);
                          codec = buildHevcCodec(description, 'hvc1') || '';
                        } else if (cfg.type === 'avcC') {
                          description = b.slice(cfg.data, cfg.end);
                          codec = buildAvcCodec(description, codecTag === 'avc3' ? 'avc3' : 'avc1') || '';
                        }
                      });
                    }
                  } else if (s.type === 'stts') sttsBox = s;
                  else if (s.type === 'ctts') cttsBox = s;
                  else if (s.type === 'stsc') stscBox = s;
                  else if (s.type === 'stsz') stszBox = s;
                  else if (s.type === 'stco') stcoBox = s;
                  else if (s.type === 'co64') co64Box = s;
                  else if (s.type === 'stss') stssBox = s;
                });
              });
            }
          });
        }
      });

      if (handler !== 'vide' || !timescale) continue;
      let elstShift = 0;
      if (elstBox && elstBox.data + 8 <= elstBox.end) {
        const ver = b[elstBox.data], cnt = mp4U32(b, elstBox.data + 4);
        let p = elstBox.data + 8, emptyTicks = 0;
        for (let i = 0; i < cnt; i++) {
          const step = ver === 1 ? 20 : 12;
          if (p + step > elstBox.end) break;
          const segDur = ver === 1 ? mp4U64(b, p) : mp4U32(b, p);
          const mTime = ver === 1 ? mp4I64(b, p + 8) : mp4I32(b, p + 4);
          p += step;
          if (mTime === -1) emptyTicks += Math.round((segDur * timescale) / mvhdScale);
          else { elstShift = mTime - emptyTicks; break; }
        }
      }
      return {
        trackId, timescale, width: width || tkW, height: height || tkH,
        codecTag, codec: codec || codecTag, description: description || new Uint8Array(0),
        trex: trexByTrack.get(trackId) || { sdi: 1, dur: 0, size: 0, flags: 0 },
        elstShift, moovBuf: b, sttsBox, cttsBox, stscBox, stszBox, stcoBox, co64Box, stssBox
      };
    }
    return null;
  }

  function buildTrackIndex(track, moofs) {
    const scale = track.timescale, shift = track.elstShift || 0;
    const toUs = ticks => Math.round((ticks * 1e6) / scale);
    let cap = 256, count = 0;
    let offsets = new Float64Array(cap), sizes = new Uint32Array(cap);
    let dtsUs = new Float64Array(cap), ptsUs = new Float64Array(cap);
    let durationsUs = new Uint32Array(cap), isKey = new Uint8Array(cap);
    const ensure = need => {
      if (need <= cap) return;
      while (cap < need) cap *= 2;
      const grow = (Ctor, a) => { const n = new Ctor(cap); n.set(a); return n; };
      offsets = grow(Float64Array, offsets); sizes = grow(Uint32Array, sizes);
      dtsUs = grow(Float64Array, dtsUs); ptsUs = grow(Float64Array, ptsUs);
      durationsUs = grow(Uint32Array, durationsUs); isKey = grow(Uint8Array, isKey);
    };

    // 1) Non-fragmented stbl samples (if any)
    let decodeTime = 0;
    if (track.stszBox && track.stszBox.data + 12 <= track.stszBox.end) {
      const b = track.moovBuf;
      const defSz = mp4U32(b, track.stszBox.data + 4);
      const sCnt = mp4U32(b, track.stszBox.data + 8);
      if (sCnt > 0) {
        ensure(sCnt);
        if (defSz) {
          for (let i = 0; i < sCnt; i++) sizes[i] = defSz;
        } else {
          let p = track.stszBox.data + 12;
          for (let i = 0; i < sCnt && p + 4 <= track.stszBox.end; i++, p += 4) sizes[i] = mp4U32(b, p);
        }
        // Chunk offsets (stco / co64)
        let chunks = null;
        if (track.stcoBox && track.stcoBox.data + 8 <= track.stcoBox.end) {
          const n = mp4U32(b, track.stcoBox.data + 4);
          chunks = new Float64Array(n);
          for (let i = 0, p = track.stcoBox.data + 8; i < n && p + 4 <= track.stcoBox.end; i++, p += 4) chunks[i] = mp4U32(b, p);
        } else if (track.co64Box && track.co64Box.data + 8 <= track.co64Box.end) {
          const n = mp4U32(b, track.co64Box.data + 4);
          chunks = new Float64Array(n);
          for (let i = 0, p = track.co64Box.data + 8; i < n && p + 8 <= track.co64Box.end; i++, p += 8) chunks[i] = mp4U64(b, p);
        }
        if (chunks && track.stscBox && track.stscBox.data + 8 <= track.stscBox.end) {
          const scCnt = mp4U32(b, track.stscBox.data + 4);
          const scFirst = new Uint32Array(scCnt), scSpc = new Uint32Array(scCnt);
          for (let i = 0, p = track.stscBox.data + 8; i < scCnt && p + 12 <= track.stscBox.end; i++, p += 12) {
            scFirst[i] = mp4U32(b, p); scSpc[i] = mp4U32(b, p + 4);
          }
          let si = 0, run = 0;
          for (let c = 0; c < chunks.length && si < sCnt; c++) {
            while (run + 1 < scCnt && c + 1 >= scFirst[run + 1]) run++;
            const spc = scSpc[run] || 0;
            let off = chunks[c];
            for (let k = 0; k < spc && si < sCnt; k++, si++) { offsets[si] = off; off += sizes[si]; }
          }
        }
        // stts (DTS + durations) + optional ctts (tick-exact PTS)
        const dtsTicks = track.cttsBox ? new Float64Array(sCnt) : null;
        if (track.sttsBox && track.sttsBox.data + 8 <= track.sttsBox.end) {
          const eCnt = mp4U32(b, track.sttsBox.data + 4);
          let si = 0, p = track.sttsBox.data + 8;
          for (let e = 0; e < eCnt && p + 8 <= track.sttsBox.end && si < sCnt; e++, p += 8) {
            const n = mp4U32(b, p), d = mp4U32(b, p + 4), dUs = toUs(d);
            for (let k = 0; k < n && si < sCnt; k++, si++) {
              if (dtsTicks) dtsTicks[si] = decodeTime;
              dtsUs[si] = toUs(decodeTime);
              ptsUs[si] = toUs(decodeTime - shift);
              durationsUs[si] = dUs;
              decodeTime += d;
            }
          }
        }
        if (track.cttsBox && track.cttsBox.data + 8 <= track.cttsBox.end) {
          const ver = b[track.cttsBox.data], eCnt = mp4U32(b, track.cttsBox.data + 4);
          let si = 0, p = track.cttsBox.data + 8;
          for (let e = 0; e < eCnt && p + 8 <= track.cttsBox.end && si < sCnt; e++, p += 8) {
            const n = mp4U32(b, p);
            const raw = ver === 1 ? mp4I32(b, p + 4) : mp4U32(b, p + 4);
            const cto = ver === 0 && raw > 0x7fffffff ? (raw | 0) : raw;
            for (let k = 0; k < n && si < sCnt; k++, si++) ptsUs[si] = toUs(dtsTicks[si] + cto - shift);
          }
        }
        // stss (sync samples; absent => all sync)
        if (track.stssBox && track.stssBox.data + 8 <= track.stssBox.end) {
          const eCnt = mp4U32(b, track.stssBox.data + 4);
          for (let i = 0, p = track.stssBox.data + 8; i < eCnt && p + 4 <= track.stssBox.end; i++, p += 4) {
            const idx1 = mp4U32(b, p) - 1;
            if (idx1 >= 0 && idx1 < sCnt) isKey[idx1] = 1;
          }
        } else {
          isKey.fill(1, 0, sCnt);
        }
        count = sCnt;
      }
    }

    // 2) Fragmented moof/traf/{tfhd,tfdt,trun} samples
    for (let m = 0; m < moofs.length; m++) {
      const { buf: b, offset: moofOffset, start, end } = moofs[m];
      let prevTrafEnd = moofOffset;
      mp4ForEachBox(b, start, end, box => {
        if (box.type !== 'traf') return;
        let tfhd = null, tfdt = null;
        const truns = [];
        mp4ForEachBox(b, box.data, box.end, c => {
          if (c.type === 'tfhd') tfhd = c;
          else if (c.type === 'tfdt') tfdt = c;
          else if (c.type === 'trun') truns.push(c);
        });
        if (!tfhd || tfhd.data + 8 > tfhd.end) return;
        const tfFl = (b[tfhd.data + 1] << 16) | (b[tfhd.data + 2] << 8) | b[tfhd.data + 3];
        const tid = mp4U32(b, tfhd.data + 4);
        if (tid !== track.trackId) return;
        let tp = tfhd.data + 8;
        let baseDataOff = (tfFl & 0x20000) ? moofOffset : prevTrafEnd;
        if (tfFl & 0x01) { baseDataOff = mp4U64(b, tp); tp += 8; }
        if (tfFl & 0x02) tp += 4;
        const defDur = (tfFl & 0x08) ? (tp += 4, mp4U32(b, tp - 4)) : track.trex.dur;
        const defSz = (tfFl & 0x10) ? (tp += 4, mp4U32(b, tp - 4)) : track.trex.size;
        const hasDefFl = !!(tfFl & 0x20);
        const defFl = hasDefFl ? (tp += 4, mp4U32(b, tp - 4)) : track.trex.flags;

        if (tfdt && tfdt.data + 8 <= tfdt.end) {
          const ver = b[tfdt.data];
          decodeTime = ver === 1 && tfdt.data + 12 <= tfdt.end ? mp4U64(b, tfdt.data + 4) : mp4U32(b, tfdt.data + 4);
        }

        let curOff = baseDataOff;
        for (let t = 0; t < truns.length; t++) {
          const tr = truns[t];
          if (tr.data + 8 > tr.end) continue;
          const ver = b[tr.data];
          const trFl = (b[tr.data + 1] << 16) | (b[tr.data + 2] << 8) | b[tr.data + 3];
          const sCnt = mp4U32(b, tr.data + 4);
          let p = tr.data + 8;
          if (trFl & 0x01) { curOff = baseDataOff + mp4I32(b, p); p += 4; }
          const hasFirstFl = !!(trFl & 0x04);
          const firstFl = hasFirstFl ? (p += 4, mp4U32(b, p - 4)) : 0;
          ensure(count + sCnt);
          const hasDur = !!(trFl & 0x100), hasSz = !!(trFl & 0x200), hasFl = !!(trFl & 0x400), hasCto = !!(trFl & 0x800);
          for (let i = 0; i < sCnt; i++) {
            const dur = hasDur ? (p += 4, mp4U32(b, p - 4)) : defDur;
            const sz = hasSz ? (p += 4, mp4U32(b, p - 4)) : defSz;
            const sFl = hasFl ? (p += 4, mp4U32(b, p - 4)) : 0;
            const cto = hasCto ? (p += 4, ver === 0 ? mp4U32(b, p - 4) : mp4I32(b, p - 4)) : 0;
            const flPresent = (i === 0 && hasFirstFl) || hasFl || hasDefFl || track.trex.flags !== 0;
            const effFl = (i === 0 && hasFirstFl) ? firstFl : (hasFl ? sFl : defFl);
            const depOn = (effFl >>> 24) & 3;
            const nonSync = (effFl >>> 16) & 1;
            const sync = flPresent ? (depOn === 2 || (nonSync === 0 && depOn !== 1)) : (i === 0);
            offsets[count] = curOff;
            sizes[count] = sz;
            dtsUs[count] = toUs(decodeTime);
            ptsUs[count] = toUs(decodeTime + cto - shift);
            durationsUs[count] = toUs(dur);
            isKey[count] = sync ? 1 : 0;
            decodeTime += dur;
            curOff += sz;
            count++;
          }
        }
        prevTrafEnd = curOff;
      });
    }

    if (!count) return null;
    if (!isKey[0]) isKey[0] = 1;
    const gopStarts = new Int32Array(count);
    let lastKey = 0;
    for (let i = 0; i < count; i++) {
      if (isKey[i]) lastKey = i;
      gopStarts[i] = lastKey;
    }
    return {
      codec: track.codec, description: track.description,
      width: track.width, height: track.height, timescale: scale, count,
      offsets: offsets.slice(0, count), sizes: sizes.slice(0, count),
      dtsUs: dtsUs.slice(0, count), ptsUs: ptsUs.slice(0, count),
      durationsUs: durationsUs.slice(0, count), isKey: isKey.slice(0, count),
      gopStarts, codecTag: track.codecTag
    };
  }

  function parseMp4IndexFromBytes(bytes) {
    if (!bytes || bytes.byteLength < 16) return null;
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength);
    let track = null;
    const moofs = [];
    mp4ForEachBox(b, 0, b.length, box => {
      if (box.type === 'moov' && !track) track = parseMoovVideo(b, box.data, box.end);
      else if (box.type === 'moof') moofs.push({ buf: b, offset: box.start, start: box.data, end: box.end });
    });
    return track ? buildTrackIndex(track, moofs) : null;
  }

  async function parseMp4Index(blob) {
    if (!blob || typeof blob.slice !== 'function' || !blob.size) return null;
    const total = blob.size;
    let track = null, pos = 0, peekPos = -1, peekBuf = null;
    const moofs = [];
    while (pos + 8 <= total) {
      let hdr;
      if (peekBuf && peekPos === pos && peekBuf.length >= Math.min(16, total - pos)) {
        hdr = peekBuf;
      } else {
        hdr = new Uint8Array(await blob.slice(pos, Math.min(pos + 16, total)).arrayBuffer());
      }
      if (hdr.length < 8) break;
      let size = mp4U32(hdr, 0), hlen = 8;
      const type = mp4Tag(hdr, 4);
      if (size === 1) {
        if (hdr.length < 16) break;
        size = mp4U64(hdr, 8);
        hlen = 16;
      } else if (size === 0) size = total - pos;
      if (size < hlen || pos + size > total) break;

      if ((type === 'moov' && !track) || type === 'moof') {
        const readEnd = Math.min(pos + size + 16, total);
        const chunk = new Uint8Array(await blob.slice(pos, readEnd).arrayBuffer());
        const boxEnd = Math.min(size, chunk.length);
        if (type === 'moov') track = parseMoovVideo(chunk, hlen, boxEnd);
        else moofs.push({ buf: chunk, offset: pos, start: hlen, end: boxEnd });
        peekPos = pos + size;
        peekBuf = readEnd > pos + size ? chunk.subarray(size) : null;
      } else {
        peekPos = -1; peekBuf = null;
      }
      pos += size;
    }
    return track ? buildTrackIndex(track, moofs) : null;
  }

  const CTX_CACHE = typeof WeakMap === 'function' ? new WeakMap() : null;
  function getCanvas2d(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    if (CTX_CACHE) {
      const hit = CTX_CACHE.get(canvas);
      if (hit) return hit;
    }
    const ctx = canvas.getContext('2d', { alpha: false }) || canvas.getContext('2d');
    if (ctx && CTX_CACHE) CTX_CACHE.set(canvas, ctx);
    return ctx;
  }

  function closeBitmap(bm) {
    try { if (bm && typeof bm.close === 'function') bm.close(); } catch {}
  }

  function closeDecoder(dec) {
    try { if (dec && dec.state !== 'closed') dec.close(); } catch {}
  }

  function normalizeTargets(canvas, opts) {
    const out = [];
    const add = (c, crop, fullRes) => {
      if (!c) return;
      out.push({ canvas: c, crop: crop === 'left' || crop === 'right' ? crop : 'full', fullRes: !!fullRes });
    };
    if (Array.isArray(opts?.targets)) {
      for (const t of opts.targets) if (t) add(t.canvas, t.crop, t.fullRes);
    } else {
      add(canvas, opts?.crop, opts?.fullRes);
      if (opts?.mirrorCanvas) add(opts.mirrorCanvas, opts?.mirrorCrop || 'right', opts?.fullRes);
    }
    return out;
  }

  async function readSampleBatch(blob, index, startIdx, endIdx) {
    const { offsets, sizes } = index;
    const runs = [];
    for (let i = startIdx; i <= endIdx; i++) {
      const off = offsets[i], sz = sizes[i];
      if (!sz) continue;
      const last = runs.length ? runs[runs.length - 1] : null;
      if (last && off >= last.end && off - last.end <= 4096 && (off + sz - last.start) <= 8 * 1024 * 1024) {
        last.end = off + sz;
        last.endIdx = i;
      } else {
        runs.push({ start: off, end: off + sz, startIdx: i, endIdx: i });
      }
    }
    const bufs = await Promise.all(runs.map(r => blob.slice(r.start, r.end).arrayBuffer().then(ab => new Uint8Array(ab))));
    const samples = [];
    for (let r = 0; r < runs.length; r++) {
      const run = runs[r], buf = bufs[r];
      for (let i = run.startIdx; i <= run.endIdx; i++) {
        const rel = offsets[i] - run.start, sz = sizes[i];
        if (sz > 0 && rel >= 0 && rel + sz <= buf.length) samples.push({ idx: i, data: buf.subarray(rel, rel + sz) });
      }
    }
    return samples;
  }

  function findGopEnd(index, gopStart) {
    const { count, gopStarts } = index;
    let i = gopStart;
    while (i + 1 < count && gopStarts[i + 1] === gopStart) i++;
    return i;
  }

  function codecCandidates(index) {
    const base = index.codec || index.codecTag;
    const list = [];
    if (index.codecTag === 'hev1' || index.codecTag === 'hvc1') {
      const rest = base.startsWith('hvc1.') || base.startsWith('hev1.') ? base.slice(4) : '';
      const first = index.codecTag + rest;
      const second = (index.codecTag === 'hev1' ? 'hvc1' : 'hev1') + rest;
      list.push(first);
      if (second !== first) list.push(second);
    } else if (base) {
      list.push(base);
    }
    return list;
  }

  function flushWithTimeout(dec, ms) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const tm = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error('VideoDecoder flush timeout')); }
      }, ms);
      dec.flush().then(
        () => { if (!settled) { settled = true; clearTimeout(tm); resolve(); } },
        err => { if (!settled) { settled = true; clearTimeout(tm); reject(err); } }
      );
    });
  }

  function createController() {
    const channels = new Map();
    const MAX_GOP_FRAMES = 96;
    let renderGen = 0, prefetchGen = 0, cancelGen = 0, lruTick = 0, disposed = false;
    let prefetchRunning = false, prefetchTag = '', activePrefetchDec = null;

    function cacheDims(ch) {
      const w = ch.index.width || 640, h = ch.index.height || 360;
      const defMax = w > 1920 ? 1280 : w > 960 ? 960 : w;
      const maxW = ch.maxDecodeWidth && ch.maxDecodeWidth > 0 ? Math.min(w, ch.maxDecodeWidth, defMax) : defMax;
      if (w <= maxW) return { w, h };
      const cw = Math.max(2, (maxW & ~1));
      const chH = Math.max(2, (Math.round((h * cw) / w) & ~1));
      return { w: cw, h: chH };
    }

    function drawSource(ch, source, srcW, srcH) {
      if (!ch.targets.length || !source || !srcW || !srcH) return false;
      const nativeW = ch.index.width || srcW, nativeH = ch.index.height || srcH;
      const { w: baseW, h: baseH } = cacheDims(ch);
      let drew = false;
      for (let i = 0; i < ch.targets.length; i++) {
        const t = ch.targets[i], canvas = t.canvas;
        const ctx = getCanvas2d(canvas);
        if (!ctx) continue;
        const halfSrc = srcW >>> 1;
        const sx = t.crop === 'right' ? halfSrc : 0;
        const sw = t.crop === 'full' ? srcW : (t.crop === 'right' ? srcW - halfSrc : halfSrc);
        const refW = t.fullRes ? nativeW : baseW, refH = t.fullRes ? nativeH : baseH;
        const dstW = t.crop === 'full' ? refW : Math.max(2, refW >>> 1);
        const dstH = refH;
        if (canvas.width !== dstW) canvas.width = dstW;
        if (canvas.height !== dstH) canvas.height = dstH;
        ctx.drawImage(source, sx, 0, sw, srcH, 0, 0, dstW, dstH);
        drew = true;
      }
      return drew;
    }

    function evictGops(ch, keepA, keepB = -1) {
      while (ch.gopCache.size > ch.maxCachedGops) {
        let victimKey = -1, oldest = Infinity;
        for (const [gk, entry] of ch.gopCache) {
          if (gk === keepA || gk === keepB) continue;
          if (entry.lastUsed < oldest) { oldest = entry.lastUsed; victimKey = gk; }
        }
        if (victimKey === -1) break;
        const v = ch.gopCache.get(victimKey);
        ch.gopCache.delete(victimKey);
        if (v) for (const bm of v.frames.values()) closeBitmap(bm);
      }
    }

    function storeFrameBitmap(ch, gopStart, sampleIdx, vf, keepGop = -1, scratchHolder = null) {
      if (typeof OffscreenCanvas === 'undefined') return;
      const { w, h } = cacheDims(ch);
      const sh = scratchHolder || ch;
      if (!sh.scratch || sh.scratchW !== w || sh.scratchH !== h) {
        sh.scratch = new OffscreenCanvas(w, h);
        sh.scratchCtx = sh.scratch.getContext('2d', { alpha: false }) || sh.scratch.getContext('2d');
        sh.scratchW = w; sh.scratchH = h;
      }
      if (!sh.scratchCtx) return;
      try {
        sh.scratchCtx.drawImage(vf, 0, 0, w, h);
        const bm = sh.scratch.transferToImageBitmap();
        let entry = ch.gopCache.get(gopStart);
        if (!entry) {
          entry = { gopStart, frames: new Map(), lastUsed: ++lruTick };
          ch.gopCache.set(gopStart, entry);
          evictGops(ch, gopStart, keepGop);
        } else {
          entry.lastUsed = ++lruTick;
        }
        const prev = entry.frames.get(sampleIdx);
        if (prev) closeBitmap(prev);
        entry.frames.set(sampleIdx, bm);
        if (entry.frames.size > MAX_GOP_FRAMES) {
          let farKey = -1, farDist = -1;
          for (const k of entry.frames.keys()) {
            const d = Math.abs(k - sampleIdx);
            if (d > farDist) { farDist = d; farKey = k; }
          }
          if (farKey !== -1 && farKey !== sampleIdx) {
            closeBitmap(entry.frames.get(farKey));
            entry.frames.delete(farKey);
          }
        }
      } catch {}
    }

    function disposeChannel(ch) {
      if (!ch) return;
      ch.disposed = true;
      resetChannelDecoder(ch);
      for (const entry of ch.gopCache.values()) {
        for (const bm of entry.frames.values()) closeBitmap(bm);
      }
      ch.gopCache.clear();
      ch.scratch = null; ch.scratchCtx = null;
    }

    function resetChannelDecoder(ch) {
      ch.streamSeq++;
      closeDecoder(ch.decoder);
      ch.decoder = null;
      ch.configured = false;
      ch.streamGop = -1;
      ch.lastFedIdx = -1;
      ch.maxEmittedIdx = -1;
      ch.outCursor = 0;
      ch.ptsMap.clear();
      ch.streamErr = null;
      if (ch.wantedResolve) { const fn = ch.wantedResolve; ch.wantedResolve = null; fn(); }
    }

    function pushChannelPts(ch, ts, si) {
      const ex = ch.ptsMap.get(ts);
      if (ex === undefined) ch.ptsMap.set(ts, si);
      else if (Array.isArray(ex)) ex.push(si);
      else ch.ptsMap.set(ts, [ex, si]);
    }

    function popChannelPts(ch, ts) {
      const ex = ch.ptsMap.get(ts);
      if (ex === undefined) return -1;
      if (Array.isArray(ex)) {
        const v = ex.shift();
        if (!ex.length) ch.ptsMap.delete(ts);
        return v;
      }
      ch.ptsMap.delete(ts);
      return ex;
    }

    function ensureStreamDecoder(ch) {
      if (ch.decoder && ch.decoder.state === 'configured') return;
      resetChannelDecoder(ch);
      const mySeq = ch.streamSeq;
      const myCancel = cancelGen;
      const idx = ch.index;
      const dec = new VideoDecoder({
        output: vf => {
          try {
            if (ch.disposed || disposed || ch.decoder !== dec || ch.streamSeq !== mySeq || cancelGen !== myCancel) return;
            let si = popChannelPts(ch, vf.timestamp);
            if (si < 0) si = Math.min(idx.count - 1, ch.outCursor);
            ch.outCursor = si + 1;
            if (si > ch.maxEmittedIdx) ch.maxEmittedIdx = si;
            ch.lastOutAt = Date.now();
            if (si === ch.wantedIdx && ch.wantedGen === renderGen && !ch.wantedDrawn) {
              const w = vf.displayWidth || vf.codedWidth || idx.width;
              const h = vf.displayHeight || vf.codedHeight || idx.height;
              ch.wantedDrawn = drawSource(ch, vf, w, h) || !ch.targets.length;
              if (ch.wantedResolve) { const fn = ch.wantedResolve; ch.wantedResolve = null; fn(); }
            }
            storeFrameBitmap(ch, idx.gopStarts[si], si, vf);
          } finally {
            vf.close();
          }
        },
        error: err => {
          if (ch.decoder === dec && ch.streamSeq === mySeq) {
            ch.streamErr = err || new Error('VideoDecoder error');
            if (ch.wantedResolve) { const fn = ch.wantedResolve; ch.wantedResolve = null; fn(); }
          }
        }
      });
      ch.decoder = dec;
      dec.configure(ch.codecConfig);
      ch.configured = true;
    }

    async function feedChunks(ch, startIdx, endIdx, gopStart, gen) {
      if (endIdx < startIdx) return true;
      const idx = ch.index;
      const samples = await readSampleBatch(ch.blob, idx, startIdx, endIdx);
      if (ch.disposed || disposed || gen !== renderGen || !ch.decoder || ch.decoder.state !== 'configured') return false;
      for (let i = 0; i < samples.length; i++) {
        if (ch.streamErr || ch.disposed || disposed || gen !== renderGen) return false;
        const s = samples[i], ts = idx.ptsUs[s.idx];
        pushChannelPts(ch, ts, s.idx);
        ch.decoder.decode(new EncodedVideoChunk({
          type: (s.idx === gopStart || idx.isKey[s.idx]) ? 'key' : 'delta',
          timestamp: ts,
          duration: idx.durationsUs[s.idx] || 0,
          data: s.data
        }));
      }
      ch.lastFedIdx = endIdx;
      return true;
    }

    async function waitForTarget(ch, targetIdx, gopStart, gen, idleMs) {
      if (ch.wantedDrawn || ch.streamErr || ch.disposed || disposed || gen !== renderGen) return;
      const cached = ch.gopCache.get(gopStart)?.frames.get(targetIdx);
      if (cached) {
        ch.wantedDrawn = drawSource(ch, cached, cached.width, cached.height) || !ch.targets.length;
        return;
      }
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearInterval(timer);
          if (ch.wantedResolve === finish) ch.wantedResolve = null;
          resolve();
        };
        ch.wantedResolve = finish;
        const startAt = Date.now();
        ch.lastOutAt = startAt;
        const timer = setInterval(() => {
          if (done || ch.wantedDrawn || ch.streamErr || ch.disposed || disposed || gen !== renderGen) { finish(); return; }
          const now = Date.now();
          const q = ch.decoder && ch.decoder.state === 'configured' ? ch.decoder.decodeQueueSize : 0;
          if ((q === 0 && now - ch.lastOutAt >= idleMs) || now - startAt >= 1200) finish();
        }, 6);
      });
    }

    async function decodeStream(ch, targetIdx, gen) {
      const idx = ch.index;
      const gopStart = idx.gopStarts[targetIdx];
      const gopEnd = findGopEnd(idx, gopStart);

      // Check if existing warm decoder can stream forward without reset/rewind
      const canWarm = !!(
        ch.decoder && ch.configured && ch.decoder.state === 'configured' &&
        !ch.streamErr && ch.streamGop === gopStart &&
        ch.lastFedIdx >= gopStart && targetIdx > ch.maxEmittedIdx &&
        targetIdx <= ch.lastFedIdx + 12
      );

      if (!canWarm) {
        // If previous GOP left unflushed frames in decoder, reset to avoid cross-GOP bleed;
        // if decoder is clean (after flush), reuse it to avoid DXVA session teardown!
        if (ch.lastFedIdx !== -1 || !ch.decoder || ch.decoder.state !== 'configured' || ch.streamErr) {
          resetChannelDecoder(ch);
        }
        ensureStreamDecoder(ch);
        ch.streamGop = gopStart;
        ch.lastFedIdx = gopStart - 1;
        ch.maxEmittedIdx = gopStart - 1;
        ch.outCursor = gopStart;
        ch.ptsMap.clear();
        ch.streamErr = null;
      }

      ch.wantedIdx = targetIdx;
      ch.wantedGen = gen;
      ch.wantedDrawn = false;

      // Feed up to targetIdx + lookahead so DXVA/MF 1-4 frame pipeline emits targetIdx WITHOUT flush()!
      const feedStart = ch.lastFedIdx + 1;
      const feedEnd = Math.min(gopEnd, Math.max(ch.lastFedIdx, targetIdx + ch.lookahead));
      const fedOk = await feedChunks(ch, feedStart, feedEnd, gopStart, gen);
      if (!fedOk) {
        if (ch.streamErr) { const e = ch.streamErr; resetChannelDecoder(ch); throw e; }
        return false;
      }

      // Wait briefly for targetIdx to emit (longer if cold-feeding many frames, short at gopEnd)
      const idleMs = ch.lastFedIdx >= gopEnd ? 22 : 65;
      await waitForTarget(ch, targetIdx, gopStart, gen, idleMs);

      // Adaptive lookahead: if decoder buffers >4 frames (e.g. deep B-frame pyramid), bump lookahead to 8 once
      if (!ch.wantedDrawn && !ch.streamErr && !ch.disposed && !disposed && gen === renderGen && ch.lastFedIdx < gopEnd && ch.lookahead < 8) {
        ch.lookahead = 8;
        const moreEnd = Math.min(gopEnd, targetIdx + ch.lookahead);
        if (moreEnd > ch.lastFedIdx) {
          await feedChunks(ch, ch.lastFedIdx + 1, moreEnd, gopStart, gen);
          await waitForTarget(ch, targetIdx, gopStart, gen, 65);
        }
      }

      // Fallback flush only at gopEnd or if decoder still holds targetIdx buffered
      if (!ch.wantedDrawn && !ch.streamErr && !ch.disposed && !disposed && gen === renderGen && ch.decoder && ch.decoder.state === 'configured') {
        try { await flushWithTimeout(ch.decoder, 1500); }
        catch (e) { ch.streamErr = e; }
        ch.streamGop = -1;
        ch.lastFedIdx = -1;
        ch.maxEmittedIdx = -1;
        ch.ptsMap.clear();
      }

      if (ch.streamErr) {
        const e = ch.streamErr;
        resetChannelDecoder(ch);
        throw e;
      }
      if (!ch.wantedDrawn && gen === renderGen && !ch.disposed && !disposed) {
        const bm = ch.gopCache.get(gopStart)?.frames.get(targetIdx);
        if (bm) ch.wantedDrawn = drawSource(ch, bm, bm.width, bm.height) || !ch.targets.length;
      }
      return ch.wantedDrawn;
    }

    async function renderChannel(ch, rawIdx, gen, opts) {
      if (!ch || !ch.ready || ch.disposed || disposed) return false;
      const idx = ch.index;
      const targetIdx = clamp(Math.round(rawIdx), 0, idx.count - 1);
      const gopStart = idx.gopStarts[targetIdx];
      const wantFullNative = !!(opts?.fullRes && ch.targets.some(t => t.fullRes) && cacheDims(ch).w < idx.width);

      // Fast path: GOP ImageBitmap cache hit (<0.5ms)
      if (!wantFullNative) {
        const entry = ch.gopCache.get(gopStart);
        const bm = entry?.frames.get(targetIdx);
        if (bm) {
          if (gen !== renderGen || ch.disposed || disposed) return false;
          entry.lastUsed = ++lruTick;
          return drawSource(ch, bm, bm.width, bm.height) || !ch.targets.length;
        }
      }

      const run = async () => {
        if (gen !== renderGen || ch.disposed || disposed) return false;
        if (!wantFullNative) {
          const entry = ch.gopCache.get(gopStart);
          const bm = entry?.frames.get(targetIdx);
          if (bm) {
            entry.lastUsed = ++lruTick;
            return drawSource(ch, bm, bm.width, bm.height) || !ch.targets.length;
          }
        }
        try {
          return await decodeStream(ch, targetIdx, gen);
        } catch {
          if (gen !== renderGen || ch.disposed || disposed) return false;
          resetChannelDecoder(ch);
          try { return await decodeStream(ch, targetIdx, gen); }
          catch { resetChannelDecoder(ch); return false; }
        }
      };

      const prev = ch.busy || Promise.resolve();
      const next = prev.then(run, run);
      ch.busy = next.catch(() => {});
      return next;
    }

    async function attach(key, blob, canvas, opts = {}) {
      if (disposed || !key) return false;
      const old = channels.get(key);
      if (old) { disposeChannel(old); channels.delete(key); }
      const ch = {
        key, blob, index: null, codecConfig: null, ready: false,
        targets: normalizeTargets(canvas, opts),
        maxDecodeWidth: positive(opts?.maxDecodeWidth),
        decoder: null, configured: false, streamSeq: 0,
        streamGop: -1, lastFedIdx: -1, maxEmittedIdx: -1, outCursor: 0, lookahead: 4,
        ptsMap: new Map(), streamErr: null, lastOutAt: 0,
        wantedIdx: -1, wantedGen: -1, wantedDrawn: false, wantedResolve: null,
        gopCache: new Map(), maxCachedGops: 2,
        scratch: null, scratchCtx: null, scratchW: 0, scratchH: 0,
        busy: null, disposed: false
      };
      channels.set(key, ch);
      if (!blob || typeof VideoDecoder === 'undefined') return false;
      try {
        const index = await parseMp4Index(blob);
        if (ch.disposed || disposed || !index || !index.count) return false;
        ch.index = index;
        const cands = codecCandidates(index);
        let supportedCfg = null;
        for (const hw of ['prefer-hardware', 'no-preference']) {
          for (const codec of cands) {
            const cfg = {
              codec, codedWidth: index.width, codedHeight: index.height,
              hardwareAcceleration: hw, optimizeForLatency: true
            };
            if (index.description && index.description.byteLength) cfg.description = index.description;
            try {
              const res = await VideoDecoder.isConfigSupported(cfg);
              if (res && res.supported) { supportedCfg = res.config || cfg; break; }
            } catch {}
          }
          if (supportedCfg) break;
        }
        if (ch.disposed || disposed || !supportedCfg) return false;
        ch.codecConfig = supportedCfg;
        ch.ready = true;
        return true;
      } catch {
        return false;
      }
    }

    function setTargets(key, targets) {
      const ch = channels.get(key);
      if (!ch) return;
      ch.targets = normalizeTargets(null, { targets: Array.isArray(targets) ? targets : [] });
    }

    function isReady(key) {
      if (key != null) return !!channels.get(key)?.ready;
      for (const ch of channels.values()) if (ch.ready) return true;
      return false;
    }

    function getTrackInfo(key) {
      const idx = channels.get(key)?.index;
      return idx ? { count: idx.count, ptsUs: idx.ptsUs, gopStarts: idx.gopStarts, codec: idx.codec, width: idx.width, height: idx.height } : null;
    }

    async function renderFrames(frameIndexByKey, opts = {}) {
      if (disposed || !frameIndexByKey) return { rendered: 0, total: 0, exact: false };
      const gen = ++renderGen;
      const entries = [];
      let anyMiss = false;
      for (const k in frameIndexByKey) {
        const ch = channels.get(k);
        if (!ch || !ch.ready) continue;
        const rawIdx = frameIndexByKey[k];
        const targetIdx = clamp(Math.round(rawIdx), 0, ch.index.count - 1);
        const gopStart = ch.index.gopStarts[targetIdx];
        const wantFull = !!(opts?.fullRes && ch.targets.some(t => t.fullRes) && cacheDims(ch).w < ch.index.width);
        if (wantFull || !ch.gopCache.get(gopStart)?.frames.has(targetIdx)) anyMiss = true;
        entries.push([ch, rawIdx]);
      }
      if (!entries.length) return { rendered: 0, total: 0, exact: false };
      if (anyMiss) {
        prefetchGen++;
        prefetchRunning = false;
        prefetchTag = '';
        if (activePrefetchDec) { closeDecoder(activePrefetchDec); activePrefetchDec = null; }
      }
      const res = await Promise.all(entries.map(([ch, rawIdx]) => renderChannel(ch, rawIdx, gen, opts)));
      const rendered = res.reduce((n, ok) => n + (ok ? 1 : 0), 0);
      const aborted = gen !== renderGen;
      return { rendered, total: entries.length, exact: !aborted && rendered === entries.length, aborted };
    }

    async function prefetchAdjacentGop(frameIndexByKey, dir = -1) {
      // Forward stepping uses warm streaming lookahead (5 chunks across GOP boundary), so
      // background 60-frame prefetch is only needed for backward (dir < 0) GOP crossings!
      if (dir >= 0 || disposed || !frameIndexByKey || typeof OffscreenCanvas === 'undefined' || typeof VideoDecoder === 'undefined') return;
      const plan = [];
      let tag = '-:';
      for (const k in frameIndexByKey) {
        const ch = channels.get(k);
        if (!ch || !ch.ready || ch.disposed) continue;
        const idx = ch.index;
        const curIdx = clamp(Math.round(frameIndexByKey[k]), 0, idx.count - 1);
        const curGop = idx.gopStarts[curIdx];
        if (curGop <= 0) continue;
        const adjEnd = curGop - 1;
        const adjStart = idx.gopStarts[adjEnd];
        const cappedEnd = adjEnd - adjStart + 1 > MAX_GOP_FRAMES ? adjStart + MAX_GOP_FRAMES - 1 : adjEnd;
        const existing = ch.gopCache.get(adjStart);
        if (existing && existing.frames.has(cappedEnd) && existing.frames.has(adjStart)) continue;
        tag += k + '=' + adjStart + ';';
        plan.push({ ch, idx, curGop, adjStart, adjEnd: cappedEnd });
      }
      if (!plan.length) return;
      if (prefetchRunning && prefetchTag === tag) return;

      const pGen = ++prefetchGen;
      prefetchRunning = true;
      prefetchTag = tag;
      const localScratch = { scratch: null, scratchCtx: null, scratchW: 0, scratchH: 0 };
      try {
        for (let p = 0; p < plan.length; p++) {
          if (disposed || prefetchGen !== pGen) return;
          const { ch, idx, curGop, adjStart, adjEnd } = plan[p];
          if (ch.disposed) continue;
          const existing = ch.gopCache.get(adjStart);
          if (existing && existing.frames.has(adjEnd) && existing.frames.has(adjStart)) continue;
          const curEntry = ch.gopCache.get(curGop);
          if (curEntry) curEntry.lastUsed = ++lruTick;

          let dec = null;
          try {
            const samples = await readSampleBatch(ch.blob, idx, adjStart, adjEnd);
            if (disposed || ch.disposed || prefetchGen !== pGen || !samples.length) return;
            const ptsMap = new Map();
            let cursor = adjStart;
            dec = new VideoDecoder({
              output: vf => {
                let si = ptsMap.get(vf.timestamp);
                if (Array.isArray(si)) { const v = si.shift(); if (!si.length) ptsMap.delete(vf.timestamp); si = v; }
                else if (si !== undefined) ptsMap.delete(vf.timestamp);
                else si = Math.min(adjEnd, cursor);
                cursor = si + 1;
                try {
                  if (!disposed && !ch.disposed && prefetchGen === pGen) {
                    storeFrameBitmap(ch, adjStart, si, vf, curGop, localScratch);
                  }
                } finally {
                  vf.close();
                }
              },
              error: () => {}
            });
            activePrefetchDec = dec;
            dec.configure(ch.codecConfig);
            for (let i = 0; i < samples.length; i++) {
              if (disposed || ch.disposed || prefetchGen !== pGen) break;
              const s = samples[i], ts = idx.ptsUs[s.idx];
              const ex = ptsMap.get(ts);
              if (ex === undefined) ptsMap.set(ts, s.idx);
              else if (Array.isArray(ex)) ex.push(s.idx);
              else ptsMap.set(ts, [ex, s.idx]);
              dec.decode(new EncodedVideoChunk({
                type: (s.idx === adjStart || idx.isKey[s.idx]) ? 'key' : 'delta',
                timestamp: ts,
                duration: idx.durationsUs[s.idx] || 0,
                data: s.data
              }));
            }
            if (!disposed && !ch.disposed && prefetchGen === pGen) {
              await flushWithTimeout(dec, 1500);
            }
          } catch {} finally {
            if (activePrefetchDec === dec) activePrefetchDec = null;
            closeDecoder(dec);
          }
          await new Promise(r => setTimeout(r, 0));
        }
      } finally {
        if (prefetchGen === pGen) { prefetchRunning = false; prefetchTag = ''; }
        localScratch.scratch = null; localScratch.scratchCtx = null;
      }
    }

    function cancelWork() {
      cancelGen++;
      renderGen++;
      prefetchGen++;
      prefetchRunning = false;
      prefetchTag = '';
      if (activePrefetchDec) { closeDecoder(activePrefetchDec); activePrefetchDec = null; }
      for (const ch of channels.values()) resetChannelDecoder(ch);
    }

    function resetDecoders() {
      cancelWork();
    }

    function dispose() {
      disposed = true;
      cancelWork();
      for (const ch of channels.values()) disposeChannel(ch);
      channels.clear();
    }

    return { attach, setTargets, isReady, getTrackInfo, renderFrames, prefetchAdjacentGop, cancelWork, resetDecoders, dispose };
  }

  /* ── Adaptive O(1) fMP4 MSE Player for Online 3588 Multi-Camera Streaming ── */
  const mseIndexCache = new Map();
  function decodeB64Bytes(b64) {
    const bin = atob(b64), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function patchInitFourCC(initBytes, fromTag, toTag) {
    const out = new Uint8Array(initBytes);
    if (!fromTag || !toTag || fromTag.length !== 4 || toTag.length !== 4 || fromTag === toTag) return out;
    const boxes = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
    const walk = (s, e) => {
      for (let off = s; off + 8 <= e;) {
        let sz = mp4U32(out, off), h = 8;
        const typ = mp4Tag(out, off + 4);
        if (sz === 1) { if (off + 16 > e) break; sz = mp4U64(out, off + 8); h = 16; }
        else if (sz === 0) sz = e - off;
        if (sz < h || off + sz > e) break;
        if (boxes.has(typ)) walk(off + h, off + sz);
        else if (typ === 'stsd' && off + h + 16 <= off + sz) {
          const eo = off + h + 8;
          if (eo + 8 <= off + sz && mp4Tag(out, eo + 4) === fromTag) {
            for (let i = 0; i < 4; i++) out[eo + 4 + i] = toTag.charCodeAt(i);
          }
        }
        off += sz;
      }
    };
    walk(0, out.length);
    return out;
  }
  function findMseFrag(idx, tSec) {
    const n = idx.fragment_count;
    if (n <= 1 || !idx.timescale || !idx.times || idx.times.length < 2) return 0;
    const origin = idx.times[0], tgt = origin + Math.max(0, tSec) * idx.timescale;
    if (tgt <= origin) return 0;
    if (tgt >= idx.times[n]) return n - 1;
    let lo = 0, hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (idx.times[mid] <= tgt) {
        if (mid + 1 >= n || idx.times[mid + 1] > tgt) return mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return Math.max(0, Math.min(n - 1, lo));
  }
  function planMseBatch(idx, startIdx, maxFrags, maxBytes) {
    const n = idx.fragment_count;
    if (startIdx < 0 || startIdx >= n || !idx.offsets || idx.offsets.length < n + 1) return null;
    const byteStart = idx.offsets[startIdx];
    let endIdx = startIdx;
    while (endIdx + 1 < n && endIdx - startIdx + 1 < maxFrags) {
      const nextEnd = idx.offsets[endIdx + 2] - 1;
      if (nextEnd - byteStart + 1 > maxBytes) break;
      endIdx++;
    }
    const byteEnd = idx.offsets[endIdx + 1] - 1;
    return byteEnd >= byteStart ? { startIdx, endIdx, byteStart, byteEnd } : null;
  }
  function mseBufferedAhead(ranges, t) {
    for (let i = 0; i < ranges.length; i++) {
      const s = ranges.start(i), e = ranges.end(i);
      if (t >= s - 0.12 && t <= e + 0.05) return Math.max(0, e - t);
    }
    return 0;
  }
  function mseIsBuffered(ranges, t) {
    for (let i = 0; i < ranges.length; i++) {
      if (t >= ranges.start(i) - 0.12 && t <= ranges.end(i) - 0.04) return true;
    }
    return false;
  }
  function attachMseFmp4Player(video, videoUrl, indexUrl, opts = {}) {
    const MsCtor = global.MediaSource || global.ManagedMediaSource || null;
    let disposed = false, gen = 0, abortCtrl = null, seekTm = 0, objUrl = null;
    let ms = null, sb = null, nextFrag = 0, fetching = false, pendingSeek = null;
    let initDone = false, fellBack = false, index = null;
    const cleanups = [];
    const onEv = (ev, fn) => { video.addEventListener(ev, fn); cleanups.push(() => video.removeEventListener(ev, fn)); };
    const LOW_S = 3.5, HIGH_S = 8.0, MAX_FRAGS = 3, MAX_BYTES = 4 * 1024 * 1024, KEEP_BACK = 6, KEEP_AHEAD = 16;

    const teardownMse = () => {
      gen++;
      if (seekTm) { clearTimeout(seekTm); seekTm = 0; }
      if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
      fetching = false; sb = null; ms = null;
      if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
    };
    const fallbackNative = seekTo => {
      if (disposed || fellBack) return;
      fellBack = true;
      teardownMse();
      video._err = false;
      video.preload = 'auto';
      video.src = videoUrl;
      if (seekTo && seekTo > 0.05) {
        video.addEventListener('loadedmetadata', () => {
          if (!disposed && Number.isFinite(video.duration)) video.currentTime = Math.min(seekTo, Math.max(0, video.duration - 0.05));
        }, { once: true });
      }
    };
    const waitSb = (buf, g) => (!buf || !buf.updating) ? Promise.resolve() : new Promise(res => {
      const done = () => { buf.removeEventListener('updateend', done); buf.removeEventListener('error', done); res(); };
      buf.addEventListener('updateend', done, { once: true });
      buf.addEventListener('error', done, { once: true });
      if (disposed || g !== gen) done();
    });
    const evict = async (buf, curT, g, aggressive) => {
      if (disposed || g !== gen || !ms || ms.readyState !== 'open') return;
      const kb = aggressive ? 1 : KEEP_BACK, ka = aggressive ? 2.5 : KEEP_AHEAD;
      const r = buf.buffered, rem = [];
      for (let i = 0; i < r.length; i++) {
        const s = r.start(i), e = r.end(i);
        if (e < curT - kb) rem.push([s, e]);
        else if (s < curT - kb && curT - kb > s + 1) rem.push([s, curT - kb]);
        if (s > curT + ka) rem.push([s, e]);
      }
      for (const [s, e] of rem) {
        if (disposed || g !== gen || e <= s) return;
        await waitSb(buf, g);
        if (disposed || g !== gen) return;
        try { buf.remove(s, e); await waitSb(buf, g); } catch {}
      }
    };
    const appendSafe = async (buf, data, g) => {
      if (disposed || g !== gen || !ms || ms.readyState === 'closed') return false;
      await waitSb(buf, g);
      if (disposed || g !== gen) return false;
      try { buf.appendBuffer(data); await waitSb(buf, g); return !disposed && g === gen; }
      catch (err) {
        if (err?.name === 'QuotaExceededError') {
          await evict(buf, video.currentTime || 0, g, true);
          if (disposed || g !== gen) return false;
          buf.appendBuffer(data); await waitSb(buf, g); return !disposed && g === gen;
        }
        throw err;
      }
    };
    const fetchRange = async (s, e, sig) => {
      const r = await fetch(videoUrl, { headers: { Range: `bytes=${s}-${e}` }, signal: sig });
      if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
      return await r.arrayBuffer();
    };
    const pump = async (maxF = MAX_FRAGS) => {
      if (disposed || fetching || !sb || !ms || !initDone || !index) return;
      const g = gen, buf = sb, curT = pendingSeek ?? video.currentTime ?? 0;
      if (nextFrag >= index.fragment_count) {
        if (ms.readyState === 'open' && !buf.updating) { try { ms.endOfStream(); } catch {} }
        return;
      }
      if (mseBufferedAhead(buf.buffered, curT) >= HIGH_S && pendingSeek === null) return;
      const batch = planMseBatch(index, nextFrag, maxF, MAX_BYTES);
      if (!batch) return;
      fetching = true;
      const ac = new AbortController(); abortCtrl = ac;
      try {
        const chunk = await fetchRange(batch.byteStart, batch.byteEnd, ac.signal);
        if (disposed || g !== gen) return;
        await evict(buf, curT, g, false);
        if (!(await appendSafe(buf, chunk, g))) return;
        nextFrag = batch.endIdx + 1;
        if (pendingSeek !== null) {
          const tgt = pendingSeek; pendingSeek = null;
          if (!mseIsBuffered(buf.buffered, tgt) && buf.buffered.length > 0) {
            let best = null, bestD = 1.5;
            for (let i = 0; i < buf.buffered.length; i++) {
              const s = buf.buffered.start(i), d = Math.abs(s - tgt);
              if (d < bestD) { bestD = d; best = s; }
            }
            if (best !== null) video.currentTime = best;
          }
        }
        if (nextFrag >= index.fragment_count && ms.readyState === 'open' && !buf.updating) {
          try { ms.endOfStream(); } catch {}
        }
      } catch (err) {
        if (err?.name === 'AbortError' || disposed || g !== gen) return;
        fallbackNative(video.currentTime || opts.initialTime);
        return;
      } finally {
        if (abortCtrl === ac) abortCtrl = null;
        fetching = false;
      }
      if (!disposed && g === gen && nextFrag < index.fragment_count && mseBufferedAhead(buf.buffered, video.currentTime || 0) < LOW_S) {
        void pump(MAX_FRAGS);
      }
    };
    const seekTo = tSec => {
      if (disposed || !sb || !initDone || !index) return;
      if (mseIsBuffered(sb.buffered, tSec)) {
        const f = findMseFrag(index, tSec);
        if (nextFrag <= f) nextFrag = f + 1;
        void pump(MAX_FRAGS);
        return;
      }
      gen++;
      if (abortCtrl) { abortCtrl.abort(); abortCtrl = null; }
      fetching = false; pendingSeek = tSec;
      const tf = findMseFrag(index, tSec);
      const sf = !index.keyframe_aligned && tf > 0 ? tf - 1 : tf;
      nextFrag = sf;
      void pump(!index.keyframe_aligned && tf > 0 ? 2 : 1);
    };

    onEv('timeupdate', () => { if (!disposed && sb && initDone && !fetching && mseBufferedAhead(sb.buffered, video.currentTime || 0) < LOW_S) void pump(MAX_FRAGS); });
    onEv('waiting', () => {
      if (disposed || !sb || !initDone || fetching) return;
      const t = video.currentTime || 0;
      if (!mseIsBuffered(sb.buffered, t)) seekTo(t);
      else if (nextFrag < index.fragment_count) void pump(MAX_FRAGS);
    });
    onEv('seeking', () => {
      if (disposed || !sb || !initDone) return;
      const t = video.currentTime || 0;
      if (mseIsBuffered(sb.buffered, t)) { seekTo(t); return; }
      if (seekTm) clearTimeout(seekTm);
      seekTm = setTimeout(() => { seekTm = 0; seekTo(video.currentTime || 0); }, 25);
    });
    onEv('error', () => { if (!disposed && !fellBack && ms) fallbackNative(video.currentTime || opts.initialTime); });

    (async () => {
      if (!MsCtor || typeof MsCtor.isTypeSupported !== 'function') { fallbackNative(opts.initialTime); return; }
      try {
        let idx = mseIndexCache.get(indexUrl);
        if (!idx) {
          const ac = new AbortController(); abortCtrl = ac;
          const r = await fetch(indexUrl, { signal: ac.signal });
          if (abortCtrl === ac) abortCtrl = null;
          if (!r.ok) throw new Error('HTTP ' + r.status);
          idx = await r.json();
          if (idx?.sealed) {
            if (mseIndexCache.size >= 64) mseIndexCache.delete(mseIndexCache.keys().next().value);
            mseIndexCache.set(indexUrl, idx);
          }
        }
        if (disposed) return;
        if (!idx || idx.mode !== 'mse_fmp4' || !idx.fragmented || !idx.fragment_count || !idx.codec) {
          fallbackNative(opts.initialTime); return;
        }
        let mime = `video/mp4; codecs="${idx.codec}"`, patchFrom = null, patchTo = null;
        if (!MsCtor.isTypeSupported(mime)) {
          if (idx.alt_codec && MsCtor.isTypeSupported(`video/mp4; codecs="${idx.alt_codec}"`)) {
            mime = `video/mp4; codecs="${idx.alt_codec}"`;
            patchFrom = idx.codec.slice(0, 4); patchTo = idx.alt_codec.slice(0, 4);
          } else { fallbackNative(opts.initialTime); return; }
        }
        index = idx;
        ms = new MsCtor();
        objUrl = URL.createObjectURL(ms);
        video.src = objUrl;
        ms.addEventListener('sourceopen', async () => {
          if (disposed || !ms) return;
          const g = gen;
          try {
            sb = ms.addSourceBuffer(mime);
            let initBytes = idx.init_b64 ? decodeB64Bytes(idx.init_b64) : new Uint8Array(await fetchRange(0, idx.init_end - 1, (abortCtrl = new AbortController()).signal));
            if (disposed || g !== gen) return;
            if (patchFrom && patchTo) initBytes = patchInitFourCC(initBytes, patchFrom, patchTo);
            if (!(await appendSafe(sb, initBytes, g))) return;
            if (idx.duration_s > 0 && Number.isFinite(idx.duration_s) && ms.readyState === 'open') {
              try { ms.duration = idx.duration_s; } catch {}
            }
            initDone = true;
            const st = Math.max(0, Math.min(video.currentTime || opts.initialTime || 0, Math.max(0, idx.duration_s - 0.1)));
            const tf = findMseFrag(idx, st);
            nextFrag = !idx.keyframe_aligned && tf > 0 ? tf - 1 : tf;
            if (st > 0.05) { pendingSeek = st; video.currentTime = st; }
            await pump(!idx.keyframe_aligned && tf > 0 ? 2 : 1);
          } catch { if (!disposed) fallbackNative(opts.initialTime); }
        }, { once: true });
      } catch (err) {
        if (err?.name !== 'AbortError' && !disposed) fallbackNative(opts.initialTime);
      }
    })();

    return {
      isFallingBack: () => !fellBack && !!ms,
      dispose() {
        disposed = true;
        teardownMse();
        while (cleanups.length) cleanups.pop()?.();
      }
    };
  }

  global.NeoteMsePlayer = { attach: attachMseFmp4Player };
  global.ViewerFrameEngine = { parseMp4IndexFromBytes, parseMp4Index, createController };
  global.ViewerStrings = ViewerStrings;
  global.TarReader = { readTar };
  global.RecordingAnalysis = { parseCsv, readTiming, readSignals, alignChannels, parseTactileForceCsv, lowerBound, csvText, positive };
  global.RobotManifest = { bits, sensorFlags, defaults, loadThresholds, manifestEntry, run, cameraKey, lowerBound, nearest, mediaTime, annotationKey, rawAt, clock };
  global.NeoteCore = { ROLES, resolveRole, isOverviewKey, isStereoSize, parseSessionMeta, parseTrackerInfo, parsePoseCsvDataset, parseTactileForceCsv, $, $$, el, clamp, positive, safeFile, storeGet, storeSet, storeJson, storeSaveJson, safeBigIntDiff, MAX_POOL };
})(globalThis);
