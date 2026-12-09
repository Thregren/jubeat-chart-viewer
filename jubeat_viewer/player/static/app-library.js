/* jubeat 谱面确认 — 第 5 层 · 曲库：侧栏折叠 / 锁缩放、列表渲染、选曲与加载谱面 */
(() => {
  "use strict";

  const A = (window.JubeatApp = window.JubeatApp || {});

  // —— 更早那层提供的接口 ——
  const { Core, el, els, state, STORAGE, versionRank, versionLabel, diffClass, songMeta, chartOf,
     chartPath, audioUrl, coverUrl, thumbUrl, store, parseNotes, fmtTime, computeDuration,
     toast, setPlaying, ctx, layoutCanvas, buildDensity, layoutDensity, clearAB,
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

  let viewerHoldMarker, listHoldMarker;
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
        new ResizeObserver(place).observe(wrap);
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
    if (open && virtualSongs.length) scheduleList();
    els.btnSidebar.setAttribute("aria-expanded", String(open));
    els.btnSidebarOpen.setAttribute("aria-expanded", String(open));
    const scrim = document.querySelector(".scrim");
    if (scrim) scrim.hidden = !(narrow && open);
    layoutCanvas();
  }

  function openLibraryPanel(list, controls, placeholder, title) {
    const {search, songList} = els;
    const saved = {query: search.value, placeholder: search.placeholder, title: search.title,
      top: songList.scrollTop, disabled: controls.map(control => control.disabled)};
    search.value = "";
    search.placeholder = placeholder;
    search.title = title;
    for (const control of controls) control.disabled = true;
    songList.hidden = true;
    list.hidden = false;
    return () => {
      list.hidden = true;
      songList.hidden = false;
      search.value = saved.query;
      search.placeholder = saved.placeholder;
      search.title = saved.title;
      controls.forEach((control, index) => { control.disabled = saved.disabled[index]; });
      return saved.top;
    };
  }

  // —— library ——
  /**
   * 曲库索引只拉一次（gzip 后约 100 KB），搜索/筛选在本地做：
   * 静态站点和开发服务器行为一致，也省掉了每次输入都发请求。
   */
  const Runtime = window.JubeatRuntime;
  A.directory = window.JubeatDirectory.install(A);
  const catalog = A.catalog;
  const {libraryRequests, chartRequests} = catalog;

  async function loadLibrary(force = false) {
    const {request, result, started} = A.readLibrary(force);
    els.listCount.textContent = "加载中…";
    try {
      const data = await result;
      if (!libraryRequests.current(request)) return;
      state.songs = data.songs;
      catalog.clear();
      A.metrics = A.metrics || {}; A.metrics.libraryMs = performance.now() - started;
      invalidateSongCaches();
      rebuildPopularSongs();
      {
        const selectedVersion = els.versionFilter.value;
        els.versionFilter.replaceChildren(new Option("全部版本", ""));
        const versions = new Set([...(data.versions || []), ...(window.JubeatVersions.showWhenEmpty || [])]);
        for (const v of [...versions].sort((a, b) => versionRank(a) - versionRank(b))) {
          const opt = document.createElement("option");
          opt.value = v;
          opt.textContent = versionLabel(v);
          els.versionFilter.appendChild(opt);
        }
        els.versionFilter.value = versions.has(selectedVersion) ? selectedVersion : "";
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
    }
  }

  function hasHold(song) { return songMeta(song).hasHold; }

  let ordering, searchResults;
  const searchFields = new WeakMap();
  let popularRaw = [];
  let popularSongs = [];
  let popularMode = false;

  function invalidateSongCaches() {
    ordering = searchResults = null;
  }

  function chartFilter() {
    const {value: hold} = els.holdFilter;
    const {value: level} = els.levelFilter;
    const {value: difficulty} = els.difficultyFilter;
    const target = Number(level);
    const matches = chart => {
      if (difficulty && (chart.code === "BAS" ? "BSC" : chart.code) !== difficulty) return false;
      if (level) {
        const actual = Number(chart.level);
        if ((Number.isInteger(target) ? Math.floor(actual) : actual) !== target) return false;
      }
      return !hold || (Number(chart.holds) > 0) === (hold === "hold");
    };
    return {key: JSON.stringify([hold, level, difficulty]), active: !!(hold || level || difficulty), matches};
  }

  function visibleSongs() {
    if (popularMode) return popularSongs;
    const {value: version} = els.versionFilter;
    const {value: mode} = els.sortSelect;
    const {value: direction} = els.sortDirection;
    const filter = chartFilter();
    const key = JSON.stringify([version, filter.key, mode, direction]);
    if (ordering?.key !== key || ordering.source !== state.songs) {
      const list = state.songs.filter(song => (!version || song.version === version)
        && (!filter.active || song.charts.some(filter.matches)));
      ordering = {key, source: state.songs, list: sortSongs(list, mode, direction, filter.matches)};
      searchResults = null;
    }
    const q = els.search.value.trim().toLowerCase();
    if (!q) return ordering.list;
    if (searchResults?.q !== q) {
      const normalized = normalizeSearch(q);
      const previous = searchResults;
      const candidates = previous?.normalized && q.startsWith(previous.q)
        && normalized.startsWith(previous.normalized) ? previous.list : ordering.list;
      const list = candidates.filter(song => {
        let fields = searchFields.get(song);
        if (!fields) {
          fields = [song.title, song.artist, song.version].filter(Boolean)
            .map(value => [String(value).toLowerCase(), normalizeSearch(value)]);
          searchFields.set(song, fields);
        }
        return fields.some(([raw, canonical]) => raw.includes(q) || (normalized && canonical.includes(normalized)));
      });
      searchResults = {q, normalized, list};
    }
    return searchResults.list;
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
  function sortSongs(list, mode, sortDirection, matches) {
    const direction = sortDirection === "desc" ? -1 : 1;
    const byTitle = (a, b) => titleCollator.compare(a.title, b.title) || titleCollator.compare(a.id, b.id);
    // Compute chart values once per song, rather than once per comparison.
    const values = new Map();
    if (mode === "level" || mode === "notes") for (const song of list) {
      let best = null;
      for (const c of song.charts) {
        if (!matches(c)) continue;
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
    const visibleEnd = Math.ceil((top + (ul.clientHeight || 640)) / ROW_HEIGHT);
    const last = Math.min(count, visibleEnd + OVERSCAN);
    function startVisibleCovers() {
      if (els.sidebar.inert) return;
      // Keep one cover ahead of scrolling while the wider DOM window handles focus.
      for (let i = Math.max(0, topIndex - 1); i < Math.min(count, visibleEnd + 1); i++)
        songRows.get(virtualSongs[i].id)?.cover?.start();
    }
    // Keep a Tab entry point inside the window even after scrolling without focus.
    const tabIndex = focusIndex >= first && focusIndex < last ? focusIndex
      : focusedIndex >= 0 ? focusedIndex : topIndex;
    if (paintedWindow?.songs === virtualSongs && paintedWindow.popular === popularMode
        && paintedWindow.first === first && paintedWindow.last === last
        && paintedWindow.focusedIndex === focusedIndex && paintedWindow.tabIndex === tabIndex) {
      // A previously failed image can become eligible for retry on a later scroll.
      startVisibleCovers();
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
    const {key: filterKey, active: hasFilter, matches} = chartFilter();
    let cursor = ul.firstChild, previous = 0;
    for (const index of indexes) {
      if (index > previous) ul.insertBefore(spacer(index - previous), cursor);
      const song = virtualSongs[index];
      let row = songRows.get(song.id);
      if (!row) {
        row = buildSongRow(song, popularMode ? index + 1 : 0);
        songRows.set(song.id, row);
      }
      const {node, button} = row;
      if (row.filterKey !== filterKey) {
        for (const [chip, chart] of row.chips) {
          chip.classList.toggle("filter-match", hasFilter && matches(chart));
        }
        row.filterKey = filterKey;
      }
      button.tabIndex = index === tabIndex ? 0 : -1;
      button.dataset.listIndex = String(index);
      node.setAttribute('aria-posinset', String(index + 1));
      node.setAttribute('aria-setsize', String(count));
      if (node !== cursor) ul.insertBefore(node, cursor);
      else cursor = cursor.nextSibling;
      previous = index + 1;
    }
    if (previous < count) ul.appendChild(spacer(count - previous));
    startVisibleCovers();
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
    const cv = el("span", coverSrc ? "cv" : "cv ph");
    const img = coverSrc ? el("img") : null;
    if (img) {
      img.alt = "";
      img.width = img.height = 38;
      cv.append(img);
    }
    if (hasHold(s)) {
      listHoldMarker ||= createHoldMarker("含长押谱面");
      cv.append(listHoldMarker.cloneNode(true));
    }
    const sm = el("span", "sm");
    if (rank) sm.append(el("span", "hot-rank", `#${rank}`));
    sm.append(el("span", "ver", s.version), el("span", "ar", s.artist || ""));
    const tx = el("span", "tx"), lvset = el("span", "lvset");
    tx.append(el("span", "st", s.title), sm, lvset);
    btn.append(cv, tx);
    const cover = img ? window.JubeatListImages.attach(img, {
      source: thumbSrc, fallback: coverSrc, active: () => img.isConnected && !els.songList.hidden && !els.sidebar.inert,
    }) : null;
    const chips = [];
    for (const code of ["BSC", "ADV", "EXT"]) {
      const c = chartOf(s, code);
      if (!c) continue;
      const chip = document.createElement("span");
      chip.className = "lv-chip " + diffClass(code);
      chip.dataset.code = code;
      chip.textContent = c.level || "?";
      chips.push([chip, c]);
      lvset.appendChild(chip);
    }
    btn.title = [s.title, ...window.JubeatDirectory.missingLabels(s).map(x => "缺少" + x), s.resourceOnly ? "仅资源，无可玩谱面" : ""].filter(Boolean).join(" · ");
    btn.dataset.songId = s.id;

    li.appendChild(btn);
    return {song: s, rank, chips, node: li, button: btn, cover};
  }

  async function selectSong(song, preferredCode = null, {preserveExcView = false, autoPreview = true} = {}) {
    A.mode?.chartChanging?.();
    if (!song || !Array.isArray(song.charts)) return;
    if (!preserveExcView) A.excView?.close(false);
    state.song = song;
    // 首次有效选曲即进入播放器，资源缺失与加载错误仍交给原界面展示。
    document.querySelector('.stage')?.classList.remove('is-welcome');
    els.btnShare.disabled = false;
    els.btnShare.dataset.chart = "";
    document.title = song.title + " · 谱面确认";
    if (!window.__recVideo) A.directory.show(song, autoPreview);
    els.btnPlay.disabled = !!song.assets && (!song.assets.audio || song.resourceOnly);
    updateActiveSongRow();
    if (isNarrow()) setSidebarOpen(false);   // 手机上选完曲就把抽屉收起来
    els.npTitle.textContent = song.title;
    els.npArtist.textContent = song.artist || "—";
    els.npVersion.textContent = song.version.toUpperCase();

    // cover
    const video = window.__recVideo;
    els.cover.classList.remove("on");
    if (song.cover && !video?.cover) {
      const full = coverUrl(song);
      els.cover.onload = () => els.cover.classList.add("on");
      els.cover.onerror = () => els.cover.classList.remove("on");
      if (!video && A.firstMarkerPending?.() && A.firstMarkerReady && song.assets?.thumb && els.cover.getAttribute("src") !== full) {
        els.cover.src = thumbUrl(song);
        A.firstMarkerReady.then(() => { if (state.song === song) els.cover.src = full; });
      } else els.cover.src = full;
    } else { els.cover.removeAttribute("src"); }

    // pick difficulty（先算出要加载的难度，注入按钮时用它标 aria-selected）
    let pick = preferredCode ? Core.pickChart(song.charts, preferredCode) : null;
    if (!pick) pick = song.charts.find((c) => c.code === "EXT") || song.charts[song.charts.length - 1];

    // difficulties
    els.diffRow.replaceChildren();
    const selectedCode = pick?.code || "";
    const difficulties = window.__recVideo && pick ? [pick] : song.charts;
    difficulties.forEach(c => {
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
      setCoverHold(false);
      window.JubeatBackgroundStories?.select(song);
      chartRequests.cancel();
      stopForLoad();
      els.statTime.textContent = els.timeTotal.textContent = els.timeNow.textContent = '00:00';
      els.btnPlay.disabled = true;
      return;
    }
    const loading = loadChart(pick.code);
    if (!window.__recVideo) window.JubeatBackgroundStories?.select(song);
    return loading;
  }

  async function readChartPayload(song, chart, signal) {
    const res = await fetch(chartPath(song, chart), {signal, priority: "high"});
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
    const chart = Core.pickChart(song.charts, code) || {code: "EXT"};
    els.btnShare.dataset.chart = chart.code;
    const key = `${song.id}::${chart.code}`;
    const src = audioUrl(song);
    // 同首歌切难度时保留已经下载/解码好的音源；只有换歌才重置后端。
    const keepAudio = A.backend.url === src;
    const video = window.__recVideo;
    const cachedPayload = catalog.get(key) || (video?.song === song && video.difficulty.code === chart.code
      ? { chart: video.chart, chartMeta: chart, arcadeDensity: video.arcadeDensity }
      : null);
    stopForLoad(keepAudio, !cachedPayload);
    clearAB(null);   // 换歌 / 换难度：上一首的 A–B 打在旧谱面上，直接清掉
    // 换歌的第一段等待：谱面 json + 音源首包。这时候进度条先出来，别让界面看起来是死的。
    if (!keepAudio) {
      A.audioLoad.pending = true;
      A.audioLoad.pendingLabel = cachedPayload ? "音频加载" : "谱面读取";
    }
    if (!cachedPayload) A.updateLoadMeter();
    let chartReady = false;
    try {
      // Start the chart first and overlap its network wait with audio preparation.
      // stopForLoad clears the parsed chart, so early audio cannot enable Play.
      const reading = cachedPayload ? null : readChartPayload(song, chart, request.signal);
      if (!window.__recActive && src && !keepAudio) A.prepareBuffer(src);
      const payload = cachedPayload || await reading;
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
      state.bpmEvents = parsed.timeEvents;
      state._parsed = parsed;
      if (payload.arcadeDensity === undefined && chart.arcadeDensity) {
        const density = A.catalogArcadeDensity(chart.arcadeDensity, parsed);
        if (density) payload.arcadeDensity = density;
      }
      state.arcadeDensity = payload.arcadeDensity || null;
      // .mc 里 type-1 note 的 offset（ms）= beat 0 相对音频起点的时间
      state.baseOffset = (parsed.type1 && Number(parsed.type1.offset)) / 1000 || 0;

      // highlight diff button
      // 注意：谱面 JSON 顶层只有 meta / time / note / extra，**没有 code**
      // （code 来自 .mcz 文件名，记在曲库条目的 charts[] 里）。
      // 之前拿 chartJson.code 去比，永远是 undefined，三个难度按钮哪个都不亮。
      const activeCode = (payload.chartMeta || chart).code || "";
      A.visitors?.song(song.id, activeCode);
      for (const btn of els.diffRow.querySelectorAll(".diff-btn")) {
        const selected = !!activeCode && btn.dataset.code === activeCode;
        btn.classList.toggle("active", selected);
        btn.setAttribute("aria-selected", String(selected));
      }

      state.duration = computeDuration(parsed);

      // Preserve audio readiness when the chart finishes first.
      if (window.__recActive || !src) A.audioLoad.pending = false;
      A.updateLoadMeter();

      els.statBpm.textContent = Core.formatBpm(parsed.timeEvents, parsed.baseBpm);
      // 长押头尾各算一颗 note（和实机 / 上面的 nTotal 同一口径）
      els.statNotes.textContent = String(parsed.nTotal);
      els.statHolds.textContent = String(parsed.nHold);
      setCoverHold(parsed.nHold > 0);
      els.statTime.textContent = els.timeTotal.textContent = fmtTime(state.duration);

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
      if (!keepAudio || cachedPayload) stopForLoad(keepAudio);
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
    const pv = state.padVisual;
    for (let i = 0; i < state.padEls.length; i++) {
      const pad = state.padEls[i];
      if (pv && pv.hit[i]) { pad.classList.remove("hit"); pv.hit[i] = false; }
      if (pv && pv.armed[i]) { pad.classList.remove("armed"); pv.armed[i] = false; }
    }
    if (pv && pv.panelGlow) { els.panelGlow.classList.remove("on"); pv.panelGlow = false; }
  }

  /** 切歌/切难度：先停播、进度归零、清掉上一首的状态，再去加载新谱面 */
  function stopForLoad(keepAudio = false, repaint = true) {
    A.memo?.setChart();
    if (keepAudio) A.stopBufferSource();
    else {
      A.releaseDecodedAudio();
      A.cancelAudioLoad();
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
    els.timeNow.textContent = els.timeTotal.textContent = fmtTime(0);
    for (const stat of [els.statBpm, els.statNotes, els.statHolds, els.statTime]) stat.textContent = "—";
    state.combo = state.maxCombo = 0;
    if (repaint) {
      buildDensity();
      A.requestPaint();
    }
  }

  /** Rebuild note/pad visual state for a given chart time (seconds). */
  function rebuildVisualState(chartT, paintNow = false) {
    // A frame about to paint will reconcile the classes and clear the canvas.
    if (paintNow) state.hitUntil.fill(-1);
    else clearPads();
    const notes = state.notes;
    const active = state.activeNotes;
    active.length = 0;
    state.noteCursor = Core.visitActiveNotes(notes, chartT, A.FLASH, (note, flashEnd) => {
      note.flashEnd = flashEnd;
      if (flashEnd != null) state.hitUntil[note.index] = flashEnd;
      active.push(note);
    });
    const passed = Core.countPassed(notes, chartT, state.noteCursor, state._parsed?.holdEnds);
    state.combo = state.maxCombo = passed;
  }

  // —— 对外接口 ——
  Object.assign(A, {
    lockZoom,
    setCollapsed,
    isNarrow,
    setSidebarOpen,
    sidebarJustOpened,
    loadLibrary,
    openLibraryPanel,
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
