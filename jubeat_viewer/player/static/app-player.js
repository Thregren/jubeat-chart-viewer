/* jubeat 谱面确认 — 第 6 层 · 播放：WebAudio / <audio> 两种后端、音源加载进度、seek / play / pause */
(() => {
  "use strict";

  const A = (window.JubeatApp = window.JubeatApp || {});

  // —— 更早那层提供的接口 ——
  const { QUERY, els, state, audioUrl, fmtTime, fmtBytes, computeDuration, toast, sfxReset, setPlaying,
     density, buildDensity, drawDensity, rebuildVisualState } = A;

  // —— transport ——
  //
  // 播放后端有两种，优先 WebAudio：
  //
  //   webaudio：换歌时把音源解码成 AudioBuffer，seek = 换一个 BufferSource 从指定
  //             offset 起播（采样级精确、没有媒体管线重建），音乐和打点音挂同一条
  //             输出总线 → 画面 / 打点音 / 音乐三者同一个时钟、同一个输出延迟。
  //             （试过把 <audio> 用 MediaElementAudioSourceNode 接进来，但它在 seek
  //              之后有速率怪癖会把音乐放快，所以不用那条路。）
  //   element ：变速时以 preservesPitch 保持音调；解码失败或 ?media=1 也走媒体直出。
  //
  // 想排查对拍问题：?debug=1 会在左下角显示 chart / audio / 后端 / 输出峰值；
  // 输出峰值（out）恒为 0 就说明声音没送到输出。

  const transport = A.services.register('audio', new window.JubeatServices.AudioTransport(window.JubeatRuntime));
  const backend = transport.backend;
  const FORCE_MEDIA = QUERY.get("media") === "1";
  const NATIVE_FALLBACK = !!A.mediaCompatibility?.nativeFallback;
  const nav = globalThis.navigator;
  const chromium = nav?.userAgentData?.brands?.some(({brand}) => brand === 'Chromium');
  const ios = /iPhone|iPad|iPod/.test(nav?.userAgent || "")
    || (nav?.platform === "MacIntel" && nav.maxTouchPoints > 1);
  // ?outms=NN（毫秒）手动标定输出延迟，只在 IIFE 顶层解析一次；?outms=0 关闭补偿。
  // 无效值（非数字 / 越出 0~300）视为不覆盖，回退到 AudioContext 的实测延迟。
  const OUT_MS_OVERRIDE = (() => {
    if (!QUERY.has("outms")) return null;
    const ms = Number(QUERY.get("outms"));
    return Number.isFinite(ms) && ms >= 0 && ms <= 300 ? ms / 1000 : null;
  })();

  // 输出总线：音乐和打点音都接到这里 → 同一条输出、同一个延迟；
  // 顺带挂一个分析器，`?debug=1` 时能直接看到「到底有没有声音送到输出」。
  let masterBus = null;
  let masterAnalyser = null;
  let masterSamples = null;

  function master() {
    if (!A.audioCtx) return null;
    if (!masterBus) {
      masterBus = A.audioCtx.createGain();
      masterAnalyser = A.audioCtx.createAnalyser();
      masterAnalyser.fftSize = 512;
      masterBus.connect(masterAnalyser);
      masterAnalyser.connect(A.audioCtx.destination);
    }
    return masterBus;
  }

  /** 输出上当前的信号峰值（0~128）：调试用，确认声音真的出去了 */
  function masterPeak() {
    if (!masterAnalyser) return -1;
    if (!masterSamples || masterSamples.length !== masterAnalyser.fftSize) {
      masterSamples = new Uint8Array(masterAnalyser.fftSize);
    }
    const buf = masterSamples;
    masterAnalyser.getByteTimeDomainData(buf);
    let p = 0;
    for (const v of buf) p = Math.max(p, Math.abs(v - 128));
    return p;
  }

  const audioSession = transport.session;
  let cancelSeekCompletion = null;
  let pendingPlaybackResume = null;
  let pendingBufferPlay = 0;
  let pendingElementPlay = 0;
  let pendingRateSeek = null; // Audio seconds, including the intro before chart time zero.
  let pausedSource = null;
  // Browsers may retain the old media element's readyState briefly after load().
  // Do not treat that state as readiness for the source we just assigned.
  let elementSourcePending = false;

  function playbackActive() {
    return Boolean(
      state.playing || !els.audio.paused
      || (pendingPlaybackResume && audioSession.current(pendingPlaybackResume.generation))
      || (pendingBufferPlay && audioSession.current(pendingBufferPlay))
      || (pendingElementPlay && audioSession.current(pendingElementPlay))
    );
  }

  function stopBufferSource() {
    cancelSeekCompletion?.(); cancelSeekCompletion=null;
    pendingElementPlay = 0;
    transport.stop();
  }

  // —— 音源加载进度 ——
  //
  // 换歌时整首音源要从服务器下下来（慢网下这是最耗时间的一步），这期间 <audio>
  // 是播不动的。以前界面上没有任何反馈，看着就像按钮坏了，所以把「还差多少」显式画出来。
  //
  // 进度有两个来源，谁靠前用谁：
  //   1. prepareBuffer() 整首下载的字节数 —— WebAudio 后端要用，通常是大头
  //   2. <audio> 自己的 buffered 区间 —— element 后端（?media=1）或解码失败时的退路
  const FETCH_PROGRESS_INTERVAL = 100;
  let fetchProgressTimer = 0;
  const audioLoad = {
    pending: false,     // 已在加载，但音源还没开始下（比如还在读谱面 json）
    pendingLabel: "加载中",
    fetching: false,    // prepareBuffer 正在整首下载
    decoding: false,    // 下载完了，正在解码成 AudioBuffer
    fetchTotal: 0,      // 字节；0 = 服务器没给 Content-Length
    fetchDone: 0,
    buffering: false,   // <audio> 正在等数据（播放中途卡住也会置上）
    visible: false,
    hideTimer: 0,
    lastLabel: "",
    lastPct: -2,
    lastText: "",
  };

  /** <audio> 已经缓冲到哪了（0~1）；拿不到时长就返回 -1 */
  function mediaBufferedRatio() {
    const el = els.audio;
    const dur = el.duration;
    if (!Number.isFinite(dur) || dur <= 0) return -1;
    let end = 0;
    try {
      for (let i = 0; i < el.buffered.length; i++) end = Math.max(end, el.buffered.end(i));
    } catch (_) {
      return -1;
    }
    return Math.max(0, Math.min(1, end / dur));
  }

  /** 当前这首歌准备好了多少（0~1）；-1 = 还估不出来 */
  function loadRatio() {
    if (audioLoad.pending || audioLoad.fetching) {
      return audioLoad.fetchTotal > 0 ? audioLoad.fetchDone / audioLoad.fetchTotal : -1;
    }
    if (audioLoad.decoding) return 1;
    return mediaBufferedRatio();
  }

  /**
   * 进度条要不要显示。
   * 注意不能拿「mediaBufferedRatio() < 1」当条件：一首两分钟的歌几乎不会整首缓冲完，
   * 那样进度条会一直挂在那儿。只在真的在等数据时才显示。
   */
  function loadBusy() {
    if (waitingForStartupBuffer() || (state.chart && A.firstMarkerPending?.())) return true;
    if (audioLoad.fetching || audioLoad.decoding) return true;
    // pending 只是「还没拿到能播的数据」；只要现在能立刻出声，它就该让位
    if (audioLoad.pending && !playbackLoaded()) return true;
    // 播放中卡住 / 点了播放还在等数据才算「缓冲中」。
    // 没在播的时候即使标志是脏的也不显示，免得转圈停不下来。
    return audioLoad.buffering && (state.playing || !els.audio.paused);
  }

  function setLoadVisible(on, busy = on) {
    // 音源或谱面未就绪时禁用播放；同首歌切难度失败时保留的音源也不能独自起播。
    const chartReady = !!state.chart && !!state._parsed;
    els.btnPlay.disabled = busy || !chartReady;
    els.btnPlay.title = busy ? "音源加载中…" : chartReady ? "播放/暂停 (Space)" : "请先选择有效谱面";
    if (audioLoad.visible === on) return;
    audioLoad.visible = on;
    els.loadRow.hidden = !on;
    els.btnPlay.classList.toggle("is-loading", on);
  }

  function renderLoadMeter() {
    const busy = loadBusy();
    const ratio = busy ? loadRatio() : 1;   // 收尾那一帧直接推到 100%

    let label = "音频加载";
    if (audioLoad.decoding) label = "音源解码";
    else if (busy && state.chart && A.firstMarkerPending?.() && playbackLoaded()) label = "Marker 加载";
    else if (audioLoad.pending) label = audioLoad.pendingLabel;
    else if (!audioLoad.fetching && audioLoad.buffering) label = "缓冲中";
    else if (!audioLoad.fetching) label = "音频缓冲";

    const pct = ratio < 0 ? -1 : Math.round(ratio * 100);
    const text = pct >= 0 ? `${pct}%` : (fmtBytes(audioLoad.fetchDone) || "…");
    if (label !== audioLoad.lastLabel) {
      audioLoad.lastLabel = label;
      els.loadLabel.textContent = label;
    }
    if (pct !== audioLoad.lastPct) {
      audioLoad.lastPct = pct;
      els.loadRow.classList.toggle("indeterminate", pct < 0);
      els.loadFill.style.width = pct < 0 ? "" : `${pct}%`;
      els.loadBar.setAttribute("aria-valuenow", String(pct < 0 ? 0 : pct));
    }
    if (text !== audioLoad.lastText) {
      audioLoad.lastText = text;
      els.loadPct.textContent = text;
      els.loadBar.setAttribute("aria-valuetext", text);
    }
  }

  // 音源没就绪的时候，物量条只把「里面的柱子和播放头」收起来，外框留着：
  // The chart can be inspected while the independent audio request buffers.
  function setDensityReady(ready) {
    if (density.placeholder === !ready) return;
    density.placeholder = !ready;
    density.baseReady = false;
    drawDensity(currentMediaTime());
  }

  function clearFetchProgressTimer() {
    if (!fetchProgressTimer) return;
    clearTimeout(fetchProgressTimer);
    fetchProgressTimer = 0;
  }

  /** 重新算一遍：该显示就显示，加载完了先亮个 100% 再淡出，别闪一下就没了 */
  function updateLoadMeter() {
    clearFetchProgressTimer();
    const busy = loadBusy();
    setDensityReady(Boolean(state.chart && state._parsed));
    if (busy) {
      clearTimeout(audioLoad.hideTimer);
      audioLoad.hideTimer = 0;
      setLoadVisible(true);
      renderLoadMeter();
      return;
    }
    if (!audioLoad.visible) { setLoadVisible(false); return; }
    // Keep the completion indicator visible without delaying playback.
    setLoadVisible(true, false);
    if (audioLoad.hideTimer) return;
    renderLoadMeter();
    audioLoad.hideTimer = setTimeout(() => {
      audioLoad.hideTimer = 0;
      if (loadBusy()) {
        updateLoadMeter();
        return;
      }
      setLoadVisible(false);
      audioLoad.lastLabel = "";
      audioLoad.lastPct = -2;
      audioLoad.lastText = "";
    }, 500);
  }

  /** 只清下载 / 解码的计数，保留「用户已经点了播放」这类交互状态 */
  function resetFetchProgress() {
    clearFetchProgressTimer();
    audioLoad.pending = false;
    audioLoad.fetching = false;
    audioLoad.decoding = false;
    audioLoad.fetchTotal = 0;
    audioLoad.fetchDone = 0;
    audioLoad.lastLabel = "";
    audioLoad.lastPct = -2;
    audioLoad.lastText = "";
  }

  /** 换歌 / 换难度：进度归零重来（这次点击已经不算数了） */
  function resetLoadMeter() {
    resetFetchProgress();
    audioLoad.buffering = false;
  }

  const audioRequests = transport.requests;
  function clearElementSource() {
    const el = els.audio;
    elementSourcePending = false;
    if (!el.dataset.src) return;
    el.pause();
    el.removeAttribute("src");
    delete el.dataset.src;
    el.load();
  }

  function cancelAudioLoad() {
    clearStreamedSong();
    clearSeekStream();
    clearFetchProgressTimer();
    clearElementSource();
    transport.cancel();
  }
  function releaseDecodedAudio() {
    stopBufferSource();
    backend.buf = null;
    backend.mode = "element";
    (A.metrics ??= {}).audioPCMBytes = 0;
  }
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) rememberBackgroundAudio();
    else cancelAudioLoad();
  });

  function preservePitch() {
    const el = els.audio;
    let supported = false;
    for (const key of ["preservesPitch", "webkitPreservesPitch", "mozPreservesPitch"]) {
      if (key in el) { el[key] = true; supported = true; }
    }
    return supported;
  }

  // UI selection is the intent; the media element is authoritative while it runs.
  // Recording and paused previews retain the selected animation speed.
  function effectivePlaybackRate() {
    if (forcedMediaTime != null || !state.playing) return Number(els.rate.value) || 1;
    return backend.mode === 'element' ? (els.audio.playbackRate || 1) : (backend.rate || 1);
  }

  function selectedRate() {
    const rate = Number(els.rate.value) || 1;
    if (rate !== 1 && !preservePitch()) {
      els.rate.value = "1";
      toast("当前浏览器不支持保持音调变速，请更新浏览器", true);
      return 1;
    }
    return rate;
  }

  function refreshChartDuration() {
    const dur = computeDuration(state._parsed);
    if (Math.abs(dur - (state.duration || 0)) > 0.01) {
      state.duration = dur;
      els.statTime.textContent = fmtTime(dur);
      els.timeTotal.textContent = fmtTime(dur);
      buildDensity();
    }
  }

  /**
   * WebAudio 不能保音调变速，所以一首歌第一次变速时只交接一次到媒体后端。
   * 交接后（包括切回 1x）都留在媒体后端，后续倍率直接改 playbackRate；
   * 不再反复 load()/重设 currentTime，避免旧源的异步事件把位置覆盖掉。
   */
  function applyPlaybackRate() {
    const rate = selectedRate();
    if (backend.mode === 'webaudio' && rate !== 1 && backend.buf && backend.url) {
      const pos = rawAudioTime();
      const wasPlaying = playbackActive();
      pause();
      backend.mode = "element";
      backend.rate = rate;
      pendingSeek = null;
      pendingRateSeek = pos;
      loadElementSource(backend.url);
      backend.buf = null;
      if (A.metrics) A.metrics.audioPCMBytes = 0;
      if (wasPlaying) resumeAfterSeek();
    } else if (backend.mode === "element") {
      // The source may still be loading after the first handoff. Keep its
      // pending position untouched; loadedmetadata will apply the final rate.
      resetMediaClock();
      preservePitch();
      els.audio.playbackRate = rate;
      backend.rate = rate;
      sfxReset();
      A.requestPaint();
      return;
    }
    sfxReset();
    A.requestPaint();
  }

  /**
   * <audio> 自己的缓冲状态：换歌首播、播放中途卡住都会走到这里。
   * 只在 bindEvents() 里挂一次，不是每首歌都重新挂。
   */
  function bindLoadEvents() {
    const el = els.audio;
    el.addEventListener("loadedmetadata", () => {
      if (backend.mode === 'element' && el.dataset.src === backend.url) {
        elementSourcePending = false;
        if (el.preload === "metadata" && streamStartup?.url !== backend.url) audioLoad.pending = false;
        preservePitch();
        el.playbackRate = selectedRate();
        backend.rate = el.playbackRate;
      }
      // 慢网下谱面可能已经先显示出来了（当时只按谱面长度估的时长），元数据一到就修正
      if (state.song && state._parsed && el.dataset.src === audioUrl(state.song)) {
        refreshChartDuration();
      }
      flushPendingSeek();
      updateLoadMeter();
    });
    el.addEventListener('ratechange', () => {
      if (backend.mode !== 'element' || el.dataset.src !== backend.url) return;
      const nextRate = el.playbackRate || 1;
      backend.rate = nextRate;
      resetMediaClock();
      sfxReset();
    });
    el.addEventListener("progress", updateLoadMeter);
    const onReady = () => {
      audioLoad.buffering = false;
      if (backend.mode === "element" && el.dataset.src === backend.url) {
        audioLoad.pending = false;
      }
      flushPendingSeek();
      updateLoadMeter();
    };
    el.addEventListener("canplay", () => {
      onReady();
      A.visitors?.event('audio_ready');
    });
    el.addEventListener("canplaythrough", onReady);
    el.addEventListener("playing", () => {
      audioLoad.buffering = false;
      if (backend.mode === "element" && el.dataset.src === backend.url) {
        audioLoad.pending = false;
        // For an explicit play(), its promise performs this reset once.
        if (!pendingElementPlay) {
          resetMediaClock();
          if (!state.scrubbing) rebuildVisualState(renderMediaTime());
          sfxReset();
          adoptSeekBuffer();
        }
      }
      updateLoadMeter();
    });
    // 「缓冲中」只在**真的要出声**的时候才算数。
    // 预加载阶段的 <audio> 拿不到数据也会发 stalled / waiting（尤其它在跟整首下载
    // 抢带宽的时候），可那时候根本没人等它，算进去只会让播放按钮一直转圈 —— 之前就是这么卡的。
    const markBuffering = () => {
      if (!state.playing && els.audio.paused) return;
      audioLoad.buffering = true;
      updateLoadMeter();
    };
    el.addEventListener("waiting", markBuffering);
    el.addEventListener("stalled", markBuffering);
    el.addEventListener("pause", () => {
      if (!el.seeking) audioLoad.buffering = false;
      updateLoadMeter();
    });
    el.addEventListener("emptied", () => {
      audioLoad.buffering = false;
      updateLoadMeter();
    });
    el.addEventListener("error", () => {
      if (backend.mode === "element" && el.dataset.src === backend.url) {
        audioLoad.pending = false;
        toast("音源加载失败，请重新选择曲目重试", true);
      }
      A.visitors?.event('audio_error',{code:'media_error_'+(el.error?.code||0)});
      audioLoad.buffering = false;
      updateLoadMeter();
    });
  }

  // Ogg metadata may require a range request at EOF. The first canplay
  // can cover only one page while the browser reconnects for the next.
  let streamStartup = null;
  // A canplay event (or a range at EOF) does not imply a complete song.
  let streamedSong = null;
  function clearStartupBuffer() {
    clearTimeout(streamStartup?.timer);
    clearTimeout(streamStartup?.probe);
    streamStartup = null;
  }
  function clearStreamedSong() {
    clearStartupBuffer();
    streamedSong?.controller?.abort();
    streamedSong = null;
  }

  function completeMedia(el) {
    if (!Number.isFinite(el.duration) || el.duration <= 0) return false;
    const ranges = el.buffered;
    // AAC priming can leave a small leading gap. Internal holes are never OK.
    return ranges.length === 1 && ranges.start(0) <= 0.05 &&
      ranges.end(0) >= el.duration - 0.001;
  }

  async function finishStream(song) {
    if (song.controller) return;
    const controller = new AbortController();
    song.controller = controller;
    const timer = setTimeout(() => controller.abort(), 180000);
    try {
      const response = await fetch(song.url, {cache: "force-cache", signal: controller.signal});
      if (response.status !== 200) throw Error("Incomplete response");
      const bytes = await window.JubeatRuntime.readBytes(response, 16 * 1024 * 1024);
      if (song !== streamedSong || controller.signal.aborted) return;
      const length = Number(response.headers.get("content-length"));
      if (!bytes.byteLength || (length && !response.headers.get("content-encoding") &&
          length !== bytes.byteLength)) throw Error("Truncated audio");
      song.bytes = bytes;
      song.complete = true;
      if (seekStream) void prepareSeekBuffer();
      toast("音乐已完整加载，可以跳转了");
    } catch (_) {
      if (song === streamedSong && !song.complete) toast("音乐尚未完整加载，请稍后重试");
    } finally {
      clearTimeout(timer);
      song.controller = null;
    }
  }

  // Capture before the controls pause playback, clear A–B, or move the cursor.
  function guardChartJump(event) {
    const song = streamedSong;
    if (!song || song.complete || backend.url !== song.url ||
        backend.mode !== "element" || backend.objectUrl || A.mode?.ownsFrame) return;
    const node = event.target;
    const bar = node === els.densityCanvas || node?.id === "timelineCanvas";
    const jump = event.type === "pointerdown" ? bar && event.button === 0 :
      event.type === "keydown" ? bar && ["ArrowLeft","ArrowRight","Home","End"].includes(event.key) :
      node?.closest?.("#btnMemoPrevious, #btnMemoNext, #memoList .memo-measure");
    if (!jump) return;
    if (!elementSourcePending && completeMedia(els.audio)) {
      song.complete = true;
      if (seekStream) void prepareSeekBuffer();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    toast("音乐还在加载，完整加载后才能跳转。请稍后再试。");
    void finishStream(song);
  }
  for (const type of ["pointerdown", "keydown", "click"]) {
    document.addEventListener?.(type, guardChartJump, true);
  }

  let seekStream = null;
  function clearSeekStream() {
    seekStream?.controller?.abort();
    seekStream = null;
  }

  // Stream immediately. On the first scrub, prepare one bounded PCM copy.
  // Adopt the latest live playhead, never the target of an obsolete gesture.
  function adoptSeekBuffer() {
    const job = seekStream, el = els.audio;
    if (!job?.buffer || backend.mode !== "element" || backend.url !== job.url ||
        selectedRate() !== 1 || state.scrubbing || !state.playing || el.paused ||
        el.seeking || el.readyState < 3 || pendingElementPlay || pendingPlaybackResume ||
        A.audioCtx?.state !== "running" || A.mode?.ownsFrame || A.mode?.preferNativeAudio) return;
    backend.buf = job.buffer;
    // A running context starts synchronously. Leave native playback alone
    // if source creation fails; never silence it before the new source starts.
    startBufferAt(el.currentTime).catch(() => {});
    if (!backend.src) { backend.buf = null; return; }
    backend.mode = "webaudio";
    A.metrics.audioPCMBytes = backend.buf.length * backend.buf.numberOfChannels * 4;
    clearSeekStream();
    el.pause();
    audioLoad.buffering = false;
    resetMediaClock();
    rebuildVisualState(renderMediaTime());
    sfxReset();
    updateLoadMeter();
  }

  async function prepareSeekBuffer() {
    const job = seekStream, info = state.song?.audioInfo;
    if (!job || job.controller || backend.mode !== "element" || backend.url !== job.url ||
        !info || !state.song?.assets?.audio || info.channels !== 2 || selectedRate() !== 1 ||
        A.mode?.ownsFrame || A.mode?.preferNativeAudio || audioSession.decodeBlocked) return;
    const service = window.JubeatServices;
    const budget = service.pcmBudget(nav?.deviceMemory);
    if (service.pcmBytes({...info, sampleRate: Math.max(48000, info.sampleRate)}) > budget) return;
    const controller = new AbortController();
    job.controller = controller;
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const ctx = A.audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state !== "running") ctx.resume().catch(() => {});
      let bytes = streamedSong?.bytes;
      if (!bytes) {
        const res = await fetch(job.url, {cache: "force-cache", signal});
        if (res.status !== 200) return;
        bytes = await window.JubeatRuntime.readBytes(res, 8 * 1024 * 1024);
      } else {
        streamedSong.bytes = null;
      }
      const header = job.m4a ? catalogAACHeader(bytes, info) : service.audioHeader(bytes);
      if (!Number.isFinite(header.duration) || service.pcmBytes({
        duration: Math.max(info.duration, header.duration),
        sampleRate: Math.max(ctx.sampleRate, info.sampleRate), channels: header.channels || 8
      }) > budget) return;
      const buffer = await audioSession.decode(() => signal.aborted ? null : ctx.decodeAudioData(bytes), {signal});
      if (!buffer || signal.aborted || seekStream !== job || selectedRate() !== 1 ||
          buffer.length * buffer.numberOfChannels * 4 > budget) return;
      job.buffer = buffer;
      adoptSeekBuffer();
    } catch (_) {
      // Native playback remains available on network or decoder failure.
    } finally {
      clearTimeout(timeout);
      if (!job.buffer) job.controller = null;
    }
  }
  function waitingForStartupBuffer() {
    const gate = streamStartup;
    if (!gate) return false;
    const el = els.audio;
    if (backend.url !== gate.url || !el.paused || el.error) {
      clearStartupBuffer();
      return false;
    }
    if (el.readyState < 2) return false;
    if (el.dataset.src === gate.url) {
      const pos = el.currentTime;
      // With HAVE_ENOUGH_DATA, the browser expects sustained playback.
      // Still require a contiguous head buffer, independently of the range at EOF.
      const headroom = el.readyState >= 4 ? 3 : 8;
      const target = Math.min(pos + headroom, el.duration - 0.05);
      const ranges = el.buffered;
      let ready = false;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= pos + 0.05 && ranges.end(i) >= target) ready = true;
      }
      if (!ready) {
        // Some browsers suspend preloading until a user gesture.
        gate.timer ??= setTimeout(() => {
          if (streamStartup === gate) { clearStartupBuffer(); updateLoadMeter(); }
        }, 8000);
        // Buffered ranges can advance between the browser's progress events.
        if (el.readyState >= 3 && !document.hidden) {
          gate.probe ??= setTimeout(() => {
            gate.probe = null;
            if (streamStartup === gate && !waitingForStartupBuffer()) updateLoadMeter();
          }, 64);
        }
        return true;
      }
    }
    clearStartupBuffer();
    return false;
  }

  /** 变速、解码失败或 ?media=1 时启动 <audio>；已下载的音频通过 Blob 复用。 */
  function loadElementSource(url, stream = false, markerReady = null) {
    if (backend.url !== url) return;
    clearStartupBuffer();
    resetFetchProgress();
    elementSourcePending = true;
    audioLoad.pendingLabel = "音频加载";
    audioLoad.pending = true;
    updateLoadMeter();
    els.audio.preload = !markerReady && (stream || backend.objectUrl) ? "auto" : "metadata";
    preservePitch();
    els.audio.playbackRate = selectedRate();
    backend.rate = els.audio.playbackRate;
    els.audio.src = backend.objectUrl || url;
    els.audio.dataset.src = url;
    els.audio.currentTime = 0;
    els.audio.load();
    if (!stream) return;
    streamStartup = {url};
    const song = {url};
    streamedSong = song;
    if (markerReady) {
      const resumePreload = () => {
        if (streamedSong === song && els.audio.dataset.src === url) els.audio.preload = "auto";
      };
      void markerReady.then(resumePreload, resumePreload);
    }
  }

  /** 音源是不是已经到齐、可以立刻出声了 */
  function playbackLoaded() {
    if (backend.mode === "webaudio") return !!backend.buf;
    return elementMediaReady(3);           // HAVE_FUTURE_DATA
  }

  /** Read duration through the media pipeline before allocating PCM for legacy indexes. */
  async function audioInfo(url, request) {
    const saved = state.song?.audioInfo;
    if (Number.isFinite(saved?.duration) && saved.duration > 0) return saved;
    loadElementSource(url);
    return new Promise(resolve => {
      let timer;
      const done = () => {
        clearTimeout(timer); els.audio.removeEventListener('loadedmetadata', done);
        els.audio.removeEventListener('error', done); request.signal.removeEventListener('abort', done);
        const duration = els.audio.duration;
        resolve(Number.isFinite(duration) && duration > 0 ? {duration} : null);
      };
      els.audio.addEventListener('loadedmetadata', done);
      els.audio.addEventListener('error', done);
      request.signal.addEventListener('abort', done, {once:true});
      timer = setTimeout(done, 5000);
      if (elementMediaReady(1) || request.signal.aborted) done();
    });
  }

  // Accept only a single, bounded AAC track whose media duration agrees
  // with the catalog. Unsupported containers stay on native playback.
  function catalogAACHeader(bytes, info) {
    const view = new DataView(bytes);
    function box(parent, type) {
      let result;
      for (let i = parent.start; i + 8 <= parent.end;) {
        const size = view.getUint32(i);
        if (size < 8 || i + size > parent.end) throw Error("Invalid box");
        if (String.fromCharCode(...new Uint8Array(bytes, i + 4, 4)) === type) {
          if (result) throw Error("Duplicate box");
          result = {start: i + 8, end: i + size};
        }
        i += size;
      }
      if (!result) throw Error("Missing box");
      return result;
    }
    try {
      const root = {start: 0, end: view.byteLength};
      const media = box(box(box(root, "moov"), "trak"), "mdia");
      const time = box(media, "mdhd");
      if (time.end - time.start < 24 || view.getUint8(time.start) !== 0) return {};
      const duration = view.getUint32(time.start + 16) / view.getUint32(time.start + 12);
      const desc = box(box(box(media, "minf"), "stbl"), "stsd");
      if (view.getUint32(desc.start + 4) !== 1) return {};
      const sample = box({start: desc.start + 8, end: desc.end}, "mp4a");
      if (sample.end - sample.start < 28 || view.getUint16(sample.start + 16) !== 2 ||
          !Number.isFinite(duration) || Math.abs(duration - info.duration) > 1) return {};
      return {duration, channels: 2};
    } catch (_) {
      return {};
    }
  }

  /** 把音源解码成 AudioBuffer（换歌时调用；失败就继续用 <audio> 直出） */
  async function prepareBuffer(url, options = {}) {
    clearStreamedSong();
    clearSeekStream();
    pausedSource = null;
    const request = audioRequests.start(90000);
    const started = performance.now();
    const current = () => audioRequests.current(request) && backend.url === url;
    releaseDecodedAudio();
    transport.releaseObject();
    backend.url = url;
    pendingRateSeek = null;
    resetFetchProgress();
    // audioHeader cannot bound M4A PCM size. Stream it directly instead of
    // downloading the whole file only to hand a Blob to the same media element.
    const m4a = /\.m4a(?:[?#]|$)/i.test(url);
    const preciseAAC = QUERY.get("media") === "0";
    const catalogAAC = preciseAAC && m4a && state.song?.assets?.audio &&
      state.song.audioInfo?.channels === 2 && state.song.audioInfo.duration > 0 &&
      state.song.audioInfo.duration <= 240 && selectedRate() === 1 &&
      !FORCE_MEDIA && options.decode !== false && !A.mode?.preferNativeAudio;
    const streamM4a = m4a && !catalogAAC;
    // Keep the decoded backend available for local libraries and ?media=0.
    const streamOgg = globalThis.location?.protocol === "https:" &&
      QUERY.get("media") !== "0" && options.decode !== true &&
      /\.ogg(?:[?#]|$)/i.test(url) && !!els.audio.canPlayType?.('audio/ogg; codecs="opus"');
    const stream = streamM4a || streamOgg;
    if (stream || FORCE_MEDIA || (NATIVE_FALLBACK && !catalogAAC) || options.decode === false || A.mode?.preferNativeAudio || selectedRate() !== 1 || audioSession.decodeBlocked) {
      // ?media=1：故意的直出模式，进度交给 <audio> 自己报
      // A cancelled decoder may still be stuck inside the browser. New songs
      // can use native audio immediately instead of queueing another full file.
      if (stream && !FORCE_MEDIA && options.decode !== false &&
          (ios || (m4a && state.song?.audioInfo?.sampleRate === 44100))) seekStream = {url, m4a};
      // Chromium can read Ogg metadata in parallel, then buffer once the first Marker
      // is ready. Play still waits for both the Marker and a contiguous audio buffer.
      const markerReady = streamOgg && chromium && !ios && !FORCE_MEDIA && options.decode !== false &&
        !A.mode?.preferNativeAudio && A.firstMarkerPending?.() ? A.firstMarkerReady : null;
      loadElementSource(url, stream, markerReady);
      audioRequests.finish(request);
      return false;
    }
    audioLoad.pending = true;
    audioLoad.pendingLabel = '音频信息';
    updateLoadMeter();
    try {
      const memory = window.navigator?.deviceMemory;
      const budget = window.JubeatServices.pcmBudget(memory);
      const info = await audioInfo(url, request);
      if (!current()) return false;
      if (!info || window.JubeatServices.pcmBytes({...info, channels:info.channels || 2}) > budget) {
        loadElementSource(url); return false;
      }
      // Metadata probing must not leave another media download alongside fetch.
      clearElementSource();
      audioLoad.pending = false; audioLoad.fetching = true; updateLoadMeter();
      const res = await fetch(url, { cache: /(?:_hashed|\.[a-f0-9]{20}\.)/.test(url)?"force-cache":"default", signal: request.signal, priority: "high" });
      if (!res.ok) throw new Error(`音源读取失败（${res.status}）`);
      // 读完响应体，边读边报进度（total = 0 表示服务器没给 Content-Length）；
      // 返回的 ArrayBuffer 可以直接喂给 decodeAudioData。
      const bytes = await window.JubeatRuntime.readBytes(res, 64 * 1024 * 1024, (done, total) => {
        if (!current()) return;
        audioLoad.fetchDone = done;
        audioLoad.fetchTotal = total;
        // Coalesce chunks into one update, including when the stream stalls.
        if (!fetchProgressTimer) {
          fetchProgressTimer = setTimeout(() => {
            fetchProgressTimer = 0;
            if (current() && audioLoad.fetching) renderLoadMeter();
          }, FETCH_PROGRESS_INTERVAL);
        }
      });
      if (!current()) return;
      backend.objectUrl = URL.createObjectURL(new Blob([bytes], { type: res.headers.get("Content-Type")?.split(";")[0] || "audio/ogg" }));
      audioLoad.fetching = false;
      audioLoad.decoding = true;
      updateLoadMeter();
      A.audioCtx = A.audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const header = catalogAAC && bytes.byteLength <= 8 * 1024 * 1024
        ? catalogAACHeader(bytes, info)
        : window.JubeatServices.audioHeader(bytes);
      if(!Number.isFinite(header.duration)){loadElementSource(url);return false;}
      const estimate = window.JubeatServices.pcmBytes({...info, ...header, duration:Math.max(info.duration,header.duration),
        sampleRate: Math.max(info.sampleRate || 48000, A.audioCtx.sampleRate || 48000),
        channels: header.channels || info.channels || 8});
      if (estimate > budget) { loadElementSource(url); return false; }
      const wantsPCM=()=>options.decode!==false&&!A.mode?.preferNativeAudio&&selectedRate()===1;
      if(!wantsPCM()) {loadElementSource(url);return true;}
      const decode=audioSession.decode(()=>current()&&wantsPCM()?A.audioCtx.decodeAudioData(bytes):null, {signal: request.signal});
      const buf = await decode;
      if(!buf){if(current())loadElementSource(url);return false;}
      if(!wantsPCM()||buf.length*buf.numberOfChannels*4>budget){if(current())loadElementSource(url);return true;}
      if (!current()) return;
      A.metrics = A.metrics || {}; A.metrics.audioReadyMs = performance.now() - started;
      A.visitors?.event('audio_ready',{bucketMs:A.metrics.audioReadyMs});
      // 解码是异步的：如果这会儿已经开播（走的是 <audio>），就别中途换后端，
      // 否则时钟会在半路换源。下一首（或重新加载）自然就用上 buffer 了。
      if (state.playing || !els.audio.paused) {
        console.info("[audio] 解码完成，但正在播放，保持 <audio> 直到下次加载");
        return;
      }
      // Native playback above will never consume this PCM. Only retain it
      // when committing the decoded backend, otherwise let it be collected.
      A.metrics.audioPCMBytes = buf.length * buf.numberOfChannels * 4;
      backend.buf = buf;
      backend.mode = "webaudio";
      console.info(`[audio] 解码完成 ${buf.duration.toFixed(1)}s，使用 ${backend.mode} 播放`);
      if (state._parsed) {
        refreshChartDuration();
      }
      flushPendingSeek();   // ?t= 深链接：buffer 一好就把位置落下去
      return true;
    } catch (err) {
      if (audioRequests.active !== request || request.signal.reason?.name === "AbortError") return false;
      console.warn("[audio] 加载失败，继续用 <audio>", err);
      if (backend.url === url) loadElementSource(url);
    } finally {
      // 换过歌就别动进度条了，那是新一首的状态
      audioRequests.finish(request);
      if (audioRequests.active === request && backend.url === url) {
        audioLoad.fetching = false;
        audioLoad.decoding = false;
        updateLoadMeter();
      }
    }
    return false;
  }

  /** 从音频秒 pos 起播（webaudio 模式）；打点音和音乐挂在同一条输出上 */
  async function startBufferAt(pos) {
    if (!backend.buf || !A.audioCtx) return false;
    const generation = audioSession.invalidate();
    const buffer = backend.buf;
    const url = backend.url;
    const ctx = A.audioCtx;
    let timer;
    try {
      // 有的浏览器不会兑现 resume()。超时后以音频图的状态为准。
      if (ctx.state !== "running" && ctx.state !== "closed") {
        await Promise.race([ctx.resume(), new Promise(resolve => { timer = setTimeout(resolve, 400); })]);
      }
    } catch (_) {
      // 最终状态会在下面检查。
    } finally {
      clearTimeout(timer);
    }
    if (!audioSession.current(generation) || buffer !== backend.buf || url !== backend.url
        || ctx !== A.audioCtx || ctx.state !== "running") return false;
    const rate = 1;  // AudioBuffer 调速会改变音高，变速统一走保音调媒体后端
    const off = Math.max(0, Math.min(pos, Math.max(0, backend.buf.duration - 0.02)));
    const src = ctx.createBufferSource();
    src.buffer = backend.buf;
    src.playbackRate.value = rate;
    src.connect(master() || ctx.destination);
    try { src.start(0, off); } catch (err) { src.disconnect(); throw err; }
    stopBufferSource();
    backend.src = src;
    backend.anchorPos = off;
    backend.anchorCtx = ctx.currentTime;
    backend.rate = rate;
    return true;
  }

  /** Device compensation belongs only to the graph that actually carries music.
   * Native media has its own presentation timeline and does not pass through
   * this AudioContext. Applying its latency again delayed measured marker output.
   * Keep ?outms=NN as an explicit per-device calibration for either backend.
   */
  function outputLatency() {
    if (OUT_MS_OVERRIDE != null) return OUT_MS_OVERRIDE;
    if (backend.mode === "element") return 0;
    if (!A.audioCtx) return 0;
    const l = Number(A.audioCtx.outputLatency) || Number(A.audioCtx.baseLatency) || 0;
    return Number.isFinite(l) && l > 0 ? Math.min(0.2, l) : 0;
  }

  // —— 前后台切换：把被系统掐掉的音频接回来 ——
  //
  // 手机浏览器（尤其 iOS）把标签页切到后台时会把 WebAudio 挂起：AudioContext 进入
  // suspended / interrupted，已经起播的 BufferSource 还可能被直接掐死。
  // 光 resume() 是救不回来的 —— 源已经没了，画面在走却没声音，只能刷新页面。
  // 所以这里：进后台记下位置，回前台（或下一次手势）等 AudioContext 真的回到 running
  // 之后，按那个位置重新起一个源。
  let suspendedPos = null;      // 进后台那一刻的播放位置（音频秒）；null = 当时没在播

  function rememberBackgroundAudio() {
    audioSession.cancelRecovery();
    suspendedPos = state.playing ? audioNow() : null;
    if (state.playing || !backend.url || pausedSource === backend.url) return;
    pausedSource = backend.url;
    if (backend.mode === "element" && els.audio.dataset.src === backend.url) {
      backend.anchorPos = rawAudioTime();
    }
  }

  function renewAudioContext() {
    const previous = A.audioCtx;
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    sfxReset();
    masterBus = masterAnalyser = masterSamples = null;
    A.audioCtx = ctx;
    try { Promise.resolve(previous?.close?.()).catch(() => {}); } catch (_) {}
  }

  /** 现在是「整首解码好了、走 WebAudio」这条后端吗 */
  function webaudioLive() {
    return backend.mode === "webaudio" && !!backend.buf;
  }

  /** AudioContext 被系统挂起时把播放接回来（挂着的时候调它才有意义） */
  function reviveAudio(pos) {
    const at = pos != null ? pos : audioNow();
    if (!state.playing) return;
    if (webaudioLive()) startBufferAt(at).catch(() => {});
    else if (els.audio.paused) els.audio.play().catch(() => {});
  }

  /**
   * 页面切回前台 / 重新获得焦点时调一次。
   * 状态还是 running 就说明系统没动过音频（桌面端切标签页基本都这样），
   * 这时候什么都不做 —— 重建源会听出一次断音。
   */
  function keepAudioAlive() {
    if(A.mode?.ownsFrame){if(A.audioCtx?.state!=="running")A.mode.interrupt?.("音频恢复请求");return;}
    if (document.hidden) {
      rememberBackgroundAudio();
      return;
    }
    if (!state.playing) return;
    const ctx = A.audioCtx;
    if (!ctx) return;
    if (ctx.state === "running") {
      suspendedPos = null;
      return;
    }
    const pos = suspendedPos != null ? suspendedPos : audioNow();
    suspendedPos = null;
    const url = backend.url, buffer = backend.buf;
    audioSession.recover({
      running: () => ctx.state === "running",
      resume: () => ctx.resume(),
      current: () => state.playing && backend.url === url && backend.buf === buffer && A.audioCtx === ctx,
      restore: () => reviveAudio(pos),
    });
  }

  // audio 元素的 currentTime 大约每 30~40ms 才更新一次，直接拿来驱动渲染会一顿一顿的
  // （marker 会整块往前跳）。这里在两次采样之间用 performance.now() 外推，采样一到就拉回真实值。
  //
  // 但外推必须非常克制：拖动进度条 / 重新缓冲 / 卡顿时音频是不动的，这时候还继续外推，
  // 画面和打点音就会一路跑到音乐前面（拖得越频繁越明显）。所以：
  //   - 只有在「正在播放 + 没有 seek + 缓冲够 + 刚才还在推进」时才外推
  //   - 最多补 55ms（约一个采样间隔），再多就是猜了，不如用原始值
  const CLOCK_MAX_EXTRAP = 0.055;
  // v0.6.56: 时钟只做「两次 currentTime 采样之间的线性插值」，绝不单调钳制。
  // 旧版 floor = max(floor, extrap) 让画面时间只增不减：seek 回跳、缓冲停滞、
  // 保调变速的缓冲重填期间，画面钉在旧位置而音乐继续走，marker 就与音乐错拍，
  // 且偏差必须由音乐「追上来」才消失。现在允许随 raw 回退，任意 seek 后下一帧自愈。
  const audioClock = { sample: 0, base: 0, at: 0, fresh: -Infinity };

  function resetMediaClock() {
    const raw = els.audio.currentTime || 0;
    audioClock.sample = raw;
    audioClock.base = raw;
    audioClock.at = performance.now();
    // Force one raw sample before extrapolating again. Using 0 here fails
    // during the first 150ms of a page's lifetime.
    audioClock.fresh = -Infinity;
  }

  function pendingAudioTime() {
    if (pendingRateSeek != null) return pendingRateSeek;
    if (pendingSeek != null && !canSeekNow()) {
      const lim = state.duration > 0 ? Math.min(pendingSeek, state.duration) : pendingSeek;
      const s = Math.max(0, lim);
      const off = (Number(els.offset.value) || 0) / 1000;
      return Math.max(0, s + (state.baseOffset || 0) - off);
    }
    return null;
  }

  function rawAudioTime() {
    const pending = pendingAudioTime();
    if (pending != null) return pending;
    return backend.mode === 'webaudio'
      ? (state.playing ? audioNow() : backend.anchorPos)
      : (els.audio.currentTime || 0);
  }

  function audioNow() {
    const pending = pendingAudioTime();
    if (pending != null) return pending;
    // WebAudio 直接播 buffer：位置就是「起播点 + 经过的 ctx 时间」，连续、无量化台阶
    if (backend.mode === "webaudio") {
      if (!state.playing || !A.audioCtx) return backend.anchorPos;
      const rate = backend.rate || 1;
      return backend.anchorPos + Math.max(0, A.audioCtx.currentTime - backend.anchorCtx) * rate;
    }
    const raw = els.audio.currentTime || 0;
    const now = performance.now();
    if (!state.playing || els.audio.paused || els.audio.seeking) {
      // 暂停 / seek / 拖动预览期间严格用原始值，并清空插值状态；
      // 起播那一刻不会带着旧时间戳提前外推。
      audioClock.sample = raw;
      audioClock.base = raw;
      audioClock.at = now;
      audioClock.fresh = -Infinity;
      return raw;
    }
    const rate = els.audio.playbackRate || 1;
    if (raw !== audioClock.sample) {
      audioClock.sample = raw;
      audioClock.base = raw;   // 观测到新采样就立即对齐，不做「斜率限制」
      audioClock.at = now;
      audioClock.fresh = now;
    }
    if (els.audio.readyState < 3 || now - audioClock.fresh > 150) return raw;
    const dt = Math.min(CLOCK_MAX_EXTRAP, Math.max(0, (now - audioClock.at) / 1000));
    // 硬上界 + 可回退：插值只补一个采样间隔，且永远不越过
    // 「原始播放头 + 一个间隔 × 倍率」。seek 之后下一帧自动回到音乐位置。
    return Math.min(raw + CLOCK_MAX_EXTRAP * rate, audioClock.base + dt * rate);
  }

  // 录制模式（?rec=1）：由外部指定的画面时间。设上之后 renderMediaTime() 直接返回它，
  // 画面完全由录制脚本控制、不看音频时钟 —— 因此页面根本不需要去加载音源。
  let forcedMediaTime = null;

  function currentMediaTime() {
    // 拖动进度条时用指针位置做预览（此时音频没动，也不该动）
    if (state.scrubbing && state.scrubSec >= 0) return state.scrubSec;
    // chart time = audio time + user offset − 谱面自身起点偏移
    // （user offset 为正 = 视觉整体推迟，用来做视听校准）
    const off = (Number(els.offset.value) || 0) / 1000;
    return audioNow() + off - (state.baseOffset || 0);
  }

  /**
   * WebAudio 的处理时钟领先实际设备输出，因此扣除该图的输出延迟。
   * 原生媒体使用自己的播放时间，默认不借用另一条音频图的延迟估计。
   * 显式 outms 校准仍对两个后端生效。
   */
  function renderMediaTime() {
    // 录制模式：时间由录制脚本直接给定（__player.setFrameTime），
    // 画面只由这个数决定，和音频时钟、音源有没有加载完全无关。
    if (forcedMediaTime != null) return Math.max(0, forcedMediaTime);
    return Math.max(0, currentMediaTime() + mediaPresentationLead() - outputLatency() * effectivePlaybackRate());
  }

  // Chromium's WSOLA clock counts discarded input, not the centre of the
  // rendered search block. RemoveOldInputFrames retains half the 30ms search
  // interval plus half the 20ms overlap window (~25ms of SOURCE time).
  // This is 50ms wall time at 0.5x, not a device/output latency. Restore the
  // source-time centre for presentation only; never feed it back into seeks.
  // See docs/testing/speed-seek-sync.md for source derivation and output tests.
  // The input-consumption clock landed in 2024; verified in Chromium 129.
  const chromiumMajor = Number(/\b(?:Chrome|Chromium)\/(\d+)/.exec(globalThis.navigator?.userAgent || "")?.[1] || 0);
  const chromiumWsola = chromiumMajor >= 129
    && !/Android/.test(globalThis.navigator?.userAgent || "") && QUERY.get('wsolaclock') !== '0';
  function mediaPresentationLead() {
    const el = els.audio;
    if (!chromiumWsola || forcedMediaTime != null || backend.mode !== 'element' || !state.playing
      || state.scrubbing || el.paused || el.seeking || el.readyState < 3
      || el.preservesPitch !== true || el.playbackRate === 1
      || audioClock.fresh === -Infinity) return 0;
    return 0.025;
  }

  /** 不做视觉外推的呈现谱面时间：SFX 与 marker 共用保调源时间映射。 */
  function rawMediaTime() {
    const off = (Number(els.offset.value) || 0) / 1000;
    const pos = rawAudioTime();
    return pos + off - (state.baseOffset || 0) + mediaPresentationLead();
  }

  // 换歌时不阻塞界面，音源可能还没就绪。这时要跳转（?t= 深链接）先记下来，
  // 等 <audio> 有元数据 / buffer 解码好再落下去。
  let pendingSeek = null;

  function elementMediaReady(level) {
    return !elementSourcePending && els.audio.readyState >= level;
  }

  function canSeekNow() {
    if (backend.mode === "webaudio") return !!backend.buf;
    return elementMediaReady(1);
  }

  /** 能跳就跳，不能跳就挂起，等就绪事件里补 */
  function seekWhenReady(sec) {
    pendingRateSeek = null;
    if (canSeekNow()) seekTo(sec);
    else pendingSeek = sec;
  }

  function flushPendingSeek() {
    if (pendingRateSeek != null) {
      if (!canSeekNow()) return;
      const pos = pendingRateSeek;
      pendingRateSeek = null;
      const duration = els.audio.duration;
      const target = Number.isFinite(duration) ? Math.max(0, Math.min(pos, duration)) : pos;
      els.audio.currentTime = target;
      resetAfterSeek();
      pendingPlaybackResume?.ready?.();
      return;
    }
    if (pendingSeek == null || !canSeekNow()) return;
    const sec = pendingSeek;
    pendingSeek = null;
    // Completing this source's deferred seek must preserve its scheduled resume.
    seekPosition(sec);
    pendingPlaybackResume?.ready?.();
  }

  function seekTo(sec) {
    if(A.mode?.ownsFrame)return;
    cancelSeekCompletion?.(); cancelSeekCompletion=null;
    pendingElementPlay = 0;
    pendingRateSeek = null;
    audioSession.invalidate();
    pendingSeek = canSeekNow() ? null : sec;
    seekPosition(sec);
  }

  function seekPosition(sec) {
    if(A.mode?.ownsFrame)return;
    A.memo?.onSeek?.();
    const s = Math.max(0, Math.min(sec, state.duration || 0));
    const off = (Number(els.offset.value) || 0) / 1000;
    const audioT = Math.max(0, s + (state.baseOffset || 0) - off);
    // 两种后端共用目标锚点，加载过程中交接音源时也能保留跳转位置。
    backend.anchorPos = Math.max(0, Math.min(audioT, backend.buf?.duration ?? audioT));
    if (backend.mode === "webaudio") {
      if (state.playing) startBufferAt(backend.anchorPos).catch(() => {});
    } else if (elementMediaReady(1)) {
      const duration = els.audio.duration;
      const target = Number.isFinite(duration) ? Math.max(0, Math.min(audioT, duration)) : audioT;
      if (target !== 0 || els.audio.currentTime !== 0 || els.audio.seeking) els.audio.currentTime = target;
    }
    resetAfterSeek();
    state.lastTimeText = fmtTime(s);
    els.timeNow.textContent = state.lastTimeText;
    A.requestPaint();          // 暂停状态下拖动进度条也要立刻看到新画面
  }

  async function play() {
    A.directory?.stopPreview();
    if (state.song?.assets && (!state.song.assets.audio || state.song.resourceOnly)) {
      toast("此条目缺少完整音频或可玩谱面，可查看现有素材"); return;
    }
    if(A.mode?.ownsFrame)return;
    if (!state.song) {
      toast("先从左侧选择一首曲目");
      return;
    }
    if (!state.chart || !state._parsed) {
      toast("谱面尚未就绪，请选择有效谱面后播放");
      return;
    }
    const url = backend.url, song = state.song;
    if (A.firstMarkerPending?.() && A.firstMarkerReady) {
      const generation = audioSession.generation, chart = state.chart;
      await A.firstMarkerReady;
      if (!audioSession.current(generation) || song !== state.song || chart !== state.chart
          || A.firstMarkerPending() || A.mode?.ownsFrame) return;
    }
    const returning = Boolean(url && pausedSource === url);
    pausedSource = null;
    const wasNative = backend.mode === "element";
    if (backend.mode === "webaudio" && selectedRate() !== 1) {
      applyPlaybackRate();
    }
    if (backend.mode === "webaudio" && backend.buf) {
      const pos = backend.anchorPos;
      const contextState = A.audioCtx?.state;
      const renew = returning && (ios || contextState !== "running")
        || contextState === "interrupted" || contextState === "closed";
      let generation = audioSession.generation;
      try {
        // iOS 有时报告 running，但音频时钟已经冻结。从点播放的手势里直接建新图，复用已解码音频。
        if (renew) renewAudioContext();
        const start = startBufferAt(pos);
        generation = audioSession.generation;
        pendingBufferPlay = generation;
        if (!await start) {
          if (!audioSession.current(generation)) return;
          throw new Error("浏览器未能恢复音频输出");
        }
        if (url !== backend.url || song !== state.song || !backend.src) return;
        setPlaying(true);
        sfxReset();
      } catch (err) {
        if (url !== backend.url || song !== state.song || !audioSession.current(generation)) return;
        if (renew && !document.hidden) {
          releaseDecodedAudio();
          return restartElementAt(pos);
        }
        A.visitors?.event('play_error',{code:'buffer_play'});
        toast(`无法播放：${err.message}`, true);
      } finally {
        if (pendingBufferPlay === generation) pendingBufferPlay = 0;
      }
      return;
    }
    if (returning && wasNative && els.audio.dataset.src === url
        && (ios || els.audio.error || !elementMediaReady(1))) {
      return restartElementAt(pendingAudioTime() ?? backend.anchorPos);
    }
    if (!playbackLoaded()) {
      // 已有元数据且整首音频已在本地或等待流式续播，交给媒体管线等 seek/解码落地；play promise 可被 pause 取消。
      if (els.audio.dataset.src === backend.url && elementMediaReady(1) && (backend.objectUrl || els.audio.preload === "metadata" || els.audio.seeking || elementMediaReady(2))) {
        return startElementPlay();
      }
      if (backend.mode === "element" && elementSourcePending && els.audio.dataset.src === backend.url && (backend.objectUrl || pendingRateSeek != null)) {
        resumeAfterSeek();
        return;
      }
      // 音源还没到齐（慢网换歌就是这个状态）：直接拒绝，不排队。
      // 排队的版本会在数据刚到、谱面状态还没落好时就起播，听起来就是「提前响了、不对拍」。
      // 按钮此时是 disabled 的，这里兜住键盘（空格）这类入口。
      toast("音源还在加载，等进度条走完再播");
      return;
    }
    startElementPlay();
  }

  function restartElementAt(pos) {
    pendingSeek = null;
    pendingRateSeek = pos;
    loadElementSource(backend.url);
    // 元数据还没回来时先写入起播点，再在手势中请浏览器播放。loadedmetadata 会再次校准位置。
    try { els.audio.currentTime = pos; } catch (_) {}
    return startElementPlay();
  }

  /** element 后端起播（音频已经可以出声了） */
  async function startElementPlay() {
    const generation = audioSession.invalidate();
    const url = backend.url;
    pendingElementPlay = generation;
    try {
      preservePitch();
      els.audio.playbackRate = selectedRate();
      backend.rate = els.audio.playbackRate;
      await els.audio.play();
      if (!audioSession.current(generation) || url !== backend.url || state.scrubbing) {
        if (state.scrubbing) els.audio.pause();
        return;
      }
      resetMediaClock();
      setPlaying(true);
      rebuildVisualState(renderMediaTime());
      sfxReset();
    } catch (err) {
      // 自己 pause / 换歌打断的排队请求，不是错误，别弹提示
      if (!audioSession.current(generation) || url !== backend.url) return;
      if (err && err.name === "AbortError") return;
      A.visitors?.event('play_error',{code:'element_play'});
      toast(`无法播放：${err.message}`, true);
    } finally {
      if (pendingElementPlay === generation) {
        pendingElementPlay = 0;
        adoptSeekBuffer();
      }
    }
  }

  function pause() {
    A.directory?.stopPreview();
    cancelSeekCompletion?.(); cancelSeekCompletion=null;
    pendingElementPlay = 0;
    audioSession.invalidate();
    if (backend.mode === "webaudio") {
      backend.anchorPos = audioNow();       // 先记下位置再停
      stopBufferSource();
    } else {
      els.audio.pause();
    }
    setPlaying(false);
    updateLoadMeter();
    sfxReset();
  }

  function togglePlay() {
    if (playbackActive()) pause();
    else if (A.firstMarkerPending?.() && state.chart) toast("Marker 素材加载中");
    else play();
  }

  function restart() {
    seekTo(0);
    play();
  }

  function resetAfterSeek() {
    resetMediaClock();
    rebuildVisualState(renderMediaTime());
    sfxReset();
  }

  /**
   * 跳转之后不要立刻 play()：seek 还没落地时 play() 有可能先按旧位置出声，
   * 听起来就是「整体错位」。等 seeked / canplay 之后再播放，并重新锚定打点音。
   */
  function resumeAfterSeek(fallbackMs = 800) {
    if (seekStream) void prepareSeekBuffer();
    cancelSeekCompletion?.(); cancelSeekCompletion=null;
    if (backend.mode === "webaudio") {       // seekTo 已复位，play 会用新音源重新锚定打点音。
      play();
      return;
    }
    const el = els.audio;
    const generation = audioSession.generation, url = backend.url;
    if (!el.seeking && elementMediaReady(3)) {
      resetAfterSeek();
      play();
      return;
    }
    let fired = false;
    const task = {generation, url, ready: () => fire()}; pendingPlaybackResume = task;
    const cancel = () => {fired=true;el.removeEventListener("seeked",fire);el.removeEventListener("canplay",fire);clearTimeout(timer);clearTimeout(deadline);if(cancelSeekCompletion===cancel)cancelSeekCompletion=null;if(pendingPlaybackResume===task)pendingPlaybackResume=null;};
    const fire = (ev) => {
      if (fired) return;
      const minReady = (ev === true || ev?.type === "seeked") ? 1 : 2;
      if (audioSession.current(generation) && url === backend.url
          && (el.seeking || !elementMediaReady(minReady))) return;
      cancel();
      if (!audioSession.current(generation) || url !== backend.url || backend.mode !== "element") return;
      resetAfterSeek();
      play();
    };
    el.addEventListener("seeked", fire);
    el.addEventListener("canplay", fire);
    const timer = setTimeout(() => fire(true), fallbackMs);
    const deadline = setTimeout(cancel, 10000);
    cancelSeekCompletion=cancel;
  }

  /** 暂停状态下跳转：等 seek 落地后按最终位置重建一次状态 */
  function settleAfterSeek() {
    if (seekStream) void prepareSeekBuffer();
    cancelSeekCompletion?.(); cancelSeekCompletion=null;
    const el=els.audio,generation=audioSession.generation,url=backend.url;
    if (backend.mode === 'webaudio' || !el.seeking) return;
    let timer;
    const clean=()=>{clearTimeout(timer);el.removeEventListener('seeked',fire);el.removeEventListener('error',clean);if(cancelSeekCompletion===clean)cancelSeekCompletion=null;};
    const fire=()=>{clean();if(audioSession.current(generation)&&url===backend.url){resetAfterSeek();A.requestPaint();}};
    el.addEventListener('seeked',fire,{once:true});el.addEventListener('error',clean,{once:true});
    timer=setTimeout(clean,10000);cancelSeekCompletion=clean;
  }

  function stop() {
    pause();
    seekTo(0);
  }

  function finishSong() {
    if (els.autoLoop.checked && state.song) restart();
    else stop();
  }

  // —— 跨层可变状态 ——
  // 这几个必须是活绑定：别的层读到的是「此刻的值」，不是加载那一刻的快照。
  Object.defineProperty(A, "pendingSeek", {
    get: () => pendingSeek,
    set: (v) => { pendingSeek = v; pendingRateSeek = null; },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(A, "forcedMediaTime", {
    get: () => forcedMediaTime,
    set: (v) => { forcedMediaTime = v; },
    enumerable: true,
    configurable: true,
  });
  // —— 对外接口 ——
  Object.assign(A, {
    backend,
    master,
    masterPeak,
    stopBufferSource,
    audioLoad,
    loadRatio,
    updateLoadMeter,
    resetLoadMeter,
    bindLoadEvents,
    prepareBuffer,
    cancelAudioLoad,
    releaseDecodedAudio,
    applyPlaybackRate,
    effectivePlaybackRate,
    keepAudioAlive,
    audioNow,
    currentMediaTime,
    renderMediaTime,
    rawMediaTime,
    seekWhenReady,
    seekTo,
    play,
    pause,
    playbackActive,
    togglePlay,
    restart,
    resumeAfterSeek,
    settleAfterSeek,
    stop,
    finishSong,
  });
})();
