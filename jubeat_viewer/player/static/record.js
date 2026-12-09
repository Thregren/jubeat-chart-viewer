/**
 * 录制模式（`?rec=1`）—— 逐帧录制脚本（tools/rec）专用的一层薄封装。
 *
 * 三件事，按执行顺序：
 *   1. 预设：在 app.js 之前把 marker / 速度 / 三个显示开关 / 静音写进 localStorage，
 *      保证画面参数一致，且不受本机历史设置影响；
 *   2. 版面：把「歌曲信息 + 4×4 面板」搬进固定像素的卡片 `#recCard`（样式见 record.css），
 *      曲库 / 控制条等界面元素不参与录制，物量条沿用播放器最新版；
 *   3. 接口：暴露 `window.__rec`（契约见文件末尾）。
 *
 * 画面完全由时间决定：setFrameTime(t) 把画面时间钉在 t，seekTo(t) 按 t 重建连击 /
 * 闪灯 / 长押 / marker —— 所以录 60fps 并不需要真的跑 60fps。
 */
(function () {
  "use strict";

  const query = new URLSearchParams(location.search);
  if (query.get("rec") !== "1") return;

  /** app.js 启动时读这个标记：录制模式不加载音源（画面时间由录制脚本给定） */
  window.__recActive = true;
  const video = query.get("video") === "1" && window.frameElement?.jubeatVideoSelection;
  if (video) window.__recVideo = video;

  // 成片构图：类横屏（4:3 宽扁），尺寸由录制脚本通过 rw / rh 传进来，缺省与
  // tools/rec/record.mjs 的 --card-w / --card-h 一致。
  const size=(value,fallback)=>Number.isInteger(Number(value))&&Number(value)>=240&&Number(value)<=7680?Number(value):fallback;
  let CARD_W=size(query.get('rw'),1440),CARD_H=size(query.get('rh'),1080);
  if(CARD_W*CARD_H>16*1024*1024){CARD_W=1440;CARD_H=1080;}
  // 固定构图按目标画幅同比例布局，Canvas 也按实际尺寸绘制；不是先画大图再缩片。
  const LAYOUT_SCALE = Math.min(CARD_W / 1830, CARD_H / 1372);

  // ── 1. 录制预设（必须早于 app.js：它一启动就读这些键）──────────────
  const PRESET = {
    settingsVersion: "8",                 // 低于 2 时 app.js 会强制覆盖连击 / 序号开关；
                                          // 也必须 ≥ 8，否则启动时会把 marker 键清掉、
                                          // 并把下面钉死的 numCorner 当成「旧默认」忽略
    marker: query.get("marker") || "tm0004",   // 官方设计 id（缺省 = #04 快门）
    showCombo: "1",
    firstMarker: query.get("firstMarker") === "0" ? "0" : "1",
    showNumbers: "1",
    // 序号外观固定成默认值：录制机器上残留的滑杆设置不能影响成片
    numScale: "100",
    numAlpha: "100",
    numColor: "#ffffff",                  // 序号颜色也钉死，成片不受录制机历史设置影响
    numGlowAlpha: "70",                   // 与播放器最新版默认光晕透明度一致
    numCorner: "1",                       // 序号放右下角
    longHoldCountdown: "0",               // 录制成片不改变原有画面
    showChordGlow: "1",
    chordGlowStyle: "frame",              // 同押高亮样式：加粗面板框
    chordGlowPair: "4",                   // 高亮配色：天蓝 / 玫红（GLOW_PAIRS[4]）
    metroSound: "",                       // 录制页不出声：音轨由录制脚本离线合成
    collapsed: "1",
  };
  const settings = Object.entries({ ...PRESET, ...video?.appearance }).map(([key, value]) => [`jubeat.${key}`, value]);
  if (video) {
    // 导出 iframe 与播放器同源，预设只在该 iframe 内生效。
    const map = new Map(settings);
    window.__recSettings = {
      getItem: key => map.get(key) ?? null,
      setItem: (key, value) => map.set(key, value),
      removeItem: key => map.delete(key),
    };
  } else {
    try {
      for (const [key, value] of settings) localStorage.setItem(key, value);
    } catch (_) {
      /* 保留逐帧录制入口原有的偏好写入行为。 */
    }
  }

  // ── 2. 小工具 ──────────────────────────────────────────────────
  const raf = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** 轮询等条件成立：页面各块都是异步就绪的，别拿固定 sleep 赌 */
  async function waitUntil(what, ok, timeoutMs) {
    const t0 = Date.now();
    for (;;) {
      if (ok()) return;
      if (Date.now() - t0 > timeoutMs) throw new Error(`等待${what}超时`);
      await sleep(100);
    }
  }

  /** 等一张图加载完：没 src / 已加载 / 出错都算「完」，避免录制卡住 */
  function waitImage(img, timeoutMs = 4000) {
    if (!img || !img.getAttribute("src")) return Promise.resolve();
    if (img.complete) return Promise.resolve();
    return new Promise((resolve) => {
      // load / error / 超时三条路竞争同一个 done；谁先到都顺手把监听器和
      // timer 收掉，避免超时后还挂着监听器、timer 也不回收。
      let timer;
      const done = () => {
        clearTimeout(timer);
        img.removeEventListener("load", done);
        img.removeEventListener("error", done);
        resolve();
      };
      img.addEventListener("load", done);
      img.addEventListener("error", done);
      timer = setTimeout(done, timeoutMs);
    });
  }

  /** 读信息栏文本：统计值以播放器渲染出来的为准 */
  const statText = (id) => {
    const el = document.getElementById(id);
    return el ? el.textContent.trim() : "";
  };

  let cardEl = null;
  let frozen = false;

  // ── 3. 版面：把歌曲信息 + 面板收进固定尺寸卡片 ────────────────────
  function buildCard() {
    if (cardEl) return cardEl;
    const nowPlaying = document.querySelector(".now-playing");
    const panelStage = document.querySelector(".panel-stage");
    if (!nowPlaying || !panelStage) return null;

    const card = document.createElement("div");
    card.id = "recCard";
    card.style.width = `${CARD_W}px`;
    card.style.height = `${CARD_H}px`;
    document.documentElement.style.setProperty("--rec-scale", String(LAYOUT_SCALE));
    const side = nowPlaying.querySelector(".np-side");
    const densityWrap = document.getElementById("densityWrap");
    const stats = nowPlaying.querySelector(".stat-row");
    if (side && densityWrap && video?.layers?.density !== false) side.append(densityWrap);
    if (video) {
      const main = nowPlaying.querySelector(".np-main");
      const title = main.querySelector("h2");
      const names = document.createElement("div");
      names.className = "rec-names";
      title.before(names);
      names.append(title, main.querySelector(".np-artist"));
      main.append(stats);
      if (video.layers?.timeline !== false) side.append(document.getElementById("timelineWrap"));
      card.classList.add("stage", "rec-video");
    } else {
      for (const id of ["statNotes", "statHolds", "statBpm", "statTime"]) {
        const stat = document.getElementById(id)?.closest(".stat");
        if (stat) stats.append(stat);
      }
    }
    window.JubeatApp.density.cropSides = true;
    card.append(nowPlaying, panelStage);
    document.documentElement.classList.add("rec");   // record.css 靠这个类藏掉其余 UI
    document.body.append(card);
    cardEl = card;
    return card;
  }

  function fitVideoNames() {
    const names = cardEl.querySelector(".rec-names");
    const title = names.querySelector("h2");
    const artist = names.querySelector(".np-artist");
    const fits = () => names.scrollHeight <= names.clientHeight && names.scrollWidth <= names.clientWidth;
    if (fits()) return;
    let low = 0, high = 1;
    const resize = scale => {
      title.style.fontSize = (52 * LAYOUT_SCALE * scale) + "px";
      artist.style.fontSize = (17 * scale) + "px";
    };
    for (let i = 0; i < 12; i++) {
      const scale = (low + high) / 2;
      resize(scale);
      if (fits()) low = scale;
      else high = scale;
    }
    resize(low);
  }

  /** 当前 marker 设计的逐帧贴图是否全部解码完 —— 没完就录会缺 marker */
  function markerImagesReady() {
    const player = window.__player;
    if (!player || !player.markerCfg || !player.markerCfg.design) return false;
    const images = [...player.markerCfg.images.values()];
    return images.length > 0 && images.every((img) => img.complete && img.naturalWidth > 0);
  }

  // ── 4. 生命周期与自检 ────────────────────────────────────────────
  /** 等曲库 / 谱面 / marker 就位 → 摆卡片 → 重新量尺寸 → 等字体与封面 */
  async function ready(timeoutMs = 180000) {
    if (video) {
      await window.JubeatApp?.main?.();
      if (!window.__player?.state.notes.length) throw new Error("录制谱面加载失败");
      if (!buildCard()) throw new Error("页面结构不对：找不到 .now-playing / .panel-stage");
      await Promise.all([
        document.fonts?.ready.catch(() => {}),
        waitImage(document.getElementById("cover")),
        window.JubeatApp.prepareVideoMarkers(),
      ]);
      fitVideoNames();
      window.__player.layoutCanvas();
      window.JubeatApp.layoutDensity();
      return info();
    }
    await waitUntil("谱面", () => {
      const player = window.__player;
      return !!(player && player.state.notes.length && player.state.duration > 0
        && player.markerCfg.design);
    }, timeoutMs);

    if (!buildCard()) throw new Error("页面结构不对：找不到 .now-playing / .panel-stage");

    // 卡片换了位置和尺寸：canvas 尺寸与 padRects 都得重新量
    await raf();
    window.__player.layoutCanvas();
    window.JubeatApp.layoutDensity();

    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch (_) { /* 字体加载失败不影响录制 */ }
    }
    if (document.getElementById("cover")) await waitImage(document.getElementById("cover"));
    await waitUntil("marker 素材", markerImagesReady, 10000);

    window.__player.layoutCanvas();
    window.JubeatApp.layoutDensity();
    await raf();
    await raf();
    return info();
  }

  /**
   * 本段录制需要的全部信息。
   *
   * hits 里每批 note 带离线合成用的节奏档位 kind（normal / sixteenth），
   * 判定规则和播放器共用 core.hitSoundKind；a 字段保留以兼容旧离线合成脚本，
   * 恒为 0（不再有重音档）。同押只出一发，不然 4 押会叠 4 下。
   */
  function info() {
    const player = window.__player;
    const state = player.state;
    const rect = cardEl
      ? cardEl.getBoundingClientRect()
      : { left: 0, top: 0, width: CARD_W, height: CARD_H };

    const hits = [];
    let lastT = -Infinity;
    const Core = window.JubeatCore;
    for (const note of state.notes) {
      if (note.t - lastT < 1e-4) continue;      // 同一批同押，只留一发（阈值同 core.numberNotes）
      lastT = note.t;
      const kind = Core.hitSoundKind(note.beat, { chord: note.groupSize > 1, chordSound: !!video });
      hits.push({ t: note.t, a: 0, kind });
    }

    const song = state.song || {};
    return {
      song: {
        id: song.id || null,
        title: song.title || "",
        artist: song.artist || "",
        version: song.version || "",
        charts: song.charts || [],
      },
      chart: state.chart
        ? { code: state.chart.code, level: state.chart.level, label: state.chart.label }
        : null,
      duration: state.duration,
      baseOffset: state.baseOffset || 0,
      hits,
      marker: player.markerCfg.design ? player.markerCfg.design.id : null,
      clip: {
        x: rect.left + window.scrollX,
        y: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      stats: {
        bpm: statText("statBpm"),
        notes: statText("statNotes"),
        holds: statText("statHolds"),
        time: statText("statTime"),
      },
    };
  }

  /**
   * 把画面定格到谱面时间 t。
   *
   * setFrameTime(t) 把画面时间钉在 t（不看音频时钟），seekTo(t) 顺带把连击 / 闪灯 /
   * 长押状态重建一遍，渲染循环下一帧就按 t 画出来。等这一帧画完再返回，
   * 外部截图拿到的就是「暂停在 t 那一刻」的画面。
   *
   * 返回 true = 这一帧真的画出去了（screencast 会推一张新图）；
   * 返回 false = 页面判定画面没变、这一帧没画，调用方直接沿用上一帧即可。
   * 只有 `?pg=1`（按需重画）下才可能出现 false。
   */
  async function renderAt(t, clock = null) {
    const A = window.JubeatApp;
    const sourceAudioT = Number(clock?.sourceAudioT);
    const next = clock && Number.isFinite(sourceAudioT)
      ? { sourceAudioT, from: Number.isFinite(clock.from) ? clock.from : null } : null;
    if (JSON.stringify(A.firstMarkerClock) !== JSON.stringify(next)) {
      A.firstMarkerClock = next;
      if (A.els.firstMarker.checked) A.requestPaint();
    }
    const app = window.JubeatApp;
    const c0 = app && app.paintCount != null ? app.paintCount : null;
    window.__player.setFrameTime(Number(t));
    window.__player.seekTo(Number(t));
    // Synchronous screenshots request a fresh compositor frame themselves. Drive
    // the existing renderer at the exact chart time instead of waiting for two
    // display vsyncs first. Never use this path with asynchronous screencast.
    if (clock?.direct && app && typeof app.updateFrame === "function") {
      cancelAnimationFrame(window.__player.state.raf);
      window.__player.state.raf = 0;
      app.updateFrame(performance.now());
      return c0 == null || app.paintCount !== c0;
    }
    await raf();
    if (c0 == null) return true;          // 老页面没有计数：按「已经画了」处理
    // 极端情况下这一帧可能被合并掉（同一个 vsync 里又排了一次 updateFrame）。
    // 再等两帧确认；确实是「本来就该静止」才回 false，让录制端直接沿用上一帧，
    // 而不是白等 grabScreencast 的超时。
    for (let k = 0; k < 2 && app.paintCount === c0; k++) await raf();
    const painted = app.paintCount !== c0;
    // rAF 回调结束才提交本轮 Canvas；再跨一个完整绘制周期，确保合成器已接收
    // 本时刻的面板和物量图。推帧的时间戳只说明编码/交换时间，不能证明内容已提交。
    if (painted) await raf();
    return painted;
  }

  /**
   * 重新量一次卡片位置 / 画布尺寸，返回最新的 info()。
   *
   * 录制脚本在两种情况下会调它：
   *   1. 刚 ready() 之后 —— 字体 / 封面 / 滚动条可能让卡片再挪一次位；
   *   2. 截到空白帧时 —— 卡片挪位后旧 clip 就只截到空白了。
   */
  async function remeasure() {
    await raf();
    window.__player.layoutCanvas();
    window.JubeatApp.layoutDensity();
    await raf();
    await raf();
    return info();
  }

  /**
   * 停掉播放器的 rAF 循环，之后画面只由 renderAt() 显式驱动。
   * 每帧少等一个 vsync（约 16ms），代价是页面不再自己重画 —— 只在逐帧录制里用。
   */
  function freeze() {
    if (frozen) return;
    frozen = true;
    cancelAnimationFrame(window.__player.state.raf);
    window.__player.state.raf = 0;
  }

  /** 自检：画完之后播放器状态到底落在哪一刻 */
  function debug() {
    const player = window.__player;
    const canvas = document.getElementById("markerCanvas");
    const load = player.loadState ? player.loadState() : {};
    return {
      t: player.state.lastTimeText,
      combo: player.state.combo,
      notes: player.state.notes.length,
      duration: player.state.duration,
      playing: !!player.state.playing,
      backend: load.mode,
      hasBuffer: !!load.hasBuffer,
      marker: player.markerCfg.design ? player.markerCfg.design.id : null,
      canvas: canvas
        ? { cssW: canvas.style.width, cssH: canvas.style.height, w: canvas.width, h: canvas.height }
        : null,
      padRect0: player.state.padRects[0] || null,
      frozen,
    };
  }

  /**
   * 给录制脚本的接口（tools/rec/record.mjs 就按这个调用）：
   *
   *   ready()      等页面就绪（谱面 / marker / 字体 / 封面），返回 info()
   *   info()       本段录制需要的信息：曲目、时长、打点音、截图区域、信息栏数值
   *   renderAt(t)  把画面定格到谱面时间 t，画完一帧才返回；
   *                返回值表示这一帧画没画（false = 沿用上一帧）
   *   freeze()     停掉播放器 rAF 循环（只用于逐帧录制，刷新页面即恢复）
   *   debug()      自检：画面到底停在哪一刻
   */
  window.__rec = { ready, info, renderAt, remeasure, freeze, debug };
})();
