// Built pages know the default skin's content-hashed sheets before the manifest arrives.
(() => {
  const current = document.currentScript;
  const script = current?.src ? current : current?.previousElementSibling;
  if (script?.dataset.preloaded) return;
  if (!script || window.JubeatApp?.markerCfg?.loaded || window.JubeatPreferences || new URLSearchParams(location.search).has('rec')) return;
  try {
    const selected = localStorage.getItem('jubeat.marker');
    if (selected && selected !== script.dataset.design) return;
  } catch (_) { return; }
  script.dataset.preloaded = '1';
  const blocks = window.DecompressionStream && window.createImageBitmap && script.dataset.blocks;
  const paths = (blocks || script.dataset.sheets).split(' ');
  for (const path of paths) {
    const url = new URL('../markers/' + path, script.src);
    if (url.origin !== location.origin) continue;
    const link = document.createElement('link');
    link.rel = 'preload';
    link.as = 'fetch';
    // The hit sheet is the longer transfer. Keep the smaller approach
    // sheet low priority so the catalog can render while both are loading.
    link.fetchPriority = path === paths[0] ? 'low' : 'high';
    link.crossOrigin = 'anonymous';
    link.href = url.href;
    document.head.appendChild(link);
  }
})();
