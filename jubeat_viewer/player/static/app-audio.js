/* jubeat 谱面确认 — 第 2 层 · 音效：合成音 / 真素材（media/se）加载、打点音排程与输出总线 */
//
// 按键音经本层音效总线统一输出。点击和太鼓有普通、16 分及更密、同押三档，
// 拍手三档共用旧版合成音。
(() => {
  "use strict";

  const A = (window.JubeatApp = window.JubeatApp || {});

  // —— 更早那层提供的接口 ——
  const { frontVersion, els, state } = A;
  const Core = window.JubeatCore || {};

  let audioCtx = null;

  // ================= 节拍音（合成音在 sfx.js，真素材在 media/se）=================

  // 响度统一：所有档位、所有音色组共用同一个基准 gain，差异一律不靠音量体现。
  const SFX_GAIN = 0.42;
  // 真素材（media/se/*.wav|mp3）本身电平比 sfx.js 的合成音高约 6dB。这个倍率是在
  // 「限幅链之前」把两条路径拉到同一电平，最终响度由下面的 SFX_BUS 统一决定；
  // 1.409 是配合 preGain 实测求解的值（旧值 1.53 会让素材比合成音略响）。
  const SAMPLE_AMP = 1.409;
  const CLAP_CHORD = { name: "clap-chord", amp: 0.70 };

  // 在 60% 音量经下方总线校准，三段采样的 150ms RMS 约为 -17.3 dBFS。
  const UB_CLAP = { name: "ub-v2-clap", amp: 1.06 };
  const SAMPLE_PRESETS = new Map([
    ["ub-v2", {
      A: UB_CLAP,
      B: { name: "ub-v2-cha", amp: 0.80 },
      C: { name: "ub-v2-kak", amp: 0.92 },
    }],
    ["cabinet", {
      normal: { name: "cabinet-tap", amp: 0.95 },
      chord: { name: "cabinet-chord", amp: 0.95 },
    }],
  ]);

  const BUNDLED_SAMPLES = new Set(
    [CLAP_CHORD.name, ...[...SAMPLE_PRESETS.values()].flatMap(voices => Object.values(voices).map(({ name }) => name))],
  );

  // —— 音效总线：整体响度提升 ——
  // 用户反馈「整体比之前小一个档次、要开到 200% 才勉强能用」。
  // 打点音的峰均比有 20dB 以上，直接乘增益必然削波；所以做法是：先整体放大（preGain），
  // 再用归一化 tanh 软限幅把峰值压在天花板以内 —— 峰值被压、平均能量抬升，感知响度就上来了。
  //
  // 为什么不用 DynamicsCompressor：它的自动 makeup 增益是规范行为，但各家引擎实现细节
  // 有差异（尤其移动端 Safari），一旦少给 makeup 响度会直接掉回去。WaveShaper 的静态
  // 曲线行为完全确定、跨引擎一致，所以这里只依赖它。
  //
  // 参数由离线实测求解（deploy-sfx/measure_static_loudness.mjs）：
  // 60% 音量下 6 个合成档 + 3 个素材档的 rms150 从 -24dB 提到 ≈ -15dB（+9dB），
  // 合成档之间最大差 0.17dB、含素材 1.34dB，最坏 peak -1.06dB，不削波。
  const SFX_BUS = {
    preGain: 2.4,           // 限幅前整体提升（约 +7.6dB），与 SFX_LEVELS 的预加重配合
    limiterDrive: 1.5,      // tanh 陡度：< 1.2 尖音会发毛，> 2.5 会把鼓芯磨平
    limiterCeiling: 0.885,  // -1.06dBFS 硬天花板
  };

  /**
   * 归一化 tanh 传输曲线：两端严格落在 ±ceiling，保证输出峰值不越 0dBFS。
   *
   * 参数是常量，曲线也就不变：以前每建一次音效总线（跳转 / 暂停 / 变速都会重建）
   * 就重算 4096 个点，纯属白烧 —— 第一次要用时算一遍，之后整页复用。
   */
  let limiterCurveCache = null;
  function limiterCurve() {
    if (limiterCurveCache) return limiterCurveCache;
    const drive = SFX_BUS.limiterDrive;
    const ceiling = SFX_BUS.limiterCeiling;
    const n = 4096, curve = new Float32Array(n), norm = Math.tanh(drive);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      curve[i] = (ceiling * Math.tanh(drive * x)) / norm;
    }
    limiterCurveCache = curve;
    return curve;
  }

  function metroGain(gain) {
    const vol = (Number(els.metroVolume.value) || 0) / 100;
    return Math.max(0, gain * vol);
  }

  // 素材缺失时整档回落到 static/sfx.js 的本组合成音。
  const SFX = window.JubeatSfx || {};

  // —— 可选：真实音效素材 ——
  // 往仓库根目录的 se/ 里放 don / ka（ogg|mp3|wav|m4a），构建时会复制到
  // site/media/se/。太鼓使用 don（chord 档额外叠 ka）。
  // 点击和拍手直接使用合成音。
  // 前端优先播放真素材，缺失才整档回落到合成音。se/ 不入库。
  const SE_EXT = ["ogg", "mp3", "wav", "m4a"];
  // 发布页列出实际存在的素材，空列表表示直接使用合成音。旧页面仍按扩展名探测。
  const listedTaikoSamples = window.document?.querySelector('meta[name="jubeat-taiko-samples"]')?.content.split(/\s+/);
  const taikoExtensions = new Map(["don", "ka"].map(name => [name, listedTaikoSamples
    ? SE_EXT.filter(ext => listedTaikoSamples.includes(`${name}.${ext}`)) : SE_EXT]));
  const seCache = new Map();          // name -> AudioBuffer | null | "loading"
  const seLoads = new Map();          // Request identity and bounded failure cooldown.
  let seDecodes = 0;                  // A timed-out decoder cannot be cancelled.

  function seProbe(name, { retry = false } = {}) {
    const cached = seCache.get(name);
    const previous = seLoads.get(name);
    if (cached || (seCache.has(name) && !retry && Date.now() < (previous?.retryAt || 0))) return cached;
    if (!audioCtx) return undefined;
    const bundled = BUNDLED_SAMPLES.has(name);
    const extensions = bundled ? ["wav"] : (taikoExtensions.get(name) ?? SE_EXT);
    if (!extensions.length) return null;
    const ctx = audioCtx;
    const load = { controller: new AbortController(), retryAt: 0 };
    seLoads.set(name, load);
    seCache.set(name, "loading");
    const current = () => seLoads.get(name) === load && !load.controller.signal.aborted;
    const failed = (delay) => {
      if (seLoads.get(name) !== load) return;
      load.retryAt = Date.now() + delay;
      seCache.set(name, null);
    };
    load.promise = (async () => {
      const timer = setTimeout(() => { failed(5000); load.controller.abort(); }, 15000);
      let missing = true;
      const folder = bundled ? "static" : "media/se";
      try {
        for (const ext of extensions) {
          try {
            const res = await fetch(A.resourcePath(`${folder}/${name}.${ext}?v=${frontVersion()}`), {
              cache: previous ? "reload" : "force-cache", signal: load.controller.signal,
            });
            if (!current()) return;
            if (!res.ok) { if (res.status !== 404 && res.status !== 410) missing = false; continue; }
            missing = false;
            const bytes = await window.JubeatRuntime.readBytes(res, 8 * 1024 * 1024);
            if (!current()) return;
            if (seDecodes >= 2) throw new Error("音效解码繁忙");
            let buffer;
            seDecodes++;
            try { buffer = await ctx.decodeAudioData(bytes); }
            finally { seDecodes--; }
            if (!current()) return;
            seCache.set(name, buffer);
            return;
          } catch (_) {
            if (!current()) return;
            missing = false;
            /* 换下一个后缀 */
          }
        }
        // Transient failures must not turn into a page-lifetime synth fallback.
        // Missing optional samples retry less often, rather than once per note.
        if (current()) failed(missing ? 60000 : 5000);
      } finally { clearTimeout(timer); }
    })();
    return undefined;
  }

  const samplePreloads = new Map();
  function prepareSamples(kind, retry = false) {
    if (samplePreloads.has(kind)) return samplePreloads.get(kind);
    const voices = SAMPLE_PRESETS.get(kind);
    const load = (async () => {
      // 共用既有的解码上限，按顺序载入，优先让主音可试听。
      for (const { name } of Object.values(voices)) {
        seProbe(name, { retry });
        await seLoads.get(name)?.promise;
      }
    })().finally(() => { samplePreloads.delete(kind); });
    samplePreloads.set(kind, load);
    return load;
  }

  /** Preload each group's base sample(s) and unlock the effects clock independently of music. */
  function prepareSfx({ unlock = false, retry = false } = {}) {
    // Settings changes also own the scheduler: muting must discard already
    // queued sounds, and enabling effects must restart from the current beat.
    sfxTimerSync(false);
    const kind = normalizedKind(els.metroSound.value);
    if (!kind || metroGain(1) <= 0 || A.mode?.ownsFrame) return;
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const ctx = audioCtx;
      if (unlock && ctx.state !== "running" && ctx.state !== "closed") {
        // Called synchronously from gestures too: native <audio> can be audible
        // while this separate WebAudio graph remains suspended on mobile.
        Promise.resolve(ctx.resume()).then(() => {
          if (audioCtx === ctx && ctx.state === "running" && state.playing) sfxReset();
        }).catch(() => {});
      }
      // 只预载所选音色的素材，纯合成音不发起请求。
      if (SAMPLE_PRESETS.has(kind)) prepareSamples(kind, retry);
      if (kind === "clap") seProbe(CLAP_CHORD.name, { retry });
      if (kind === "taiko") {
        for (const name of ["don", "ka"]) seProbe(name, { retry });
      }
    } catch (_) { /* Unsupported or denied audio must not stop music playback. */ }
  }

  function playSe(name, t, gain, dest = null, { rate = 1, highpass = 0, duration = 0, level = 1, sampleAmp = SAMPLE_AMP } = {}) {
    const buf = seCache.get(name);
    if (buf && buf !== "loading") {
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      if (src.playbackRate) src.playbackRate.value = rate;
      const g = audioCtx.createGain();
      // 响度统一：gain 是唯一幅度基准，level 只做多声叠加的 1/sqrt(n) 能量补偿
      // （双击 / 齐拍每声 0.72）。SAMPLE_AMP 把素材电平拉到与合成音同一条起跑线，
      // 两条路径再由 sfxBus() 的 preGain + 软限幅统一提升到目标响度。
      // 最终幅度钳制在 [0.05, 1.2]。
      const amp = Math.min(1.2, Math.max(0.05, gain * sampleAmp * level));
      g.gain.value = amp;
      let input = src;
      if (highpass > 0 && audioCtx.createBiquadFilter) {
        const filter = audioCtx.createBiquadFilter();
        filter.type = "highpass";
        filter.frequency.value = highpass;
        src.connect(filter);
        input = filter;
      }
      input.connect(g).connect(dest || audioCtx.destination);
      src.start(t);
      // 16 分档不能让长拖尾盖住后一音：统一截短并在结尾 20ms 淡出。
      // 淡出只改包络，不额外叠加任何增益变化。
      if (duration > 0) {
        const end = t + duration;
        g.gain.setValueAtTime(amp, Math.max(t + 0.001, end - 0.02));
        g.gain.exponentialRampToValueAtTime(0.0001, end);
        src.stop(end);
      }
      return true;
    }
    return false;
  }

  /**
   * 音色组归一化：接受当前菜单支持的音色。
   * 空值（关）与旧 localStorage / 旧缓存里的 billy、nyan 等已删除分组、
   * 其它非法值统一返回 "" 静音兜底，避免非法分组走到发声分支报错。
   * 真正的设置迁移在 app-wiring.js 完成。
   */
  function normalizedKind(value) {
    if (value === "abc" || SAMPLE_PRESETS.has(value) || value === "click" || value === "taiko" || value === "clap") return value;
    return "";
  }

  /**
   * 统一的按键音出口。
   * variant = normal（普通）/ sixteenth（16 分及更密）/ chord（同押）。
   * when = 精确的响铃时刻（WebAudio 时间轴）；dest = 可整体撤销的排程输出总线。
   *
   * 设计：三档都由「本组同一基础素材」或「本组同族合成音」派生，删掉按拍位轮换音色
   * 与跨组共用的标记音；各档共用 gain = metroGain(SFX_GAIN)。素材优先、缺失则整档回落到
   * SFX_VOICES[kind][variant]。整体响度由 sfxBus() 的 preGain + 软限幅统一提供。
   */
  function playSoundVariant(variant, when = null, dest = null) {
    const kind = normalizedKind(els.metroSound.value);
    if (!kind) return;
    // 防御旧缓存页面 / 旧调用方传来的非法档位：一律按 normal 处理。
    const v = variant === "sixteenth" || variant === "chord" ? variant : "normal";
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const t = when != null ? when : audioCtx.currentTime + 0.005;
      const gain = metroGain(SFX_GAIN);
      if (gain <= 0) return;
      const samplesForKind = SAMPLE_PRESETS.get(kind);
      if (samplesForKind) {
        const voice = samplesForKind[variant] ?? samplesForKind.A ?? samplesForKind.normal;
        const out = dest || sfxBus() || audioCtx.destination;
        if (!playSe(voice.name, t, gain, out, { sampleAmp: voice.amp })) {
          prepareSamples(kind);
          if (samplesForKind.A) {
            const abcVoice = variant === "B" || variant === "C" ? variant : "A";
            SFX.soundABC?.(audioCtx, t, abcVoice, out, gain * 1.8);
          } else {
            SFX.SFX_VOICES?.click?.[v]?.(audioCtx, t, gain, out);
          }
        }
        return;
      }
      if (kind === "abc") {
        // ABC input gain measured through the shared limiter: about +8 dB
        // at 60% versus the first audition, with peaks capped at -1.06 dBFS.
        const voice = variant === "B" || variant === "C" ? variant : "A";
        SFX.soundABC?.(audioCtx, t, voice, dest || sfxBus() || audioCtx.destination, gain * 1.8);
        return;
      }
      // 试听 / 兼容入口没给 dest 时也走音效总线，否则响度会和排程路径不一致。
      const out = dest || sfxBus() || audioCtx.destination;

      if (kind === "clap" && v === "chord") {
        if (playSe(CLAP_CHORD.name, t, gain, out, { sampleAmp: CLAP_CHORD.amp })) return;
        seProbe(CLAP_CHORD.name);
      }

      // 太鼓使用 don，同押额外叠 ka。其余合成音直接走 SFX_VOICES。
      const base = kind === "taiko" ? "don" : "";
      // 每档所需的素材序列：normal 单声、sixteenth 同素材双击、chord 同素材两次
      // （taiko 为 don + ka）。整档一起判断，避免素材 / 合成混着播。
      const samples = !base ? []
        : v === "chord" ? ["don", "ka"]
        : v === "sixteenth" ? [base, base]
        : [base];
      const ready = (name) => {
        const buf = seCache.get(name);
        return !!buf && buf !== "loading";
      };
      const useSample = samples.length > 0 && samples.every(ready);

      if (useSample) {
        if (v === "sixteenth") {
          // 只靠 rate 1.35 升调 + 双击（间隔 0.03s）+ 截短 0.11s 淡出区分，
          // 不做高切：实测 900Hz 高切会把 don 这类低鼓素材削掉 11dB，
          // 16 分档反而明显比普通档轻。响度统一优先，尖锐感交给升调与双击。
          const opt = { rate: 1.35, duration: 0.11, level: 0.72 };
          playSe(base, t, gain, out, opt);
          playSe(base, t + 0.03, gain, out, opt);
        } else if (v === "chord") {
          // 同素材两次（taiko 为 don + ka），间隔 0.045s，每声 level 0.72，
          // rate 1.0 / 不做 highpass / duration 上限 0.34。
          samples.forEach((name, i) =>
            playSe(name, t + i * 0.045, gain, out, { duration: 0.34, level: 0.72 }));
        } else {
          // normal：单声，rate 1.0 / 不做 highpass / duration 上限 0.34，level 1。
          playSe(base, t, gain, out, { duration: 0.34 });
        }
        return;
      }

      // 素材缺失 → 先触发本档素材预热（首拍回落、下一拍可用真素材），
      // 再整档回落到本组合成音。SFX_VOICES 用可选链兜底：旧 mock / 旧缓存页面没有它时
      // 静默跳过而不抛错。
      if (samples.length) for (const name of new Set(samples)) seProbe(name);
      const voice = SFX.SFX_VOICES?.[kind]?.[v];
      if (voice) voice(audioCtx, t, gain, out);
    } catch (_) {
      /* Unsupported audio must not interrupt music playback or note scheduling. */
    }
  }

  /** 兼容入口：忽略传入的 accent 参数，恒播 normal。真正的 note 发声走 playHitSound 的档位判定。 */
  function playMetro(_accent, when = null, dest = null) {
    playSoundVariant("normal", when, dest);
  }

  /** 素材音色先等试听所需的采样载入。 */
  async function previewSfx(variant = "normal") {
    const kind = els.metroSound.value;
    const voices = SAMPLE_PRESETS.get(kind);
    if (voices) {
      const voice = voices.A ?? voices[variant] ?? voices.normal;
      await (seLoads.get(voice.name)?.promise || samplePreloads.get(kind));
      if (els.metroSound.value !== kind) return;
    }
    playSoundVariant(variant);
  }

  /**
   * 每个 note 批次命中时响一次，hold 的头拍也算。优先使用谱面保存的原始拍位；
   * 旧调用方只有秒数时才经 tempo map 反算，分类规则始终由 core 统一提供（三档之一）。
   */
  function playHitSound(note, when = null, dest = null, chord = false) {
    if (!els.metroSound.value || !note) return;
    const kind = normalizedKind(els.metroSound.value);
    if (kind === "abc" || SAMPLE_PRESETS.get(kind)?.A) {
      playSoundVariant(note.hitSoundVoice || "A", when, dest);
      return; // 同押沿用预先分配的音色。
    }
    const parsed = state._parsed;
    const beat = Number.isFinite(note.beat) ? note.beat
      : parsed && parsed.secToBeat ? parsed.secToBeat(note.t) : NaN;
    const chordSound = state.chordSound !== false;
    const variant = Core.hitSoundKind
      ? Core.hitSoundKind(beat, { chord, chordSound })
      : chord && chordSound ? "chord" : "normal";
    playSoundVariant(variant, when, dest);
  }

  // —— 打点音排程器 ——
  // 以前打点音是在渲染循环里、等 note 的谱面时间到了才响，掉一帧就晚一帧（还会攒一堆一起响）。
  // 现在改成提前 120ms 用 WebAudio 的时间轴排好，响铃时刻和渲染帧率无关。
  // v0.6.56: 排程器只保留「下一颗待发音的游标」。切速 / 跳转时一律按音乐时钟
  // rawMediaTime() 重新二分定位，不做「已发声上界 + 140ms 后重锚」这类状态补偿：
  // 那套补偿把可听音绑在了会漂移的视觉时钟上，反而是变速后打点音错拍的来源。
  const sfxSched = { idx: 0, timer: 0, bus: null, chain: [], horizon: 0.12, lastRaw: null };

  /**
   * 音效专用输出总线（单例）：bus(preGain) → 软限幅 → 音乐总线。
   * 所有按键音（素材与合成、试听与排程）都经过它，所以「整体响度」只在这里调一次。
   * 不支持 WaveShaper 的环境自动降级为直通，功能不受影响。
   */
  function sfxBus() {
    if (!audioCtx) return null;
    if (!sfxSched.bus) {
      const bus = audioCtx.createGain();
      bus.gain.value = SFX_BUS.preGain;
      const chain = [bus];
      let tail = bus;
      if (audioCtx.createWaveShaper) {
        const limiter = audioCtx.createWaveShaper();
        limiter.curve = limiterCurve();
        // 必须 none：2x/4x 的插值过冲会让峰值反超 0dBFS，天花板保证失效。
        limiter.oversample = "none";
        bus.connect(limiter);
        chain.push(limiter);
        tail = limiter;
      }
      tail.connect(A.master() || audioCtx.destination);   // WebAudio 音乐共用此总线；原生媒体音乐独立直出
      sfxSched.bus = bus;
      sfxSched.chain = chain;
    }
    return sfxSched.bus;
  }

  /** 跳转 / 暂停 / 变速 / 换谱：清掉已排程的音，并把指针挪到当前音乐位置 */
  function sfxReset() {
    if (sfxSched.bus) {
      // 整条总线链（含压缩 / makeup / 限幅）一起断开并重建，否则旧节点会残留在
      // 音乐总线上越积越多（不发声但吃资源）。
      for (const node of sfxSched.chain) {
        try {
          node.disconnect();
        } catch (_) {
          /* ignore */
        }
      }
      sfxSched.bus = null;
      sfxSched.chain = [];
    }
    // 音乐时钟（<audio>.currentTime 换算的谱面时间）是唯一权威。任何视觉插值、
    // 单调下界、外推都不能参与定位，否则跳转之后打点音会整体偏移。
    // 「t ≥ now - 1e-4」＝ firstAtOrAfter（窗口起点那颗还算没过）；1e-4 是原实现就有的容差。
    sfxSched.lastRaw = A.rawMediaTime();
    sfxSched.idx = Core.firstAtOrAfter(state.notes, sfxSched.lastRaw - 1e-4);
  }

  // 打点音排程器只在「正在播放且音效启用」时开着。
  // 以前是无条件 setInterval(sfxTick, 25)：暂停之后每秒还是白醒 40 次，
  // 手机上就是纯耗电（函数里虽然第一行就 return，定时器本身照样唤醒主线程）。
  let sfxTimer = 0;
  let sfxConfiguration = '';
  function sfxTimerSync(prepare = true) {
    const configuration = `${els.metroSound.value}:${metroGain(1)}:${!!A.mode?.ownsFrame}:${state.chordSound !== false}`;
    if (configuration !== sfxConfiguration) {
      sfxConfiguration = configuration;
      sfxReset();
    }
    const enabled = state.playing && els.metroSound.value && metroGain(1) > 0 && !A.mode?.ownsFrame;
    if (enabled && !sfxTimer) {
      sfxTimer = setInterval(sfxTick, 25);
      if (prepare) prepareSfx({ unlock: true });
    }
    else if (!enabled && sfxTimer) {
      clearInterval(sfxTimer);
      sfxTimer = 0;
    }
  }

  /**
   * state.playing 的唯一写入口。
   *
   * 播放状态会牵动三件「必须跟着开关」的东西：
   *   - 播放按钮的图标 / aria-label（以前在 6 个地方各写一遍，还会和 <audio> 的
   *     playing / pause 事件互相覆盖）
   *   - 打点音排程定时器（见 sfxTimerSync）
   *   - 渲染循环（暂停且没有变化时 updateFrame 自己停表，恢复播放要唤醒）
   * 以前 state.playing 在 8 个地方各写各的，谁忘了同步都会留下「暂停了还在响 /
   * 播了画面不动 / 图标反了」这种难查的问题，所以收敛成一个入口。
   *
   * 图标先写、状态后判：即使这次调用没有改变 state.playing（例如 <audio> 的 pause
   * 事件在已经暂停时又响一次），按钮也一定会回到和 state.playing 一致的样子；
   * 写入前比对，重复调用不会产生多余的 DOM 变更。
   */
  function setPlaying(v) {
    const on = !!v;
    const icon = on ? "❚❚" : "▶";
    if (els.playIcon && els.playIcon.textContent !== icon) els.playIcon.textContent = icon;
    els.btnPlay?.setAttribute("aria-label", on ? "暂停" : "播放");
    if (state.playing === on) return;
    state.playing = on;
    if (on) A.visitors?.event('play_start');
    sfxTimerSync();
    if (on) A.requestPaint();
  }

  /**
   * 每个音效素材此刻用的是真素材还是合成音（"sample" / "synth" / "loading"）。
   *
   * seCache 是本层的私有状态，外面（__player 的调试接口）只看得到这个函数。
   * 以前 app.js 直接写 `[...seCache.entries()]`，跨了 IIFE 的作用域 —— 调用必抛
   * ReferenceError，而语法检查和页面启动都发现不了（只有真去调它才炸）。
   */
  function seState() {
    return Object.fromEntries([...seCache.entries()].map(
      ([name, buf]) => [name, buf === "loading" ? "loading" : buf ? "sample" : "synth"]));
  }

  function sfxTick() {
    if (!state.playing || state.scrubbing || !state.notes.length || !els.metroSound.value) return;
    if (metroGain(1) <= 0) return;
    // Never queue against a frozen clock while native music keeps advancing.
    if (!audioCtx || audioCtx.state !== "running") return;
    const raw = A.rawMediaTime();
    if (sfxSched.lastRaw != null && raw < sfxSched.lastRaw - 1e-6) sfxReset();
    sfxSched.lastRaw = raw;
    const bus = sfxBus();
    if (!bus || !audioCtx) return;
    // 排程必须锚在音乐时钟上。视觉插值的几十毫秒会直接变成「听到的打点音」
    // 与「听到的音乐」之间的相位差，且切速 / 跳转后不会自愈。
    const now = raw;
    const rate = A.effectivePlaybackRate?.() || Number(els.rate.value) || 1;
    // Native music exposes a presentation clock. Hit sounds run on a
    // separate WebAudio graph, so enqueue them ahead of its output delay.
    // Decoded music shares the graph and must not be compensated twice.
    const native = A.backend?.mode === "element";
    if (native && (els.audio?.seeking || els.audio?.readyState < 3)) return;
    const latency = Number(audioCtx.outputLatency) || Number(audioCtx.baseLatency);
    const lead = native && Number.isFinite(latency) ? Math.max(0, Math.min(0.2, latency)) : 0;
    const horizon = now + (sfxSched.horizon + lead) * rate;
    // 同押（同一时刻一起按的一批 note）只发一发：
    // 以前是按 note 发，4 押就叠 4 下，音量直接顶穿。判定阈值和 core.numberNotes()
    // 分「同一批」用的 1e-4 秒保持一致 —— 数字 / 光晕算作一批的，打点音也只响一下。
    let lastT = -Infinity;
    while (sfxSched.idx < state.notes.length && state.notes[sfxSched.idx].t <= horizon) {
      const note = state.notes[sfxSched.idx++];
      if (note.t < now - 0.04 * Math.max(1, rate)) continue; // 已经过去的就别补了
      if (note.t - lastT < 1e-4) continue;               // 和上一发是同一批（同押）
      lastT = note.t;
      const next = state.notes[sfxSched.idx];
      const chord = note.groupSize > 1 || !!(next && Math.abs(next.t - note.t) < 1e-4);
      const when = Math.max(audioCtx.currentTime, audioCtx.currentTime + (note.t - now) / rate - lead);
      playHitSound(note, when, bus, chord);
    }
  }



  // —— 跨层可变状态 ——
  // 这几个必须是活绑定：别的层读到的是「此刻的值」，不是加载那一刻的快照。
  Object.defineProperty(A, "audioCtx", {
    get: () => audioCtx,
    set: (v) => { audioCtx = v; },
    enumerable: true,
    configurable: true,
  });
  // —— 对外接口 ——
  Object.assign(A, {
    SFX,
    seProbe,
    seState,
    prepareSfx,
    playMetro,
    playHitSound,
    playSoundVariant,
    previewSfx,
    sfxReset,
    sfxTimerSync,
    setPlaying,
  });
})();
