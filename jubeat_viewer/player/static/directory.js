/* 开放目录曲库：按安装版本加载，原试听独立播放，缺失数据如实标注。 */
((root, factory) => {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.JubeatDirectory = api;
    const app = root.JubeatApp;
    app.catalog = app.services.register('catalog', new root.JubeatServices.CatalogStore(app.state.chartCache));
    app.readLibrary = api.catalogReader(app, root.JubeatRuntime, app.catalog.libraryRequests, {
      early: !root.__recVideo,
    });
  }
})(typeof window !== 'undefined' ? window : globalThis, () => {
  'use strict';
  const MAX_INDEX_REQUESTS = 8;

  async function loadCatalog(manifest, fetchIndex, validPath, {signal, validate, concurrency = MAX_INDEX_REQUESTS, maxSongs = 50000} = {}) {
    if (!manifest.versionIndexes) {
      validate?.(manifest);
      return manifest;
    }
    const paths = manifest.versionIndexes;
    if (manifest.format !== 'jubeat-directory-v1' || !Array.isArray(paths)
        || paths.length > 256 || new Set(paths).size !== paths.length
        || !Array.isArray(manifest.songs) || manifest.songs.length > maxSongs)
      throw Error('版本索引清单无效');
    for (const path of paths) {
      // Index paths go directly to fetch. Reject URL escapes, queries and fragments.
      if (!validPath(path) || /[%?#]/.test(path) || !path.startsWith('data/versions/') || !path.endsWith('.json')) throw Error('版本索引路径无效');
    }
    // Keep each row's validation in its own worker. Validate root and cross-index IDs once.
    const seen = new Set();
    validate?.({...manifest, versions: []}, {seen});
    const parts = new Array(paths.length); let next = 0, total = manifest.songs.length, failure = null;
    const workers = Array.from({length: Math.min(MAX_INDEX_REQUESTS, Math.max(1, concurrency), paths.length)}, async () => {
      while (!failure) {
        if (signal?.aborted) { failure = signal.reason || Error('曲库加载已取消'); break; }
        const i = next++;
        if (i >= paths.length) break;
        try {
          const part = await fetchIndex(paths[i]);
          if (part !== null) {
            if (part?.format !== 'jubeat-directory-v1' || !Array.isArray(part.songs)) throw Error('版本曲库格式无效');
            total += part.songs.length;
            if (total > maxSongs) throw Error('曲库曲目数超过允许上限');
            validate?.({...part, versions: part.versions || []}, {seen});
          }
          parts[i] = part;
        } catch (error) { failure ||= error; }
      }
    });
    await Promise.all(workers);
    if (failure) throw failure;
    if (signal?.aborted) throw signal.reason || Error('曲库加载已取消');
    const songs = [...manifest.songs], installed = [], absent = [], versions = new Set(manifest.versions || []);
    for (let i = 0; i < parts.length; i++) {
      const data = parts[i];
      if (data === null) { absent.push(paths[i]); continue; }
      for (const song of data.songs) songs.push(song);
      installed.push(paths[i]);
      if (Array.isArray(data.versions)) for (const version of data.versions) versions.add(version);
    }
    for (const song of songs) versions.add(song.version);
    const merged = {...manifest, songs, versions: [...versions].sort(),
      installedVersions: installed, absentVersionIndexes: absent};
    validate?.(merged, {rowsChecked: true});
    return merged;
  }
  function catalogReader(A, Runtime, requests, {early = true} = {}) {
    async function read(force, signal) {
      const res = await fetch(A.PATHS.library, {cache: force ? "reload" : "default", signal});
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const budget = new Runtime.ByteBudget(32 * 1024 * 1024);
      const manifest = await Runtime.readJSON(res, {budget});
      return loadCatalog(manifest, async (path) => {
        const url = A.resourcePath(path);
        const cache = force ? 'reload' : /\.[a-f0-9]{20}\.json$/.test(path) ? 'force-cache' : 'default';
        let part = await fetch(url, {signal, cache});
        // A previously missing version can be installed since the last visit.
        if (cache === 'force-cache' && part.status === 404) part = await fetch(url, {signal, cache: 'reload'});
        if (part.status === 404) return null;
        if (!part.ok) throw new Error(`版本索引读取失败（${part.status}）`);
        return Runtime.readJSON(part, {budget});
      }, Runtime.safePath, {signal, validate: Runtime.validateLibrary});
    }
    function start(force) {
      const started = performance.now(), request = requests.start();
      const result = read(force, request.signal).finally(() => requests.finish(request));
      return {request, started, result};
    }
    let first = early ? start(false) : null;
    // Boot attaches its error UI after the remaining player scripts execute.
    first?.result.catch(() => {});
    return force => {
      const job = first && !force ? first : start(force);
      first = null;
      return job;
    };
  }
  function missingLabels(song) {
    const labels = {bgm:'完整音频', preview:'原试听', cover:'封面'};
    return [...new Set(song.missing || [])].map(key => labels[key] || key.replace(/^(?:charts\/|chart:)/, '') + '谱面');
  }
  function install(A) {
    const button = document.createElement('button');
    button.id = 'btnPreview'; button.type = 'button'; button.className = 'icon-btn';
    button.textContent = '试听'; button.setAttribute('aria-label', '试听'); button.hidden = true;
    button.title = '循环播放原试听，再点停止'; button.setAttribute('aria-pressed', 'false');
    const audio = document.createElement('audio');
    audio.id = 'previewAudio'; audio.preload = 'none'; audio.loop = true;
    document.querySelector('.transport-top').append(button, audio);
    const nav = window.navigator;
    const canWaitForMarker = window.location?.protocol === 'https:' && !window.JubeatPreferences
      && nav?.userAgentData?.brands?.some(({brand}) => brand === 'Chromium');
    let previewGeneration = 0, loading = false, automatic = false, currentSong = null, previewTimer = null;

    function previewStatus(label, busy = false, pressed = false) {
      button.textContent = busy ? label + '…' : label;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-busy', String(busy));
      button.setAttribute('aria-pressed', String(pressed));
    }
    function stopPreview() {
      clearTimeout(previewTimer);
      previewTimer = null;
      previewGeneration++; loading = false; automatic = false; audio.pause();
      try { audio.currentTime = 0; } catch (_) { /* no source yet */ }
      previewStatus('试听');
    }
    async function playPreview(asAutomatic = false, pauseMain = true) {
      if (!audio.getAttribute('src')) return false;
      if (pauseMain) A.pause();
      const generation = ++previewGeneration;
      loading = true; automatic = asAutomatic; audio.preload = 'auto';
      previewStatus('试听加载中', true);
      try {
        await audio.play();
        if (generation === previewGeneration) {
          loading = false;
          previewStatus('停止试听', false, true);
          return true;
        }
      } catch (error) {
        if (generation === previewGeneration) {
          stopPreview();
          if (error.name !== 'AbortError') A.toast('原试听无法播放：' + error.message, true);
        }
      }
      return false;
    }
    button.addEventListener('click', () => {
      if (loading || !audio.paused) { stopPreview(); return; }
      return playPreview();
    });
    function shouldAutoPreview(song) {
      return song?.assets?.preview && song === currentSong && A.els?.autoPreview?.checked
        && !window.__recActive && !A.mode?.ownsFrame;
    }
    function playAutoPreview(song, afterSelection = false) {
      if (!shouldAutoPreview(song)) return false;
      if (afterSelection && canWaitForMarker && nav.userActivation?.isActive
          && !song.resourceOnly && song.charts?.length && song.assets.audio
          && A.firstMarkerPending?.() && A.firstMarkerReady) {
        // Let the cold Marker load before starting the extra audio request.
        // Bound the wait in case the Marker is slow or fails.
        A.pause();
        const start = () => {
          if (previewTimer !== timer) return;
          clearTimeout(timer);
          previewTimer = null;
          if (shouldAutoPreview(song)) void playPreview(true, false);
        };
        const timer = setTimeout(start, 4800);
        previewTimer = timer;
        A.firstMarkerReady.then(start, start);
      } else {
        void playPreview(true);
      }
      return true;
    }
    function cancelAutoPreview() { if (automatic || previewTimer !== null) stopPreview(); }
    function show(song, autoPreview = true) {
      stopPreview();
      currentSong = song; audio.preload = 'none';
      const preview = song.assets?.preview;
      button.hidden = !preview;
      if (preview) audio.src = A.mediaUrl(preview);
      else { audio.removeAttribute('src'); audio.load(); }
      if (autoPreview) playAutoPreview(song, true);
    }
    audio.addEventListener('error', () => {
      const active = loading || button.getAttribute('aria-pressed') === 'true';
      stopPreview();
      if (active) A.toast('试听片段加载失败，请重试', true);
    });
    window.addEventListener('pagehide', stopPreview);
    return { show, stopPreview, playAutoPreview, cancelAutoPreview, audio };
  }
  return { loadCatalog, catalogReader, missingLabels, install };
});
