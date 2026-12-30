/* NeoteAI Data Viewer controller: playback, 3588 QA strip, timeline, inspector, analysis. */
(() => {
  'use strict';

  const C = window.NeoteCore, A = window.RecordingAnalysis, M = window.RobotManifest, P = window.NeotePanels, B = M.bits;
  const { $, $$, el, clamp } = C;
  const ISSUE_LBL = { syncFail: 'qaSyncCritical', syncWarn: 'qaSyncWarning', synthetic: 'qaSynthetic', sequence: 'qaSequence', cameraInvalid: 'qaCamera', pose: 'qaMissingPose', sensorGaps: 'qaGaps', hardware: 'qaHardwareNo', sensorWarnings: 'qaSensor', incomplete: 'qaIncomplete' };
  const MASK_LBL = [[B.SYNC_FAIL, 'qaSyncCritical'], [B.SYNC_WARN, 'qaSyncWarning'], [B.SYNTHETIC, 'qaSynthetic'], [B.SEQUENCE, 'qaSequence'], [B.CAMERA, 'qaCamera'], [B.GRIPPER, 'qaGripIssue'], [B.IMU, 'qaImuIssue'], [B.POSE, 'qaMissingPose'], [B.BUTTON, 'qaButtonEdge']];
  const TL_COLS = [['#7f8881', '#4f9f70', '#d7a650', '#cb534a'], ['#758078', '#9b7773', '#dd8e47', '#d5544e'], ['#758078', '#4e92c3', '#945ab7', '#6874c5'], ['#5f986e', '#939992', '#d7a650', '#cf554c']];
  const MARKS = ['', 'accepted', 'review', 'discard'];
  const markLabel = m => ({ accepted: 'qaAccepted', review: 'qaReview', discard: 'qaDiscard' }[m] || 'qaUnmarked');

  const validLay = (v, fb) => ['clear', 'compact', 'single', 'auto'].includes(v) ? v : fb;
  const prefs = {
    lang: C.storeGet('rdv.lang', 'zh') === 'en' ? 'en' : 'zh',
    theme: C.storeGet('rdv.theme', 'light') === 'dark' ? 'dark' : 'light',
    layout: validLay(C.storeGet('rdv.layout', 'clear'), 'clear'),
    linkedLayout: validLay(C.storeGet('rdv.linkedLayout', 'single'), 'single'),
    sync: C.storeGet('rdv.sync', 'capture') === 'video' ? 'video' : 'capture',
    boost: !!C.storeJson('rdv.camera.lowLight', false),
    osd: !!C.storeJson('rdv.camera.osd', false),
    transforms: C.storeJson('rdv.camera.transforms', {}) || {}
  };
  const S = {
    sessions: [], session: null, dataset: null, view: 'cameras', time: 0, duration: 0, playing: false,
    rate: 1, anchorT: 0, anchorAt: 0, lastUpd: 0, lastSync: 0, raf: 0, tiles: [], focus: null,
    busy: false, dragDepth: 0, toastTm: 0, audio: false, autoStart: false, qaFilter: 'all',
    thresholds: M.loadThresholds(), forcedIdx: null, loadTask: null, rescanTask: null,
    hudIdx: -2, hudAt: 0, inspIdx: -2, inspAt: 0, inspTm: 0, inspPool: null,
    tlW: 0, tlDur: 0, tlHover: -2, tlScrub: null, tlRect: null, tlCursorX: NaN, mosaicGen: 0,
    frameEngine: null, attachGen: 0, playGen: 0, snapGen: 0, bgSyncTm: 0, bgPrefetchTm: 0, roRaf: 0,
    scrubPlay: false, scrubKey: null,
    hold: { active: false, key: null, dir: 0, step: 1, desiredIdx: -1, renderedIdx: -1, rendering: false },
    step: { inFlight: false, pendingIdx: -1 },
    tr: { en: null, act: '', cur: '', frame: '', title: '', ratio: -1, focus: '' },
    board: {
      available: false,
      apiBase: (location.protocol === 'http:' || location.protocol === 'https:') ? '' : 'http://127.0.0.1:4173',
      scanning: false, boards: [], activeId: null, sessions: [], loadingSessions: false,
      error: null, sort: 'newest', cache: new Map(), openCache: new Map(), reqGen: 0
    }
  };
  const clock = M.clock(), listeners = new Map(), downloads = new Map(), numFmts = new Map(), annStore = P.createAnnotationStore(), sessionStore = P.createSessionStore(), forceStore = P.createForceStore();
  let persistSaveTm = 0, sessionStoreReady = null;
  const slimQa = qa => qa ? { grade: qa.grade, frames: qa.frames, duration: qa.duration, fps: qa.fps, cameraCount: qa.cameraCount } : null;
  const schedulePersistState = () => {
    clearTimeout(persistSaveTm);
    persistSaveTm = setTimeout(() => {
      for (const ep of S.sessions) if (ep.persistId) sessionStore.patch(ep.persistId, { time: ep === S.session ? S.time : (ep.time || 0), view: ep === S.session ? S.view : (ep.savedView || null), active: ep === S.session, qa: slimQa(ep.qa), title: ep.title });
    }, 350);
  };
  const renderRecentWelcome = () => {
    const box = $('recentSessions');
    if (S.session) { box.hidden = true; return; }
    const pending = S.sessions.filter(x => x.needsPermission && x.persistHandle);
    if (pending.length) {
      box.replaceChildren(
        el('div', { class: 'recent-sessions-copy' },
          el('strong', { text: t('sessionRestoreTitle') }),
          el('div', { class: 'recent-sessions-list' }, ...pending.slice(0, 4).map(ep => el('span', { class: 'recent-sessions-pill', text: ep.title })))
        ),
        el('div', { class: 'recent-sessions-actions' },
          el('button', { type: 'button', class: 'btn primary', text: t('sessionRestoreBtn'), on: { click: () => openEpisode(pending.find(x => x.wasActive) || pending[0]) } })
        )
      );
      box.hidden = false;
      return;
    }
    const recent = sessionStoreReady === false ? sessionStore.recent() : [];
    if (!recent.length) { box.hidden = true; return; }
    box.replaceChildren(
      el('div', { class: 'recent-sessions-copy' },
        el('strong', { text: t('sessionRestoreTitle') }),
        el('div', { class: 'recent-sessions-list' }, ...recent.slice(0, 4).map(r => el('span', { class: 'recent-sessions-pill', text: r.title || r.source }))),
        el('small', { text: t('sessionFileOriginNote') })
      ),
      el('div', { class: 'recent-sessions-actions' },
        el('button', { type: 'button', class: 'btn quiet', text: t('sessionClearRecent'), on: { click: () => { sessionStore.clearRecent(); renderRecentWelcome(); } } })
      )
    );
    box.hidden = false;
  };
  const on = (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); return () => listeners.get(ev)?.delete(fn); };
  const emit = (ev, v) => { for (const fn of listeners.get(ev) || []) fn(v); };
  const t = (k, v = {}) => (window.ViewerStrings[k]?.[prefs.lang === 'en' ? 1 : 0] || k).replace(/\{(\w+)\}/g, (m, x) => v[x] ?? m);
  const describe = (n, s) => { n.title = s; n.setAttribute('aria-label', s); };
  const setPressed = (b, a) => { b.classList.toggle('active', !!a); b.setAttribute('aria-pressed', String(!!a)); };
  const icon = n => '<svg class="icon" aria-hidden="true"><use href="#i-' + n + '"/></svg>';
  const curLayout = () => S.view === 'linked' ? prefs.linkedLayout : prefs.layout;
  const issueLabel = k => t(ISSUE_LBL[k] || 'qaIncomplete');
  const fmt = v => v == null || Number.isNaN(v) ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  const number = (v, d = 2) => {
    if (!Number.isFinite(v)) return '—';
    const k = document.documentElement.lang + ':' + d;
    if (!numFmts.has(k)) numFmts.set(k, new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: d }));
    return numFmts.get(k).format(v);
  };
  const ms = v => Number.isFinite(v) ? number(v, 2) + ' ms' : '—';
  const percent = v => Number.isFinite(v) ? number(v * 100, 1) + '%' : '—';
  const label = ch => { const sp = C.resolveRole(ch.key); return sp ? t(sp.label) : ch.key.replace(/_/g, ' '); };
  const isOverview = ch => C.isOverviewKey(ch.key);
  const isStereo = ch => C.isStereoSize(ch.width, ch.height);
  const offset = ch => prefs.sync === 'capture' ? ch.offset ?? 0 : 0;
  const fps = () => S.session?.fps ?? 30;
  const resText = ch => ch.width ? ch.width + ' × ' + ch.height : '—';
  const tfOf = k => Object.hasOwn(prefs.transforms, k) ? prefs.transforms[k] : { rotate: false, mirror: false };
  const timeText = (sec, d = 1) => {
    const u = 10 ** d, tk = Math.max(0, Math.round((sec || 0) * u)), w = Math.floor(tk / u), p = v => String(v).padStart(2, '0');
    const h = Math.floor(w / 3600);
    return (h ? p(h) + ':' : '') + p(Math.floor(w / 60) % 60) + ':' + p(w % 60) + '.' + String(tk % u).padStart(d, '0');
  };
  const toast = (msg, err = false) => {
    const n = $('toast'); clearTimeout(S.toastTm); n.textContent = msg; n.classList.toggle('error', err); n.hidden = false;
    S.toastTm = setTimeout(() => { n.hidden = true; }, err ? 7000 : 3200);
  };
  const download = (blob, name) => {
    const u = URL.createObjectURL(blob), a = el('a', { href: u, download: name });
    document.body.append(a); a.click(); a.remove();
    downloads.set(u, setTimeout(() => { downloads.delete(u); URL.revokeObjectURL(u); }, 1500));
  };
  const loadProgress = (nm, p) => { $('loadingFile').textContent = nm; p == null ? $('progress').removeAttribute('value') : ($('progress').value = p); };

  /* ── 3588-Aware Recording Loader (Lazy Non-Alignment CSVs) ─────────────── */
  async function readRecording(entries, source, { scan = true } = {}) {
    const paths = entries.map(e => ({ ...e, name: e.name.replace(/\\/g, '/').replace(/^\.\//, '') }));
    let malformed = 0;
    const readJ = async rx => {
      const e = paths.find(x => rx.test(x.name)); if (!e) return null;
      try { const o = JSON.parse((await e.blob.text()).replace(/^\uFEFF/, '')); return o && typeof o === 'object' && !Array.isArray(o) ? o : (malformed++, null); }
      catch { malformed++; return null; }
    };
    const [meta, info, sealed, calib] = await Promise.all([readJ(/(?:^|\/)metadata\.json$/i), readJ(/(?:^|\/)meta\/info\.json$/i), readJ(/(?:^|\/)\.sealed$/i), readJ(/(?:^|\/)tracker_calibration\.json$/i)]);
    const m3 = C.parseSessionMeta(meta, info, sealed, calib);
    const schema = meta?.camera_timestamp_schema?.unit === 'ms' && Number(meta.camera_timestamp_schema.version) >= 3 ? meta.camera_timestamp_schema : (m3.is3588V3 ? { version: 5, unit: 'ms' } : null);

    const videos = new Map(), segs = new Map();
    for (const e of paths) {
      const sm = e.name.match(/^(.*?)(?:observation\.image\.)([^/]+)\/video\.(\d+)\.mp4$/i);
      if (sm && (!sm[1] || sm[1].endsWith('/'))) { (segs.get(sm[2]) || segs.set(sm[2], []).get(sm[2])).push({ idx: +sm[3], entry: e, dir: e.name.slice(0, e.name.lastIndexOf('/')) }); continue; }
      const std = e.name.match(/^(.*?)(?:observation\.image\.)([^/]+)\/video\.mp4$/i), fb = e.name.match(/^(.*\/)?([^/]+)\/(?:video|image)\.mp4$/i);
      if (std && (!std[1] || std[1].endsWith('/'))) videos.set(std[2], { entry: e, dir: e.name.slice(0, e.name.lastIndexOf('/')) });
      else if (fb && /camera|view|wrist|tactile|fisheye|eye|ego|hand|image/i.test(fb[2]) && !videos.has(fb[2])) videos.set(fb[2], { entry: e, dir: e.name.slice(0, e.name.lastIndexOf('/')) });
    }
    for (const [k, l] of segs) if (!videos.has(k)) { l.sort((a, b) => a.idx - b.idx); videos.set(k, { entry: l[0].entry, dir: l[0].dir, segments: l.map(x => x.entry.blob) }); }
    const manifest = M.manifestEntry(paths), identity = manifest?.name.replace(/(?:^|\/)(?:meta\/)?global_frame_manifest\.jsonl$/i, '').split('/').at(-1);
    const leftTrackerCsv = paths.find(e => /(?:^|\/)observation\.state\.left_tracker\/data\.csv$/i.test(e.name)) || paths.find(e => /(?:^|\/)(?:raw\/pico\/)?.*(?:left|tracker_left).*\.csv$/i.test(e.name));
    const rightTrackerCsv = paths.find(e => /(?:^|\/)observation\.state\.right_tracker\/data\.csv$/i.test(e.name)) || paths.find(e => /(?:^|\/)(?:raw\/pico\/)?.*(?:right|tracker_right).*\.csv$/i.test(e.name));
    if (!videos.size && !manifest && !leftTrackerCsv && !rightTrackerCsv) throw new Error(t('noVideo'));

    const channels = [...videos].sort(([a], [b]) => (C.resolveRole(a)?.order ?? 99) - (C.resolveRole(b)?.order ?? 99) || a.localeCompare(b)).map(([key, { entry, dir, segments }]) => {
      const sp = C.resolveRole(key), mc = m3.cameras[key] || (sp && (m3.cameras[sp.role] || m3.cameras[sp.channel])) || {};
      return { key, dir, blob: entry.blob, segments: segments || null, group: sp ? sp.group : (/tactile/i.test(key) ? 'tactile' : 'main'), hz: mc.hz ?? null, rawHz: mc.rawHz ?? null, frames: mc.frames ?? null, ptsOffsetMs: mc.ptsOffsetMs ?? null, required: mc.required ?? true, width: 0, height: 0, duration: 0, timing: null, rawTiming: null, force: null, offset: null, url: null, video: null, rightVideo: null };
    });
    const files = new Map(paths.map(e => [e.name.toLowerCase(), e])), tsNames = new Set();
    const forceNames = ['force.csv', 'force_best4_aligned.csv', 'force_best20_aligned.csv', 'force_best4.csv', 'force_best20.csv', 'video_best4.csv', 'video_best20.csv'];
    await Promise.all(channels.map(async ch => {
      const e = files.get((ch.dir + '/timestamps.csv').toLowerCase());
      if (e) {
        tsNames.add(e.name);
        try { const { timing, table } = A.readTiming(await e.blob.text(), ch.hz, schema); ch.timing = timing; if (table.text) ch._ts = { table, name: e.name }; } catch { malformed++; }
      }
      if (ch.group === 'tactile') {
        for (const fn of forceNames) {
          const fe = files.get((ch.dir + '/' + fn).toLowerCase());
          if (!fe) continue;
          tsNames.add(fe.name);
          try {
            const parsed = A.parseTactileForceCsv(await fe.blob.text(), ch.frames || 0, { source: 'file' });
            if (parsed) { ch.force = parsed; break; }
          } catch { malformed++; }
        }
      }
    }));

    const alignment = A.alignChannels(channels), reference = channels.filter(c => c.offset !== null).sort((a, b) => a.offset - b.offset)[0] || channels[0] || { key: 'pose', hz: m3.outputFps || 30, offset: 0, frames: 0, timing: null };
    const refFps = reference.hz || reference.timing?.hz || m3.outputFps || 30;
    const title = [meta?.task_title, meta?.task, info?.session_id, meta?.episode_id].find(v => typeof v === 'string' && v.trim()) || source.replace(/\.tar$/i, '');
    let csvPoseDataset = null;
    if ((!manifest || m3?.trackerInfo || !videos.size) && (leftTrackerCsv || rightTrackerCsv)) {
      try {
        const [lt, rt] = await Promise.all([leftTrackerCsv ? leftTrackerCsv.blob.text() : null, rightTrackerCsv ? rightTrackerCsv.blob.text() : null]);
        csvPoseDataset = C.parsePoseCsvDataset(lt, rt, refFps);
      } catch {}
    }
    const session = { source, title, meta: meta || info, info, sealed, m3, schema, malformed, channels, alignment, reference, fps: refFps, signals: [], _paths: paths, _files: files, _tsNames: tsNames, _csvDone: false, manifest: manifest?.blob || null, csvPoseDataset, identity, time: 0, loop: { a: null, b: null, enabled: false }, filter: 'all', custom: new Set(channels.map(c => c.key)), columns: 0, split: false, chartMode: 'timing', track: { timing: 0, signal: 0 } };
    if (scan) await scanEpisode(session);
    return session;
  }
  async function ensureCsv(s) {
    if (!s || s._csvDone) return; s._csvDone = true;
    for (const ch of s.channels) {
      if (ch._ts) { s.signals.push(...A.readSignals(ch._ts.table, ch._ts.name, ch.hz || s.fps, s.alignment.clock, s.alignment.origin, !!s.schema, ch.offset ?? 0).map(x => ({ ...x, channel: ch }))); ch._ts = null; }
      const re = s._files.get((ch.dir + '/timestamps_raw.csv').toLowerCase());
      if (re) { s._tsNames.add(re.name); try { ch.rawTiming = A.readTiming(await re.blob.text(), ch.rawHz, s.schema).timing; } catch { s.malformed++; } }
    }
    for (const e of s._paths) if (/\.csv$/i.test(e.name) && !s._tsNames.has(e.name)) {
      try { s.signals.push(...A.readSignals(await e.blob.text(), e.name, s.fps, s.alignment.clock, s.alignment.origin, !!s.schema && /(?:^|\/)observation\./i.test(e.name))); } catch { s.malformed++; }
    }
  }

  /* ── Manifest QA, Session Lifecycle, Import ────────────────────────────── */
  async function scanEpisode(ep, signal) {
    if (!ep.manifest) return;
    try { const r = await M.run(ep.manifest, { summaryOnly: true, thresholds: S.thresholds, fps: ep.fps, signal }); ep.qa = r.summary; ep.qaError = null; if (!ep.annotation) ep.annotation = await annStore.get(ep); }
    catch (e) { if (signal?.aborted) throw e; ep.qaError = e.message || String(e); }
  }
  async function activateManifest(ep) {
    renderQa(); if (!ep?.manifest) return;
    const ac = new AbortController(); S.loadTask?.abort(); S.loadTask = ac; renderQa();
    try {
      const r = await M.run(ep.manifest, { thresholds: S.thresholds, fps: ep.fps, signal: ac.signal });
      if (S.loadTask !== ac || S.session !== ep) return;
      S.loadTask = null; ep.qa = r.summary; ep.qaError = null;
      if (!ep.annotation) ep.annotation = await annStore.get(ep);
      if (ac.signal.aborted || S.session !== ep) return;
      S.dataset = r.dataset; S.forcedIdx = null; S.hudIdx = S.inspIdx = -2; S.inspPool = null;
      for (const c of ep.channels) { c._mKeyData = S.dataset; c._mKey = M.cameraKey(S.dataset, c.key); }
      S.tiles.forEach(tl => { tl.mKey = camKeyOf(tl.channel); });
      emit('data', r.dataset); publishClock(true); updateDuration(); renderSidebar(); renderQa(); drawTimeline();
      if (!S.playing && !S.scrubPlay && clock.current.index >= 0) snapPausedFrame(clock.current.index, { syncVideosInBg: true, prefetchDir: -1 });
    } catch (e) { if (ac.signal.aborted || S.session !== ep) return; S.loadTask = null; ep.qaError = e.message || String(e); renderSidebar(); renderQa(); }
  }
  async function setMark(ep, mark, note = ep?.annotation?.note || '') {
    if (!ep?.qa || !MARKS.includes(mark)) return;
    ep.annotation = { mark, note, updatedAt: new Date().toISOString() };
    renderQa(); renderSidebar(); emit('annotation', ep); await annStore.set(ep, ep.annotation);
  }
  const seekFrame = (idx, o = {}) => {
    if (!S.dataset || idx < 0 || idx >= S.dataset.timeSec.length) return false;
    if (o.pause !== false) pause();
    seek(M.mediaTime(S.dataset, idx), idx, o);
    return true;
  };
  const publishClock = (exact = false, idx) => { if (idx !== undefined) S.forcedIdx = idx; if (!S.dataset || !exact || (S.playing && idx == null)) S.forcedIdx = null; clock.publish(S.dataset, S.time, S.playing, exact, S.forcedIdx); };
  const stopRvfc = v => { if (v && v._rvfcId != null && typeof v.cancelVideoFrameCallback === 'function') { try { v.cancelVideoFrameCallback(v._rvfcId); } catch {} v._rvfcId = null; } };
  const disposeVid = v => { if (v._mse) { try { v._mse.dispose(); } catch {} v._mse = null; } stopRvfc(v); v.pause(); v.removeAttribute('src'); v.load(); };
  function releaseSession(s) {
    S.loadTask?.abort(); S.loadTask = S.dataset = null; S.inspPool = null;
    S.attachGen++; S.playGen++; S.snapGen++;
    clearTimeout(S.bgSyncTm); S.bgSyncTm = 0; clearTimeout(S.bgPrefetchTm); S.bgPrefetchTm = 0; clearTimeout(S.inspTm); S.inspTm = 0;
    S.hold.active = false; S.hold.rendering = false; S.step.inFlight = false; S.step.pendingIdx = -1;
    if (S.frameEngine) { try { S.frameEngine.dispose(); } catch {} S.frameEngine = null; }
    downloads.forEach((tm, u) => { clearTimeout(tm); URL.revokeObjectURL(u); }); downloads.clear();
    for (const c of s.channels) { if (c.video) disposeVid(c.video); if (c.rightVideo) disposeVid(c.rightVideo); if (c.url && !c.remoteUrl) URL.revokeObjectURL(c.url); c.video = c.rightVideo = c.url = null; c._mKey = null; c._mKeyData = null; }
    if (s.batchFiles) { s.lazy = true; s.channels = []; s.signals = []; s._csvDone = false; s.meta = s.reference = s.alignment = null; }
    emit('release'); publishClock(true);
  }
  const registerEpisode = ep => S.sessions.find(x => x === ep || (x.batchPath && x.batchPath === ep.batchPath && x.qa?.key === ep.qa?.key && x.manifest?.size === ep.manifest?.size)) || (S.sessions.push(ep), ep);
  async function loadFromHandle(handle, kind, source) {
    if (kind === 'file-handle') {
      const f = await handle.getFile();
      return window.TarReader.readTar(f, p => loadProgress(source, p * 0.85));
    }
    return P.walkDirHandle(handle, handle.name || source);
  }
  async function openEpisode(req) {
    if (!req || S.busy) return;
    const ep = req.batchFiles ? registerEpisode(req) : req;
    if (!ep.lazy) { selectSession(ep); return; }
    S.busy = true; pause(); $('loading').hidden = false; loadProgress(ep.source, null);
    try {
      let entries = ep.batchFiles;
      if (ep.needsPermission && ep.persistHandle) {
        const perm = await ep.persistHandle.requestPermission({ mode: 'read' });
        if (perm !== 'granted') { toast(t('sessionRestoreDenied'), true); return; }
        entries = await loadFromHandle(ep.persistHandle, ep.persistKind, ep.source);
      }
      const rec = await readRecording(entries, ep.source, { scan: !ep.batchFiles });
      Object.assign(ep, rec, { lazy: false, needsPermission: false, qa: rec.qa || ep.qa, qaError: rec.qaError || ep.qaError, annotation: ep.annotation, identity: rec.identity || ep.identity, time: ep.time ?? 0, loop: ep.loop ?? rec.loop, filter: ep.filter ?? rec.filter, custom: ep.custom ?? rec.custom, columns: ep.columns ?? rec.columns, split: ep.split ?? rec.split, chartMode: ep.chartMode ?? rec.chartMode, track: ep.track ?? rec.track });
      if (ep.savedView) S.view = ep.savedView;
      else if (!S.session && S.view === 'cameras') S.view = 'linked';
      selectSession(ep);
      schedulePersistState();
    } catch (e) { toast(t('importFailed', { name: ep.source, reason: e.message }), true); renderSidebar(); }
    finally { S.busy = false; $('loading').hidden = true; }
  }
  async function importRecordings(items) {
    if (!items.length || S.busy) return;
    S.busy = true; $('loading').hidden = false; $('main').inert = true;
    let newest = null, ok = 0; const errs = [];
    try {
      for (const it of items) {
        loadProgress(it.name, it.file ? 0 : null);
        try {
          const es = it.file ? await window.TarReader.readTar(it.file, p => loadProgress(it.name, p * 0.85)) : it.entries;
          loadProgress(it.name, 0.88);
          newest = await readRecording(es, it.name);
          newest.persistId = it.persistId || ('s-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7));
          if (it.handle) { newest.persistHandle = it.handle; newest.persistKind = it.persistKind || (it.file ? 'file-handle' : 'dir-handle'); }
          S.sessions.push(newest); ok++;
          sessionStore.save({
            id: newest.persistId,
            kind: newest.persistKind || (it.file ? 'tar-blob' : 'entries-blob'),
            source: newest.source, title: newest.title, time: 0, view: S.view, active: true,
            qa: slimQa(newest.qa), savedAt: Date.now(),
            handle: it.handle || null, file: it.handle ? null : (it.file || null), entries: it.handle ? null : (it.file ? null : it.entries)
          });
        } catch (e) { errs.push(t('importFailed', { name: it.name, reason: e.message || String(e) })); }
      }
      if (newest) { S.board.activeId = null; $('searchInput').value = ''; renderBoardBar(); selectSession(newest, true); schedulePersistState(); }
      errs.length ? toast(errs.join('\n'), true) : ok && toast(t('importDone', { n: ok }));
    } finally { S.busy = false; $('main').inert = false; $('loading').hidden = true; }
  }
  async function restoreSessions() {
    sessionStoreReady = await sessionStore.isPersistent();
    const records = sessionStoreReady ? await sessionStore.list() : [];
    if (!records.length) { renderRecentWelcome(); return; }
    let restoredAuto = 0, activeEp = null;
    for (const rec of records) {
      try {
        if (rec.handle) {
          let perm = 'prompt';
          try { perm = await rec.handle.queryPermission({ mode: 'read' }); } catch {}
          if (perm === 'granted') {
            const es = await loadFromHandle(rec.handle, rec.kind, rec.source);
            const ep = await readRecording(es, rec.source);
            ep.persistId = rec.id; ep.persistHandle = rec.handle; ep.persistKind = rec.kind;
            ep.time = rec.time || 0; ep.savedView = rec.view || null;
            S.sessions.push(ep); restoredAuto++;
            if (rec.active || !activeEp) activeEp = ep;
          } else {
            S.sessions.push({
              source: rec.source, title: rec.title || rec.source, qa: rec.qa || null, lazy: true, needsPermission: true,
              persistId: rec.id, persistHandle: rec.handle, persistKind: rec.kind, time: rec.time || 0, savedView: rec.view || null,
              wasActive: !!rec.active, channels: [], signals: [], loop: { a: null, b: null, enabled: false },
              filter: 'all', custom: new Set(), columns: 0, split: false, chartMode: 'timing', track: { timing: 0, signal: 0 }
            });
          }
        } else if (rec.file || rec.entries) {
          const es = rec.file ? await window.TarReader.readTar(rec.file) : rec.entries;
          const ep = await readRecording(es, rec.source);
          ep.persistId = rec.id; ep.time = rec.time || 0; ep.savedView = rec.view || null;
          S.sessions.push(ep); restoredAuto++;
          if (rec.active || !activeEp) activeEp = ep;
        }
      } catch {
        sessionStore.remove(rec.id);
      }
    }
    renderSidebar();
    if (activeEp) {
      if (activeEp.savedView) S.view = activeEp.savedView;
      selectSession(activeEp, false);
      toast(t('sessionRestored', { n: restoredAuto }));
    } else {
      renderRecentWelcome();
    }
  }
  const importTar = files => { const l = [...files].filter(f => /\.tar$/i.test(f.name) || f.type === 'application/x-tar').map(f => ({ name: f.name, file: f })); l.length ? importRecordings(l) : files.length && toast(t('wrongType'), true); };

  function selectSession(s, initPlay = false) {
    if (s === S.session) return;
    pause(); closeFocus(); if (S.session) { S.session.time = S.time; releaseSession(S.session); }
    plots.destroyLegacy();
    S.session = s; S.autoStart = initPlay; S.time = s?.time || 0; S.duration = 0; S.tiles = []; S.hudIdx = S.inspIdx = S.tlHover = -2;
    S.tr.en = null; S.tr.ratio = -1; S.tr.cur = S.tr.frame = S.tr.title = S.tr.focus = '';
    $('cameraGrid').replaceChildren(); $('welcome').hidden = !!s; $('session').hidden = $('player').hidden = !s;
    updateCustomPanel(false); renderSidebar(); renderRecentWelcome();
    if (!s) { $('frameInspector').hidden = true; $('qaInspectorBtn').setAttribute('aria-expanded', 'false'); drawTimeline(); emit('closed'); return; }
    $('sessionSource').textContent = s.source; $('episodeTitle').textContent = s.title;
    const epId = s.info?.session_id || s.meta?.episode_id || '';
    $('episodeId').textContent = epId && epId !== s.title ? epId : ''; $('episodeId').hidden = !$('episodeId').textContent;
    const dlTar = $('downloadTarBtn');
    if (s.remote?.tarUrl && s.remote.datasetStatus === 'ready') {
      dlTar.href = s.remote.tarUrl; dlTar.download = (s.remote.sessionId || 'episode') + '.tar'; dlTar.hidden = false;
    } else {
      dlTar.removeAttribute('href'); dlTar.hidden = true;
    }
    $('columnSelect').value = s.columns; $('metadataPanel').open = false;
    for (const c of s.channels) { c.url = c.remoteUrl || URL.createObjectURL(c.blob); c.video = createVideo(c, true); }
    if (window.ViewerFrameEngine?.createController) S.frameEngine = window.ViewerFrameEngine.createController();
    $('legacyCharts').open = !s.manifest; $('legacyCharts').querySelector('summary').hidden = !s.manifest;
    updateDuration(); setView(!s.channels.length ? 'spatial' : initPlay ? (s.manifest ? 'linked' : 'cameras') : S.view);
    renderChecks(); renderCards(); seek(S.time); activateManifest(s); attachFrameEngine(s); emit('session', s);
    if (initPlay && S.duration) { S.autoStart = false; play(); }
    schedulePersistState();
  }

  /* ── Online 3588 Board Discovery & Streaming Sessions ────────────────────── */
  const boardDisplayName = b => {
    if (!b) return '';
    if (b.alias) return b.alias;
    if (prefs.lang === 'en' && b.boardNum != null) return 'Board ' + b.boardNum;
    return b.label || b.host || b.id;
  };
  const fmtBoardTime = iso => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const p = v => String(v).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fmtBoardDuration = sec => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60), r = s % 60;
    if (prefs.lang === 'en') return m ? `${m}m${String(r).padStart(2, '0')}s` : `${r}s`;
    return m ? `${m}分${r}秒` : `${r}秒`;
  };
  const activeBoardObj = () => S.board.boards.find(b => b.id === S.board.activeId) || null;

  function renderBoardBar() {
    const bar = $('boardBar'), pills = $('boardPills'), addBtn = $('boardAddBtn'), localBtn = $('boardLocalBtn');
    const st = $('localStatus'), stTxt = $('localStatusText');
    bar.hidden = !S.board.available;
    addBtn.hidden = !S.board.available;
    localBtn.hidden = !S.board.available;
    st.classList.toggle('online', S.board.available);
    stTxt.textContent = t(S.board.available ? 'onlineReady' : 'offline');
    if (!S.board.available) return;
    $('boardRefreshBtn').classList.toggle('spinning', S.board.scanning);
    $('boardRefreshBtn').disabled = S.board.scanning;
    localBtn.classList.toggle('active', S.board.activeId === null);
    pills.replaceChildren();
    if (S.board.scanning && !S.board.boards.length) {
      pills.append(el('span', { class: 'board-pill-empty', text: t('boardScanning') }));
    } else if (!S.board.boards.length) {
      pills.append(el('span', { class: 'board-pill-empty', text: t('boardNoneFound') }));
    } else {
      for (const b of S.board.boards) {
        const nm = boardDisplayName(b);
        const cntText = b.online ? t('boardCountUnit', { n: b.sessionCount || 0 }) : t('boardOffline');
        const tip = [nm, b.baseUrl, b.hostname && b.hostname !== b.host ? b.hostname : '', b.latencyMs != null ? b.latencyMs + 'ms' : ''].filter(Boolean).join(' · ');
        const btn = el('button', {
          type: 'button',
          class: 'board-pill' + (S.board.activeId === b.id ? ' active' : '') + (b.online ? '' : ' offline'),
          title: tip,
          attrs: { role: 'tab', 'aria-selected': String(S.board.activeId === b.id) },
          on: { click: () => selectBoard(b.id) }
        }, el('span', { class: 'b-dot' }), el('span', { text: nm }), el('span', { class: 'b-cnt', text: cntText }));
        pills.append(btn);
      }
    }
    renderManualBoardList();
  }

  function renderManualBoardList() {
    const box = $('boardManualList');
    if (!box) return;
    const manuals = S.board.boards.filter(b => b.manual);
    if (!manuals.length) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    box.replaceChildren(
      el('div', { class: 'board-manual-title', text: t('boardSavedList') }),
      ...manuals.map(b => el('div', { class: 'board-manual-row' },
        el('div', { class: 'b-meta' }, el('strong', { text: boardDisplayName(b) }), el('small', { text: b.baseUrl + (b.online ? '' : ' · ' + t('boardOffline')) })),
        el('button', { type: 'button', class: 'btn quiet', text: t('boardRemove'), on: { click: () => removeManualBoard(b.id) } })
      ))
    );
  }

  async function refreshBoards(force = false, { autoPick = false } = {}) {
    if (!S.board.available || S.board.scanning) return;
    S.board.scanning = true;
    renderBoardBar();
    try {
      const r = await fetch(S.board.apiBase + '/api/boards' + (force ? '?refresh=1' : ''), { cache: 'no-store' });
      const data = r.ok ? await r.json() : null;
      if (data?.ok && Array.isArray(data.boards)) {
        S.board.boards = data.boards;
        if (S.board.activeId && !S.board.boards.some(b => b.id === S.board.activeId)) {
          S.board.activeId = null;
          S.board.sessions = [];
        }
        if (autoPick && S.board.activeId === null && !S.session) {
          const best = S.board.boards.find(b => b.online && b.sessionCount > 0) || S.board.boards.find(b => b.online);
          if (best) {
            S.board.scanning = false;
            renderBoardBar();
            await selectBoard(best.id, { force: false });
            return;
          }
        }
        if (S.board.activeId) {
          const cur = activeBoardObj();
          if (cur?.online && force) await loadBoardSessions(cur, true);
        }
      }
    } catch {}
    finally {
      S.board.scanning = false;
      renderBoardBar();
      renderSidebar();
    }
  }

  async function loadBoardSessions(board, force = false) {
    if (!board) return;
    const cached = S.board.cache.get(board.id);
    if (!force && cached && (Date.now() - cached.at < 15000)) {
      S.board.sessions = cached.sessions;
      S.board.loadingSessions = false;
      S.board.error = null;
      renderSidebar();
      return;
    }
    const gen = ++S.board.reqGen;
    S.board.loadingSessions = true;
    S.board.error = null;
    renderSidebar();
    try {
      const r = await fetch(`${S.board.apiBase}/api/boards/${encodeURIComponent(board.id)}/sessions`, { cache: 'no-store' });
      const data = await r.json().catch(() => ({}));
      if (gen !== S.board.reqGen || S.board.activeId !== board.id) return;
      if (!r.ok || !data.ok) throw new Error(data.error || 'HTTP ' + r.status);
      const list = Array.isArray(data.sessions) ? data.sessions : [];
      S.board.sessions = list;
      board.sessionCount = Number.isFinite(Number(data.total)) ? Number(data.total) : list.length;
      S.board.cache.set(board.id, { sessions: list, at: Date.now() });
      renderBoardBar();
    } catch (e) {
      if (gen !== S.board.reqGen || S.board.activeId !== board.id) return;
      S.board.sessions = [];
      S.board.error = e.message || String(e);
      toast(t('boardSessionLoadFail', { reason: S.board.error }), true);
    } finally {
      if (gen === S.board.reqGen) { S.board.loadingSessions = false; renderSidebar(); }
    }
  }

  async function selectBoard(boardId, { force = false } = {}) {
    if (boardId === null) {
      S.board.activeId = null;
      S.board.error = null;
      renderBoardBar();
      renderSidebar();
      return;
    }
    const board = S.board.boards.find(b => b.id === boardId);
    if (!board) return;
    S.board.activeId = board.id;
    $('searchInput').value = '';
    renderBoardBar();
    await loadBoardSessions(board, force);
  }

  async function removeManualBoard(boardId) {
    try {
      await fetch(`${S.board.apiBase}/api/boards/manual/${encodeURIComponent(boardId)}`, { method: 'DELETE' });
      S.board.boards = S.board.boards.filter(b => b.id !== boardId);
      S.board.cache.delete(boardId);
      if (S.board.activeId === boardId) { S.board.activeId = null; S.board.sessions = []; }
      renderBoardBar();
      renderSidebar();
      toast(t('boardRemoved'));
    } catch {}
  }

  async function openOnlineSession(board, summary) {
    if (!board || !summary || S.busy) return;
    const sessionId = summary.session_id || summary.episode_id;
    const cacheKey = `${board.id}/${sessionId}`;
    const cached = S.board.openCache.get(cacheKey);
    if (cached && cached === S.session) return;
    if (cached && !cached.lazy) { selectSession(cached, true); return; }

    S.busy = true; pause(); $('loading').hidden = false; loadProgress(sessionId, 0.15);
    try {
      const base = `${S.board.apiBase}/api/boards/${encodeURIComponent(board.id)}/sessions/${encodeURIComponent(sessionId)}`;
      const br = await fetch(`${base}/bundle`, { cache: 'no-store' });
      const bundle = await br.json().catch(() => ({}));
      if (!br.ok || !bundle.ok) throw new Error(bundle.error || 'HTTP ' + br.status);
      loadProgress(sessionId, 0.55);

      let manifestBlob = null;
      if (bundle.manifestAvailable) {
        try {
          const mr = await fetch(`${base}/manifest`, { cache: 'no-store' });
          if (mr.ok) manifestBlob = await mr.blob();
        } catch {}
      }
      loadProgress(sessionId, 0.8);

      const detail = bundle.detail || summary;
      const meta = bundle.meta || null;
      const info = bundle.info || null;
      const sealed = bundle.sealed || null;
      const calib = bundle.calib || null;
      const m3 = C.parseSessionMeta(meta, info, sealed, calib);
      if (m3.validForTraining == null && typeof detail.valid_for_training === 'boolean') m3.validForTraining = detail.valid_for_training;
      if (!m3.triggerHz && detail.trigger_hz) m3.triggerHz = detail.trigger_hz;
      if (!m3.outputFps && detail.output_fps) m3.outputFps = detail.output_fps;
      if (!m3.cadence && m3.triggerHz && m3.outputFps) m3.cadence = `${m3.triggerHz}→${m3.outputFps}`;
      if (!m3.qualityLabels.length && Array.isArray(detail.qc_labels)) m3.qualityLabels = detail.qc_labels;

      const rawCams = Array.isArray(detail.cameras) ? detail.cameras : [];
      const playableCams = rawCams.filter(c => (c.size_bytes || 0) > 0 || (c.encoded_frames || 0) > 0 || (c.mp4_frames || 0) > 0 || (c.media_samples || 0) > 0);
      const camList = (playableCams.length ? playableCams : rawCams).slice().sort((a, b) => (C.resolveRole(a.role)?.order ?? 99) - (C.resolveRole(b.role)?.order ?? 99) || String(a.role).localeCompare(String(b.role)));

      const channels = camList.map(cam => {
        const key = cam.role;
        const sp = C.resolveRole(key);
        const mc = m3.cameras[key] || (sp && (m3.cameras[sp.role] || m3.cameras[sp.channel])) || {};
        return {
          key,
          dir: 'observation.image.' + key,
          blob: null,
          segments: null,
          remoteUrl: `${base}/videos/${encodeURIComponent(key)}`,
          remoteIndexUrl: `${base}/videos/${encodeURIComponent(key)}/index`,
          remoteBoard: { boardId: board.id, sessionId, role: key },
          sizeBytes: cam.size_bytes || 0,
          group: sp ? sp.group : (/tactile/i.test(key) ? 'tactile' : 'main'),
          hz: cam.encoded_fps || cam.mp4_fps || cam.media_fps || mc.hz || detail.output_fps || 30,
          rawHz: cam.raw_fps || mc.rawHz || detail.trigger_hz || null,
          frames: cam.encoded_frames || cam.mp4_frames || cam.media_samples || mc.frames || null,
          ptsOffsetMs: cam.pts_offset_ms ?? mc.ptsOffsetMs ?? null,
          required: cam.required ?? mc.required ?? true,
          width: 0, height: 0,
          duration: cam.media_duration_s || detail.duration_s || 0,
          timing: null, rawTiming: null, force: null,
          offset: 0, url: null, video: null, rightVideo: null
        };
      });

      const refFps = detail.output_fps || m3.outputFps || channels[0]?.hz || 30;
      const reference = channels[0] || { key: 'pose', hz: refFps, offset: 0, frames: 0, timing: null };
      const bName = boardDisplayName(board);
      const title = [meta?.task_title, meta?.task, info?.session_id, detail.episode_id, sessionId].find(v => typeof v === 'string' && v.trim()) || sessionId;
      const session = {
        source: `${bName} · ${sessionId}`,
        title,
        meta: meta || info || detail,
        info: info || detail,
        sealed,
        m3,
        schema: { version: 5, unit: 'ms' },
        malformed: 0,
        channels,
        alignment: { mode: 'session', clock: 'session', origin: 0, alignedCount: channels.length, totalCount: channels.length, fallbackCount: 0, legacyNsCount: 0, spread: 0 },
        reference,
        fps: refFps,
        signals: [],
        _paths: [],
        _files: new Map(),
        _tsNames: new Set(),
        _csvDone: true,
        manifest: manifestBlob,
        csvPoseDataset: null,
        identity: sessionId,
        remote: {
          boardId: board.id,
          boardLabel: bName,
          boardUrl: board.baseUrl,
          sessionId,
          datasetStatus: detail.dataset_status || summary.dataset_status || 'ready',
          tarSizeBytes: detail.tar_size_bytes ?? summary.tar_size_bytes ?? null,
          tarUrl: `${base}/export.tar`
        },
        time: 0,
        loop: { a: null, b: null, enabled: false },
        filter: 'all',
        custom: new Set(channels.map(c => c.key)),
        columns: 0,
        split: false,
        chartMode: 'timing',
        track: { timing: 0, signal: 0 }
      };
      if (manifestBlob) await scanEpisode(session);
      S.board.openCache.set(cacheKey, session);
      selectSession(session, true);
    } catch (e) {
      toast(t('boardOpenFail', { reason: e.message || String(e) }), true);
    } finally {
      S.busy = false; $('loading').hidden = true;
    }
  }

  async function initBoards(waitRestore = null) {
    const candidates = (location.protocol === 'http:' || location.protocol === 'https:')
      ? ['', 'http://127.0.0.1:4173']
      : ['http://127.0.0.1:4173'];
    for (const base of candidates) {
      try {
        const ac = new AbortController();
        const tm = setTimeout(() => ac.abort(), 3000);
        const r = await fetch(base + '/api/boards/ping', { cache: 'no-store', signal: ac.signal });
        clearTimeout(tm);
        if (r.ok) {
          const j = await r.json().catch(() => null);
          if (j?.ok) {
            S.board.apiBase = base;
            S.board.available = true;
            renderBoardBar();
            if (waitRestore) await waitRestore;
            await refreshBoards(false, { autoPick: true });
            return true;
          }
        }
      } catch {}
    }
    S.board.available = false;
    renderBoardBar();
    return false;
  }

  /* ── Sidebar & 3588 QA Strip ───────────────────────────────────────────── */
  function renderSidebar() {
    const q = $('searchInput').value.toLocaleLowerCase().trim(), list = $('recordings');
    const onlineBoard = S.board.available && S.board.activeId ? activeBoardObj() : null;
    $('boardSortSelect').hidden = !onlineBoard;
    $('qaFilters').hidden = !!onlineBoard;
    $('qaBatchBtn').hidden = !!onlineBoard;

    if (onlineBoard) {
      $('sideTitle').textContent = t('boardSessionsTitle', { name: boardDisplayName(onlineBoard) });
      $('recordingCount').textContent = S.board.sessions.length;
      $('searchInput').disabled = !S.board.sessions.length;
      list.replaceChildren();
      if (S.board.loadingSessions) {
        list.append(el('p', { class: 'sidebar-empty', text: t('boardLoadingSessions') }));
        return;
      }
      if (S.board.error) {
        list.append(el('p', { class: 'sidebar-empty', text: t('boardSessionLoadFail', { reason: S.board.error }) }));
        return;
      }
      const items = S.board.sessions.filter(ep => {
        if (!q) return true;
        return `${ep.session_id || ''} ${ep.episode_id || ''} ${ep.started_at || ''}`.toLocaleLowerCase().includes(q);
      });
      items.sort((a, b) => {
        if (S.board.sort === 'duration') return (b.duration_s || 0) - (a.duration_s || 0);
        const ta = Date.parse(a.started_at || '') || 0, tb = Date.parse(b.started_at || '') || 0;
        if (ta !== tb) return S.board.sort === 'oldest' ? ta - tb : tb - ta;
        return S.board.sort === 'oldest'
          ? String(a.session_id || '').localeCompare(String(b.session_id || ''))
          : String(b.session_id || '').localeCompare(String(a.session_id || ''));
      });
      for (const ep of items) {
        const sid = ep.session_id || ep.episode_id || '';
        const disp = ep.episode_id || sid;
        const active = S.session?.remote?.boardId === onlineBoard.id && S.session?.remote?.sessionId === sid;
        const opened = S.board.openCache.get(`${onlineBoard.id}/${sid}`);
        const totalFilled = Array.isArray(ep.cameras) ? ep.cameras.reduce((sum, c) => sum + (Number(c.filled_frames) || 0), 0) : 0;
        const sub = [fmtBoardTime(ep.started_at), fmtBoardDuration(ep.duration_s)].filter(Boolean).join(' · ');
        const badges = [];
        if (ep.dataset_status === 'projecting' || ep.dataset_status === 'projection_pending') badges.push(el('span', { class: 'recording-badge warn', text: t('boardProjecting') }));
        else if (ep.dataset_status && ep.dataset_status !== 'ready') badges.push(el('span', { class: 'recording-badge', text: t('boardIncomplete') }));
        else if (ep.valid_for_training === true) badges.push(el('span', { class: 'recording-badge good', text: '✓ ' + t('qaStateNormal') }));
        else if (ep.valid_for_training === false) badges.push(el('span', { class: 'recording-badge fail', text: t('qaTrainNo') }));
        if (totalFilled > 0) badges.push(el('span', { class: 'recording-badge warn', text: t('boardFilled', { n: totalFilled }) }));
        const g = opened?.qa?.grade;
        const cnt = el('span', { class: 'recording-count count', text: g || String(ep.camera_count || ep.cameras?.length || 0), dataset: g ? { grade: g } : null });
        list.append(el('button', {
          class: 'recording',
          title: `${disp}${sub ? ' · ' + sub : ''}`,
          attrs: active ? { 'aria-current': 'true' } : null,
          on: { click: () => { openOnlineSession(onlineBoard, ep); if (matchMedia('(max-width:760px)').matches) setSidebar(false); } }
        },
        el('span', { class: 'recording-icon', html: icon('video') }),
        el('span', { class: 'recording-copy' },
          el('strong', { text: disp }),
          sub ? el('small', { text: sub }) : null,
          badges.length ? el('span', { class: 'recording-badges' }, ...badges) : null
        ), cnt));
      }
      if (!list.children.length) list.append(el('p', { class: 'sidebar-empty', text: t(S.board.sessions.length ? 'noMatches' : 'boardNoSessions') }));
      return;
    }

    $('sideTitle').textContent = t('sessions');
    $('recordingCount').textContent = S.sessions.length; $('searchInput').disabled = !S.sessions.length; list.replaceChildren();
    for (const s of S.sessions) {
      const okF = S.qaFilter === 'all' || (S.qaFilter === 'normal' ? s.qa?.grade === 'PASS' : S.qaFilter === 'issues' ? (s.qaError || s.qa?.grade === 'WARN' || s.qa?.grade === 'FAIL') : s.annotation?.mark === 'review');
      if (!okF || !(s.title + ' ' + s.source).toLocaleLowerCase().includes(q)) continue;
      const g = s.qa?.grade, cnt = el('span', { class: 'recording-count count', text: g || String(s.channels?.length || s.qa?.cameraCount || 0), dataset: g || s.qaError ? { grade: g || 'UNKNOWN' } : null });
      const lbls = [...(s.qa?.issues || [])].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([k]) => issueLabel(k));
      if (s.qaError) lbls.push(t('qaManifestError')); if (s.annotation?.mark) lbls.unshift(t(markLabel(s.annotation.mark)));
      list.append(el('button', { class: 'recording', title: s.source, attrs: s === S.session ? { 'aria-current': 'true' } : null, on: { click: () => { openEpisode(s); if (matchMedia('(max-width:760px)').matches) setSidebar(false); } } },
        el('span', { class: 'recording-icon', html: icon('archive') }),
        el('span', { class: 'recording-copy' }, el('strong', { text: s.title }), el('small', { text: s.source }), s.needsPermission ? el('small', { class: 'recording-restore', text: t('sessionClickRestore') }) : (lbls.length ? el('small', { class: 'recording-issues', text: lbls.join(' · '), title: lbls.join(' · ') }) : null)), cnt));
    }
    if (!list.children.length) list.append(el('p', { class: 'sidebar-empty', text: t(S.sessions.length ? 'noMatches' : 'noSessions') }));
  }

  function jumpByMask(mk, qa) {
    if (!S.dataset) return;
    if (mk === -2) { if (qa?.maxSpanFrame >= 0) seekFrame(qa.maxSpanFrame); return; }
    const n = S.dataset.timeSec.length, c = clock.current.index;
    for (let o = 1; o <= n; o++) {
      const i = (c + o + n) % n;
      if ((mk === -1 && S.dataset.sensorGapMask[i]) || (mk > 0 && (S.dataset.frameAnomalyBitmask[i] & mk))) { seekFrame(i); return; }
    }
    toast(t('qaNoAnomaly'));
  }
  function renderQa() {
    const s = S.session; if (!s) return;
    const qa = s.qa, m3 = s.m3, box = $('qaValues'); box.replaceChildren();
    if (qa) {
      const { count } = qa;
      const issMask = { syncFail: B.SYNC_FAIL, syncWarn: B.SYNC_WARN, cameraInvalid: B.CAMERA, sensorGaps: -1, synthetic: B.SYNTHETIC, sequence: B.SEQUENCE, pose: B.POSE, sensorWarnings: B.GRIPPER | B.IMU };
      box.append(el('strong', { class: 'qa-grade', text: qa.grade, dataset: { grade: qa.grade } }));
      if (m3?.validForTraining != null) box.append(el('span', { class: 'qa-chip', dataset: { grade: m3.validForTraining ? 'PASS' : 'FAIL' }, title: m3.qualityLabels.join(' · ') }, el('span', { text: t('qaTrainValid') }), el('b', { text: t(m3.validForTraining ? 'qaTrainYes' : 'qaTrainNo') })));
      if (m3?.cadence) {
        const ego = s.channels.find(isOverview), drift = m3.triggerHz === 60 && ego && ego.width >= 3840;
        box.append(el('span', { class: 'qa-chip', dataset: drift ? { grade: 'WARN' } : null, title: drift ? t('qaEgoDriftHint') : '' }, el('span', { text: t('qaCadence') }), el('b', { text: m3.cadence + (drift ? ' ⚠' : '') })));
      }
      if (qa.grade !== 'PASS') {
        const rs = [];
        if (count.syncFail) rs.push(['syncFail', t('qaSyncCritical') + ' ' + count.syncFail]);
        if (count.cameraInvalid) rs.push(['cameraInvalid', t('qaCamera') + ' ' + count.cameraInvalid]);
        if (count.sensorGaps) rs.push(['sensorGaps', t('qaGaps') + ' ' + count.sensorGaps]);
        if (qa.syntheticPct > S.thresholds.syntheticPct) rs.push(['synthetic', t('qaSynthetic') + ' ' + number(qa.syntheticPct, 1) + '%']);
        if (!rs.length) qa.issues.forEach(([k, v]) => rs.push([k, issueLabel(k) + ' ' + v]));
        for (const [k, txt] of rs) {
          const mk = issMask[k] || 0;
          box.append(el(mk ? 'button' : 'span', { type: mk ? 'button' : undefined, class: 'qa-chip qa-reason-btn', dataset: { grade: qa.grade }, title: mk ? t('qaJumpHint') : '', on: mk ? { click: () => jumpByMask(mk, qa) } : null, text: txt }));
        }
      }
      const clk = qa.syncClock === 'uvc_pts_scr' ? t('qaClockUvc') : t(qa.hardware === null ? 'qaUnknown' : qa.hardware ? 'qaHardwareYes' : 'qaHardwareNo');
      for (const [k, v, gd, mk] of [
        ['qaFrames', number(qa.frames, 0) + ' / ' + timeText(qa.duration) + ' / ' + number(qa.fps, 1) + 'fps', '', 0],
        ['qaSync', number(qa.maxSpanMs, 3) + '/' + number(qa.p95SpanMs, 3) + 'ms', '', (count.syncFail || count.syncWarn) ? (B.SYNC_FAIL | B.SYNC_WARN) : (qa.maxSpanFrame >= 0 ? -2 : 0)],
        ['≤' + (qa.syncLimitMs || 10) + 'ms', percent(qa.within10Rate), '', 0], ['qaHardware', clk, qa.hardware === false ? 'WARN' : '', 0],
        ['qaSynthetic', number(count.synthetic, 0), '', count.synthetic ? B.SYNTHETIC : 0], ['qaSequence', number(count.jumps, 0), '', count.jumps ? B.SEQUENCE : 0],
        ['qaPose', percent(count.poseLeft / qa.frames) + '/' + percent(count.poseRight / qa.frames), '', count.poseMissing ? B.POSE : 0],
        ['qaGaps', number(count.sensorGaps, 0), '', count.sensorGaps ? -1 : 0]
      ]) {
        box.append(el(mk ? 'button' : 'span', { type: mk ? 'button' : undefined, class: 'qa-chip', title: mk ? t('qaJumpHint') : '', dataset: gd ? { grade: gd } : null,
          on: mk ? { click: () => jumpByMask(mk, qa) } : null
        }, el('span', { text: t(k) }), el('b', { text: v })));
      }
    } else box.append(el('span', { class: 'qa-muted', text: t(s.qaError ? 'qaManifestError' : S.loadTask ? 'qaIndexing' : 'qaNoManifest'), title: s.qaError || '' }));
    $('qaIndexStatus').hidden = !S.loadTask || !qa; $('qaThresholdBtn').disabled = !s.manifest;
    $$('[data-qa-mark]').forEach(b => { b.disabled = !qa; setPressed(b, !!qa && s.annotation?.mark === b.dataset.qaMark); });
  }

  /* ── Video, Camera Grid, Focus, Playback ───────────────────────────────── */
  const camFps = ch => Math.max(ch?.hz || fps() || 60, 1);
  const camKeyOf = ch => {
    if (!S.dataset || !ch) return null;
    if (ch._mKeyData !== S.dataset) { ch._mKeyData = S.dataset; ch._mKey = M.cameraKey(S.dataset, ch.key); }
    return ch._mKey;
  };
  function drawStereoMirrors(ch) {
    const v = ch?.video;
    if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
    const sw = Math.floor(v.videoWidth / 2), sh = v.videoHeight;
    if (sw <= 0 || sh <= 0) return;
    for (const tl of S.tiles) {
      if (!tl.isMirror || tl.channel !== ch || !tl.mirrorCanvas || !tl.mirrorCtx) continue;
      if (tl.wrap.classList.contains('precision-active')) continue;
      if (tl.mirrorCanvas.width !== sw || tl.mirrorCanvas.height !== sh) { tl.mirrorCanvas.width = sw; tl.mirrorCanvas.height = sh; }
      try { tl.mirrorCtx.drawImage(v, sw, 0, sw, sh, 0, 0, sw, sh); } catch {}
    }
  }
  function ensureRvfc(v, ch) {
    if (!v || typeof v.requestVideoFrameCallback !== 'function' || v._rvfcId != null) return;
    const onFrame = (_now, meta) => {
      v._rvfcId = null;
      if (meta && Number.isFinite(meta.mediaTime)) {
        v._rvfcTime = meta.mediaTime;
        v._rvfcAt = performance.now();
        v._rvfcFrames = meta.presentedFrames;
      }
      if (S.session?.split && isOverview(ch)) drawStereoMirrors(ch);
      if (S.session?.channels.includes(ch) && (!v.paused || v.seeking || S.playing || S.scrubPlay)) ensureRvfc(v, ch);
    };
    try { v._rvfcId = v.requestVideoFrameCallback(onFrame); } catch {}
  }
  function createVideo(ch, primary = false) {
    const v = el('video', { muted: true, playsInline: true, preload: 'auto', disablePictureInPicture: true, attrs: { 'aria-hidden': 'true' } });
    v._rvfcId = null; v._rvfcTime = null; v._rvfcAt = 0; v._rvfcFrames = 0; v._lastHardSeek = 0;
    v.addEventListener('loadedmetadata', () => {
      if (!S.session?.channels.includes(ch)) return;
      if (primary && ch.video === v) {
        ch.width = v.videoWidth; ch.height = v.videoHeight; if (Number.isFinite(v.duration) && v.duration > 0) ch.duration = v.duration;
        updateDuration(); updateStereo(); renderQa(); if (S.view === 'analysis') renderQuality();
        if (S.autoStart && S.duration) { S.autoStart = false; play(); }
      }
      S.tiles.filter(x => x.channel === ch).forEach(updateCardMeta);
      if (S.focus?.video === v) updateFocusSize();
      if (activeMedia().some(x => x.video === v)) syncMedia(true);
    });
    v.addEventListener('loadeddata', () => { if (S.session?.split && isOverview(ch)) drawStereoMirrors(ch); });
    v.addEventListener('seeked', () => { if (S.session?.split && isOverview(ch)) drawStereoMirrors(ch); });
    v.addEventListener('error', () => { if (v._mse?.isFallingBack?.()) return; if (v.getAttribute('src') && !v._err) { v._err = true; syncMedia(); } });
    if (ch.remoteUrl) v.crossOrigin = 'anonymous';
    if (ch.remoteUrl && ch.remoteIndexUrl && window.NeoteMsePlayer) {
      v._mse = window.NeoteMsePlayer.attach(v, ch.remoteUrl, ch.remoteIndexUrl, { initialTime: Math.max(0, localTime(ch, S.time, null)) });
    } else {
      v.src = ch.url;
    }
    return v;
  }
  const orientTile = tl => {
    const tr = tfOf(tl.channel.key);
    const has = !!(tr.mirror || tr.rotate);
    const css = has ? (tr.mirror ? 'scaleX(-1)' : '') + (tr.mirror && tr.rotate ? ' ' : '') + (tr.rotate ? 'rotate(180deg)' : '') : '';
    if (!tl.isMirror && tl.video) tl.video.style.transform = css;
    if (tl.mirrorCanvas) tl.mirrorCanvas.style.transform = css;
    if (tl.precisionCanvas) tl.precisionCanvas.style.transform = css;
    if (has) tl.wrap.style.setProperty('--orientation', css); else tl.wrap.style.removeProperty('--orientation');
    if (tl.rotB) { setPressed(tl.rotB, !!tr.rotate); setPressed(tl.mirB, !!tr.mirror); }
  };
  const updateStereo = () => {
    const ok = S.session.channels.some(c => isOverview(c) && isStereo(c)), b = $('splitBtn'), sp = S.session.split && ok;
    b.disabled = !ok; b.textContent = t(sp ? 'merge' : 'split'); setPressed(b, sp); describe(b, t(ok ? (sp ? 'merge' : 'split') : 'splitUnavailable'));
  };
  const updateCardMeta = tl => {
    const { channel: c, eye, wrap, res, timing } = tl;
    if (eye) { wrap.style.setProperty('--aspect', (c.width / 2 || 16) + ' / ' + (c.height || 9)); wrap.style.setProperty('--ratio', c.width / 2 / c.height || 16 / 9); }
    else wrap.style.setProperty('--aspect', c.width ? c.width + ' / ' + c.height : isOverview(c) ? '32 / 9' : '16 / 9');
    res.textContent = c.width && eye ? (c.width / 2) + ' × ' + c.height : resText(c);
    timing.textContent = [c.hz ? number(c.hz, 1) + ' Hz' : null, c.timing?.valid ? number(c.timing.valid, 0) + (prefs.lang === 'zh' ? ' 帧' : 'f') : null, c.offset != null ? 'Δ ' + ms(c.offset * 1000) : t('noTimestamp')].filter(Boolean).join(' · ');
  };
  function makeCard(ch, eye) {
    const name = label(ch) + (eye ? ' · ' + t(eye === 'left' ? 'eyeLeft' : 'eyeRight') : '');
    const tool = (f, g, k) => {
      const b = el('button', { type: 'button', class: 'icon-btn camera-tool', text: g, on: { click: () => {
        prefs.transforms[ch.key] = { ...tfOf(ch.key), [f]: !tfOf(ch.key)[f] }; C.storeSaveJson('rdv.camera.transforms', prefs.transforms);
        S.tiles.filter(x => x.channel.key === ch.key).forEach(orientTile); if (S.focus?.channel.key === ch.key) orientTile(S.focus);
      } } });
      describe(b, t(k)); return b;
    };
    const rotB = tool('rotate', '↻', 'qaRotate'), mirB = tool('mirror', '⇆', 'qaMirror'), res = el('span', { class: 'camera-res' });
    const exp = el('button', { class: 'icon-btn expand', html: icon('expand'), on: { click: () => openFocus(ch, eye) } }); describe(exp, t('focus', { name }));
    const isMirror = eye === 'right';
    const mirrorCanvas = isMirror ? el('canvas', { class: 'stereo-mirror-canvas', attrs: { 'aria-hidden': 'true' } }) : null;
    if (mirrorCanvas) { mirrorCanvas.style.cssText = 'width:100%;height:100%;display:block;object-fit:fill;'; }
    const video = ch.video, status = el('div', { class: 'media-status', hidden: true }), hud = el('span', { class: 'frame-osd', hidden: true }), forceOsd = el('span', { class: 'force-osd', hidden: true });
    const precisionCanvas = el('canvas', { class: 'precision-canvas', attrs: { 'aria-hidden': 'true' } });
    const anomaly = el('button', { type: 'button', class: 'frame-alert', hidden: true, on: { click: () => {
      $('frameInspector').hidden = false; $('qaInspectorBtn').setAttribute('aria-expanded', 'true'); S.inspIdx = -2; updateInspector({ ...clock.current, exact: true });
      $$('.inspect-highlight', $('inspectCameraRows')).forEach(x => x.classList.remove('inspect-highlight'));
      const r = [...$('inspectCameraRows').children].find(x => x.dataset.cameraKey === camKeyOf(ch));
      if (r) { r.classList.add('inspect-highlight'); r.scrollIntoView({ block: 'nearest' }); }
    } } });
    const slot = el('div', { class: 'video-slot' }, isMirror ? mirrorCanvas : video);
    const wrap = el('div', { class: 'media-frame' + (eye ? ' eye eye-' + eye : ''), on: { dblclick: () => openFocus(ch, eye) } }, slot, precisionCanvas, status, hud, forceOsd, anomaly);
    const timing = el('div', { class: 'camera-foot' });
    const card = el('article', { class: 'camera-card ' + (isOverview(ch) ? (eye ? 'eye-card' : 'overview') : ch.group === 'main' ? 'main-camera' : 'tactile-camera'), dataset: eye ? { eye } : null },
      el('div', { class: 'camera-head' }, el('span', { class: 'camera-dot' }), el('h3', { text: name, title: name }), res, el('div', { class: 'camera-tools' }, rotB, mirB), exp), wrap, timing);
    const tl = {
      card, channel: ch, eye, video, isMirror, mirrorCanvas, mirrorCtx: mirrorCanvas ? mirrorCanvas.getContext('2d') : null,
      precisionCanvas, wrap, res, timing, status, hud, forceOsd, anomaly, rotB, mirB,
      mKey: camKeyOf(ch), baseFoot: '', statusKey: '', anomalyText: '', contactPct: null, lastFoot: '', lastHud: '', lastForceHud: ''
    };
    updateCardMeta(tl); orientTile(tl); return tl;
  }
  function renderCards() {
    const s = S.session; if (!s) return;
    const arm = c => C.resolveRole(c.key)?.arm ?? (isOverview(c) ? 0 : /^left[_.]/.test(c.key.toLowerCase()) ? 1 : /^right[_.]/.test(c.key.toLowerCase()) ? 2 : 3);
    const vis = s.channels.filter(c => s.filter === 'all' || s.filter === c.group || (s.filter === 'custom' && s.custom.has(c.key))).sort((a, b) => arm(a) - arm(b) || (a.group === 'main' ? 0 : 1) - (b.group === 'main' ? 0 : 1) || a.key.localeCompare(b.key));
    const tiles = vis.flatMap(c => s.split && isOverview(c) && isStereo(c) ? [makeCard(c, 'left'), makeCard(c, 'right')] : [makeCard(c, null)]);
    const actV = new Set(tiles.map(x => x.video)); S.tiles.forEach(x => { if (!actV.has(x.video)) x.video.pause(); }); S.tiles = tiles;
    const grid = $('cameraGrid'), gs = [0, 1, 2].map(a => tiles.filter(x => arm(x.channel) === a));
    if (gs[1].length && gs[2].length && !tiles.some(x => arm(x.channel) === 3)) {
      grid.classList.add('semantic-grid'); grid.classList.toggle('no-overview', !gs[0].length);
      grid.replaceChildren(...(gs[0].length ? [el('div', { class: 'semantic-overview' }, ...gs[0].map(x => x.card))] : []),
        el('section', { class: 'semantic-arm' }, el('h3', { class: 'semantic-heading', text: t('qaLeftArm') }), ...gs[1].map(x => x.card)),
        el('section', { class: 'semantic-arm' }, el('h3', { class: 'semantic-heading', text: t('qaRightArm') }), ...gs[2].map(x => x.card)));
    } else { grid.classList.remove('semantic-grid', 'no-overview'); grid.replaceChildren(...tiles.map(x => x.card)); }
    if (!tiles.length) grid.append(el('div', { class: 'panel empty-cameras', text: t('noVisible') }));
    $('chipAllCount').textContent = s.channels.length; const mn = s.channels.filter(c => c.group === 'main').length;
    $('chipMainCount').textContent = mn; $('chipTactileCount').textContent = s.channels.length - mn;
    $$('[data-filter]').forEach(b => setPressed(b, b.dataset.filter === s.filter)); $('customChip').classList.toggle('active', s.filter === 'custom');
    updateStereo(); updateGrid(); updateSound(); syncPrecisionTargets();
    if (!S.playing && !S.scrubPlay && canUsePrecision()) snapPausedFrame(currentFrameIdx(), { syncVideosInBg: true });
    else syncMedia(true);
    if (s.split) s.channels.filter(isOverview).forEach(drawStereoMirrors);
    S.hudIdx = -2; updateCameraHuds({ ...clock.current, exact: true }); emit('tiles', tiles);
  }
  function updateGrid() {
    if (!S.session || S.view === 'analysis' || S.view === 'spatial') return;
    const grid = $('cameraGrid'), w = grid.clientWidth, lay = curLayout(), rows = S.tiles.filter(x => !isOverview(x.channel)), ovN = S.tiles.length - rows.length;
    const wide = S.view === 'linked' ? 610 : 790, req = S.session.filter === 'custom' ? S.session.columns : 0;
    const cols = lay === 'single' ? Math.max(1, Math.min(rows.length, w >= wide ? 8 : w >= 500 ? 4 : 2)) : req && w >= 620 ? req : lay === 'compact' && w >= 900 ? 4 : (w >= 1160 ? 4 : w >= 620 ? 2 : 1);
    const mosaic = !grid.classList.contains('semantic-grid') && S.view === 'linked' && lay === 'single' && w >= wide && (ovN === 1 || (ovN === 2 && S.tiles.filter(x => x.eye).length === 2)) && rows.length >= 3 && rows.length <= 8;
    grid.dataset.layout = lay; grid.classList.toggle('linked-mosaic', mosaic);
    if (mosaic) grid.style.setProperty('--linked-camera-columns', Math.ceil(rows.length / 2));
    grid.style.setProperty('--grid-tracks', cols * 2); grid.style.setProperty('--eye-span', cols); grid.style.setProperty('--wrist-span', lay === 'clear' && cols >= 4 ? 4 : 2);
    $('app').classList.toggle('one-screen', S.view === 'cameras' && lay === 'single');
    grid.style.removeProperty('--media-limit'); grid.style.removeProperty('--hero-media-limit');
    if (lay === 'single' && w >= wide && S.tiles.length) {
      const sc = S.view === 'linked' ? $('cameraView') : $('mainScroll'), ah = sc.getBoundingClientRect().bottom - grid.getBoundingClientRect().top - sc.scrollTop - 8;
      const rc = mosaic ? 2 : S.tiles.filter(x => isOverview(x.channel) && !x.eye).length + Math.ceil(S.tiles.filter(x => x.eye).length / 2) + Math.ceil(rows.length / cols), minM = S.view === 'linked' ? 32 : 56;
      grid.style.setProperty('--media-limit', Math.max(minM, Math.floor((ah - rc * 39) / rc)) + 'px');
      if (mosaic) grid.style.setProperty('--hero-media-limit', Math.max(minM, ah - 33) + 'px');
      if (grid.classList.contains('semantic-grid') && matchMedia('(min-width:1000px)').matches) { grid.style.setProperty('--hero-media-limit', Math.max(minM, Math.floor(ah - 53)) + 'px'); grid.style.setProperty('--media-limit', Math.max(minM, Math.floor((ah - 161) / 2)) + 'px'); }
    }
  }
  const estDur = c => c.duration || (c.frames && c.hz ? c.frames / c.hz : c.timing?.first != null && c.timing.expected ? (c.timing.end - c.timing.first + c.timing.expected) / 1000 : 0);
  function updateDuration() {
    const s = S.session; if (!s) return;
    S.duration = Math.max(C.positive(s.meta?.duration_s ?? s.meta?.duration_seconds ?? s.meta?.duration) || 0, ...s.channels.map(c => { const d = estDur(c); return d ? offset(c) + d : 0; }), s.qa?.duration || 0, s.csvPoseDataset?.summary?.duration || 0);
    if (s.loop.a !== null && s.loop.a > S.duration) s.loop.a = s.loop.b = null; else if (s.loop.b !== null && s.loop.b > S.duration) s.loop.b = null;
    if (S.time > S.duration) seek(S.duration);
    $('totTime').textContent = timeText(S.duration); $('seek').max = S.duration || 1;
    renderTransport(); renderLoop(); drawTimeline();
    if (S.view === 'analysis') $('metricDuration').textContent = S.duration ? timeText(S.duration) : '—';
    emit('duration', S.duration);
  }
  const activeMedia = () => S.focus ? [S.focus] : (S.view !== 'analysis' && S.view !== 'spatial' ? S.tiles.filter(t => !t.isMirror) : []);
  const updateSound = () => { const act = activeMedia(), aud = S.audio ? S.focus || act.find(x => isOverview(x.channel)) || act[0] : null; S.tiles.forEach(x => { if (!x.isMirror) x.video.muted = aud?.video !== x.video; }); if (S.focus) S.focus.video.muted = aud?.video !== S.focus.video; setPressed($('primaryAudio'), S.audio); };

  const currentFrameIdx = () => {
    if (S.dataset) return clamp(S.forcedIdx ?? (clock.current.index >= 0 ? clock.current.index : M.nearest(S.dataset, S.time + S.dataset.timeSec[0])), 0, S.dataset.timeSec.length - 1);
    const ref = S.session?.reference;
    return Math.max(0, Math.round((S.time - (ref ? offset(ref) : 0)) * fps()));
  };
  const maxFrameIdx = () => S.dataset ? S.dataset.timeSec.length - 1 : Math.max(0, Math.round((S.duration - (S.session?.reference ? offset(S.session.reference) : 0)) * fps()) - 1);
  const timeForFrameIdx = idx => S.dataset ? M.mediaTime(S.dataset, clamp(idx, 0, S.dataset.timeSec.length - 1)) : clamp((S.session?.reference ? offset(S.session.reference) : 0) + idx / fps(), 0, S.duration);

  function camSampleIdx(ch, idx) {
    if (S.dataset && idx != null && idx >= 0) {
      const k = camKeyOf(ch);
      if (k) {
        const vfi = S.dataset.camVideoFrameIdx?.[k]?.[idx];
        if (vfi != null && vfi >= 0) return vfi;
        const p = S.dataset.camPtsSec[k]?.[idx];
        if (Number.isFinite(p)) return Math.max(0, Math.round((p - S.dataset.camPtsOrigin[k]) * camFps(ch)));
      }
      return idx;
    }
    const sec = idx != null ? timeForFrameIdx(idx) : S.time;
    return Math.max(0, Math.round((sec - offset(ch)) * camFps(ch)));
  }
  const floorIdx = (d, t) => { const v = d.timeSec; if (!v.length) return -1; const i = M.lowerBound(v, t); return i < v.length && v[i] === t ? i : Math.max(0, i - 1); };
  function localTime(ch, sec, ex) {
    if (S.dataset) {
      const k = camKeyOf(ch);
      if (k) {
        const pts = S.dataset.camPtsSec[k], origin = S.dataset.camPtsOrigin[k];
        if (ex != null && ex >= 0 && ex < pts.length) {
          const p = pts[ex];
          if (Number.isFinite(p)) {
            const base = p - origin;
            if (base < 0) return base;
            let mid = 0.5 / camFps(ch);
            if (ex + 1 < pts.length) { const nxt = pts[ex + 1] - origin; if (Number.isFinite(nxt) && nxt > base) mid = Math.min(mid, (nxt - base) * 0.5); }
            return base + mid;
          }
        } else if (pts.length) {
          const tAbs = sec + S.dataset.timeSec[0], i = floorIdx(S.dataset, tAbs), p = i >= 0 ? pts[i] : NaN;
          if (Number.isFinite(p)) return (p - origin) + (tAbs - S.dataset.timeSec[i]);
        }
      }
    }
    return sec - offset(ch);
  }
  function frameIndexFromCamTime(ch, mediaTime) {
    const d = S.dataset;
    if (!d || !d.timeSec.length) return Math.max(0, Math.round((mediaTime + offset(ch)) * fps()));
    const k = camKeyOf(ch), pts = k && d.camPtsSec[k];
    if (!pts || !pts.length) return clamp(floorIdx(d, mediaTime + offset(ch) + d.timeSec[0]), 0, d.timeSec.length - 1);
    const tgt = mediaTime + d.camPtsOrigin[k] + Math.min(0.002, 0.15 / camFps(ch));
    let lo = 0, hi = pts.length - 1;
    while (lo <= hi && !Number.isFinite(pts[lo])) lo++;
    while (hi >= lo && !Number.isFinite(pts[hi])) hi--;
    if (lo > hi) return clamp(floorIdx(d, mediaTime + offset(ch) + d.timeSec[0]), 0, d.timeSec.length - 1);
    if (tgt < pts[lo]) return lo;
    if (tgt >= pts[hi]) return hi;
    let a = lo, b = hi;
    while (a < b) { const m = (a + b + 1) >>> 1; if (Number.isFinite(pts[m]) && pts[m] <= tgt) a = m; else b = m - 1; }
    return a;
  }
  function masterTimeFromCamTime(ch, mediaTime) {
    const d = S.dataset;
    if (!d || !d.timeSec.length) return clamp(mediaTime + offset(ch), 0, S.duration);
    const i = frameIndexFromCamTime(ch, mediaTime), k = camKeyOf(ch), p = k && d.camPtsSec[k][i];
    const frac = Number.isFinite(p) ? clamp(mediaTime - (p - d.camPtsOrigin[k]), 0, 0.05) : 0;
    return clamp(M.mediaTime(d, i) + frac, 0, S.duration);
  }

  /* ── WebCodecs Precision Overlay Bridge (Layer 2) ──────────────────────── */
  const canUsePrecision = () => !!(S.frameEngine && S.frameEngine.isReady());
  function syncPrecisionTargets() {
    if (!S.frameEngine || !S.session) return;
    if (S.focus) {
      for (const ch of S.session.channels) {
        S.frameEngine.setTargets(ch.key, ch === S.focus.channel && S.focus.precisionCanvas ? [{ canvas: S.focus.precisionCanvas, crop: S.focus.eye || 'full' }] : []);
      }
      return;
    }
    const byKey = new Map();
    for (const tl of S.tiles) {
      if (!tl.precisionCanvas) continue;
      let arr = byKey.get(tl.channel.key); if (!arr) { arr = []; byKey.set(tl.channel.key, arr); }
      arr.push({ canvas: tl.precisionCanvas, crop: tl.eye || 'full' });
    }
    for (const ch of S.session.channels) S.frameEngine.setTargets(ch.key, byKey.get(ch.key) || []);
  }
  function setPrecisionActive(on, readyKeys = null) {
    for (const tl of S.tiles) {
      const act = !!on && !!tl.precisionCanvas && (!readyKeys || readyKeys.has(tl.channel.key));
      tl.wrap.classList.toggle('precision-active', act);
      if (tl.mirrorCanvas) tl.mirrorCanvas.style.visibility = act ? 'hidden' : '';
    }
    if (S.focus && S.focus.precisionCanvas) {
      const act = !!on && (!readyKeys || readyKeys.has(S.focus.channel.key));
      S.focus.media.classList.toggle('precision-active', act);
      S.focus.precisionCanvas.style.display = act ? 'block' : 'none';
      S.focus.video.style.visibility = act ? 'hidden' : '';
    }
  }
  function buildFrameMap(idx) {
    const map = Object.create(null), ready = new Set();
    if (!S.frameEngine || !S.session) return { map, ready };
    const list = S.focus ? [S.focus.channel] : S.tiles.filter(t => !t.isMirror).map(t => t.channel);
    for (const ch of list) {
      if (S.frameEngine.isReady(ch.key)) { map[ch.key] = camSampleIdx(ch, idx); ready.add(ch.key); }
    }
    return { map, ready };
  }
  async function attachFrameEngine(s) {
    if (!S.frameEngine) return;
    const localChannels = s.channels.filter(ch => ch.blob);
    if (!localChannels.length) return;
    const gen = ++S.attachGen;
    await Promise.allSettled(localChannels.map(ch =>
      S.frameEngine.attach(ch.key, ch.blob, null, { maxDecodeWidth: isOverview(ch) ? 1280 : ch.group === 'main' ? 1280 : 640 })
    ));
    if (gen !== S.attachGen || S.session !== s) return;
    syncPrecisionTargets();
    if (!S.playing && !S.scrubPlay && canUsePrecision()) snapPausedFrame(currentFrameIdx(), { syncVideosInBg: false, prefetchDir: -1 });
  }
  function scheduleBgVideoSync(idx) {
    clearTimeout(S.bgSyncTm);
    S.bgSyncTm = setTimeout(() => {
      S.bgSyncTm = 0;
      if (!S.session || S.playing || S.scrubPlay || S.hold.active) return;
      syncMedia(true, { idx, forceSeekAll: false });
    }, 140);
  }
  function verifyVideoLanded(v, ch, idx, gen) {
    if (!S.dataset || v._verifyBound === gen) return;
    v._verifyBound = gen;
    const onSeeked = () => {
      if (gen !== S.snapGen || S.playing || S.scrubPlay || !S.dataset) return;
      const check = mt => {
        if (gen !== S.snapGen || S.playing || S.scrubPlay || !S.dataset) return;
        const landed = frameIndexFromCamTime(ch, mt);
        if (landed !== idx && Math.abs(landed - idx) <= 2) {
          const dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
          const nudge = clamp(v.currentTime + (idx - landed) * (0.45 / camFps(ch)), 0, dur > 0 ? Math.max(0, dur - 0.001) : Infinity);
          if (Math.abs(nudge - v.currentTime) > 1e-4) v.currentTime = nudge;
        }
      };
      if (typeof v.requestVideoFrameCallback === 'function') {
        try { v.requestVideoFrameCallback((_n, m) => check(Number.isFinite(m?.mediaTime) ? m.mediaTime : v.currentTime)); return; } catch {}
      }
      check(v.currentTime);
    };
    v.addEventListener('seeked', onSeeked, { once: true });
  }
  const cancelFrameWork = () => {
    clearTimeout(S.bgPrefetchTm); S.bgPrefetchTm = 0;
    if (!S.frameEngine) return;
    try { typeof S.frameEngine.cancelWork === 'function' ? S.frameEngine.cancelWork() : S.frameEngine.resetDecoders?.(); } catch {}
  };
  async function snapPausedFrame(idx, { syncVideosInBg = true, prefetchDir = 0, forceSeekAll = false } = {}) {
    if (!S.session) return;
    const gen = ++S.snapGen;
    clearTimeout(S.bgPrefetchTm); S.bgPrefetchTm = 0;
    const { map, ready } = buildFrameMap(idx);
    if (ready.size > 0) {
      let fallbackTm = 0;
      if (forceSeekAll) {
        fallbackTm = setTimeout(() => {
          fallbackTm = 0;
          if (gen === S.snapGen && !S.playing && !S.scrubPlay) syncMedia(true, { idx, forceSeekAll: true, snapGen: gen });
        }, 180);
      }
      let res = await S.frameEngine.renderFrames(map);
      if (fallbackTm) { clearTimeout(fallbackTm); fallbackTm = 0; }
      if (gen !== S.snapGen || S.playing || S.scrubPlay) return;
      if (res && !res.aborted && !res.exact) {
        res = await S.frameEngine.renderFrames(map);
        if (gen !== S.snapGen || S.playing || S.scrubPlay) return;
      }
      if (res && !res.aborted && res.exact) {
        setPrecisionActive(true, ready);
        if (prefetchDir) {
          S.bgPrefetchTm = setTimeout(() => {
            S.bgPrefetchTm = 0;
            if (gen === S.snapGen && !S.playing && !S.scrubPlay && S.frameEngine) {
              try { S.frameEngine.prefetchAdjacentGop(map, prefetchDir); } catch {}
            }
          }, 120);
        }
        for (const m of activeMedia()) {
          if (!ready.has(m.channel.key)) syncSingleVideo(m, true, idx, forceSeekAll, gen);
        }
        if (syncVideosInBg) scheduleBgVideoSync(idx);
        return;
      }
      if (res && res.aborted) return;
    }
    setPrecisionActive(false);
    syncMedia(true, { idx, forceSeekAll, snapGen: gen });
  }
  function updateVideoStatus(m, sk, unavail) {
    if (m.statusKey === sk) return;
    m.statusKey = sk; m.status.hidden = !sk; m.status.textContent = sk ? t(sk) : '';
    m.wrap.classList.toggle('unavailable', unavail);
  }
  function syncSingleVideo(m, force, idx, forceSeekAll = false, snapGen = 0) {
    const { channel: ch, video: v } = m;
    if (v._tactileSampling) return;
    const isRun = S.playing || S.scrubPlay;
    const loc = localTime(ch, S.time, !isRun ? (idx ?? S.forcedIdx) : null);
    const dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
    const wait = loc < -0.001, fin = dur > 0 && loc >= dur, err = !!v.error;
    const sk = err ? 'videoError' : wait ? 'beforeStart' : fin ? 'afterEnd' : v.readyState < 1 ? 'preparing' : '';
    updateVideoStatus(m, sk, err || wait);
    if (!err && v.readyState >= 1) {
      const tgt = clamp(loc, 0, dur > 0 ? Math.max(0, dur - 0.001) : Math.max(0, loc));
      const diff = Math.abs(v.currentTime - tgt);
      const staleRvfc = forceSeekAll && v._rvfcTime != null && Math.abs(v._rvfcTime - tgt) > 0.006;
      if (force) {
        if (diff > 0.001 || forceSeekAll || staleRvfc) {
          if (snapGen && idx != null) verifyVideoLanded(v, ch, idx, snapGen);
          v.currentTime = (diff <= 0.0002 && staleRvfc) ? clamp(tgt + 0.0005, 0, dur > 0 ? Math.max(0, dur - 0.001) : tgt + 0.0005) : tgt;
        }
      } else if (!v.seeking && diff > 0.35 && performance.now() - (v._lastHardSeek || 0) >= 1000) {
        v._lastHardSeek = performance.now(); v.currentTime = tgt;
      }
    }
    if (!isRun || wait || fin || err) { if (!v.paused) v.pause(); }
    else if (v.paused && !v._blocked && !v._starting) {
      const rate = S.scrubPlay ? clamp(25 / fps(), 0.25, 0.5) : S.rate;
      v.playbackRate = rate; v._starting = true; ensureRvfc(v, ch);
      v.play().catch(e => { if (e.name === 'NotAllowedError' && (S.playing || S.scrubPlay)) { v._blocked = true; if (activeMedia().every(x => x.video._blocked || x.video.error)) { pause(); toast(t('videoBlocked'), true); } } }).finally(() => { v._starting = false; });
    }
  }
  function syncMedia(force = false, opts = {}) {
    if (!S.session) return;
    const idx = opts.idx !== undefined ? opts.idx : (force && !S.playing && !S.scrubPlay ? (S.forcedIdx ?? (S.dataset ? clock.current.index : null)) : null);
    for (const m of activeMedia()) syncSingleVideo(m, force, idx, !!opts.forceSeekAll, opts.snapGen || 0);
  }
  function pickMasterMedia(now = performance.now()) {
    const act = activeMedia();
    let best = null, bestScore = -1;
    for (const m of act) {
      const v = m.video;
      if (!v || v.error || v._tactileSampling || v.readyState < 2) continue;
      const fresh = v._rvfcTime != null && (now - v._rvfcAt) < 300;
      const sc = (fresh ? 10 : 0) + (!v.paused && !v.seeking ? 4 : 0) + (isOverview(m.channel) ? 2 : 0) + (m.channel.group === 'main' ? 1 : 0);
      if (sc > bestScore) { bestScore = sc; best = m; }
    }
    return best;
  }
  function estVideoTime(v, now, rate) {
    if (v._rvfcTime != null && (now - v._rvfcAt) < 280) {
      return v._rvfcTime + Math.min(0.05, Math.max(0, (now - v._rvfcAt) / 1000)) * (v.playbackRate || rate);
    }
    return v.currentTime;
  }
  function syncPlaybackPll(now, master) {
    const baseRate = S.scrubPlay ? clamp(25 / fps(), 0.25, 0.5) : S.rate;
    for (const m of activeMedia()) {
      const { channel: ch, video: v } = m;
      if (v._tactileSampling) continue;
      const loc = localTime(ch, S.time, null), dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
      const wait = loc < -0.001, fin = dur > 0 && loc >= dur, err = !!v.error;
      const sk = err ? 'videoError' : wait ? 'beforeStart' : fin ? 'afterEnd' : v.readyState < 1 ? 'preparing' : '';
      updateVideoStatus(m, sk, err || wait);
      if (wait || fin || err) { if (!v.paused) v.pause(); continue; }
      if (v.paused && !v._blocked && !v._starting && v.readyState >= 1) {
        const tgt = clamp(loc, 0, dur > 0 ? Math.max(0, dur - 0.001) : Math.max(0, loc));
        if (Math.abs(v.currentTime - tgt) > 0.06) v.currentTime = tgt;
        v.playbackRate = baseRate; v._starting = true; ensureRvfc(v, ch);
        v.play().catch(e => { if (e.name === 'NotAllowedError' && (S.playing || S.scrubPlay)) { v._blocked = true; if (activeMedia().every(x => x.video._blocked || x.video.error)) { pause(); toast(t('videoBlocked'), true); } } }).finally(() => { v._starting = false; });
        continue;
      }
      if (v === master?.video) { if (Math.abs(v.playbackRate - baseRate) > 0.002) v.playbackRate = baseRate; continue; }
      if (v.paused || v.seeking || v.readyState < 2) continue;
      const tgt = clamp(loc, 0, dur > 0 ? Math.max(0, dur - 0.001) : Math.max(0, loc));
      const drift = estVideoTime(v, now, baseRate) - tgt;
      const absD = Math.abs(drift);
      if (absD <= 0.010) {
        if (Math.abs(v.playbackRate - baseRate) > 0.002) v.playbackRate = baseRate;
      } else if (absD <= 0.350) {
        const nextR = baseRate * clamp(1 - drift * 1.5, 0.90, 1.10);
        if (Math.abs(v.playbackRate - nextR) > 0.003) v.playbackRate = nextR;
      } else if (now - (v._lastHardSeek || 0) >= 1000) {
        v._lastHardSeek = now; v.playbackRate = baseRate; v.currentTime = tgt;
      }
    }
  }
  const curTime = () => (S.playing || S.scrubPlay) ? clamp(S.anchorT + (performance.now() - S.anchorAt) * (S.scrubPlay ? clamp(25 / fps(), 0.25, 0.5) : S.rate) / 1000, 0, S.duration) : S.time;
  const clockAt = sec => { S.time = S.anchorT = sec; S.anchorAt = performance.now(); };
  function waitReadyForPlay(v, timeoutMs = 350) {
    if (!v || v.error || (v.readyState >= 3 && !v.seeking)) return Promise.resolve();
    return new Promise(res => {
      let done = false;
      const fin = () => { if (done) return; done = true; clearTimeout(tm); ['canplay', 'seeked', 'error'].forEach(ev => v.removeEventListener(ev, chk)); res(); };
      const chk = () => { if (v.error || (v.readyState >= 3 && !v.seeking)) fin(); };
      const tm = setTimeout(fin, timeoutMs);
      ['canplay', 'seeked', 'error'].forEach(ev => v.addEventListener(ev, chk));
      chk();
    });
  }
  function launchPlaybackBatch(startIdx, rate, gen) {
    const act = activeMedia();
    for (const m of act) {
      const { channel: ch, video: v } = m;
      v._blocked = false; v._lastHardSeek = 0;
      const loc = localTime(ch, S.time, startIdx), dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
      const wait = loc < -0.001, fin = dur > 0 && loc >= dur;
      if (!v.error && v.readyState >= 1 && !wait && !fin) {
        const tgt = clamp(loc, 0, dur > 0 ? Math.max(0, dur - 0.001) : Math.max(0, loc));
        if (Math.abs(v.currentTime - tgt) > 0.002) v.currentTime = tgt;
      }
    }
    Promise.all(act.map(m => waitReadyForPlay(m.video, 350))).then(() => {
      if (gen !== S.playGen || (!S.playing && !S.scrubPlay)) return;
      setPrecisionActive(false);
      clockAt(S.time);
      for (const m of activeMedia()) {
        const { channel: ch, video: v } = m;
        const loc = localTime(ch, S.time, null), dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
        if (v.error || v._tactileSampling || loc < -0.001 || (dur > 0 && loc >= dur)) continue;
        v.playbackRate = rate; v._starting = true; ensureRvfc(v, ch);
        v.play().catch(e => { if (e.name === 'NotAllowedError' && (S.playing || S.scrubPlay)) { v._blocked = true; if (activeMedia().every(x => x.video._blocked || x.video.error)) { pause(); toast(t('videoBlocked'), true); } } }).finally(() => { v._starting = false; });
      }
      S.lastSync = performance.now();
    });
  }
  function seek(sec, mIdx = null, opts = {}) {
    const tSec = clamp(Number(sec) || 0, 0, S.duration);
    const idx = mIdx != null ? mIdx : (S.dataset && !S.playing && !S.scrubPlay ? M.nearest(S.dataset, tSec + S.dataset.timeSec[0]) : null);
    clockAt(tSec);
    if (S.playing || S.scrubPlay) {
      cancelFrameWork();
      const gen = ++S.playGen;
      publishClock(true, idx); renderTransport();
      launchPlaybackBatch(idx, S.scrubPlay ? clamp(25 / fps(), 0.25, 0.5) : S.rate, gen);
      return;
    }
    publishClock(true, idx); renderTransport();
    if (idx != null && canUsePrecision()) {
      S.hold.desiredIdx = idx; S.hold.renderedIdx = -1;
      snapPausedFrame(idx, { syncVideosInBg: !opts.noBgSync, prefetchDir: opts.prefetchDir || 0 });
    } else if (opts.coalesced && idx != null) {
      queueVideoStep(idx);
    } else {
      syncMedia(true, { idx, forceSeekAll: false });
    }
  }
  function play() {
    if (!S.session || !S.duration || S.playing) return;
    stopHold(false);
    clearTimeout(S.bgSyncTm); S.bgSyncTm = 0;
    cancelFrameWork();
    const { a, b, enabled } = S.session.loop;
    const startT = enabled && a !== null && b !== null && (S.time < a || S.time >= b) ? a : S.time >= S.duration - 0.001 ? 0 : S.time;
    clockAt(startT);
    const startIdx = S.dataset ? clamp(S.forcedIdx ?? M.nearest(S.dataset, startT + S.dataset.timeSec[0]), 0, S.dataset.timeSec.length - 1) : null;
    S.playing = true; S.scrubPlay = false; S.snapGen++;
    const gen = ++S.playGen;
    publishClock(true); renderTransport();
    launchPlaybackBatch(startIdx, S.rate, gen);
    S.lastSync = S.lastUpd = 0; S.raf = requestAnimationFrame(tick);
  }
  function pause() {
    if (!S.playing && !S.scrubPlay) return;
    const now = performance.now(), master = pickMasterMedia(now);
    const wasMaster = master && !master.video.error ? master : null;
    const masterMediaT = wasMaster ? (wasMaster.video._rvfcTime != null && (now - wasMaster.video._rvfcAt) < 350 ? wasMaster.video._rvfcTime : wasMaster.video.currentTime) : null;
    S.playGen++; S.playing = false; S.scrubPlay = false; S.scrubKey = null;
    cancelAnimationFrame(S.raf);
    for (const m of activeMedia()) { stopRvfc(m.video); if (!m.video.paused) m.video.pause(); m.video.playbackRate = S.rate; }
    let idx = null;
    if (S.dataset && S.dataset.timeSec.length) {
      idx = wasMaster && Number.isFinite(masterMediaT)
        ? clamp(frameIndexFromCamTime(wasMaster.channel, masterMediaT), 0, S.dataset.timeSec.length - 1)
        : clamp(M.nearest(S.dataset, curTime() + S.dataset.timeSec[0]), 0, S.dataset.timeSec.length - 1);
      clockAt(M.mediaTime(S.dataset, idx));
    } else {
      clockAt(wasMaster && Number.isFinite(masterMediaT) ? clamp(masterMediaT + offset(wasMaster.channel), 0, S.duration) : curTime());
      idx = currentFrameIdx();
    }
    publishClock(true, S.dataset ? idx : null);
    renderTransport();
    snapPausedFrame(idx, { syncVideosInBg: true, prefetchDir: -1, forceSeekAll: true });
  }
  function tick(now) {
    if (!S.playing && !S.scrubPlay) return;
    const rate = S.scrubPlay ? clamp(25 / fps(), 0.25, 0.5) : S.rate;
    const master = pickMasterMedia(now);
    if (master && !master.video.paused && !master.video.seeking && master.video.readyState >= 2) {
      const mT = estVideoTime(master.video, now, rate);
      const mapped = masterTimeFromCamTime(master.channel, mT);
      if (Number.isFinite(mapped) && (mapped >= S.time - 0.04 || Math.abs(mapped - S.time) > 0.25)) {
        S.time = mapped; S.anchorT = mapped; S.anchorAt = now;
      }
    } else {
      S.time = curTime();
    }
    const { a, b, enabled } = S.session.loop;
    if (!S.scrubPlay && enabled && a !== null && b !== null && S.time >= b) seek(a);
    else if (S.time >= S.duration - 1e-4) { pause(); return; }
    if (now - S.lastSync >= 80) { S.lastSync = now; syncPlaybackPll(now, master); }
    publishClock(false);
    renderTransport();
    S.raf = requestAnimationFrame(tick);
  }
  const trIds = ['playBtn', 'focusPlay', 'prevBtn', 'nextBtn', 'frameBackBtn', 'frameFwdBtn', 'loopA', 'loopB', 'seek'];
  function renderTransport() {
    const s = S.session, en = !!s && S.duration > 0, act = S.playing ? 'pause' : 'play', c = S.tr;
    if (c.en !== en) { c.en = en; for (const id of trIds) $(id).disabled = !en; }
    if (c.act !== act) {
      c.act = act;
      for (const id of ['playBtn', 'focusPlay']) { const b = $(id); b.dataset.action = act; b.innerHTML = icon(act); describe(b, t(act)); }
    }
    const curTxt = timeText(S.time);
    if (c.cur !== curTxt) { c.cur = curTxt; $('curTime').textContent = curTxt; }
    const ratio = S.duration ? clamp(S.time / S.duration, 0, 1) : 0;
    const qRatio = Math.round(ratio * 4000) / 4000;
    if (c.ratio !== qRatio) {
      c.ratio = qRatio;
      $('seek').value = S.time;
      const sf = $('scrubFill');
      if (sf) sf.style.transform = 'scaleX(' + qRatio + ')';
      else $('seek').style.setProperty('--elapsed', (qRatio * 100) + '%');
    }
    if (!s) return;
    const d = S.dataset, pos = d ? clock.current.index : -1, ref = s.reference, tot = Math.round(ref.frames || (estDur(ref) || S.duration) * fps());
    const nowNum = d ? pos + 1 : Math.min(tot, Math.max(0, Math.floor((S.time - offset(ref)) * fps() + 1e-6) + 1));
    const totNum = d ? d.timeSec.length : tot;
    const fTxt = t('frameLabel', { now: String(nowNum), total: String(totNum) });
    if (c.frame !== fTxt) { c.frame = fTxt; $('frameLabel').textContent = fTxt; }
    const fTit = t('frameHint', { name: d ? '#' + d.frameIndex[pos] : fps().toFixed(1) + ' fps' });
    if (c.title !== fTit) { c.title = fTit; $('frameLabel').title = fTit; }
    if (S.focus) {
      const fTime = curTxt + ' / ' + timeText(S.duration);
      if (c.focus !== fTime) { c.focus = fTime; $('focusTime').textContent = fTime; }
    }
  }

  /* ── Real-Time Single-Tap & Held-Key Frame Stepping (Layer 2 + Layer 1) ── */
  function stepFrame(delta) {
    if (!S.session) return;
    if (S.playing || S.scrubPlay) pause();
    const nextIdx = clamp(currentFrameIdx() + delta, 0, maxFrameIdx());
    const pDir = delta < 0 ? -1 : 1;
    if (S.dataset) seekFrame(nextIdx, { pause: false, coalesced: true, prefetchDir: pDir });
    else seek(timeForFrameIdx(nextIdx), nextIdx, { coalesced: true, prefetchDir: pDir });
  }
  function queueVideoStep(idx) {
    S.step.pendingIdx = idx;
    if (S.step.inFlight) return;
    pumpVideoStep();
  }
  function pumpVideoStep() {
    if (!S.session || S.playing || S.scrubPlay || S.step.pendingIdx < 0) { S.step.inFlight = false; return; }
    const idx = S.step.pendingIdx;
    S.step.pendingIdx = -1;
    S.step.inFlight = true;
    const sec = timeForFrameIdx(idx);
    clockAt(sec);
    publishClock(true, S.dataset ? idx : null);
    renderTransport();
    const act = activeMedia(), waiters = [];
    for (const m of act) {
      const { channel: ch, video: v } = m;
      if (v._tactileSampling || v.error || v.readyState < 1) continue;
      const loc = localTime(ch, sec, idx), dur = Number.isFinite(v.duration) ? v.duration : ch.duration;
      if (loc < -0.001 || (dur > 0 && loc >= dur)) continue;
      const tgt = clamp(loc, 0, dur > 0 ? Math.max(0, dur - 0.001) : Math.max(0, loc));
      if (Math.abs(v.currentTime - tgt) > 0.001) {
        waiters.push(new Promise(res => {
          let done = false;
          const fin = () => { if (done) return; done = true; clearTimeout(tm); v.removeEventListener('seeked', fin); res(); };
          const tm = setTimeout(fin, 200);
          v.addEventListener('seeked', fin, { once: true });
        }));
        v.currentTime = tgt;
      }
    }
    Promise.all(waiters).then(() => {
      S.step.inFlight = false;
      if (S.step.pendingIdx >= 0 && S.step.pendingIdx !== idx && !S.playing && !S.scrubPlay) pumpVideoStep();
    });
  }
  async function pumpPrecisionStep() {
    if (S.hold.rendering || !S.session || S.playing || S.scrubPlay) return;
    S.hold.rendering = true;
    try {
      while (S.session && !S.playing && !S.scrubPlay && S.hold.desiredIdx >= 0 && S.hold.desiredIdx !== S.hold.renderedIdx) {
        const idx = S.hold.desiredIdx;
        const { map, ready } = buildFrameMap(idx);
        if (!ready.size) break;
        const res = await S.frameEngine.renderFrames(map);
        if (!S.session || S.playing || S.scrubPlay) break;
        if (res && !res.aborted && res.exact) {
          S.hold.renderedIdx = idx;
          setPrecisionActive(true, ready);
          clockAt(timeForFrameIdx(idx));
          publishClock(true, S.dataset ? idx : null);
          renderTransport();
          if (S.hold.dir) { try { S.frameEngine.prefetchAdjacentGop(map, S.hold.dir < 0 ? -1 : 1); } catch {} }
        } else {
          break;
        }
      }
    } finally {
      S.hold.rendering = false;
      if (S.session && !S.playing && !S.scrubPlay && !S.hold.active && S.hold.desiredIdx >= 0) {
        scheduleBgVideoSync(S.hold.desiredIdx);
      }
    }
  }
  function startScrubPlay(key) {
    if (!S.session || !S.duration || S.scrubPlay) return;
    if (S.time >= S.duration - 0.001) return;
    clearTimeout(S.bgSyncTm); S.bgSyncTm = 0;
    cancelFrameWork();
    S.scrubPlay = true; S.scrubKey = key; S.snapGen++;
    const gen = ++S.playGen, rate = clamp(25 / fps(), 0.25, 0.5);
    const startIdx = S.dataset ? currentFrameIdx() : null;
    launchPlaybackBatch(startIdx, rate, gen);
    S.lastSync = S.lastUpd = 0; S.raf = requestAnimationFrame(tick);
  }
  function handleStepKey(e, dir, step) {
    if (!S.session) return;
    if (!e.repeat) {
      if (S.playing || S.scrubPlay) pause();
      S.hold.active = false; S.hold.key = e.key; S.hold.dir = dir; S.hold.step = step;
      stepFrame(dir * step);
      return;
    }
    if (S.playing && !S.scrubPlay) pause();
    if (canUsePrecision()) {
      const base = S.hold.active && S.hold.desiredIdx >= 0 ? S.hold.desiredIdx : currentFrameIdx();
      S.hold.active = true; S.hold.key = e.key; S.hold.dir = dir; S.hold.step = step;
      S.hold.desiredIdx = clamp(base + dir * step, 0, maxFrameIdx());
      clearTimeout(S.bgSyncTm); S.bgSyncTm = 0;
      pumpPrecisionStep();
      return;
    }
    // Layer 1 fallback: smooth forward scrub-play for held ArrowRight (step=1); coalesced seek-on-settle for backward / Shift
    if (dir === 1 && step === 1) {
      startScrubPlay(e.key);
    } else {
      const base = S.step.pendingIdx >= 0 ? S.step.pendingIdx : currentFrameIdx();
      S.hold.active = true; S.hold.key = e.key; S.hold.dir = dir; S.hold.step = step;
      queueVideoStep(clamp(base + dir * step, 0, maxFrameIdx()));
    }
  }
  function stopHold(syncAfter = true) {
    const wasHold = S.hold.active, wasScrub = S.scrubPlay;
    S.hold.active = false; S.hold.key = null;
    if (wasScrub) { pause(); return; }
    if (wasHold && syncAfter && S.session && !S.playing) {
      if (S.hold.desiredIdx >= 0 && !S.hold.rendering) scheduleBgVideoSync(S.hold.desiredIdx);
      S.inspIdx = -2; updateInspector({ ...clock.current, exact: true });
    }
  }
  function renderLoop() {
    const { a, b, enabled } = S.session?.loop || { a: null, b: null, enabled: false };
    setPressed($('loopA'), a !== null); setPressed($('loopB'), b !== null);
    describe($('loopA'), t('setLoopA') + (a === null ? '' : ' · ' + timeText(a, 2))); describe($('loopB'), t('setLoopB') + (b === null ? '' : ' · ' + timeText(b, 2)));
    $('loopClear').disabled = a === null && b === null; $('loopToggle').disabled = a === null || b === null; setPressed($('loopToggle'), !!enabled && a !== null && b !== null);
    const lr = $('loopRange'); lr.hidden = a === null || b === null || !S.duration;
    if (!lr.hidden) { lr.classList.toggle('loop-disabled', !enabled); lr.style.left = (a / S.duration * 100) + '%'; lr.style.width = ((b - a) / S.duration * 100) + '%'; }
  }
  function markLoop(w) {
    if (!S.session || !S.duration) return;
    const lp = S.session.loop, sec = curTime();
    if (w === 'a') { lp.a = sec; if (lp.b !== null && lp.b - sec < 1 / fps()) { lp.b = null; lp.enabled = false; } }
    else { if (sec - (lp.a ?? 0) < 1 / fps()) return toast(t('invalidLoop'), true); lp.a ??= 0; lp.b = sec; lp.enabled = true; }
    renderLoop(); toast(t('loopSet', { marker: w.toUpperCase(), time: timeText(sec, 2) }));
  }
  const toggleLoop = () => { const lp = S.session?.loop; if (!lp || lp.a === null || lp.b === null) return toast(t('qaSetLoopFirst')); lp.enabled = !lp.enabled; renderLoop(); };

  function openFocus(ch, eye) {
    if (!ch || $('focusDialog').open) return;
    for (const tl of S.tiles) if (!tl.isMirror && !tl.video.paused) { stopRvfc(tl.video); tl.video.pause(); }
    const video = createVideo(ch), precisionCanvas = el('canvas', { class: 'precision-canvas', attrs: { 'aria-hidden': 'true' } });
    precisionCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;display:none;';
    const media = el('div', { class: 'focus-media' + (eye ? ' eye eye-' + eye : '') }, video, precisionCanvas), status = el('div', { class: 'media-status', hidden: true });
    $('focusStage').replaceChildren(media, status); $('focusStage').classList.toggle('boost-main', ch.group === 'main');
    S.focus = { channel: ch, eye, video, precisionCanvas, media, status, statusKey: '', wrap: $('focusStage'), zoom: 'fit', tx: 0, ty: 0, pan: null };
    orientTile(S.focus); $('focusName').textContent = label(ch) + (eye ? ' · ' + t(eye === 'left' ? 'eyeLeft' : 'eyeRight') : '');
    $$('#focusZoom button').forEach(b => setPressed(b, b.dataset.zoom === 'fit'));
    $('focusDialog').showModal(); updateSound(); $('focusClose').focus(); updateFocusSize(); renderTransport(); syncPrecisionTargets();
    if (S.playing) launchPlaybackBatch(S.dataset ? currentFrameIdx() : null, S.rate, ++S.playGen);
    else if (canUsePrecision()) snapPausedFrame(currentFrameIdx(), { syncVideosInBg: true });
    else syncMedia(true);
  }
  function closeFocus() {
    if (S.focus) {
      disposeVid(S.focus.video); S.focus = null; updateSound();
      $('focusStage').replaceChildren(); $('focusStage').classList.remove('unavailable', 'dragging', 'boost-main');
      syncPrecisionTargets();
      if (S.session) {
        if (S.playing) launchPlaybackBatch(S.dataset ? currentFrameIdx() : null, S.rate, ++S.playGen);
        else if (canUsePrecision()) snapPausedFrame(currentFrameIdx(), { syncVideosInBg: true });
        else syncMedia(true);
      }
    }
    if ($('focusDialog').open) $('focusDialog').close();
  }
  function updateFocusSize() {
    const f = S.focus; if (!f) return;
    const w = (f.video.videoWidth || f.channel.width || 1920) / (f.eye ? 2 : 1), h = f.video.videoHeight || f.channel.height || 1080, st = $('focusStage');
    const sc = f.zoom === 'fit' ? Math.min(st.clientWidth / w, st.clientHeight / h) : Number(f.zoom);
    f.tx = clamp(f.tx, -Math.max(0, (w * sc - st.clientWidth) / 2), Math.max(0, (w * sc - st.clientWidth) / 2));
    f.ty = clamp(f.ty, -Math.max(0, (h * sc - st.clientHeight) / 2), Math.max(0, (h * sc - st.clientHeight) / 2));
    f.media.style.width = w * sc + 'px'; f.media.style.height = h * sc + 'px'; f.media.style.transform = 'translate(-50%,-50%) translate(' + f.tx + 'px,' + f.ty + 'px)';
    $('focusRes').textContent = w + ' × ' + h;
  }

  /* ── Camera HUDs, 4-Track Timeline, Zero-Parse Diagnosis & Inspector ───── */
  const updateTileContact = (k, pct) => {
    for (const tl of S.tiles) {
      if (tl.channel.key !== k) continue;
      tl.contactPct = pct;
      if (tl.baseFoot) {
        const txt = tl.baseFoot + (pct != null ? ' · ' + t('qaContact') + ' ' + pct + '%' : '');
        if (tl.lastFoot !== txt) { tl.lastFoot = txt; tl.timing.textContent = txt; }
      }
    }
  };
  function tactileForceAt(ch, f) {
    const fc = ch?.force; if (!fc) return null;
    const d = f?.data, i = f?.index ?? -1;
    let vf = -1;
    if (d && i >= 0) {
      const mk = camKeyOf(ch);
      vf = (mk && d.camVideoFrameIdx?.[mk] && i < d.camVideoFrameIdx[mk].length && d.camVideoFrameIdx[mk][i] >= 0) ? d.camVideoFrameIdx[mk][i] : i;
    } else if (S.session) {
      const lt = localTime(ch, f?.time ?? S.time);
      vf = Math.max(0, Math.round(lt * (ch.hz || S.session.fps || 30)));
    }
    if (vf < 0 || vf >= fc.length) return null;
    const fz = fc.fz[vf], shear = fc.shear[vf], fx = fc.fx[vf], fy = fc.fy[vf];
    if (!Number.isFinite(fz) && !Number.isFinite(shear)) return null;
    return { vf, fx, fy, fz, shear, valid: !!fc.valid[vf], preset: fc.preset };
  }
  function updateCameraHuds(f) {
    const { index: i, data: d } = f;
    const exact = !!f.exact || !f.playing;
    if (i === S.hudIdx && !exact) return;
    const now = performance.now();
    const doText = exact || (now - S.hudAt >= 83);
    S.hudIdx = i;
    if (doText) S.hudAt = now;
    const fNum = d && i >= 0 ? d.frameIndex[i] : -1;
    for (const tl of S.tiles) {
      const k = tl.mKey, ok = i >= 0 && !!k, al = ok ? (d.camSyntheticMask[k][i] ? 'SYNTHETIC' : d.camJumpMask[k][i] ? 'SEQ JUMP' : '') : '';
      if (tl.anomalyText !== al) { tl.anomalyText = al; tl.card.dataset.anomaly = al; tl.anomaly.hidden = !al; tl.anomaly.textContent = al; }
      if (!doText) continue;
      if (ok) {
        const off = d.camOffsetMs[k][i], seq = d.camSeqValid[k][i] ? d.camSeq[k][i] >>> 0 : '—', dlt = d.camDeltaValid[k][i] ? ' (+' + d.camDeltaSeq[k][i] + ')' : '';
        const off2 = Number.isFinite(off) ? (off > 0 ? '+' : '') + off.toFixed(2) : '—';
        tl.baseFoot = 'Δt: ' + off2 + ' ms · seq: ' + seq + dlt;
        const foot = tl.baseFoot + (tl.contactPct != null ? ' · ' + t('qaContact') + ' ' + tl.contactPct + '%' : '');
        if (tl.lastFoot !== foot) { tl.lastFoot = foot; tl.timing.textContent = foot; }
        tl.timing.classList.toggle('signal-warning', !!d.camJumpMask[k][i]);
        const showHud = !!prefs.osd;
        if (tl.hud.hidden === showHud) tl.hud.hidden = !showHud;
        if (showHud) {
          const hudTxt = '#' + fNum + ' · seq:' + seq + ' | Δt:' + (Number.isFinite(off) ? off.toFixed(3) : '—') + ' ms';
          if (tl.lastHud !== hudTxt) { tl.lastHud = hudTxt; tl.hud.textContent = hudTxt; }
        }
      } else if (!tl.hud.hidden) { tl.hud.hidden = true; }
      if (tl.forceOsd) {
        const fv = tl.channel.force ? tactileForceAt(tl.channel, f) : null;
        if (fv) {
          const fTxt = 'Fz ' + (Number.isFinite(fv.fz) ? fv.fz.toFixed(2) : '—') + 'N · S ' + (Number.isFinite(fv.shear) ? fv.shear.toFixed(2) : '—') + 'N';
          if (tl.forceOsd.hidden) tl.forceOsd.hidden = false;
          if (tl.lastForceHud !== fTxt) { tl.lastForceHud = fTxt; tl.forceOsd.textContent = fTxt; }
        } else if (!tl.forceOsd.hidden) {
          tl.forceOsd.hidden = true;
        }
      }
    }
  }
  const reasonText = mask => MASK_LBL.filter(([bit]) => (mask & bit) && !(bit === B.SYNC_WARN && (mask & B.SYNC_FAIL))).map(([, k]) => t(k)).join(' · ');
  const camLabel = (d, k) => { const c = S.session?.channels.find(x => M.cameraKey(d, x.key) === k); if (c) return label(c); const sp = C.resolveRole(k); return sp ? t(sp.label) : k; };
  function diagnoseTyped(d, i) {
    const out = [], mask = d.frameAnomalyBitmask[i], SF = M.sensorFlags, qa = S.session?.qa;
    if (mask & (B.SYNC_WARN | B.SYNC_FAIL)) {
      let loK = null, hiK = null, loV = Infinity, hiV = -Infinity, cnt = 0;
      for (const k of d.cameraKeys) { const v = d.camOffsetMs[k][i]; if (Number.isFinite(v)) { cnt++; if (v < loV) { loV = v; loK = k; } if (v > hiV) { hiV = v; hiK = k; } } }
      const sp = Number.isFinite(d.rawSpanMs[i]) ? d.rawSpanMs[i] : (cnt >= 2 ? hiV - loV : NaN), cr = !!(mask & B.SYNC_FAIL);
      const lim = cr ? (Number.isFinite(sp) && sp > S.thresholds.failMs ? '> ' + S.thresholds.failMs + ' ms' : qa?.syncLimitMs && Number.isFinite(sp) && sp > qa.syncLimitMs ? '> ' + qa.syncLimitMs + ' ms' : t('qaSyncLimitFail')) : '> ' + (qa?.effectiveWarnMs ?? S.thresholds.warnMs) + ' ms';
      out.push((Number.isFinite(sp) ? t('qaSyncSpan') + ' ' + number(sp, 3) + ' ms · ' : '') + t(cr ? 'qaSyncCritical' : 'qaSyncWarning') + ' (' + lim + ')' + (cnt >= 2 ? ' [' + camLabel(d, loK) + ' ' + number(loV, 3) + ' → ' + camLabel(d, hiK) + ' ' + number(hiV, 3) + ']' : ''));
    }
    for (const [nm, tr, lim, en] of [['qaLeftGripName', d.grippers.umi_left, S.thresholds.gripperMs, qa?.gripLeftEnabled], ['qaRightGripName', d.grippers.umi_right, S.thresholds.gripperMs, qa?.gripRightEnabled], ['IMU', d.imu, S.thresholds.imuMs, qa?.imuEnabled]]) {
      if (en === false) continue;
      const fl = tr.flags[i], lb = nm === 'IMU' ? 'IMU' : t(nm);
      if (fl & SF.LATE) out.push(lb + ' ' + t('qaLate') + ': ' + number(tr.dtMs[i], 2) + ' > ' + lim + 'ms');
      if (fl & (SF.GAP | SF.INVALID)) out.push(lb + ' ' + t('qaInvalid'));
    }
    for (const k of d.cameraKeys) { if (d.camSyntheticMask[k][i]) out.push(camLabel(d, k) + ': ' + t('qaSyntheticShort')); if (d.camJumpMask[k][i]) out.push(camLabel(d, k) + ': Δ=' + d.camDeltaSeq[k][i] + '≠' + d.expectedSeqStep[k]); }
    if (mask & B.CAMERA) out.push(t('qaCamera'));
    if (mask & B.POSE) { if (qa?.poseLeftEnabled && !d.poseValidMask.left[i]) out.push('L: ' + t('qaMissingPose')); if (qa?.poseRightEnabled && !d.poseValidMask.right[i]) out.push('R: ' + t('qaMissingPose')); }
    return out;
  }
  function drawTimeline() {
    const d = S.dataset, qa = S.session?.qa, cv = $('qaTimeline'), vis = !!d?.timeline?.length && !!qa;
    $('qaTimelineBand').hidden = $('qaAnomalyControls').hidden = !vis;
    if (!vis) { cv.width = cv.height = S.tlW = 0; return; }
    S.tlW = cv.clientWidth; S.tlDur = Math.max(S.duration, qa.duration); S.tlRect = null; S.tlCursorX = NaN; if (!S.tlW || !S.tlDur) return;
    const dpr = Math.min(2, devicePixelRatio || 1); cv.width = Math.round(S.tlW * dpr); cv.height = Math.round(32 * dpr);
    const ctx = cv.getContext('2d'), cols = d.timeline.length / 4, fw = cv.width * qa.duration / S.tlDur;
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (let r = 0; r < 4; r++) {
      const y = Math.round(r * 8 * dpr), h = Math.max(1, Math.round(7 * dpr));
      ctx.fillStyle = TL_COLS[r][0]; ctx.fillRect(0, y, cv.width, h);
      let first = 0, val = d.timeline[r];
      for (let c = 1; c <= cols; c++) {
        const nxt = c < cols ? d.timeline[c * 4 + r] : -1; if (nxt === val) continue;
        if (val > 0) { ctx.fillStyle = TL_COLS[r][val]; ctx.fillRect(Math.floor(first * fw / cols), y, Math.max(1, Math.ceil(c * fw / cols) - Math.floor(first * fw / cols)), h); }
        first = c; val = nxt;
      }
    }
    moveTlCursor(clock.current);
  }
  const moveTlCursor = f => {
    if (!S.tlW || !S.tlDur) return;
    const x = Math.round(clamp(S.tlW * f.time / S.tlDur, 0, S.tlW - 1) * 2) / 2;
    if (x !== S.tlCursorX) { S.tlCursorX = x; $('qaTimelineCursor').style.transform = 'translateX(' + x + 'px)'; }
  };
  const setText = (node, val) => { const s = String(val); if (node._t !== s) { node._t = s; node.textContent = s; } };
  const setClass = (node, cls) => { if (node._c !== cls) { node._c = cls; node.className = cls; } };
  function syncDlPool(host, pool, pairs) {
    while (pool.length < pairs.length) { const dt = el('dt'), dd = el('dd'); host.append(dt, dd); pool.push({ dt, dd }); }
    for (let j = 0; j < pool.length; j++) {
      const on = j < pairs.length, row = pool[j];
      row.dt.hidden = row.dd.hidden = !on;
      if (on) { setText(row.dt, pairs[j][0]); setText(row.dd, fmt(pairs[j][1])); }
    }
  }
  function ensureInspectorPool(d) {
    const key = prefs.lang + ':' + d.cameraKeys.join(',');
    if (S.inspPool && S.inspPool.d === d && S.inspPool.key === key) return S.inspPool;
    const syncEl = $('inspectSync'), clkEl = $('inspectClock'), camEl = $('inspectCameraRows'), sensEl = $('inspectSensors'), poseEl = $('inspectPoses');
    syncEl.replaceChildren(); clkEl.replaceChildren(); camEl.replaceChildren(); sensEl.replaceChildren(); poseEl.replaceChildren();
    const camRows = d.cameraKeys.map(k => {
      const th = el('th', { text: camLabel(d, k), title: k });
      const seqTd = el('td'), offVal = document.createTextNode(''), mk = el('i'), bar = el('span', { class: 'inspect-offset-bar' }, mk), offTd = el('td', {}, offVal, bar), stTd = el('td');
      const tr = el('tr', { dataset: { cameraKey: k } }, th, seqTd, offTd, stTd);
      const detTd = el('td', { colSpan: 4 }), detTr = el('tr', { class: 'detail', hidden: true }, detTd);
      camEl.append(tr, detTr);
      return { k, seqTd, offTd, offVal, bar, mk, stTd, detTr, detTd };
    });
    const sensCards = ['umi_left', 'umi_right', 'IMU'].map(nm => {
      const title = nm === 'umi_left' ? t('qaLeftGripName') : nm === 'umi_right' ? t('qaRightGripName') : nm;
      const dl = el('dl'), box = el('div', { class: 'inspect-sensor' }, el('strong', { text: title }), dl);
      sensEl.append(box);
      return { nm, dl, rows: [] };
    });
    S.inspPool = { d, key, sync: [], clk: [], poses: [], camRows, sensCards, diagKey: '' };
    return S.inspPool;
  }
  function updateInspector(f) {
    if ($('frameInspector').hidden) return;
    const i = f.index, d = f.data, now = performance.now();
    if (S.hold.active) {
      if (!S.inspTm) S.inspTm = setTimeout(() => { S.inspTm = 0; updateInspector({ ...clock.current, exact: true }); }, 50);
      return;
    }
    const ex = f.exact || !f.playing;
    if ((i === S.inspIdx && !ex) || (!ex && now - S.inspAt < 200)) return;
    S.inspIdx = i; S.inspAt = now; $('inspectEmpty').hidden = i >= 0; $('inspectBody').hidden = i < 0; if (i < 0) return;
    const pool = ensureInspectorPool(d);
    const raw = clock.raw(), sq = raw.sync_quality || {}, qa = S.session?.qa;
    setText($('inspectIndex'), '#' + d.frameIndex[i] + ' · ' + timeText(M.mediaTime(d, i), 3));
    setText($('inspectReasons'), reasonText(d.frameAnomalyBitmask[i]) || '—');
    const diag = diagnoseTyped(d, i), okTxt = Number.isFinite(d.rawSpanMs[i]) ? t('qaHealthySpan', { span: d.rawSpanMs[i].toFixed(3) }) : t('qaHealthy');
    const diagList = diag.length ? diag : [okTxt], dk = diagList.join('\n');
    if (pool.diagKey !== dk) { pool.diagKey = dk; $('inspectDiagnosis').replaceChildren(...diagList.map(s => el('li', { text: s }))); }
    let loK = null, hiK = null, loV = Infinity, hiV = -Infinity;
    const offs = [];
    for (const k of d.cameraKeys) { const v = d.camOffsetMs[k][i]; if (Number.isFinite(v)) { offs.push(v); if (v < loV) { loV = v; loK = k; } if (v > hiV) { hiV = v; hiK = k; } } }
    const expD = C.safeBigIntDiff(raw.exposure_midpoint_monotonic_ns, raw.sensor_target_monotonic_ns), isUvc = sq.sync_clock === 'uvc_pts_scr';
    const syncRows = [[t('qaSyncSpan'), (Number.isFinite(d.rawSpanMs[i]) ? d.rawSpanMs[i].toFixed(3) : '—') + ' ms']];
    if (offs.length >= 2) syncRows.push([t('qaSpanRange'), camLabel(d, loK) + ' ' + loV.toFixed(3) + ' → ' + camLabel(d, hiK) + ' ' + hiV.toFixed(3) + ' ms']);
    syncRows.push([isUvc ? '≤' + (qa?.syncLimitMs || 5) + 'ms' : t('qaWithin'), isUvc ? ((sq.within_sync_limit ?? sq.within_10ms) ? t('qaStateNormal') : t('qaSyncCritical')) : fmt(sq.within_1ms) + '/' + fmt(sq.within_sync_limit ?? sq.within_10ms)], [t('qaHardware'), isUvc ? t('qaClockUvc') : sq.hardware_trigger_verified ? t('qaHardwareYes') : t('qaHardwareNo')], [t('qaExposure'), Number.isFinite(expD) ? (expD / 1e6).toFixed(3) : null], [t('qaGroupValid'), raw.camera_group_valid === true ? t('qaStateNormal') : raw.camera_group_valid === false ? t('qaCamera') : null]);
    syncDlPool($('inspectSync'), pool.sync, syncRows);
    syncDlPool($('inspectClock'), pool.clk, [['sync_clock', sq.sync_clock], ['device_span_ns', sq.device_span_ns], ['required_span_ns', sq.required_span_ns], ['raw_span_ns', sq.raw_span_ns], ['source_span_ns', sq.source_span_ns], ['within_1ms', sq.within_1ms], ['within_10ms', sq.within_10ms], ['time_basis', sq.time_basis], ['sensor_target_basis', sq.sensor_target_basis], ['selector_fps', raw.selector_fps], ['group_index', raw.group_index], ['exposure_midpoint_ns', raw.exposure_midpoint_monotonic_ns], ['sensor_target_ns', raw.sensor_target_monotonic_ns]]);
    const maxA = Math.max(1, ...offs.map(Math.abs)), mnO = loV, mxO = hiV;
    for (const r of pool.camRows) {
      const k = r.k, cam = raw.cameras?.[k], dl = d.camDeltaValid[k][i] ? d.camDeltaSeq[k][i] : null, off = d.camOffsetMs[k][i];
      const st = !cam ? t(d.camPresent?.[k] ? 'qaNoFrame' : 'qaUnconfigured') : cam.synthetic ? t('qaSyntheticShort') : d.camJumpMask[k][i] ? t(dl === 0 ? 'qaRepeat' : 'qaJump') : t('qaStateNormal');
      const warnSt = st !== t('qaStateNormal') && st !== t('qaUnconfigured');
      setText(r.seqTd, fmt(d.camSeqValid[k][i] ? d.camSeq[k][i] >>> 0 : null) + '/' + fmt(dl));
      setClass(r.seqTd, d.camJumpMask[k][i] ? 'warning' : '');
      const offStr = Number.isFinite(off) ? off.toFixed(3) : '—';
      if (r.offVal.nodeValue !== offStr) r.offVal.nodeValue = offStr;
      setClass(r.offTd, offs.length > 1 && (off === mnO || off === mxO) ? 'warning' : '');
      r.bar.hidden = !Number.isFinite(off);
      if (Number.isFinite(off)) r.mk.style.left = (50 + 48 * off / maxA).toFixed(1) + '%';
      setText(r.stTd, st); setClass(r.stTd, warnSt ? 'warning' : '');
      const ext = ['reason', 'duplication_source_seq', 'video_frame_index'].filter(x => cam?.[x] != null && (x !== 'video_frame_index' || cam?.synthetic));
      r.detTr.hidden = !ext.length;
      if (ext.length) setText(r.detTd, ext.map(x => x + ': ' + cam[x]).join(' · '));
    }
    const sensMeta = [['umi_left', raw.grippers?.umi_left, d.grippers.umi_left, S.thresholds.gripperMs, qa?.gripLeftEnabled], ['umi_right', raw.grippers?.umi_right, d.grippers.umi_right, S.thresholds.gripperMs, qa?.gripRightEnabled], ['IMU', raw.imu, d.imu, S.thresholds.imuMs, qa?.imuEnabled]];
    for (let si = 0; si < 3; si++) {
      const [nm, src, tr, lim, en] = sensMeta[si], card = pool.sensCards[si];
      const flds = [];
      if (en === false) {
        flds.push([t('qaStatus'), t('qaUnconfigured'), '']);
      } else {
        const bad = !src || src.gap_exceeded || src.encoder_valid === false || src.valid === false;
        const stTxt = !src ? t('qaNoFrame') : src.gap_exceeded ? t('qaSensorGap') : src.encoder_valid === false ? t('qaSensorEnc') : src.valid === false ? t('qaSensorBad') : src.interpolated ? t('qaSensorInterp') : t('qaSensorOk');
        if (nm === 'IMU') {
          flds.push(['‖a‖(g)', Number.isFinite(tr.accelNorm[i]) ? tr.accelNorm[i].toFixed(3) : '—', ''], [t('qaAcceleration'), fmt(src?.accel_g), ''], [t('qaAngularVelocity'), fmt(src?.gyro_dps), '']);
        } else {
          flds.push([t('qaAngle'), Number.isFinite(src?.angle_deg) ? src.angle_deg.toFixed(2) : '—', ''], [t('qaRawCode'), fmt(src?.raw), ''], [t('qaButton'), src?.button_pressed ? (prefs.lang === 'zh' ? '按下' : 'Pressed') : (prefs.lang === 'zh' ? '松开' : 'Released'), src?.button_pressed ? 'warning' : '']);
        }
        if (src?.interpolated && Number.isFinite(src?.alpha)) flds.push([t('qaAlpha'), src.alpha.toFixed(3), '']);
        flds.push([t('qaSampleInterval'), (Number.isFinite(tr.dtMs[i]) ? tr.dtMs[i].toFixed(2) : '—') + (tr.dtMs[i] > lim ? ' > ' + lim : ''), tr.dtMs[i] > lim ? 'warning' : ''], [t('qaSensorState'), stTxt, bad ? 'warning' : 'inspect-good']);
      }
      while (card.rows.length < flds.length) { const dt = el('dt'), dd = el('dd'); card.dl.append(dt, dd); card.rows.push({ dt, dd }); }
      for (let j = 0; j < card.rows.length; j++) {
        const on = j < flds.length, row = card.rows[j];
        row.dt.hidden = row.dd.hidden = !on;
        if (on) { setText(row.dt, flds[j][0]); setText(row.dd, flds[j][1]); setClass(row.dd, flds[j][2]); }
      }
    }
    const forceChs = (S.session?.channels || []).filter(c => c.group === 'tactile' && c.force);
    $('inspectForceSection').hidden = !forceChs.length;
    if (forceChs.length) {
      const fHost = $('inspectForce');
      fHost.replaceChildren(...forceChs.map(c => {
        const fv = tactileForceAt(c, f);
        const dl = el('dl', {},
          el('dt', { text: 'Fz (N)' }), el('dd', { text: fv && Number.isFinite(fv.fz) ? fv.fz.toFixed(3) : '—' }),
          el('dt', { text: '|Shear| (N)' }), el('dd', { text: fv && Number.isFinite(fv.shear) ? fv.shear.toFixed(3) : '—' }),
          el('dt', { text: 'Fx / Fy (N)' }), el('dd', { text: fv && Number.isFinite(fv.fx) && Number.isFinite(fv.fy) ? fv.fx.toFixed(2) + ' / ' + fv.fy.toFixed(2) : '—' })
        );
        return el('div', { class: 'inspect-sensor' }, el('strong', { text: label(c) + ' (' + c.force.preset + ')' }), dl);
      }));
    }
    const posePairs = qa?.poseEnabled === false ? [[t('qaPose'), t('qaPoseDisabled')]] : ['left', 'right'].flatMap(sd => {
      const rp = raw.poses?.['tracker_' + sd], en = sd === 'left' ? qa?.poseLeftEnabled : qa?.poseRightEnabled, armN = t(sd === 'left' ? 'qaLeftArm' : 'qaRightArm');
      if (!en) return [[armN, t('qaUnconfigured')]];
      if (!d.poseValidMask[sd][i]) return [[armN, t('qaMissingPose')]];
      const rd = d.pose[sd], fv = (a, n) => Array.from(a.subarray(i * n, (i + 1) * n), v => Number.isFinite(v) ? v.toFixed(3) : '—').join(', ');
      const dr = rp?.dead_reckoning || rp?.tracking_mode === 'imu_dr' ? ' [' + t('qaPoseDr') + ']' : '';
      return [[armN + ' ' + t('qaPosePos') + dr, fv(rd.position, 3)], [armN + ' ' + t('qaPoseQuat'), fv(rd.quaternion, 4)]];
    });
    syncDlPool($('inspectPoses'), pool.poses, posePairs);
    setText($('inspectRaw'), $('inspectRawDetails').open ? JSON.stringify(raw, null, 2) : '');
  }

  /* ── Analysis View & Channel Quality Table ─────────────────────────────── */
  const prefTm = c => c.rawTiming?.length ? c.rawTiming : c.timing;
  const ivTracks = s => s.channels.flatMap(c => [{ channel: c, stamps: c.rawTiming, raw: true }, { channel: c, stamps: c.timing, raw: false }].filter(x => x.stamps?.length));
  async function renderAnalysis() {
    const s = S.session; if (!s) return; await ensureCsv(s); if (S.session !== s || S.view !== 'analysis') return;
    const offs = s.channels.map(c => c.offset).filter(v => v !== null), gaps = s.channels.map(c => prefTm(c)?.gaps).filter(v => v != null);
    $('metricDuration').textContent = S.duration ? timeText(S.duration) : '—'; $('metricCoverage').textContent = s.alignment.measured + ' / ' + s.channels.length;
    $('metricSpread').textContent = offs.length > 1 ? ms(Math.max(...offs) * 1000) : '—'; $('metricGaps').textContent = gaps.length ? number(gaps.reduce((a, b) => a + b, 0), 0) : '—';
    const msgs = [t(s.alignment.origin === null ? 'noAlignment' : prefs.sync === 'capture' ? (s.alignment.clock === 'session' ? 'sessionAlignment' : 'captureAlignment') : 'videoAlignment')];
    if (prefs.sync === 'capture' && offs.length && offs.length < s.channels.length) msgs.push(t('partialAlignment', { n: s.channels.length - offs.length }));
    const leg = s.channels.filter(c => c.timing?.legacyMs || c.rawTiming?.legacyMs).length; if (leg) msgs.push(t('legacyTiming', { n: leg }));
    if (s.malformed) msgs.push(t('malformedData', { n: s.malformed }));
    $('analysisNote').hidden = false; $('analysisNote').textContent = msgs.join(' ');
    const dump = s.info || s.sealed ? { metadata: s.meta, info: s.info, sealed: s.sealed } : s.meta;
    $('metadataPanel').hidden = !dump; $('metadataText').textContent = dump ? JSON.stringify(dump, null, 2) : '';
    renderQuality(); renderLegacyTracks();
  }
  function renderQuality() {
    const s = S.session; if (!s) return; const trs = ivTracks(s);
    $('qualityRows').replaceChildren(...s.channels.map(c => {
      const idx = trs.findIndex(x => x.channel === c), tm = prefTm(c), fl = c.timing?.flags;
      const th = el('th', { scope: 'row' }, idx >= 0 ? el('button', { class: 'table-link', text: label(c), on: { click: () => { s.chartMode = 'timing'; s.track.timing = idx; renderLegacyTracks(); $('trackSelect').focus(); } } }) : label(c));
      return el('tr', {}, th, ...[resText(c), tm?.first != null ? t(tm === c.rawTiming ? 'rawTiming' : 'encodedTiming') : '—', ms(c.offset === null ? null : c.offset * 1000), c.ptsOffsetMs != null ? number(c.ptsOffsetMs, 2) + ' ms' : '—', number(tm?.valid, 0), tm?.hz ? number(tm.hz, 1) + ' Hz' : '—', ms(tm?.p95), ms(tm?.max), number(tm?.gaps, 0), number(tm?.duplicates, 0), number(tm?.reversed, 0), number(tm?.invalid, 0), number(fl?.synthetic, 0), number(fl?.dropped, 0)].map((v, i) => el('td', { text: v, class: i >= 8 && v !== '—' && v !== '0' ? 'attention' : '' })));
    }));
  }
  function renderLegacyTracks() {
    const s = S.session; if (!s) return; const mode = s.chartMode, isTm = mode === 'timing', trs = isTm ? ivTracks(s) : s.signals;
    $$('[data-chart]').forEach(b => setPressed(b, b.dataset.chart === mode));
    const sel = $('trackSelect');
    sel.replaceChildren(...trs.map((tr, i) => el('option', { value: i, text: isTm ? label(tr.channel) + ' · ' + t(tr.raw ? 'rawTiming' : 'encodedTiming') : tr.label + ' · ' + [tr.source, tr.name.replace(/^.*?\/(?=observation\.)/i, '')].filter(Boolean).join('/') })));
    sel.disabled = !trs.length; sel.value = s.track[mode] = clamp(s.track[mode] || 0, 0, Math.max(0, trs.length - 1));
    const tr = trs[s.track[mode]]; $('plotEmpty').hidden = !!tr; $('plotEmpty').textContent = t(isTm ? 'noIntervals' : 'noSignals');
    if (!tr) { $('chartMeta').hidden = true; plots.destroyLegacy(); return; }
    let model, detail;
    if (isTm) {
      const { stamps: st, channel: c } = tr, orig = st.clock === s.alignment.clock && s.alignment.origin !== null ? s.alignment.origin + (prefs.sync === 'video' ? (c.offset ?? 0) * 1000 : 0) : st.first - offset(c) * 1000;
      const xs = new Float64Array(st.length); for (let i = 0; i < st.length; i++) xs[i] = (st.x[i] - orig) / 1000;
      model = { kind: 'timing', x: xs, y: st.y, threshold: st.expected ? st.expected * 1.5 : null };
      detail = t('intervalMeta', { span: timeText((st.end - st.first) / 1000, 2), expected: ms(st.expected), p95: ms(st.p95), max: ms(st.max) });
    } else {
      const sh = tr.channel && prefs.sync === 'video' ? tr.channel.offset ?? 0 : 0;
      let xs = tr.x; if (sh) { xs = new Float64Array(tr.length); for (let i = 0; i < tr.length; i++) xs[i] = tr.x[i] - sh; }
      model = { kind: 'signal', x: xs, y: tr.y };
      detail = t('signalMeta', { n: number(tr.length, 0), min: number(tr.min, 4), mean: number(tr.mean, 4), max: number(tr.max, 4), clock: t(tr.anchored ? 'signalAnchored' : tr.clock === 'frame' ? 'signalFrame' : 'signalRelative') });
    }
    $('chartMeta').textContent = detail; $('chartMeta').hidden = false; plots.renderLegacy(model);
  }

  /* ── View, Localization, Panels & Wiring ───────────────────────────────── */
  function setView(view) {
    S.view = view; const lk = view === 'linked', noMedia = view === 'analysis' || view === 'spatial';
    $('session').classList.toggle('session-linked', lk); $('mediaWorkspace').hidden = noMedia; $('mediaWorkspace').classList.toggle('is-linked', lk);
    $('linkedHandle').hidden = $('linkedPane').hidden = !lk; $('layoutSelect').value = curLayout();
    $('spatialView').hidden = view !== 'spatial'; $('analysisView').hidden = view !== 'analysis';
    $$('[data-view]').forEach(b => setPressed(b, b.dataset.view === view)); $('mainScroll').scrollTop = 0;
    if (noMedia && S.session) { S.tiles.forEach(x => { if (!x.isMirror) { stopRvfc(x.video); x.video.pause(); } }); if (view === 'analysis') renderAnalysis(); }
    $('app').classList.toggle('one-screen', view === 'cameras' && prefs.layout === 'single');
    updateGrid(); updateSound(); syncPrecisionTargets();
    if (!noMedia && S.session) {
      if (!S.playing && !S.scrubPlay && canUsePrecision()) snapPausedFrame(currentFrameIdx(), { syncVideosInBg: true });
      else syncMedia(true);
    }
    emit('view', view);
    schedulePersistState();
  }
  const renderChecks = () => $('channelChecks').replaceChildren(...S.session.channels.map(c => el('label', {}, el('input', { type: 'checkbox', value: c.key, checked: S.session.custom.has(c.key) }), label(c))));
  const updateCustomPanel = o => { $('customPanel').hidden = !o; $('customChip').setAttribute('aria-expanded', String(o)); if (o && S.session) { $('columnSelect').value = S.session.columns; renderChecks(); } };
  const setSidebar = o => { $('app').classList.toggle('sidebar-closed', !o); $('collapseBtn').setAttribute('aria-expanded', String(o)); $('sidebar').inert = !o; updateGrid(); };
  const updateTheme = () => { document.documentElement.dataset.theme = prefs.theme; $('themeBtn').innerHTML = icon(prefs.theme === 'dark' ? 'sun' : 'moon'); emit('theme'); };
  const applyBoost = () => { document.body.classList.toggle('low-light', prefs.boost); setPressed($('lowLightBtn'), prefs.boost); };
  function localize() {
    document.documentElement.lang = prefs.lang === 'zh' ? 'zh-CN' : 'en';
    $$('[data-i18n]').forEach(n => { n.textContent = t(n.dataset.i18n); });
    $$('[data-title]').forEach(n => describe(n, t(n.dataset.title)));
    $$('[data-placeholder]').forEach(n => { n.placeholder = t(n.dataset.placeholder); });
    $('langBtn').textContent = prefs.lang === 'zh' ? 'EN' : '中文';
    S.tr.en = null; S.tr.act = S.tr.frame = S.tr.title = S.tr.cur = S.tr.focus = ''; S.inspPool = null;
    renderBoardBar(); renderSidebar(); renderTransport(); renderRecentWelcome();
    if (S.session) { renderChecks(); renderCards(); renderQa(); if (S.view === 'analysis') renderAnalysis(); updateInspector({ ...clock.current, exact: true }); }
    emit('locale');
  }

  const appApi = { t, describe, setPressed, label, timeText, number, percent, toast, seek, pause, seekFrame, download, clock, on, emit, updateGrid, localTime, syncMedia, updateTileContact, channelTransform: tfOf, forceStore, scanEpisode, registerEpisode, openEpisode, setMark, refreshSidebar: renderSidebar, issueLabel, markLabel, markTypes: MARKS, session: () => S.session, dataset: () => S.dataset, tiles: () => S.tiles, view: () => S.view, lang: () => prefs.lang, duration: () => S.duration, playing: () => S.playing, thresholds: () => S.thresholds };
  const plots = P.installPlots(appApi); P.installTactile(appApi); P.installSpatial(appApi); const batch = P.installBatch(appApi);
  clock.subscribe(f => { updateCameraHuds(f); moveTlCursor(f); updateInspector(f); });
  on('force', () => { S.hudIdx = S.inspIdx = -2; updateCameraHuds({ ...clock.current, exact: true }); updateInspector({ ...clock.current, exact: true }); });

  const jumpAnomaly = dir => {
    const { data, index } = clock.current; if (!data) return;
    const mask = $$('#qaAnomalyTypes input:checked').reduce((m, x) => m | +x.value, 0);
    for (let nx = index + dir; mask && nx >= 0 && nx < data.timeSec.length; nx += dir) if (data.frameAnomalyBitmask[nx] & mask) { seekFrame(nx); return; }
    toast(t('qaNoAnomaly'));
  };
  function promptJump() {
    if (!S.session) return;
    const raw = prompt(t('jumpPrompt'), S.dataset ? String(S.dataset.frameIndex[Math.max(0, clock.current.index)]) : timeText(S.time, 1));
    if (raw == null || !raw.trim()) return;
    const s = raw.trim();
    if (s.includes(':')) {
      const ps = s.split(':').map(Number);
      if (ps.some(x => !Number.isFinite(x) || x < 0)) return toast(t('jumpInvalid'), true);
      const sec = ps.reduce((a, b) => a * 60 + b, 0);
      pause(); seek(sec); return;
    }
    const n = Number(s.replace(/^#/, ''));
    if (!Number.isFinite(n) || n < 0) return toast(t('jumpInvalid'), true);
    if (s.includes('.')) { pause(); seek(n); return; }
    if (S.dataset) {
      const idx = S.dataset.frameIndex.indexOf(Math.round(n));
      seekFrame(idx >= 0 ? idx : clamp(Math.round(n) - 1, 0, S.dataset.timeSec.length - 1));
    } else { pause(); seek(offset(S.session.reference) + Math.max(0, Math.round(n) - 1) / fps()); }
  }
  const toggleInspector = () => { if (!S.session) return; $('frameInspector').hidden = !$('frameInspector').hidden; $('qaInspectorBtn').setAttribute('aria-expanded', String(!$('frameInspector').hidden)); S.inspIdx = -2; updateInspector(clock.current); };
  const fillThr = (v = S.thresholds) => $$('input', $('qaThresholdForm')).forEach(i => { i.value = v[i.name]; });
  const pickFolder = (e, isB) => { const fs = [...e.target.files]; if (fs.length) { const es = fs.map(f => ({ name: f.webkitRelativePath || f.name, blob: f })), nm = es[0].name.split('/')[0]; if (!batch.scanFolder(es, nm, isB)) importRecordings([{ name: nm, entries: es }]); } e.target.value = ''; };
  async function openTarPicker() {
    if (typeof window.showOpenFilePicker === 'function' && sessionStoreReady === true) {
      try {
        const hs = await window.showOpenFilePicker({ multiple: true, types: [{ description: 'TAR Archives', accept: { 'application/x-tar': ['.tar'] } }] });
        const items = [];
        for (const h of hs) { const f = await h.getFile(); if (/\.tar$/i.test(f.name) || f.type === 'application/x-tar') items.push({ name: f.name, file: f, handle: h, persistKind: 'file-handle' }); }
        if (items.length) importRecordings(items); else if (hs.length) toast(t('wrongType'), true);
        return;
      } catch (e) { if (e?.name === 'AbortError') return; }
    }
    $('tarInput').click();
  }
  async function openFolderPicker() {
    if (typeof window.showDirectoryPicker === 'function' && sessionStoreReady === true) {
      try {
        const dh = await window.showDirectoryPicker({ mode: 'read' });
        const es = await P.walkDirHandle(dh, dh.name);
        if (es.length && !batch.scanFolder(es, dh.name, false)) importRecordings([{ name: dh.name, entries: es, handle: dh, persistKind: 'dir-handle' }]);
        return;
      } catch (e) { if (e?.name === 'AbortError') return; }
    }
    $('folderInput').click();
  }

  const clicks = {
    openTarBtn: openTarPicker, welcomeTarBtn: openTarPicker,
    openFolderBtn: openFolderPicker, welcomeFolderBtn: openFolderPicker,
    boardRefreshBtn: () => refreshBoards(true),
    boardLocalBtn: () => selectBoard(null),
    boardAddBtn: () => { $('boardHostInput').value = ''; $('boardAliasInput').value = ''; renderManualBoardList(); $('boardConnectDialog').showModal(); $('boardHostInput').focus(); },
    boardConnectClose: () => $('boardConnectDialog').close(),
    localStatus: async () => {
      if (!S.board.available) {
        const ok = await initBoards();
        if (!ok) toast(t('boardStartHint'));
      } else {
        refreshBoards(true);
      }
    },
    collapseBtn: () => setSidebar($('app').classList.contains('sidebar-closed')),
    langBtn: () => { prefs.lang = prefs.lang === 'zh' ? 'en' : 'zh'; C.storeSet('rdv.lang', prefs.lang); localize(); },
    themeBtn: () => { prefs.theme = prefs.theme === 'light' ? 'dark' : 'light'; C.storeSet('rdv.theme', prefs.theme); updateTheme(); if (S.view === 'analysis') renderLegacyTracks(); },
    lowLightBtn: () => { prefs.boost = !prefs.boost; C.storeSaveJson('rdv.camera.lowLight', prefs.boost); applyBoost(); },
    qaOsdBtn: () => { prefs.osd = !prefs.osd; C.storeSaveJson('rdv.camera.osd', prefs.osd); setPressed($('qaOsdBtn'), prefs.osd); S.hudIdx = -2; updateCameraHuds(clock.current); },
    customChip: () => updateCustomPanel($('customPanel').hidden),
    selectAllBtn: () => $$('#channelChecks input').forEach(x => { x.checked = true; }),
    noneBtn: () => $$('#channelChecks input').forEach(x => { x.checked = false; }),
    applyCustomBtn: () => { S.session.custom = new Set($$('#channelChecks input:checked').map(x => x.value)); S.session.columns = +$('columnSelect').value; S.session.filter = 'custom'; updateCustomPanel(false); renderCards(); $('customChip').focus(); },
    splitBtn: () => { S.session.split = !S.session.split; renderCards(); },
    primaryAudio: () => { S.audio = !S.audio; updateSound(); },
    playBtn: () => S.playing ? pause() : play(), focusPlay: () => S.playing ? pause() : play(),
    prevBtn: () => seek(curTime() - 5), nextBtn: () => seek(curTime() + 5),
    frameBackBtn: () => stepFrame(-1), frameFwdBtn: () => stepFrame(1), frameLabel: promptJump,
    loopA: () => markLoop('a'), loopB: () => markLoop('b'), loopToggle: toggleLoop,
    loopClear: () => { S.session.loop = { a: null, b: null, enabled: false }; renderLoop(); },
    fullscreenBtn: async () => { try { document.fullscreenElement ? await document.exitFullscreen() : await document.documentElement.requestFullscreen(); } catch { toast(t('fullscreenUnavailable'), true); } },
    qaPrevBtn: () => jumpAnomaly(-1), qaNextBtn: () => jumpAnomaly(1),
    qaInspectorBtn: toggleInspector, qaInspectorClose: toggleInspector,
    qaThresholdBtn: () => { fillThr(); $('qaThresholdDialog').showModal(); }, qaThresholdClose: () => $('qaThresholdDialog').close(), qaResetBtn: () => fillThr(M.defaults),
    focusClose: closeFocus, helpBtn: () => $('helpDialog').showModal(), helpClose: () => $('helpDialog').close(),
    removeSessionBtn: () => {
      if (S.session?.remote) { selectSession(null); return; }
      const i = S.sessions.indexOf(S.session); if (i < 0) return; const [rem] = S.sessions.splice(i, 1); if (rem?.persistId) sessionStore.remove(rem.persistId); const nx = S.sessions[i] || S.sessions[i - 1]; if (!nx || nx.lazy) selectSession(null); if (nx) openEpisode(nx); schedulePersistState();
    },
    qaCopyBtn: async () => {
      const f = clock.current, raw = clock.raw(); if (!raw) return;
      const rep = (S.session?.title || '') + ' · #' + f.data.frameIndex[f.index] + ' · ' + timeText(M.mediaTime(f.data, f.index), 3) + '\n' + (reasonText(f.data.frameAnomalyBitmask[f.index]) || '—') + '\n\n' + JSON.stringify(raw, null, 2);
      try { await navigator.clipboard.writeText(rep); toast(t('qaCopied')); } catch { toast(t('qaCopyError'), true); }
    },
    qaMosaicBtn: async () => {
      const tls = S.focus ? [S.focus] : (S.view === 'analysis' || S.view === 'spatial' ? [] : S.tiles); if (!tls.length || !clock.current.data) return toast(t('qaScreenshotError'), true);
      pause(); const gen = ++S.mosaicGen, f = clock.current, fNum = f.data.frameIndex[f.index];
      await Promise.all(tls.map(x => !x.video.seeking ? 0 : new Promise(r => { const tm = setTimeout(r, 450); x.video.addEventListener('seeked', () => { clearTimeout(tm); r(); }, { once: true }); })));
      if (gen !== S.mosaicGen) return;
      const cw = 490, ch = 294, cols = Math.min(3, tls.length), img = el('canvas', { width: cw * cols, height: 62 + Math.ceil(tls.length / cols) * ch }), ctx = img.getContext('2d');
      ctx.fillStyle = '#141b17'; ctx.fillRect(0, 0, img.width, img.height); ctx.fillStyle = '#f1f4ee'; ctx.font = '16px sans-serif';
      ctx.fillText((S.session?.title || '') + ' #' + fNum + ' · ' + timeText(f.time, 3), 12, 24, img.width - 24);
      ctx.fillStyle = '#ffcc9f'; ctx.fillText(reasonText(f.data.frameAnomalyBitmask[f.index]) || '—', 12, 48, img.width - 24);
      try {
        tls.forEach((tl, idx) => {
          const x = (idx % cols) * cw, y = 62 + Math.floor(idx / cols) * ch, v = tl.video;
          const usePrec = tl.wrap.classList.contains('precision-active') && tl.precisionCanvas && tl.precisionCanvas.width > 0;
          ctx.fillStyle = '#f1f4ee'; ctx.fillText(label(tl.channel) + (tl.eye ? ' · ' + tl.eye : ''), x + 10, y + 20);
          if ((!usePrec && (v.readyState < 2 || !v.videoWidth)) || tl.wrap.classList.contains('unavailable')) { ctx.fillStyle = '#e1e6de'; ctx.fillText(t('qaNoImage'), x + 14, y + 48); return; }
          const tr = tfOf(tl.channel.key);
          if (usePrec) {
            const pc = tl.precisionCanvas, sw = pc.width, sh = pc.height, sc = Math.min((cw - 10) / sw, (ch - 30) / sh);
            ctx.save(); ctx.translate(x + cw / 2, y + 25 + (ch - 30) / 2); ctx.scale(tr.mirror ? -1 : 1, 1); if (tr.rotate) ctx.rotate(Math.PI);
            ctx.drawImage(pc, 0, 0, sw, sh, -sw * sc / 2, -sh * sc / 2, sw * sc, sh * sc); ctx.restore();
          } else {
            const sw = v.videoWidth / (tl.eye ? 2 : 1), sh = v.videoHeight, r = tl.eye && (tl.eye === 'right') !== (!!tr.rotate !== !!tr.mirror), sc = Math.min((cw - 10) / sw, (ch - 30) / sh);
            ctx.save(); ctx.translate(x + cw / 2, y + 25 + (ch - 30) / 2); ctx.scale(tr.mirror ? -1 : 1, 1); if (tr.rotate) ctx.rotate(Math.PI);
            ctx.drawImage(v, r ? sw : 0, 0, sw, sh, -sw * sc / 2, -sh * sc / 2, sw * sc, sh * sc); ctx.restore();
          }
        });
        img.toBlob(b => { img.width = img.height = 0; gen === S.mosaicGen && b ? download(b, C.safeFile(S.session.source) + '-frame-' + fNum + '.png') : !b && toast(t('qaScreenshotError'), true); }, 'image/png');
      } catch { img.width = img.height = 0; toast(t('qaScreenshotError'), true); }
    },
    exportBtn: () => {
      const s = S.session, rows = [['channel', 'width', 'height', 'timestamp_source', 'start_offset_ms', 'pts_offset_ms', 'valid_rows', 'nominal_hz', 'measured_hz', 'median_ms', 'p95_ms', 'max_ms', 'expected_ms', 'long_intervals', 'duplicates', 'reversed', 'invalid', 'synthetic', 'drops']];
      for (const c of s.channels) { const tm = prefTm(c), fl = c.timing?.flags, raw = tm === c.rawTiming; rows.push([c.key, c.width || null, c.height || null, tm?.first == null ? null : raw ? 'raw' : 'encoded', c.offset === null ? null : c.offset * 1000, c.ptsOffsetMs, tm?.valid, raw ? c.rawHz : c.hz, tm?.hz, tm?.median, tm?.p95, tm?.max, tm?.expected, tm?.gaps, tm?.duplicates, tm?.reversed, tm?.invalid, fl?.synthetic, fl?.dropped]); }
      download(new Blob(['\ufeff', A.csvText(rows)], { type: 'text/csv;charset=utf-8' }), C.safeFile(s.source) + '-quality.csv'); toast(t('exportDone'));
    }
  };
  for (const id in clicks) $(id).addEventListener('click', clicks[id]);

  $('tarInput').addEventListener('change', e => { importTar(e.target.files); e.target.value = ''; });
  $('folderInput').addEventListener('change', e => pickFolder(e, false));
  $('batchFolderInput').addEventListener('change', e => pickFolder(e, true));
  $('searchInput').addEventListener('input', renderSidebar);
  $('boardSortSelect').addEventListener('change', e => { S.board.sort = e.target.value; renderSidebar(); });
  $('boardConnectForm').addEventListener('submit', async e => {
    e.preventDefault();
    const host = $('boardHostInput').value.trim(), alias = $('boardAliasInput').value.trim();
    if (!host) return;
    const btn = $('boardConnectSubmit'); btn.disabled = true;
    try {
      const r = await fetch(S.board.apiBase + '/api/boards/manual', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host, alias })
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.ok) throw new Error(data.error || 'HTTP ' + r.status);
      const b = data.board;
      S.board.boards = S.board.boards.filter(x => x.id !== b.id);
      S.board.boards.push(b);
      S.board.boards.sort((a, c) => (a.boardNum ?? 9999) - (c.boardNum ?? 9999) || a.label.localeCompare(c.label, 'zh-CN'));
      $('boardConnectDialog').close();
      renderBoardBar();
      if (b.online) {
        toast(t('boardConnected', { name: boardDisplayName(b), n: b.sessionCount || 0 }));
        await selectBoard(b.id, { force: true });
      } else {
        toast(t('boardAddedOffline', { name: boardDisplayName(b) }), true);
      }
    } catch (err) {
      toast(err.message || String(err), true);
    } finally {
      btn.disabled = false;
    }
  });
  $('qaFilters').addEventListener('click', e => { const b = e.target.closest('[data-qa-filter]'); if (!b) return; S.qaFilter = b.dataset.qaFilter; $$('button', $('qaFilters')).forEach(x => setPressed(x, x === b)); renderSidebar(); });
  $('qaMarks').addEventListener('click', e => { const b = e.target.closest('[data-qa-mark]'); if (b && S.session) setMark(S.session, S.session.annotation?.mark === b.dataset.qaMark ? '' : b.dataset.qaMark); });
  $$('[data-view]').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
  $$('[data-filter]').forEach(b => b.addEventListener('click', () => { S.session.filter = b.dataset.filter; updateCustomPanel(false); renderCards(); }));
  $$('[data-chart]').forEach(b => b.addEventListener('click', () => { S.session.chartMode = b.dataset.chart; renderLegacyTracks(); }));
  $('trackSelect').addEventListener('change', e => { S.session.track[S.session.chartMode] = +e.target.value; renderLegacyTracks(); });
  $('layoutSelect').addEventListener('change', e => { const k = S.view === 'linked' ? 'linkedLayout' : 'layout'; prefs[k] = e.target.value; C.storeSet('rdv.' + k, prefs[k]); updateGrid(); });
  $('syncMode').addEventListener('change', e => { const tm = curTime(); prefs.sync = e.target.value; C.storeSet('rdv.sync', prefs.sync); updateDuration(); seek(tm); if (S.view === 'analysis') renderAnalysis(); });
  $('seek').addEventListener('input', e => seek(e.target.valueAsNumber));
  $('speed').addEventListener('change', () => { const tm = curTime(); S.rate = +$('speed').value || 1; clockAt(tm); activeMedia().forEach(m => { m.video.playbackRate = S.rate; }); });
  $('inspectRawDetails').addEventListener('toggle', () => updateInspector({ ...clock.current, exact: true }));
  $('qaThresholdForm').addEventListener('submit', async e => {
    e.preventDefault(); const v = Object.fromEntries([...new FormData(e.currentTarget)].map(([k, x]) => [k, +x]));
    if (v.warnMs > v.failMs) return toast(t('qaThresholdInvalid'), true);
    $('qaThresholdDialog').close(); S.thresholds = v; C.storeSaveJson('rdv.qa.thresholds', v);
    S.rescanTask?.abort(); const ac = new AbortController(); S.rescanTask = ac;
    if (S.session?.manifest) activateManifest(S.session);
    for (const ep of S.sessions) { if (ep === S.session || !ep.manifest) continue; try { await scanEpisode(ep, ac.signal); } catch { if (ac.signal.aborted) return; } if (ac.signal.aborted) return; renderSidebar(); emit('summary', ep); }
    if (S.rescanTask === ac) S.rescanTask = null;
  });

  const tlCv = $('qaTimeline'), tlTip = $('qaTimelineTip');
  const getTlRect = () => S.tlRect || (S.tlRect = tlCv.getBoundingClientRect());
  const tlIdx = e => {
    if (!S.dataset || !S.tlW) return -1;
    const rc = getTlRect();
    return rc.width > 0 ? M.nearest(S.dataset, clamp((e.clientX - rc.left) / rc.width, 0, 1) * S.tlDur + S.dataset.timeSec[0]) : -1;
  };
  let tlTipW = 180;
  const hoverTl = (e, i) => {
    if (i < 0 || !S.dataset) return;
    if (i !== S.tlHover || tlTip.hidden) {
      S.tlHover = i;
      const sp = S.dataset.rawSpanMs[i], r = diagnoseTyped(S.dataset, i).join(' · ');
      tlTip.textContent = '#' + S.dataset.frameIndex[i] + ' · ' + timeText(M.mediaTime(S.dataset, i), 3) + (Number.isFinite(sp) ? ' · ' + sp.toFixed(2) + ' ms' : '') + (r ? ' · ' + r : '');
      tlTip.hidden = false;
      requestAnimationFrame(() => { if (!tlTip.hidden) tlTipW = tlTip.offsetWidth || tlTipW; });
    }
    const rc = getTlRect();
    tlTip.style.left = clamp(e.clientX - rc.left, 8, Math.max(8, S.tlW - tlTipW)) + 'px';
  };
  tlCv.addEventListener('pointerenter', () => { S.tlRect = tlCv.getBoundingClientRect(); });
  tlCv.addEventListener('pointerdown', e => { if (e.button === 0 && S.dataset) { S.tlRect = tlCv.getBoundingClientRect(); S.tlScrub = e.pointerId; tlCv.setPointerCapture(e.pointerId); const i = tlIdx(e); seekFrame(i); hoverTl(e, i); } });
  tlCv.addEventListener('pointermove', e => { const i = tlIdx(e); if (S.tlScrub === e.pointerId && i !== clock.current.index) seekFrame(i, { pause: false, coalesced: true, noBgSync: true }); hoverTl(e, i); });
  tlCv.addEventListener('lostpointercapture', () => { S.tlScrub = null; tlTip.hidden = true; if (S.session && !S.playing && clock.current.index >= 0) scheduleBgVideoSync(clock.current.index); });
  tlCv.addEventListener('pointerleave', () => { if (S.tlScrub === null) tlTip.hidden = true; });

  $('focusDialog').addEventListener('cancel', e => { e.preventDefault(); closeFocus(); });
  $('focusDialog').addEventListener('click', e => { if (e.target === $('focusDialog')) closeFocus(); });
  $$('#focusZoom button').forEach(b => b.addEventListener('click', () => { if (!S.focus) return; S.focus.zoom = b.dataset.zoom; S.focus.tx = S.focus.ty = 0; $$('#focusZoom button').forEach(x => setPressed(x, x === b)); updateFocusSize(); }));
  const stage = $('focusStage');
  stage.addEventListener('pointerdown', e => { if (S.focus && S.focus.zoom !== 'fit' && e.button === 0) { S.focus.pan = { x: e.clientX - S.focus.tx, y: e.clientY - S.focus.ty, id: e.pointerId }; stage.setPointerCapture(e.pointerId); stage.classList.add('dragging'); } });
  stage.addEventListener('pointermove', e => { if (S.focus?.pan?.id === e.pointerId) { S.focus.tx = e.clientX - S.focus.pan.x; S.focus.ty = e.clientY - S.focus.pan.y; updateFocusSize(); } });
  stage.addEventListener('lostpointercapture', () => { if (S.focus) S.focus.pan = null; stage.classList.remove('dragging'); });
  stage.addEventListener('dblclick', closeFocus);

  addEventListener('keydown', e => {
    const tg = e.target; if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || tg?.matches?.('input,select,textarea') || tg?.isContentEditable || S.busy) return;
    if (e.key === '?' && !$('helpDialog').open && !$('focusDialog').open) { $('helpDialog').showModal(); return; }
    if (!S.session || $('helpDialog').open || document.querySelector('dialog[open]:not(#focusDialog)')) return;
    const k = e.key.toLowerCase();
    if (!$('focusDialog').open) {
      if (k === '[' || k === ']') { e.preventDefault(); jumpAnomaly(k === '[' ? -1 : 1); return; }
      if (k === 'i' || k === 'o') { e.preventDefault(); markLoop(k === 'i' ? 'a' : 'b'); return; }
      if (k === 'l') { e.preventDefault(); toggleLoop(); return; }
      if (k === 'd') { e.preventDefault(); toggleInspector(); return; }
      if (k === 'g') { e.preventDefault(); promptJump(); return; }
      if (/^[1-3]$/.test(k) && S.session.qa) { e.preventDefault(); const m = MARKS[+k]; setMark(S.session, S.session.annotation?.mark === m ? '' : m); return; }
    }
    if (e.key === ' ' && !tg?.closest?.('button,a,summary')) { e.preventDefault(); if (!e.repeat) (S.playing ? pause() : play()); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); handleStepKey(e, e.key === 'ArrowLeft' ? -1 : 1, e.shiftKey ? 10 : 1); }
    else if (e.key === ',' || e.key === '.') { e.preventDefault(); handleStepKey(e, e.key === ',' ? -1 : 1, 1); }
    else if (k === 'f') clicks.fullscreenBtn();
    else if (/^[1-7]$/.test(k)) openFocus(S.session.channels[+k - 1]);
  });
  addEventListener('keyup', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === ',' || e.key === '.') {
      if (S.hold.active || S.scrubPlay) stopHold(true);
    }
  });
  addEventListener('blur', () => { if (S.hold.active || S.scrubPlay) stopHold(true); });
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', e => { if (hasFiles(e)) { e.preventDefault(); if (!S.busy) { S.dragDepth++; $('dropOverlay').hidden = false; } } });
  addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('dragleave', e => { if (hasFiles(e)) { S.dragDepth = Math.max(0, S.dragDepth - 1); if (!S.dragDepth) $('dropOverlay').hidden = true; } });
  addEventListener('drop', async e => {
    if (!hasFiles(e)) return;
    e.preventDefault(); S.dragDepth = 0; $('dropOverlay').hidden = true;
    if (S.busy) return;
    const droppedFiles = [...(e.dataTransfer.files || [])];
    const rawItems = [...(e.dataTransfer.items || [])];
    if (rawItems.length && typeof rawItems[0].getAsFileSystemHandle === 'function' && sessionStoreReady === true) {
      const handlePromises = rawItems.map(it => { try { return it.getAsFileSystemHandle().catch(() => null); } catch { return Promise.resolve(null); } });
      try {
        const handles = (await Promise.all(handlePromises)).filter(Boolean);
        const recItems = [];
        for (const h of handles) {
          if (h.kind === 'directory') {
            const es = await P.walkDirHandle(h, h.name);
            if (es.length && !batch.scanFolder(es, h.name, false)) recItems.push({ name: h.name, entries: es, handle: h, persistKind: 'dir-handle' });
          } else if (h.kind === 'file') {
            const f = await h.getFile();
            if (/\.tar$/i.test(f.name) || f.type === 'application/x-tar') recItems.push({ name: f.name, file: f, handle: h, persistKind: 'file-handle' });
          }
        }
        if (recItems.length) { importRecordings(recItems); return; }
      } catch {}
    }
    importTar(droppedFiles);
  });

  const narrow = matchMedia('(max-width:760px)'); narrow.addEventListener('change', e => setSidebar(!e.matches));
  const ro = new ResizeObserver(() => {
    if (S.roRaf) return;
    S.roRaf = requestAnimationFrame(() => { S.roRaf = 0; S.tlRect = null; updateGrid(); updateFocusSize(); drawTimeline(); });
  });
  ro.observe($('mainScroll')); ro.observe(stage); ro.observe(tlCv);
  addEventListener('pagehide', e => {
    if (S.session?.persistId) sessionStore.patch(S.session.persistId, { time: S.time, view: S.view, active: true, qa: slimQa(S.session.qa), title: S.session.title });
    if (!e.persisted) { S.rescanTask?.abort(); if (S.session) { closeFocus(); releaseSession(S.session); } }
  });

  setSidebar(!narrow.matches); $('layoutSelect').value = prefs.layout; $('syncMode').value = prefs.sync;
  setPressed($('qaOsdBtn'), prefs.osd); applyBoost(); updateTheme(); localize();
  const restorePromise = restoreSessions().catch(() => {});
  initBoards(restorePromise);
})();
