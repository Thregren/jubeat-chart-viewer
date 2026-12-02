/* Compact filter controls, independent sorting and removable active conditions. */
(() => {
  'use strict';
  const A = window.JubeatApp, {els} = A;
  const panel = document.getElementById('libraryFilters');
  if (!panel) return;
  const keys = ['versionFilter', 'levelFilter', 'difficultyFilter', 'holdFilter'];
  const reset = document.getElementById('resetLibraryFilters');
  const chips = document.getElementById('activeLibraryFilters');
  const filterDetails = document.getElementById('filterDetails');
  const sortDetails = document.getElementById('sortDetails');
  const versionButton = document.getElementById('btnVersionLibrary');
  const directionButton = document.getElementById('btnSortDirection');
  let chipKey;
  const pickers = [];
  function sync() {
    for (const picker of pickers) picker.sync();
    const version = els.versionFilter;
    const fullName = window.JubeatVersions.display[version.value] || version.selectedOptions[0]?.textContent || '全部版本';
    versionButton.textContent = version.value === 'jubeat' ? fullName : fullName.replace(/^jubeat\s+/i, '');
    versionButton.title = fullName;
    versionButton.disabled = version.disabled;
    const selected = keys.filter(key => els[key].value);
    document.getElementById('filterSummary').textContent = selected.length ? `筛选 · ${selected.length}` : '筛选';
    const descending = els.sortDirection.value === 'desc';
    document.getElementById('sortSummary').textContent = `${els.sortSelect.selectedOptions[0]?.textContent || '曲名'} ${descending ? '↓' : '↑'}`;
    directionButton.textContent = descending ? '↓' : '↑';
    directionButton.title = descending ? '当前降序，点击切换升序' : '当前升序，点击切换降序';
    directionButton.setAttribute('aria-label', directionButton.title);
    directionButton.disabled = els.sortDirection.disabled;
    keys.forEach(key => els[key].classList.toggle('filter-active', !!els[key].value));
    versionButton.classList.toggle('filter-active', !!version.value);
    const disabled = els.levelFilter.disabled;
    reset.disabled = !selected.length || disabled;
    reset.parentElement.hidden = !selected.length || disabled;
    document.getElementById("returnLibrary").hidden = !A.versionLibrary?.active;
    panel.classList.toggle("version-picker-active", !!A.versionLibrary?.active);
    const popular = !!A.isPopularMode?.();
    panel.classList.toggle('popular-active', popular);
    panel.classList.toggle('marker-picker-active', !!A.markerLibrary?.active);
    if (popular || A.versionLibrary?.active) { filterDetails.open = false; sortDetails.open = false; }
    panel.classList.toggle('filters-disabled', disabled);
    const signature = JSON.stringify([selected.map(key => [key, els[key].value, els[key].selectedOptions[0]?.textContent]), disabled]);
    if (signature !== chipKey) {
      chipKey = signature;
      chips.replaceChildren();
      for (const key of selected) {
        const button = document.createElement('button'); button.type = 'button';
        const label = key === 'versionFilter' ? fullName : els[key].selectedOptions[0].textContent;
        button.textContent = `${label} ×`; button.setAttribute('aria-label', `取消${label}筛选`);
        button.disabled = disabled;
        button.addEventListener('click', () => {
          els[key].value = '';
          els[key].dispatchEvent(new Event('change', {bubbles: true}));
        });
        chips.append(button);
      }
      chips.hidden = disabled || !selected.length;
    }
  }
  for (const key of [...keys, 'sortSelect', 'sortDirection']) els[key].addEventListener('change', sync);
  directionButton.addEventListener('click', () => {
    els.sortDirection.value = els.sortDirection.value === 'asc' ? 'desc' : 'asc';
    els.sortDirection.dispatchEvent(new Event('change', {bubbles:true}));
  });
  reset.addEventListener('click', () => {
    A.versionLibrary?.setActive(false);
    keys.forEach(key => { els[key].value = ''; if (A.STORAGE[key]) A.store(A.STORAGE[key], ''); });
    A.leavePopularMode?.(); sync(); A.renderList();
  });
  for (const [current, other] of [[filterDetails, sortDetails], [sortDetails, filterDetails]]) {
    current.addEventListener('toggle', () => { if (current.open) other.open = false; });
    current.addEventListener('keydown', event => { if (event.key === 'Escape') { current.open = false; current.querySelector('summary').focus(); } });
  }
  document.addEventListener('pointerdown', event => {
    if (!panel.contains(event.target)) { filterDetails.open = false; sortDetails.open = false; }
  });
  document.getElementById('returnLibrary').addEventListener('click', () => A.versionLibrary?.setActive(false));
  versionButton.addEventListener('click', () => { filterDetails.open = false; });
  els.btnMarkerLibrary?.addEventListener('click', () => { filterDetails.open = false; sortDetails.open = false; });
  function installPickers() {
    for (const key of ['levelFilter', 'difficultyFilter', 'holdFilter', 'sortSelect']) {
      const select = els[key], host = select.parentElement;
      const field = document.createElement('div'); field.className = 'library-choice';
      host.replaceWith(field); field.append(...host.childNodes);
      select.hidden = true; select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
      const toggle = document.createElement('button'); toggle.type = 'button';
      toggle.className = 'library-choice-toggle'; toggle.id = `${key}Toggle`;
      toggle.setAttribute('aria-label', select.getAttribute('aria-label'));
      toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-controls', `${key}Picker`);
      const menu = document.createElement('div'); menu.id = `${key}Picker`;
      menu.className = 'theme-picker library-choice-picker'; menu.hidden = true;
      menu.setAttribute('role', 'group'); menu.setAttribute('aria-label', select.getAttribute('aria-label'));
      for (const option of select.options) {
        const choice = document.createElement('button'); choice.type = 'button';
        choice.dataset.value = option.value; choice.textContent = option.textContent;
        choice.setAttribute('aria-pressed', 'false'); menu.append(choice);
      }
      field.append(toggle, menu);
      const close = A.bindChoicePicker(toggle, menu, choice => {
        select.value = choice.dataset.value;
        select.dispatchEvent(new Event('change', {bubbles:true}));
      });
      const update = () => {
        toggle.textContent = `${select.selectedOptions[0]?.textContent || ''} ▾`;
        toggle.disabled = select.disabled;
        for (const choice of menu.children) choice.setAttribute('aria-pressed', String(choice.dataset.value === select.value));
        if (select.disabled) close(false);
      };
      for (const details of [filterDetails, sortDetails]) details.addEventListener('toggle', () => { if (!details.open && details.contains(field)) close(false); });
      pickers.push({sync:update}); update();
    }
  }
  A.libraryFilters = {sync, installPickers};
  sync();
})();
