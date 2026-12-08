import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const wiring = fs.readFileSync(new URL('../jubeat_viewer/player/static/app-wiring.js', import.meta.url), 'utf8');
const base = fs.readFileSync(new URL('../jubeat_viewer/player/static/app-base.js', import.meta.url), 'utf8');

/**
 * 用一份「万能元素」把 bindEvents 完整跑一遍。
 *
 * opts.saved 用来喂给 store() 的读取结果，便于验证「旧设置迁移」这类恢复逻辑。
 */
function boot(opts = {}) {
  const any = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'options') return [];
      if (prop === 'matches') return false;
      if (prop === 'length') return 0;
      if (['value', 'checked', 'textContent', 'disabled', 'hidden'].includes(prop)) return '';
      return any;
    },
    apply() { return any; },
    set() { return true; },
    has() { return true; },
    deleteProperty() { return true; },
  });

  const listeners = {};
  const controls = {
    autoPreview: {checked: false, addEventListener() {}},
    longHoldCountdown: {checked: false, addEventListener() {}},
    chordSound: opts.legacyShare ? null : {
      checked: false,
      addEventListener(type, fn) {listeners['chordSound:' + type] = fn;},
    },
    metroSound: {
      value: '',
      options: [{value: 'abc'}, {value: ''}, {value: 'clap'}, {value: 'cabinet'}, {value: 'taiko'}],
      addEventListener(type, fn) {listeners[type] = fn;},
    },
  };
  const els = new Proxy({}, {
    get(_target, prop) {
      if (prop in controls) return controls[prop];
      // 已删除的控件：元素不存在，属性读取必须是 undefined（当作金丝雀）。
      if (prop === 'sfxAudition') return undefined;
      return any;
    },
  });

  const calls = {prepareSfx: 0, previewSfx: [], setCollapsed: []};
  const writes = [];
  const saved = opts.saved || {};
  // 单参 = 读，双参 = 写；把键名做成有意义的字符串，而不是全 '' 的 Proxy
  function store(key, value) {
    if (value === undefined) return Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : null;
    writes.push({key, value});
    return undefined;
  }
  const STORAGE = new Proxy({}, {get: (_t, prop) => typeof prop === 'string' ? prop : undefined});

  const A = {
    // app-wiring 从 app-base 的 QUERY 读启动参数（?t= / ?rec= …）
    QUERY: new URLSearchParams(opts.query),
    els, state: {}, markerCfg: {}, numCfg: {},
    services: {register() {}, renderer: {mode: 'auto'}},
    STORAGE,
    GLOW_PAIRS: [],
    store,
    el: () => any, frontVersion: () => '0.7.0', toast() {}, renumberCurrent() {},
    fmtTime: () => '', playMetro() {}, sfxReset() {}, setPlaying() {}, selectMarker() {},
    layoutCanvas() {}, refreshCanvas() {}, glowPair: () => ({main: '', alt: ''}),
    density: {placeholder: false}, layoutDensity() {}, drawDensity() {}, densitySeekFromEvent: () => 0,
    bucketInfo: () => '', tapAB() {}, clearAB() {}, updateABButton() {},
    setCollapsed(v) {calls.setCollapsed.push(v);},
    setSidebarOpen() {}, loadLibrary() {}, renderList() {}, loadChart() {}, backend: {},
    bindLoadEvents() {}, startBufferAt() {}, sidebarJustOpened: () => false,
    keepAudioAlive() {}, audioNow: () => 0, currentMediaTime: () => 0, seekTo() {},
    play() {}, pause() {}, togglePlay() {}, restart() {}, resumeAfterSeek() {},
    settleAfterSeek() {}, stop() {}, requestPaint() {}, resourcePath: s => s,
    normalizeHexColor: v => v || '#ffffff', normalizeChordStyle: v => v || 'glow',
    clampNumScale: v => v, clampNumAlpha: v => v, clampNumGlowAlpha: v => v,
    prepareSfx() {calls.prepareSfx++;}, previewSfx(v) {calls.previewSfx.push(v);},
  };

  const document = {
    hidden: false, fonts: null,
    querySelector: () => null, querySelectorAll: () => [],
    getElementById: id => id === "themePicker" ? null : any, createElement: () => any,
    addEventListener() {}, body: {appendChild() {}, classList: {contains: () => false}},
    documentElement: {dataset: {}},
  };
  const window = {
    JubeatApp: A,
    JubeatRuntime: {
      RequestScope: class {
        start() {return {signal: null};}
        current() {return false;}
        cancel() {}
        finish() {}
      },
    },
    JubeatSongLinks: {install() {}},
    JubeatCore: {soundEffectVolume: v => v || 60},
    matchMedia: () => ({matches: false, addEventListener() {}}),
    addEventListener() {},
  };
  class ResizeObserver {observe() {}}
  const localStorage = {length: 0, key: () => null,
    removeItem() {}, getItem: () => null, setItem() {}};
  vm.runInNewContext(wiring, {
    window, document, console, URLSearchParams, Date, Promise, ResizeObserver,
    location: {search: '', pathname: '/'}, performance: {now: () => 0},
    localStorage, sessionStorage: {getItem: () => null, setItem() {}},
    setTimeout: () => 0, clearTimeout() {}, Option: function () {}, Event: function () {},
  });
  return {A, listeners, controls, calls, writes};
}

test('已移除或非法的音色设置迁移为机台节拍音并写回', () => {
  for (const legacy of ['ub-v2', 'click', 'ub-ora', 'star-platinum', 'dio', 'billy', 'nyan', 'clap-normal', 'nyan-v2-accent', 'unknown-kind', 'CLICK']) {
    const h = boot({saved: {metroSound: legacy}});
    assert.doesNotThrow(() => h.A.bindEvents(), `${legacy}: 恢复设置不得抛错`);
    assert.ok(h.writes.some(w => w.key === 'metroSound' && w.value === 'cabinet'),
      `${legacy}: 必须 将机台节拍音写回设置`);
    assert.equal(h.controls.metroSound.value, 'cabinet',
      `${legacy}: 下拉框应选中机台节拍音`);
  }
});

test('合法的 metroSound 值（含「关」）不需要迁移、不被改写', () => {
  for (const good of ['abc', '', 'taiko', 'clap', 'cabinet']) {
    const h = boot({saved: {metroSound: good}});
    assert.doesNotThrow(() => h.A.bindEvents(), `${good}: 恢复设置不得抛错`);
    assert.ok(!h.writes.some(w => w.key === 'metroSound'),
      `${good}: 合法值不应被迁移写回`);
    assert.equal(h.controls.metroSound.value, good, `${good}: 下拉框应保持原值`);
  }
});

test('选择拍手时保存音色并触发试听', () => {
  const h = boot();
  h.A.bindEvents();
  h.controls.metroSound.value = 'clap';
  h.listeners.change();
  assert.deepEqual(h.writes.filter(write => write.key === 'metroSound'), [{key: 'metroSound', value: 'clap'}]);
  assert.equal(h.calls.prepareSfx, 1);
  assert.deepEqual(h.calls.previewSfx, [undefined]);
});

test('未保存设置时启用自动试听、机台节拍音、同押独立音效和长押结束倒计时', () => {
  const fresh = boot();
  fresh.A.bindEvents();
  assert.equal(fresh.controls.autoPreview.checked, true);
  assert.equal(fresh.controls.metroSound.value, 'cabinet');
  assert.equal(fresh.controls.chordSound.checked, true);
  assert.equal(fresh.A.state.chordSound, true);
  assert.equal(fresh.controls.longHoldCountdown.checked, true);
  assert.ok(!fresh.writes.some(write => write.key === 'metroSound'));
});

test('HTML 从首帧使用初代主题和新的控件默认值', () => {
  const html = fs.readFileSync(
    new URL('../jubeat_viewer/player/static/index.html', import.meta.url), 'utf8');
  assert.match(html, /<html[^>]+data-theme="jubeat"/);
  assert.match(html, /data-theme-value="jubeat" aria-pressed="true">初代/);
  assert.match(html, /data-theme-value="default" aria-pressed="false">黑黄/);
  for (const id of ['autoPreview', 'longHoldCountdown', 'chordSound']) {
    assert.match(html, new RegExp(`<input[^>]+id="${id}"[^>]+checked\\b`));
  }
  assert.match(html, /<option value="cabinet" selected>机台节拍音<\/option>/);
  assert.match(html, /<option value="taiko">太鼓<\/option>/);
});

/** app-base.js 启动自检：覆盖必需控件缺失。 */
function baseBoot(absent) {
  const A = {};
  const element = {};
  const document = {
    baseURI: 'https://ub.thregren.world/',
    querySelector: sel => absent.some(id => sel === '#' + id) ? null : element,
    createElement: () => ({}),
  };
  class Services {register(_name, value) {return value;} dispose() {}}
  class SettingsStore {access() {return null;}}
  class CanvasRenderer {mode = 'auto'; ratio() {return 1;}}
  const window = {
    JubeatApp: A, JubeatCore: {}, JubeatVersions: {order: [], labels: {}},
    JubeatServices: {Services, SettingsStore, CanvasRenderer},
    addEventListener() {}, devicePixelRatio: 1,
  };
  vm.runInNewContext(base, {
    window, document, console, URL, URLSearchParams, Promise, Date, TextEncoder, Intl,
    localStorage: {getItem: () => null, setItem() {}},
    location: {href: 'https://ub.thregren.world/', origin: 'https://ub.thregren.world'},
    navigator: {userAgent: ''},
  });
  return A;
}

test('旧版分享页缺少同押开关时仍可启动并恢复设置', () => {
  const A = baseBoot(['chordSound']);
  assert.doesNotThrow(() => A.assertEls());
  assert.equal(A.els.chordSound, null);
  assert.ok(!('sfxAudition' in A.els), 'els 里不应再有 sfxAudition 这个键');
  // OPTIONAL_ELS 不能靠「把已删除的控件加进白名单」来兜底。
  const optional = base.match(/OPTIONAL_ELS\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(optional, 'app-base.js 必须还定义 OPTIONAL_ELS');
  assert.doesNotMatch(optional[1], /sfxAudition/, 'OPTIONAL_ELS 不应包含 sfxAudition');
  assert.match(optional[1], /chordSound/);

  const h = boot({legacyShare: true, saved: {chordSound: '0'}});
  h.A.bindEvents();
  assert.equal(h.A.state.chordSound, false);
});

test('其它必需控件缺失时启动自检仍然会报错', () => {
  const A = baseBoot(['songList']);
  assert.throws(() => A.assertEls(), /songList/);
});

test('壳回数字 / 布尔时恢复设置不得抛错（旧版 saved[key].trim() 会白屏）', () => {
  // Electron preload 与安卓原生桥把偏好存成 JSON，同一个键可能回数字或布尔。
  // 旧代码 saved[key].trim() 遇到数字直接 TypeError，被 app.js 的 catch 接住后
  // 整页换成「启动失败」—— 真实的白屏。
  const numeric = boot({saved: {
    settingsVersion: 9,
    numScale: 120, numAlpha: 80, numGlowAlpha: 55, metroVolume: 60,
    autoPreview: 1, showCombo: 1, showNumbers: 1, numPerfectOnly: 1,
    numCorner: 1, longHoldCountdown: 1, showChordGlow: 1, firstMarker: 0,
    collapsed: 1,
  }});
  assert.doesNotThrow(() => numeric.A.bindEvents(), '数字型设置不得抛错');
  // 数字必须走和 "120" 完全一样的换算（120% → 1.2），不能被当成脏值丢掉
  assert.equal(numeric.A.numCfg.scale, 1.2);
  assert.equal(numeric.A.numCfg.alpha, 0.8);
  assert.equal(numeric.A.numCfg.glowAlpha, 0.55);
  assert.deepEqual(numeric.calls.setCollapsed, [true], '数字 1 必须读成「展开」');

  for (const flag of [true, false]) {
    const h = boot({saved: {settingsVersion: 9, collapsed: flag,
      showCombo: flag, showNumbers: flag, numCorner: flag,
      longHoldCountdown: flag, chordSound: flag}});
    assert.doesNotThrow(() => h.A.bindEvents(), `布尔型设置（${flag}）不得抛错`);
    assert.equal(h.controls.chordSound.checked, flag);
    // 布尔按存储约定折成 "1"/"0"：直接 String(true) 会得到 "true"，「开着」被读成关
    assert.deepEqual(h.calls.setCollapsed, [flag], `布尔 ${flag} 必须折成 ${flag ? '"1"' : '"0"'} 再比较`);
  }
});


test('已保存的音色和关闭状态在旧设置版本也保留', () => {
  for (const metroSound of ['', 'clap', 'cabinet']) {
    const h = boot({saved: {settingsVersion: '8', metroSound,
      autoPreview: '0', chordSound: '0', longHoldCountdown: '0'}});
    h.A.bindEvents();
    assert.equal(h.controls.metroSound.value, metroSound);
    assert.equal(h.controls.autoPreview.checked, false);
    assert.equal(h.controls.longHoldCountdown.checked, false);
    assert.equal(h.controls.chordSound.checked, false);
    assert.ok(!h.writes.some(write => write.key === 'chordSound'));
    assert.ok(!h.writes.some(write => write.key === 'metroSound'));
  }
});

test('切换同押独立音效会保存设置并更新排程', () => {
  const h = boot();
  h.A.bindEvents();
  for (const checked of [false, true]) {
    h.controls.chordSound.checked = checked;
    h.listeners['chordSound:change']();
    assert.equal(h.A.state.chordSound, checked);
  }
  assert.deepEqual(h.writes.filter(write => write.key === 'chordSound'),
    [{key: 'chordSound', value: '0'}, {key: 'chordSound', value: '1'}]);
  assert.equal(h.calls.prepareSfx, 2);
});

test('录制预设静音，ABC 试听链接不覆盖已保存设置', () => {
  const rec = boot({query: 'rec=1', saved: {autoPreview: '1', metroSound: 'taiko', longHoldCountdown: '1'}});
  rec.A.bindEvents();
  assert.equal(rec.controls.autoPreview.checked, false);
  assert.equal(rec.controls.metroSound.value, '');
  assert.equal(rec.controls.longHoldCountdown.checked, false);
  assert.equal(rec.controls.longHoldCountdown.disabled, true);
  const abc = boot({query: 'sfx=abc', saved: {metroSound: 'cabinet'}});
  abc.A.bindEvents();
  assert.equal(abc.controls.metroSound.value, 'abc');
  assert.ok(!abc.writes.some(write => write.key === 'metroSound'));
});
