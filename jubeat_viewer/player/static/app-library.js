/* jubeat 谱面确认 — 第 5 层 · 曲库：侧栏折叠 / 锁缩放、列表渲染、选曲与加载谱面 */
//
// 拆层顺序（见 index.html 末尾的 <script>）：app-base → app-audio → app-marker →
// app-density → app-library → app-player → app-render → app-wiring → app.js。
// 每层一个 IIFE，共用 window.JubeatApp：顶部解构更早那层的接口；反向引用（更晚的
// 层）写 A.xxx；跨层可变状态用文件末尾的 defineProperty 做活绑定。
(() => {
  "use strict";

  const A = (window.JubeatApp = window.JubeatApp || {});

  // —— 更早那层提供的接口 ——
  const { Core, el, els, state, STORAGE, versionRank, versionLabel, diffClass, songMeta, chartOf,
     PATHS, chartPath, audioUrl, coverUrl, thumbUrl, store, parseNotes, fmtTime, computeDuration,
     toast, setPlaying, ctx, layoutCanvas, buildDensity, layoutDensity, resetCombo, clearAB,
     normalizeSearch } = A;

  /** Decorative artwork is CSS-only; each marker also has a concise accessible label. */
  function createHoldMarker(label) {
    const marker = el("span", "hold-marker");
    marker.setAttribute("role", "img");
    marker.setAttribute("aria-label", label);
    marker.title = label;
    const cells = el("span", "hold-cells");
    for (let i = 0; i < 16; i++) cells.appendChild(el("i"));
    const grid = el("span", "hold-grid");
    for (const axis of ["vx", "hy"]) for (let n = 1; n < 4; n++) {
      const line = el("b", "hold-" + axis);
      line.style.setProperty("--n", n);
      grid.appendChild(line);
    }
    marker.append(cells, grid);
    for (const direction of ["horizontal", "vertical"]) {
      const lane = el("span", "hold-lane hold-" + direction);
      for (const part of ["tail", "beam", "head"]) lane.appendChild(el("b", "hold-" + part));
      marker.appendChild(lane);
    }
    marker.appendChild(el("span", "hold-frame"));
    return marker;
  }

  let viewerHoldMarker;
  let coverHoldObserver;
  function setCoverHold(on) {
    if (!viewerHoldMarker && on) {
      viewerHoldMarker = createHoldMarker("当前谱面含长押");
      const wrap = els.cover.parentElement;
      wrap.appendChild(viewerHoldMarker);
      // The mobile cover is centered within a rectangular grid cell. Anchor the
      // badge to the square artwork rather than to the outside of that cell.
      const place = () => {
        const w = wrap.clientWidth, h = wrap.clientHeight;
        const side = Math.min(w, h);
        viewerHoldMarker.style.fontSize = Math.max(18, Math.min(38, side * .24)) + "px";
        viewerHoldMarker.style.right = ((w - side) / 2 + 3) + "px";
        viewerHoldMarker.style.top = ((h - side) / 2 + 3) + "px";
      };
      if (typeof ResizeObserver !== "undefined") {
        coverHoldObserver = new ResizeObserver(place);
        coverHoldObserver.observe(wrap);
      }
      place();
    }
    if (viewerHoldMarker) viewerHoldMarker.hidden = !on;
  }

  function lockZoom() {
    const stop = (e) => e.preventDefault();
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      document.addEventListener(type, stop, { passive: false });
    }
    document.addEventListener("dblclick", stop, { passive: false });
    document.addEventListener("touchmove", (e) => {
      if (e.touches && e.touches.length > 1) e.preventDefault();
    }, { passive: false });
    document.addEventListener("wheel", (e) => {
      if (e.ctrlKey) e.preventDefault();
    }, { passive: false });
  }

  /** 收起 / 展开选项区（播放控制永远保留） */
  function setCollapsed(on) {
    els.transport.classList.toggle("collapsed", on);
    els.btnCollapse.textContent = on ? "⌄" : "⌃";
    els.btnCollapse.setAttribute("aria-expanded", on ? "false" : "true");
    store(STORAGE.collapsed, on ? "1" : "0");
    layoutCanvas();
    layoutDensity();
  }

  /** 窄屏曲库抽屉 */
  function isNarrow() {
    return window.matchMedia("(max-width: 900px)").matches;
  }

  /**
   * 抽屉「刚打开」的保护窗口。
   *
   * 手机浏览器点一下是「pointerdown → pointerup → 补发的 mousedown/mouseup/click」。
   * 我们在 pointerup 里就把抽屉展开、遮罩显示出来，于是补发的那一串兼容鼠标事件
   * 命中测试打在**刚出现的遮罩**上：遮罩的 click = 收起抽屉，刚打开就被关掉了。
   * 用户看到的现象是「轻点打不开曲库，稍微长按一下才行」——长按时系统不补这个 click。
   * （app-wiring.js 里遮罩的 click 会先问 sidebarJustOpened()，命中就吞掉。）
   */
  const GHOST_CLICK_MS = 600;
  let sidebarOpenedAt = -Infinity;

  function sidebarJustOpened() {
    return performance.now() - sidebarOpenedAt < GHOST_CLICK_MS;
  }

  function setSidebarOpen(open) {
    const narrow = isNarrow();
    if (open) sidebarOpenedAt = performance.now();
    if (narrow && !open) {
      const about = els.sidebar.querySelector('.brand-about');
      if (about) about.open = false;
    }
    els.sidebar.classList.toggle("hidden", !open);
    document.getElementById("app").classList.toggle("sidebar-closed", !open);
    if (!open && els.sidebar.contains(document.activeElement)) els.btnSidebarOpen.focus();
    els.sidebar.inert = !open;
    els.btnSidebar.setAttribute("aria-expanded", String(open));
    els.btnSidebarOpen.setAttribute("aria-expanded", String(open));
    const scrim = document.querySelector(".scrim");
    if (scrim) scrim.hidden = !(narrow && open);
    layoutCanvas();
  }

  // —— library ——
  /**
   * 曲库索引只拉一次（gzip 后约 100 KB），搜索/筛选在本地做：
   * 静态站点和开发服务器行为一致，也省掉了每次输入都发请求。
   */
  const Runtime = window.JubeatRuntime;
  A.directory = window.JubeatDirectory.install(A);
  const catalog = A.services.register('catalog', new window.JubeatServices.CatalogStore(state.chartCache));
  const {libraryRequests, chartRequests} = catalog;
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) { libraryRequests.cancel(); chartRequests.cancel(); }
  });

  function loadLibrary(force = false) {
    catalog.ready = readLibrary(force);
    return catalog.ready;
  }
  async function readLibrary(force = false) {
    const request = libraryRequests.start();
    const started = performance.now();
    els.listCount.textContent = "加载中…";
    try {
      const res = await fetch(PATHS.library,
                              { cache: force ? "reload" : "default", signal: request.signal });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const budget = new Runtime.ByteBudget(32 * 1024 * 1024);
      const manifest = await Runtime.readJSON(res, {budget});
      const assembled = await window.JubeatDirectory.loadCatalog(manifest, async (path) => {
        const part = await fetch(A.resourcePath(path),
          { signal: request.signal, cache: force ? 'reload' : 'default' });
        if (part.status === 404) return null;
        if (!part.ok) throw new Error(`版本索引读取失败（${part.status}）`);
        return Runtime.readJSON(part, {budget});
      }, Runtime.safePath, {signal: request.signal, validate: Runtime.validateLibrary});
      const data = Runtime.validateLibrary(assembled);
      if (!libraryRequests.current(request)) return;
      state.songs = data.songs;
      catalog.clear();
      A.metrics = A.metrics || {}; A.metrics.libraryMs = performance.now() - started;
      invalidateSongCaches();
      rebuildPopularSongs();
      {
        const selectedVersion = els.versionFilter.value;
        els.versionFilter.replaceChildren(new Option("全部版本", ""));
        const versions = (data.versions || []).slice().sort((a, b) => versionRank(a) - versionRank(b));
        for (const v of versions) {
          const opt = document.createElement("option");
          opt.value = v;
          opt.textContent = versionLabel(v);
          els.versionFilter.appendChild(opt);
        }
        els.versionFilter.value = data.versions.includes(selectedVersion) ? selectedVersion : "";
        A.libraryFilters?.sync();
      }
      renderList();
      A.visitors?.event('library_ready',{bucketMs:A.metrics.libraryMs});
      return data;
    } catch (err) {
      if (libraryRequests.active !== request || request.signal.reason?.name === "AbortError") return;
      els.listCount.textContent = "加载失败";
      const code = err?.name === "TypeError" ? "network" : /^(\d{3})\b/.test(err?.message || "") ? "http" : "invalid_data";
      A.visitors?.event('library_error',{code});
      toast(`曲库加载失败：${err.message}，请检查网络后刷新页面`, true);
      return null;
    } finally { libraryRequests.finish(request); }
  }

  // 保留最近一组筛选结果和排序结果，切换排序时复用筛选结果。调用方只读。
  function hasHold(song) { return songMeta(song).hasHold; }

  let filterCache = { key: null, list: [] };
  let sortCache = { key: null, list: [] };
  let popularRaw = [];
  let popularSongs = [];
  let popularMode = false;
  /** 曲库变了（重新读取 / 换库）就得把这两级缓存作废 */
  function invalidateSongCaches() {
    filterCache = { key: null, list: [] };
    sortCache = { key: null, list: [] };
  }

  function matchesChart(c) {
    const difficulty = els.difficultyFilter.value;
    if (difficulty && (c.code === "BAS" ? "BSC" : c.code) !== difficulty) return false;
    if (els.levelFilter.value) {
      const selected = Number(els.levelFilter.value), level = Number(c.level);
      if (Number.isInteger(selected) ? Math.floor(level) !== selected : level !== selected) return false;
    }
    const hold = Number(c.holds) > 0;
    return !els.holdFilter.value || (els.holdFilter.value === "hold" ? hold : !hold);
  }

  function visibleSongs() {
    if (popularMode) return popularSongs;
    const q = els.search.value.trim().toLowerCase();
    // 归一化后的关键词：`SCU` 也能命中 `S-C-U`（见 app-base 的 normalizeSearch）。
    // 归一化后为空（关键词全是符号）就退回原来的字面匹配。
    const nq = normalizeSearch(q);
    const ver = els.versionFilter.value;
    const holdMode = els.holdFilter.value;
    const level = els.levelFilter.value;
    const difficulty = els.difficultyFilter.value;
    const fkey = `${q}\u0000${ver}\u0000${holdMode}\u0000${level}\u0000${difficulty}`;
    if (filterCache.key !== fkey) {
      filterCache = {
        key: fkey,
        list: state.songs.filter((s) => {
          if (ver && s.version !== ver) return false;
          if ((holdMode || level || difficulty) && !s.charts.some(matchesChart)) return false;
          if (!q) return true;
          const meta = songMeta(s);
          if (meta.searchFields.some((field) => field.includes(q))) return true;
          return nq.length > 0 && meta.searchNorm.some((field) => field.includes(nq));
        }),
      };
      sortCache = { key: null, list: [] };
    }
    const mode = els.sortSelect.value;
    const skey = `${fkey}\u0000${mode}\u0000${els.sortDirection.value}`;
    if (sortCache.key !== skey) {
      // slice() 出一份副本再排：sortSongs 是就地排序，直接排缓存数组会污染 filterCache
      sortCache = { key: skey, list: sortSongs(filterCache.list.slice(), mode) };
    }
    return sortCache.list;
  }

  function syncPopularButton() {
    if (!els.btnPopular) return;
    els.btnPopular.hidden = !popularRaw.length;
    els.btnPopular.disabled = !popularSongs.length;
    els.btnPopular.setAttribute('aria-pressed', popularMode ? 'true' : 'false');
    els.btnPopular.textContent = popularMode ? '返回全部' : '7日热门';
    A.libraryFilters?.sync();
  }

  function rebuildPopularSongs() {
    const ids = new Set(popularRaw.map(row => row?.song));
    const byId = new Map();
    if (ids.size) {
      for (const song of state.songs) {
        if (ids.has(song.id)) byId.set(song.id, song);
      }
    }
    popularSongs = popularRaw.map(row => byId.get(row?.song)).filter(Boolean);
    if (!popularSongs.length) popularMode = false;
    syncPopularButton();
  }

  function setPopularSongs(rows) {
    // app-visitors.js 已按 song 去重并截到 30 条，这里不再重复过滤。
    popularRaw = Array.isArray(rows) ? rows : [];
    rebuildPopularSongs();
    if (popularMode) renderList();
  }

  function leavePopularMode() {
    if (!popularMode) return;
    popularMode = false;
    syncPopularButton();
  }

  function togglePopularMode() {
    if (!popularSongs.length) return;
    if (A.versionLibrary?.active) A.versionLibrary.setActive(false);
    if (!popularMode && A.markerLibrary?.active) A.markerLibrary.setActive(false);
    popularMode = !popularMode;
    syncPopularButton();
    renderList();
  }

  const titleCollator = new Intl.Collator("ja", { sensitivity: "base" });
  function sortSongs(list, mode) {
    const direction = els.sortDirection.value === "desc" ? -1 : 1;
    const byTitle = (a, b) => titleCollator.compare(a.title, b.title) || titleCollator.compare(a.id, b.id);
    // Compute chart values once per song, rather than once per comparison.
    const values = new Map();
    if (mode === "level" || mode === "notes") for (const song of list) {
      let best = null;
      for (const c of song.charts) {
        if (!matchesChart(c)) continue;
        const raw = mode === "level" ? c.level : c.notes;
        if (raw == null || raw === "" || (mode === "notes" && c.notesKnown === false)) continue;
        const value = Number(raw);
        if (Number.isFinite(value) && value >= 0) best = best == null ? value : Math.max(best, value);
      }
      values.set(song, best);
    }
    return list.sort((a, b) => {
      if (mode === "title") return direction * byTitle(a, b);
      if (mode === "version") return direction * (versionRank(a.version) - versionRank(b.version)) || byTitle(a, b);
      const x = values.get(a), y = values.get(b);
      if (x == null || y == null) return x == null && y == null ? byTitle(a, b) : x == null ? 1 : -1;
      return direction * (x - y) || byTitle(a, b);
    });
  }

  // Only the bounded virtual window creates cover requests; do not layer browser
  // lazy loading and IntersectionObserver over rows that are repeatedly recycled.
  const songRows = new Map();

  function updateActiveSongRow() {
    const activeId = state.song ? state.song.id : "";
    if (activeSongRowId === activeId) return;
    // 只动「上一次高亮的那一行」和「这一次要高亮的那一行」。
    const prev = songRows.get(activeSongRowId)?.button;
    if (prev) prev.classList.remove("active");
    const next = songRows.get(activeId)?.button;
    if (next) next.classList.add("active");
    activeSongRowId = activeId;
  }

  let activeSongRowId = '';
  const ROW_HEIGHT = 72, OVERSCAN = 8;
  let virtualSongs = [], paintedWindow = null, listRaf = 0, focusIndex = 0;

  function scheduleList() {
    if (!listRaf) listRaf = requestAnimationFrame(() => {
      listRaf = 0;
      paintListWindow();
    });
  }

  function spacer(rows) {
    const li = el('li', 'song-spacer');
    li.setAttribute('aria-hidden', 'true');
    li.style.height = rows * ROW_HEIGHT + 'px';
    return li;
  }

  function focusedSongButton() {
    const button = document.activeElement?.closest?.('.song-item');
    return button && els.songList.contains(button) ? button : null;
  }

  function songIndex(button) {
    if (!button) return -1;
    const index = Number(button.dataset.listIndex);
    return Number.isInteger(index) && virtualSongs[index]?.id === button.dataset.songId ? index : -1;
  }

  function paintListWindow(scrollTop = els.songList.scrollTop, focusedIndex = songIndex(focusedSongButton())) {
    const ul = els.songList, count = virtualSongs.length;
    if (ul.hidden || !count) return;
    const top = Math.max(0, scrollTop);
    const topIndex = Math.min(count - 1, Math.floor(top / ROW_HEIGHT));
    const first = Math.max(0, topIndex - OVERSCAN);
    const last = Math.min(count, Math.ceil((top + (ul.clientHeight || 640)) / ROW_HEIGHT) + OVERSCAN);
    // Keep a Tab entry point inside the window even after scrolling without focus.
    const tabIndex = focusIndex >= first && focusIndex < last ? focusIndex
      : focusedIndex >= 0 ? focusedIndex : topIndex;
    if (paintedWindow?.songs === virtualSongs && paintedWindow.popular === popularMode
        && paintedWindow.first === first && paintedWindow.last === last
        && paintedWindow.focusedIndex === focusedIndex && paintedWindow.tabIndex === tabIndex) {
      // A previously failed image can become eligible for retry on a later scroll.
      for (const {cover} of songRows.values()) cover?.start();
      return;
    }

    const indexes = [];
    if (focusedIndex >= 0 && focusedIndex < first) indexes.push(focusedIndex);
    for (let index = first; index < last; index++) indexes.push(index);
    if (focusedIndex >= last) indexes.push(focusedIndex);
    const wanted = new Map(indexes.map(index => [virtualSongs[index].id, index]));
    for (const [id, row] of songRows) {
      const index = wanted.get(id);
      if (virtualSongs[index] === row.song && row.rank === (popularMode ? index + 1 : 0)) continue;
      row.cover?.dispose();
      row.node.remove();
      songRows.delete(id);
    }

    for (const old of ul.querySelectorAll('.song-spacer, .empty-list')) old.remove();
    let cursor = ul.firstChild, previous = 0;
    for (const index of indexes) {
      if (index > previous) ul.insertBefore(spacer(index - previous), cursor);
      const song = virtualSongs[index];
      let row = songRows.get(song.id);
      if (!row) {
        row = buildSongRow(song, popularMode ? index + 1 : 0);
        songRows.set(song.id, row);
      }
      const {node, button, img, cover} = row;
      button.querySelectorAll(".lv-chip").forEach(chip => chip.classList.toggle("filter-match",
        !!(els.levelFilter.value || els.difficultyFilter.value || els.holdFilter.value) && matchesChart(chartOf(song, chip.dataset.code) || {})));
      button.tabIndex = index === tabIndex ? 0 : -1;
      button.dataset.listIndex = String(index);
      node.setAttribute('aria-posinset', String(index + 1));
      node.setAttribute('aria-setsize', String(count));
      if (node !== cursor) ul.insertBefore(node, cursor);
      else cursor = cursor.nextSibling;
      if (img) {
        img.setAttribute('fetchpriority', index < first + OVERSCAN + 4 ? 'high' : 'low');
        cover.start();
      }
      previous = index + 1;
    }
    if (previous < count) ul.appendChild(spacer(count - previous));
    if (focusedIndex >= 0) {
      const button = songRows.get(virtualSongs[focusedIndex].id).button;
      if (document.activeElement !== button) button.focus({preventScroll: true});
    }
    paintedWindow = {songs: virtualSongs, popular: popularMode, first, last, focusedIndex, tabIndex};
    A.metrics ||= {};
    A.metrics.listRows = songRows.size;
  }

  function renderList(scrollTop = 0) {
    A.libraryFilters?.sync();
    if (A.versionLibrary?.active) { A.versionLibrary.refresh(); return; }
    if (A.markerLibrary?.active) { A.markerLibrary.refresh(); return; }
    const started = performance.now(), ul = els.songList;
    cancelAnimationFrame(listRaf);
    listRaf = 0;
    const focused = focusedSongButton();
    const songs = visibleSongs();
    const focusedIndex = !focused ? -1 : songs === virtualSongs ? songIndex(focused)
      : songs.findIndex(song => song.id === focused.dataset.songId);
    virtualSongs = songs;
    focusIndex = Math.max(0, focusedIndex);
    if (focused && focusedIndex < 0) els.search.focus({preventScroll: true});
    if (!ul.classList.contains('virtual')) ul.classList.add('virtual');
    els.listCount.textContent = `${popularMode ? "热门 · " : ""}${songs.length} 首`;
    updateActiveSongRow();
    A.metrics ||= {};
    if (!songs.length) {
      for (const {cover} of songRows.values()) cover?.dispose();
      songRows.clear();
      paintedWindow = null;
      const message = state.songs.length ? '没有匹配的曲目，换个关键词试试。'
        : '曲库里没有曲目：请将版本包解压到含 data/library.json 的目录。';
      const empty = ul.querySelector('.empty-list');
      if (!empty || empty.textContent !== message) ul.replaceChildren(el('li', 'empty-list', message));
      A.metrics.listRows = 0;
    } else {
      const target = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
      // Mount the requested window before scrolling, in case the new list is taller.
      const estimatedMax = Math.max(0, songs.length * ROW_HEIGHT - (ul.clientHeight || 640));
      paintListWindow(Math.min(target, estimatedMax), focusedIndex);
      ul.scrollTop = target;
    }
    A.metrics.listMs = performance.now() - started;
  }
  els.songList.addEventListener('scroll', scheduleList, {passive: true});
  els.songList.addEventListener('focusout', scheduleList);
  els.songList.addEventListener('click', event => {
    const index = songIndex(event.target.closest?.('.song-item'));
    if (index < 0) return;
    focusIndex = index;
    scheduleList();
    selectSong(virtualSongs[index]);
  });
  els.songList.addEventListener('keydown', event => {
    const index = songIndex(event.target.closest?.('.song-item'));
    if (index < 0) return;
    const ul = els.songList, page = Math.max(1, Math.floor(ul.clientHeight / ROW_HEIGHT));
    const targets = {ArrowDown: index + 1, ArrowUp: index - 1, PageDown: index + page,
      PageUp: index - page, Home: 0, End: virtualSongs.length - 1};
    if (!Object.prototype.hasOwnProperty.call(targets, event.key)) return;
    event.preventDefault();
    focusIndex = Math.max(0, Math.min(virtualSongs.length - 1, targets[event.key]));
    const top = focusIndex * ROW_HEIGHT, bottom = top + ROW_HEIGHT;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (bottom > ul.scrollTop + ul.clientHeight) ul.scrollTop = bottom - ul.clientHeight;
    paintListWindow();
    songRows.get(virtualSongs[focusIndex].id)?.button.focus({preventScroll: true});
  });
  if(window.ResizeObserver)new ResizeObserver(scheduleList).observe(els.songList);
  els.btnPopular?.addEventListener("click", togglePopularMode);
  els.btnMarkerLibrary?.addEventListener("click", leavePopularMode);
  els.search.addEventListener("input", leavePopularMode);
  for (const control of [els.versionFilter, els.holdFilter, els.sortSelect, els.levelFilter, els.difficultyFilter, els.sortDirection]) {
    control.addEventListener("change", leavePopularMode);
  }

  /** 把一首歌搭成一行（纯 DOM，不拼 HTML） */
  function buildSongRow(s, rank) {
    const li = el('li', 'song-row');
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "song-item" + (state.song && state.song.id === s.id ? " active" : "");
    const coverSrc = s.cover ? coverUrl(s) : "";
    const thumbSrc = s.cover ? thumbUrl(s) : "";
    // 骨架也用 DOM 搭：路径虽然已经过 encodeURIComponent，但统一不拼 HTML 更省心
    const cv = el("span", "cv" + (coverSrc ? "" : " ph"));
    if (coverSrc) {
      const im = el("img");
      im.alt = "";
      im.decoding = "async";
      im.width = 38;
      im.height = 38;
      im.setAttribute("fetchpriority", "low");
      cv.appendChild(im);
    }
    if (hasHold(s)) cv.appendChild(createHoldMarker("含长押谱面"));
    const sm = el("span", "sm");
    if (rank) sm.append(el("span", "hot-rank", `#${rank}`));
    sm.append(el("span", "ver"), el("span", "ar"));
    const tx = el("span", "tx");
    tx.append(el("span", "st"), sm, el("span", "lvset"));
    btn.append(cv, tx);
    const img = btn.querySelector(".cv img");
    const cover = img ? window.JubeatListImages.attach(img, {
      source: thumbSrc, fallback: coverSrc, active: () => img.isConnected && !els.songList.hidden,
    }) : null;
    btn.querySelector(".st").textContent = s.title;
    btn.querySelector(".ver").textContent = s.version;
    btn.querySelector(".ar").textContent = s.artist || "";
    const lvset = btn.querySelector(".lvset");
    for (const code of ["BSC", "ADV", "EXT"]) {
      const c = chartOf(s, code);
      if (!c) continue;
      const chip = document.createElement("span");
      chip.className = "lv-chip " + diffClass(code);
      chip.dataset.code = code;
      chip.textContent = c.level || "?";
      chip.classList.toggle("filter-match", !!(els.levelFilter.value || els.difficultyFilter.value || els.holdFilter.value) && matchesChart(c));
      lvset.appendChild(chip);
    }
    btn.title = [s.title, ...window.JubeatDirectory.missingLabels(s).map(x => "缺少" + x), s.resourceOnly ? "仅资源，无可玩谱面" : ""].filter(Boolean).join(" · ");
    btn.dataset.songId = s.id;

    li.appendChild(btn);
    return {song: s, rank, node: li, button: btn, img, cover};
  }

  async function selectSong(song, preferredCode = null, {preserveExcView = false, autoPreview = true} = {}) {
    A.mode?.chartChanging?.();
    if (!song || !Array.isArray(song.charts)) return;
    if (!preserveExcView) A.excView?.close(false);
    state.song = song;
    setCoverHold(false);
    // 首次有效选曲即进入播放器，资源缺失与加载错误仍交给原界面展示。
    document.querySelector('.stage')?.classList.remove('is-welcome');
    window.JubeatBackgroundStories?.select(song);
    els.btnShare.disabled = false;
    els.btnShare.dataset.chart = "";
    document.title = song.title + " · 谱面确认";
    A.directory.show(song, autoPreview);
    els.btnPlay.disabled = !!song.assets && (!song.assets.audio || song.resourceOnly);
    updateActiveSongRow();
    if (isNarrow()) setSidebarOpen(false);   // 手机上选完曲就把抽屉收起来
    els.npTitle.textContent = song.title;
    els.npArtist.textContent = song.artist || "—";
    els.npVersion.textContent = song.version.replace(/^jubeat/, "jubeat").toUpperCase();

    // cover
    els.cover.classList.remove("on");
    if (song.cover) {
      els.cover.src = coverUrl(song);
      els.cover.onload = () => els.cover.classList.add("on");
      els.cover.onerror = () => els.cover.classList.remove("on");
    } else { els.cover.removeAttribute("src"); }

    // pick difficulty（先算出要加载的难度，注入按钮时用它标 aria-selected）
    let pick = preferredCode ? pickChart(song.charts, preferredCode) : null;
    if (!pick) pick = song.charts.find((c) => c.code === "EXT") || song.charts[song.charts.length - 1];

    // difficulties
    els.diffRow.replaceChildren();
    const selectedCode = pick?.code || "";
    song.charts.forEach((c, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "diff-btn " + diffClass(c.code);
      b.dataset.code = c.code;
      // index.html 里 #diffRow 是 role="tablist"，子按钮补上 tab 语义与选中态。
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(c.code === selectedCode));
      // 用 DOM + textContent，不拼 innerHTML：code / level 来自 .mcz 文件名，
      // 万一哪天解析规则放宽、有脏数据溜进来，这里也不会变成注入点。
      b.append(document.createTextNode(c.code), el("span", "lv", c.level || "等级未知"));
      b.addEventListener("click", () => loadChart(c.code));
      els.diffRow.appendChild(b);
    });

    if (!pick) {
      chartRequests.cancel(); stopForLoad();
      state.chart = null; state.chartMeta = null; state.notes = []; state.bpmEvents = [];
      state.duration = 0; clearPads(); resetCombo();
      for (const item of [els.statBpm, els.statNotes, els.statHolds]) item.textContent = '—';
      els.statTime.textContent = els.timeTotal.textContent = els.timeNow.textContent = '00:00';
      els.btnPlay.disabled = true; buildDensity(); A.requestPaint(); return;
    }
    return loadChart(pick.code);
  }

  /** 按难度代号找谱面（BAS/ADV/EXT…）；兼容旧深链接里直接传 file 的写法 */
  function pickChart(charts, code) {
    return Core.pickChart(charts, code);
  }

  async function readChartPayload(song, chart, signal) {
    const res = await fetch(chartPath(song, chart), { signal });
    if (!res.ok) throw new Error(`谱面读取失败（${res.status}）`);
    const buf = await Runtime.readBytes(res, 8 * 1024 * 1024);
    const chartData = Runtime.validateChart(JSON.parse(new TextDecoder().decode(buf)));
    return { chart: chartData, chartMeta: chart, bytes: buf.byteLength };
  }

  function exactChartReader(path, densitySignal) {
    const url = A.resourcePath(A.encPath(path));
    const read = async signal => {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`精确谱面读取失败（${response.status}）`);
      return Runtime.readJSON(response);
    };
    // Keep the transfer alive for density even if the MEMO panel closes.
    let pending = densitySignal ? read(densitySignal).finally(() => { pending = null; }) : null;
    return signal => {
      if (!pending || signal === densitySignal) return pending || read(signal);
      return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
    };
  }

  async function loadChart(code) {
    A.mode?.chartChanging?.();
    if (!state.song) return;
    const song = state.song;
    A.clearRadar?.();
    setCoverHold(false);
    els.btnShare.disabled = true;
    const request = chartRequests.start();
    const started = performance.now();
    const chart = pickChart(song.charts, code) || { code: "EXT" };
    els.btnShare.dataset.chart = chart.code;
    const key = `${song.id}::${chart.code}`;
    const src = audioUrl(song);
    // 同首歌切难度时保留已经下载/解码好的音源；只有换歌才重置后端。
    const keepAudio = A.backend.url === src;
    stopForLoad(keepAudio);
    clearAB(null);   // 换歌 / 换难度：上一首的 A–B 打在旧谱面上，直接清掉
    // 换歌的第一段等待：谱面 json + 音源首包。这时候进度条先出来，别让界面看起来是死的。
    A.audioLoad.pending = true;
    A.audioLoad.pendingLabel = state.chartCache.has(key) ? "音频加载" : "谱面读取";
    A.updateLoadMeter();
    let chartReady = false;
    try {
      const cachedPayload = catalog.get(key);
      const payload = cachedPayload || await readChartPayload(song, chart, request.signal);
      // 加载期间可能已切歌 / 又发起了一次加载：请求不再是当前请求、或 state.song
      // 已变，就丢弃这次结果，避免旧谱面覆盖新选择。
      if (!chartRequests.current(request) || state.song !== song) return;
      A.metrics = A.metrics || {}; A.metrics.chartMs = performance.now() - started;
      const chartJson = payload.chart;
      const parsed = parseNotes(chartJson);
      if (!cachedPayload) catalog.put(key, payload);
      state.chartMeta = payload.chartMeta;
      state.chart = chartJson;
      state.notes = parsed.notes;
      state.activeNotes = [];
      state.noteCursor = 0;
      state.bpmEvents = parsed.timeEvents;
      state._parsed = parsed;
      if (payload.arcadeDensity === undefined && chart.arcadeDensity) {
        const density = A.catalogArcadeDensity(chart.arcadeDensity, parsed);
        if (density) payload.arcadeDensity = density;
      }
      state.arcadeDensity = payload.arcadeDensity || null;
      // .mc 里 type-1 note 的 offset（ms）= beat 0 相对音频起点的时间
      state.baseOffset = (parsed.type1 && Number(parsed.type1.offset)) / 1000 || 0;
      state.hitUntil.fill(-1);

      // highlight diff button
      // 注意：谱面 JSON 顶层只有 meta / time / note / extra，**没有 code**
      // （code 来自 .mcz 文件名，记在曲库条目的 charts[] 里）。
      // 之前拿 chartJson.code 去比，永远是 undefined，三个难度按钮哪个都不亮。
      const activeCode = (payload.chartMeta || chart || {}).code || "";
      A.visitors?.song(song.id, activeCode);
      for (const btn of els.diffRow.querySelectorAll(".diff-btn")) {
        const selected = !!activeCode && btn.dataset.code === activeCode;
        btn.classList.toggle("active", selected);
        btn.setAttribute("aria-selected", String(selected));
      }

      state.duration = computeDuration(parsed);

      // audio：WebAudio 路径只需要 fetch 一次；只有它失败时才回落 <audio>。
      // 录制模式下不加载音源：画面时间由 setFrameTime() 给定，音源只在最后合流时
      // 由录制脚本从本地 .mcz 里解出来，页面完全不必碰它（也就不存在并发取音源的冲突）。
      if (window.__recActive || !src) {
        A.audioLoad.pending = false;
        A.updateLoadMeter();
      } else if (A.backend.url !== src) {
        A.prepareBuffer(src);        // 整首下来解码成 AudioBuffer（失败就自动用 <audio> 直出）
      } else {
        // 同一首歌换难度：音源没变，不用重下，进度条按现有的来
        A.audioLoad.pending = false;
        A.updateLoadMeter();
      }

      els.statBpm.textContent = Core.formatBpm(parsed.timeEvents, parsed.baseBpm);
      // 长押头尾各算一颗 note（和实机 / 上面的 nTotal 同一口径）
      els.statNotes.textContent = String(parsed.nTotal);
      els.statHolds.textContent = String(parsed.nHold);
      setCoverHold(parsed.nHold > 0);
      els.statTime.textContent = fmtTime(state.duration);
      els.timeTotal.textContent = fmtTime(state.duration);

      clearPads();
      resetCombo();
      layoutCanvas();
      buildDensity();
      const urlT = A.urlState().t;
      // 音源还没就绪时这一跳会被挂起，等可播了再落下去（深链接 / 截图脚本都靠它）
      if (src) A.seekWhenReady(urlT != null ? urlT : 0);
      chartReady = true;
      const exactPath = song.assets?.[`exact:${chart.code}`];
      const needsDensity = exactPath && payload.arcadeDensity === undefined;
      const readExact = exactPath ? exactChartReader(exactPath, needsDensity ? request.signal : null) : null;
      A.memo?.setChart(song, chart, chartJson, parsed, readExact);
      A.visitors?.event('chart_ready',{bucketMs:A.metrics.chartMs});
      A.requestPaint();     // 换谱面后立刻重画一帧（暂停时渲染循环是停着的）

      // 原始 EVE 是可选资源。兼容谱面先画，精确物量随后更新。
      if (needsDensity) {
        els.btnShare.disabled = false;
        try {
          const events = await readExact(request.signal);
          if (!chartRequests.current(request) || state.song !== song) return;
          payload.arcadeDensity = A.arcadeDensity(events, parsed);
          if (payload.arcadeDensity) {
            state.arcadeDensity = payload.arcadeDensity;
            buildDensity();
          }
        } catch {
          // 精确事件读取失败时继续用已加载的兼容谱面。
        }
      }
      return chartRequests.current(request) && state.song === song;
    } catch (err) {
      if (chartRequests.active !== request || state.song !== song || request.signal.reason?.name === "AbortError") return;
      console.error(err);
      A.audioLoad.pending = false;
      A.updateLoadMeter();
      const code = err?.name === "TypeError" ? "network" : /^(\d{3})\b/.test(err?.message || "") ? "http" : "invalid_chart";
      A.visitors?.event('chart_error',{code});
      toast(`谱面加载失败：${err.message}，请重新选择难度重试`, true);
    } finally {
      if (chartRequests.active === request && state.song === song) els.btnShare.disabled = !chartReady;
      chartRequests.finish(request);
    }
  }

  function clearPads() {
    state.hitUntil.fill(-1);
    state.armed.fill(false);
    if (ctx) ctx.clearRect(0, 0, A.canvasW, A.canvasH);
    // 差值守卫：DOM 上的 class / padVisual 只在当前记录为 true 时才摘掉，
    // 拖动时每帧都调 clearPads，绝大多数 pad 本就是干净的不必再碰 classList。
    const pv = state.padVisual;
    for (let i = 0; i < state.padEls.length; i++) {
      const pad = state.padEls[i];
      if (pv && pv.hit[i]) { pad.classList.remove("hit"); pv.hit[i] = false; }
      if (pv && pv.armed[i]) { pad.classList.remove("armed"); pv.armed[i] = false; }
    }
    if (pv && pv.panelGlow) { els.panelGlow.classList.remove("on"); pv.panelGlow = false; }
  }

  /** 切歌/切难度：先停播、进度归零、清掉上一首的状态，再去加载新谱面 */
  function stopForLoad(keepAudio = false) {
    A.memo?.setChart();
    A.stopBufferSource();
    if (!keepAudio) {
      A.cancelAudioLoad();
      els.audio.removeAttribute("src");
      delete els.audio.dataset.src;
      els.audio.load();
      A.backend.buf = null;
      if(A.metrics)A.metrics.audioPCMBytes=0;
      A.backend.mode = "element";
      A.backend.url = "";
    }
    A.backend.anchorPos = 0;
    A.pendingSeek = null;      // 上一首没落下去的跳转作废
    if (!keepAudio) A.resetLoadMeter();
    try {
      els.audio.pause();
    } catch (_) {
      /* ignore */
    }
    setPlaying(false);   // 播放按钮的图标 / aria-label 由它一起同步
    state.notes = [];
    A.clearMarkerChart?.();
    state.chart = null;
    state.chartMeta = null;
    state.bpmEvents = [];
    state.baseOffset = 0;
    state.noteCursor = 0;
    state.activeNotes = [];
    state._parsed = null;
    state.arcadeDensity = null;
    state.duration = 0;
    clearPads();
    els.timeNow.textContent = fmtTime(0);
    els.timeTotal.textContent = fmtTime(0);
    els.statBpm.textContent = "—";
    els.statNotes.textContent = "—";
    els.statHolds.textContent = "—";
    els.statTime.textContent = "—";
    resetCombo();
    buildDensity();
    A.requestPaint();
  }

  /** Rebuild note/pad visual state for a given chart time (seconds). */
  function rebuildVisualState(chartT) {
    clearPads();
    const notes = state.notes;
    // 判定状态机的重活全在 Core.rebuildNoteStates 里（纯函数、有 node 单测）：
    // 它只改「这一帧真正跨过的那几颗音」，所以连续拖动进度条时不再每帧扫完整谱面、
    // 也不再每帧 filter 出一个上千元素的新数组（以前拖一下卡一下就是这两件事）。
    // 第三个参数传上一帧的活跃集合：长押收尾 / 闪灯结束的那几颗也要被复位成 done。
    const r = Core.rebuildNoteStates(notes, state.noteCursor, state.activeNotes, chartT, {
      flash: A.FLASH,
      maxHold: (state._parsed && state._parsed.maxHold) || 0,
      // 长押的尾判时刻表：解析谱面时就算好了，拖动时不用再扫一遍整首
      holdEnds: state._parsed && state._parsed.holdEnds,
    });
    for (const u of r.updates) {
      u.note.state = u.state;
      if (u.flashEnd != null) u.note.flashEnd = u.flashEnd;
    }
    for (const h of r.padHits) state.hitUntil[h.pad] = h.until;
    // notes 已按 t 排序：跳转后游标放在第一颗未来 note，
    // activeNotes 只保留当前还闪 / 还长押的，advanceNotes() 不用每帧扫完整谱面。
    state.noteCursor = r.cursor;
    state.activeNotes = r.active;
    // 连击数必须跟着谱面位置走：拖动进度条（尤其往回拖）之后，
    // 总连击 = 到该时刻为止已经过的 note 数，而不是继续累加旧值。
    state.combo = r.passed;
    state.maxCombo = r.passed;
  }



  // —— 对外接口 ——
  Object.assign(A, {
    lockZoom,
    setCollapsed,
    isNarrow,
    setSidebarOpen,
    sidebarJustOpened,
    loadLibrary,
    setPopularSongs,
    leavePopularMode,
    isPopularMode: () => popularMode,
    hasHold,
    renderList,
    selectSong,
    loadChart,
    rebuildVisualState,
  });
  if (Array.isArray(A.popularSongs)) setPopularSongs(A.popularSongs);
})();
