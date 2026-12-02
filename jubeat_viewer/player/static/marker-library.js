/* Alternate the sidebar's list area between songs and visual marker choices. */
(() => {
  'use strict';
  const A = window.JubeatApp, {els, markerCfg} = A;
  const toggle = document.getElementById('btnMarkerLibrary');
  const list = document.getElementById('markerList');
  if (!toggle || !list) return;
  const filters = [els.versionFilter, els.sortSelect, els.holdFilter, els.levelFilter, els.difficultyFilter, els.sortDirection];
  let active = false, saved = null, empty = null;
  const cards = new Map();
  const name = d => `#${String(d.num).padStart(2, '0')} ${d.name || d.id}`;
  const NONE_DESIGN = {id: '', name: '无（仅面板灯）', num: 0};
  // 每款设计的归一化搜索串只算一次：markerCfg.designs 里的对象引用稳定，
  // 用 WeakMap 缓存，避免每次输入都对全库重跑 normalizeSearch。
  const searchKeys = new WeakMap();
  const searchKey = (d) => {
    let key = searchKeys.get(d);
    if (key === undefined) {
      key = A.normalizeSearch([d.num, d.name, d.name_zh, d.name_ja, d.id, d.release].join(' '));
      searchKeys.set(d, key);
    }
    return key;
  };
  function sync() {
    for (const button of list.querySelectorAll('[data-marker-id]')) {
      const selected = button.dataset.markerId === els.markerSelect.value;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
  }
  function refresh() {
    if (!active) return;
    empty?.remove();
    empty = null;
    const query = A.normalizeSearch(els.search.value.trim());
    const designs = [NONE_DESIGN, ...markerCfg.designs];
    const found = designs.filter(d => !query || searchKey(d).includes(query));
    const visible = new Map(markerCfg.loaded ? found.map(d => [d.id, d]) : []);
    for (const [id, card] of cards) {
      if (visible.get(id) === card.design) continue;
      card.loader?.dispose();
      card.row.remove();
      cards.delete(id);
    }
    els.listCount.textContent = markerCfg.loaded ? `${found.length} 款` : '加载中…';
    if (!markerCfg.loaded || !found.length) {
      const li = document.createElement('li'); li.className = 'empty-list';
      li.textContent = markerCfg.loadError ? 'Marker 清单加载失败，请重试。' : markerCfg.loaded ? '没有匹配的 Marker。' : 'Marker 清单加载中…';
      if (markerCfg.loadError) {
        const retry = document.createElement('button'); retry.className = 'ghost-btn'; retry.textContent = '重试';
        retry.type = 'button'; retry.addEventListener('click', () => A.loadMarkers()); li.append(retry);
        els.listCount.textContent = '加载失败';
      }
      empty = li;
      list.append(li);
      return;
    }
    let cursor = list.firstElementChild;
    for (const d of found) {
      let card = cards.get(d.id);
      if (!card) {
        card = createCard(d);
        cards.set(d.id, card);
      }
      if (card.row !== cursor) list.insertBefore(card.row, cursor);
      cursor = card.row.nextElementSibling;
      card.loader?.start();
    }
    sync();
  }
  function createCard(d) {
    const li = document.createElement('li'), button = document.createElement('button');
    button.type = 'button'; button.className = 'marker-card'; button.dataset.markerId = d.id;
    const picture = document.createElement('span'); picture.className = 'marker-picture';
    const title = document.createElement('span'); title.className = 'marker-name'; title.textContent = d.id ? name(d) : d.name;
    const caption = document.createElement('span'); caption.className = 'marker-caption'; caption.textContent = d.name_zh || (d.id ? d.name_ja || '' : '关闭按键动画');
    const release = document.createElement('span'); release.className = 'marker-release';
    release.textContent = d.release ? d.release.replace(/[（(](\d{4}-\d{2}-\d{2})[）)]/g, ' · $1') : '版本及推出时间暂无资料';
    button.title = [title.textContent, caption.textContent, d.release].filter(Boolean).join(' · ');
    let loader;
    const sources = d.id ? A.markerPreviewSources(d) : [];
    if (sources.length) {
      const image = document.createElement('img'); image.alt = ''; image.width = 56; image.height = 56;
      picture.append(image);
      loader = window.JubeatListImages.attach(image, {source: sources[0], fallback: sources[1], lazy: true,
        active: () => active && image.isConnected});
    } else {
      picture.classList.add('marker-none'); picture.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 16; i++) picture.append(document.createElement('i'));
    }
    button.append(picture, title, caption);
    if (d.id) button.append(release);
    li.append(button);
    return {design: d, row: li, loader};
  }
  function setActive(on) {
    if (on === active) return;
    if (on) A.versionLibrary?.setActive(false);
    A.cancelLibrarySearch?.();
    if (on) {
      saved = {query: els.search.value, placeholder: els.search.placeholder, title: els.search.title,
        top: els.songList.scrollTop, disabled: filters.map(el => el.disabled)};
      active = true; els.songList.hidden = true; list.hidden = false;
      els.search.value = ''; els.search.placeholder = '搜索 Marker / 版本 / 日期…'; els.search.title = '按名称、中文名、日文名、编号、版本或推出日期筛选 Marker';
      filters.forEach(el => { el.disabled = true; });
      toggle.textContent = '返回选歌'; toggle.setAttribute('aria-pressed', 'true');
      refresh();
    } else {
      active = false;
      for (const card of cards.values()) card.loader?.dispose();
      cards.clear(); empty = null; list.replaceChildren(); list.hidden = true;
      els.songList.hidden = false; els.search.value = saved.query; els.search.placeholder = saved.placeholder; els.search.title = saved.title;
      filters.forEach((el, i) => { el.disabled = saved.disabled[i]; });
      toggle.textContent = '图选 Marker'; toggle.setAttribute('aria-pressed', 'false');
      A.renderList(saved.top);
    }
    A.libraryFilters?.sync();
  }
  toggle.addEventListener('click', () => setActive(!active));
  list.addEventListener('click', event => {
    const button = event.target.closest('[data-marker-id]');
    if (!button) return;
    A.selectMarker(button.dataset.markerId);
    if (A.isNarrow()) A.setSidebarOpen(false); // 和选歌一致：只收起窄屏抽屉。
  });
  A.markerLibrary = {get active() { return active; }, refresh, sync, setActive};
})();
