/* Compose the selected chart in a canvas and record it locally with its music. */
(() => {
  "use strict";
  const A = window.JubeatApp;
  const dialog = document.getElementById("videoExport");
  const title = document.getElementById("videoExportChart");
  const status = document.getElementById("videoExportStatus");
  const progress = document.getElementById("videoExportProgress");
  const start = document.getElementById("videoExportStart");
  const close = document.getElementById("videoExportClose");
  const initial = status.textContent;
  const options = document.getElementById("videoExportOptions");
  const rateSelect = document.getElementById("videoExportRate");
  const densityToggle = document.getElementById("videoExportDensity");
  const memoToggle = document.getElementById("videoExportMemo");
  const timelineToggle = document.getElementById("videoExportTimeline");
  const sampleRate = 48000;
  const videoBitrate = 11_000_000;
  const audioBitrate = 192_000;
  const finishingMessage = "正在将画面和音频合成视频，完成后将自动下载…";
  const types = [
    "video/mp4;codecs=avc1.42002a,mp4a.40.2", "video/mp4",
    "video/webm;codecs=vp8,opus", "video/webm",
  ];
  const Audio = window.AudioContext || window.webkitAudioContext;
  const OfflineAudio = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const canEncodeFrames = !!(Audio && OfflineAudio && window.VideoEncoder && window.VideoFrame);
  const formats = Audio && HTMLCanvasElement.prototype.captureStream && window.MediaRecorder
    ? types.filter(type => MediaRecorder.isTypeSupported(type)) : [];
  const supported = canEncodeFrames || formats.length > 0;
  const mobile = /Android|iPad|iPhone|iPod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    || matchMedia("(pointer: coarse)").matches;
  let selection;
  let job;

  function update(message, percent) {
    if (status.textContent !== message) status.textContent = message;
    progress.hidden = percent === undefined;
    if (percent === null) progress.removeAttribute("value");
    else if (percent !== undefined) progress.value = percent;
  }

  function untilAbort(work, signal) {
    return new Promise((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      Promise.resolve(work).then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
    });
  }

  async function loadMusic(selected, context, signal) {
    const url = A.audioUrl(selected.song);
    if (!url) throw new Error("这首歌缺少音源");
    if (A.backend.url === url && A.backend.buf) return A.backend.buf;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`音源读取失败（${response.status}）`);
    const bytes = await window.JubeatRuntime.readBytes(response, 64 * 1024 * 1024);
    signal.throwIfAborted();
    const info = selected.song.audioInfo || {};
    const duration = info.duration ?? (Number.isFinite(A.els.audio.duration) ? A.els.audio.duration : null);
    const budget = window.JubeatServices.pcmBudget(navigator.deviceMemory);
    if (duration && window.JubeatServices.pcmBytes({ ...info, duration, sampleRate: context.sampleRate }) > budget) {
      throw new Error("音源解码需要的内存超过本设备的音频预算");
    }
    return context.decodeAudioData(bytes);
  }

  function viewerSettings() {
    const { els } = A;
    const appearance = { marker: A.markerCfg.loaded ? els.markerSelect.value : A.store(A.STORAGE.marker) ?? "tm0004" };
    for (const key of ["markerNormalSpeed", "firstMarker", "showCombo", "longHoldCountdown",
      "showChordGlow", "showNumbers", "numPerfectOnly", "numCorner"]) {
      appearance[key] = els[key].checked ? "1" : "0";
    }
    for (const key of ["chordGlowStyle", "chordGlowPair", "numGlowAlpha", "phraseMult",
      "phraseFloor", "phraseMax", "numScale", "numAlpha", "numColorMode", "numColor"]) {
      appearance[key] = els[key].value;
    }
    appearance.timelineFlatten = document.getElementById("timelineFlatten").checked ? "1" : "0";
    return {
      appearance,
      theme: document.documentElement.dataset.theme ?? "default",
      arcadeDensity: A.state.arcadeDensity,
      rate: Number(els.rate.value) || 1,
      visualOffset: (Number(els.offset.value) || 0) / 1000,
      musicVolume: els.audio.muted ? 0 : els.audio.volume,
      timeline: {
        division: document.getElementById("timelineDivision").value,
        span: document.getElementById("timelineSpan").value,
      },
      sound: { kind: els.metroSound.value, volume: Number(els.metroVolume.value) / 100, chordSound: A.state.chordSound !== false },
    };
  }

  function recordingAudio(context, destination, music, plan, musicVolume) {
    const limiter = context.createWaveShaper();
    limiter.curve = Float32Array.from({ length: 2049 }, (_, i) => {
      const value = i / 1024 - 1;
      const peak = Math.abs(value);
      return peak <= .72 ? value : Math.sign(value) * (.72 + .17 * Math.tanh((peak - .72) / .17));
    });
    limiter.connect(destination);
    const musicGain = context.createGain();
    musicGain.gain.value = musicVolume;
    musicGain.connect(limiter);
    const source = context.createBufferSource();
    source.buffer = music;
    source.connect(musicGain);
    return { source, hit: plan.connect(context, limiter) };
  }

  // Crossfade matching waveform segments at the requested tempo. The
  // segments themselves stay at the source sample rate to preserve pitch.
  async function stretchMusic(music, rate, signal) {
    if (rate === 1) return music;
    const { sampleRate, numberOfChannels, length } = music;
    const outputLength = Math.ceil(length / rate);
    const budget = window.JubeatServices.pcmBudget(navigator.deviceMemory);
    if ((length + outputLength) * numberOfChannels * 4 > budget) {
      throw new Error("当前播放速度所需的音频内存超出本设备预算");
    }
    const result = new AudioBuffer({ length: outputLength, sampleRate, numberOfChannels });
    const inputs = Array.from({ length: numberOfChannels }, (_, i) => music.getChannelData(i));
    const outputs = inputs.map((_, i) => result.getChannelData(i));
    const reference = inputs[0], mixed = outputs[0];
    const hop = Math.round(sampleRate * .024);
    const search = Math.round(sampleRate * .010);
    const step = Math.max(1, Math.round(sampleRate / 6000));
    const blend = Float32Array.from({ length: hop }, (_, i) => .5 - .5 * Math.cos(Math.PI * i / hop));

    for (let out = 0; out < outputLength; out += hop) {
      const nominal = Math.round(out * rate);
      let best = nominal;
      if (out && nominal + hop * 2 < length) {
        let score = -Infinity;
        const begin = Math.max(0, nominal - search);
        const end = Math.min(length - hop, nominal + search);
        const match = at => {
          let dot = 0, energy = 1e-9;
          for (let i = 0; i < hop; i += step) {
            const sample = reference[at + i];
            dot += mixed[out + i] * sample;
            energy += sample * sample;
          }
          return dot / Math.sqrt(energy) - Math.abs(at - nominal) * 1e-7;
        };
        for (let at = begin; at <= end; at += step * 2) {
          const candidate = match(at);
          if (candidate > score) { best = at; score = candidate; }
        }
        const center = best;
        for (let at = Math.max(begin, center - step); at <= Math.min(end, center + step); at++) {
          const candidate = match(at);
          if (candidate > score) { best = at; score = candidate; }
        }
      }
      const count = Math.min(hop * 2, outputLength - out);
      for (let c = 0; c < numberOfChannels; c++) {
        const input = inputs[c], output = outputs[c];
        for (let i = 0; i < count; i++) {
          const sample = input[best + i] ?? 0;
          if (!out || i >= hop) output[out + i] = sample;
          else output[out + i] += (sample - output[out + i]) * blend[i];
        }
      }
      if (out % (hop * 32) === 0) {
        signal.throwIfAborted();
        await yieldToPage();
      }
    }
    return result;
  }

  function yieldToPage() {
    return new Promise(resolve => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        port2.close();
        resolve();
      };
      port2.postMessage(null);
    });
  }

  function label(ctx, text, x, y, size, color = "#d6e3f4", weight = 500, width) {
    ctx.fillStyle = color;
    ctx.font = `${weight} ${size}px system-ui, sans-serif`;
    if (width) ctx.fillText(text, x, y, width);
    else ctx.fillText(text, x, y);
  }

  function rect(ctx, x, y, width, height, color, radius = 0) {
    ctx.fillStyle = color;
    if (radius) {
      ctx.beginPath();
      ctx.roundRect(x, y, width, height, radius);
      ctx.fill();
    } else ctx.fillRect(x, y, width, height);
  }

  async function openCard(frame, selected, settings, signal) {
    // Carry the already loaded chart into the recording page without reloading the catalog.
    const { song, difficulty, chart } = selected;
    const { layers, arcadeDensity, appearance, theme, timeline, markerAssets } = settings;
    const image = A.els.cover;
    const fullCover = A.coverUrl(song);
    // The frame is same-origin. Only reuse the selected song's decoded full image.
    const cover = fullCover && image.complete && image.naturalWidth
      && image.currentSrc === new URL(fullCover, location.href).href ? image : null;
    frame.jubeatVideoSelection = { song, difficulty, chart, layers, arcadeDensity, appearance, theme, timeline, markerAssets, cover };
    frame.className = "video-export-frame";
    frame.width = 1440;
    frame.height = 1080;
    frame.tabIndex = -1;
    frame.inert = true;
    frame.setAttribute("aria-hidden", "true");
    async function load(path) {
      // Listen before navigation, since a cached renderer can load immediately.
      const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
      frame.src = new URL(A.resourcePath(path + "?rec=1&video=1"), location.href);
      if (!frame.isConnected) document.body.append(frame);
      await untilAbort(loaded, signal);
      return frame.contentDocument ? frame.contentWindow : null;
    }
    const dedicated = document.querySelector('meta[name="jubeat-video-renderer"]');
    let view = await load(dedicated ? "static/video-render.html" : "");
    if (dedicated && !view?.__rec) view = await load("");
    // Wait on the recording page's readiness gate for the complete Marker animation.
    if (!view?.__rec) throw new Error("录制页面加载失败");
    await untilAbort(view.__rec.ready(30000), signal);
    view.__rec.freeze();
    const renderer = view.JubeatApp;
    renderer.els.rate.value = String(settings.rate);
    renderer.mode = { ownsFrame: true, videoExport: true, videoLayers: layers };
    renderer.paintFrame(0);
    return { view, renderer };
  }

  function gradientDistance(value, length) {
    return parseFloat(value) * (value.endsWith("%") ? length / 100 : 1);
  }

  function gradientStops(parts, length) {
    // Computed gradient colors may contain commas and spaces, e.g. rgba(...).
    const stops = parts.flatMap(part => {
      const [, color, suffix] = part.trim().match(/^([\w-]+\([^)]*\)|\S+)(.*)$/);
      const positions = suffix.trim().split(/\s+/).filter(Boolean);
      return positions.length ? positions.map(value => ({
        color, at: gradientDistance(value, length),
      })) : [{ color }];
    });
    stops[0].at ??= 0;
    stops[stops.length - 1].at ??= length;
    let last = 0;
    for (let i = 1; i < stops.length; i++) {
      if (stops[i].at === undefined) continue;
      const start = stops[last].at;
      stops[i].at = Math.max(start, stops[i].at);
      for (let j = last + 1; j < i; j++) {
        stops[j].at = start + (stops[i].at - start) * (j - last) / (i - last);
      }
      last = i;
    }
    // CSS fades to a transparent version of the adjacent hue. Canvas can
    // interpolate toward transparent black instead, darkening corner glows.
    const transparent = color => color === "transparent" || color === "rgba(0, 0, 0, 0)";
    return stops.flatMap((stop, i) => {
      if (!transparent(stop.color)) return [stop];
      const neighbors = [stops[i - 1]?.color, stops[i + 1]?.color]
        .filter(color => color && !transparent(color));
      return neighbors.length ? neighbors.map(color => ({
        at: stop.at, color: color.replace(/^rgba?\(([^,]+,[^,]+,[^,)]+)(?:,[^)]+)?\)$/, "rgba($1, 0)"),
      })) : [stop];
    });
  }

  function paintGradient(ctx, type, body, width, height) {
    const parts = body.split(/,(?![^()]*\))/);
    if (type === "radial-gradient") {
      const [, geometry = "", centerX, centerY] = parts.shift().trim().match(/^(?:(.+) )?at (\S+) (\S+)$/);
      const x = gradientDistance(centerX, width), y = gradientDistance(centerY, height);
      const farX = Math.max(x, width - x), farY = Math.max(y, height - y);
      const circle = geometry.startsWith("circle");
      const radii = geometry.split(" ").filter(value => /^\d/.test(value));
      const rx = radii[0] ? gradientDistance(radii[0], width) : circle ? Math.hypot(farX, farY) : farX * Math.SQRT2;
      const ry = radii[1] ? gradientDistance(radii[1], height) : circle ? rx : farY * Math.SQRT2;
      const stops = gradientStops(parts, rx);
      const radius = Math.max(rx, stops[stops.length - 1].at);
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(1, ry / rx);
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
      for (const { color, at } of stops) gradient.addColorStop(at / radius, color);
      rect(ctx, -x, -y * rx / ry, width, height * rx / ry, gradient);
      ctx.restore();
      return;
    }
    const angle = parts[0].endsWith("deg") ? parseFloat(parts.shift()) : 180;
    const radians = angle * Math.PI / 180;
    const dx = Math.sin(radians), dy = -Math.cos(radians);
    const length = Math.abs(width * dx) + Math.abs(height * dy);
    const stops = gradientStops(parts, length);
    const first = stops[0].at, last = stops[stops.length - 1].at;
    const period = last - first;
    const repeating = type.startsWith("repeating-");
    if (repeating && !period) {
      rect(ctx, 0, 0, width, height, stops[stops.length - 1].color);
      return;
    }
    const start = repeating ? first - Math.ceil(first / period) * period : Math.min(0, first);
    const end = repeating ? last + Math.max(0, Math.ceil((length - last) / period)) * period : Math.max(length, last);
    const x = (width - length * dx) / 2, y = (height - length * dy) / 2;
    const gradient = ctx.createLinearGradient(x + start * dx, y + start * dy, x + end * dx, y + end * dy);
    if (repeating) {
      const repeats = Math.round((end - start) / period);
      for (let i = 0; i < repeats; i++) {
        for (const { color, at } of stops) {
          const position = (i + (at - first) / period) / repeats;
          gradient.addColorStop(position, color);
        }
      }
    } else {
      for (const { color, at } of stops) gradient.addColorStop((at - start) / (end - start), color);
    }
    rect(ctx, 0, 0, width, height, gradient);
  }

  function paintStageBackground(ctx, css, base, width, height) {
    // Stage themes use stacked linear/radial gradients and optional repeating
    // tiles. Read their computed CSS once and paint back to front.
    rect(ctx, 0, 0, width, height, base);
    rect(ctx, 0, 0, width, height, css.backgroundColor);
    const layers = [...css.backgroundImage.matchAll(/((?:repeating-)?(?:linear|radial)-gradient)\(((?:[^()]|\([^()]*\))*)\)/g)];
    const sizes = css.backgroundSize.split(", ");
    for (let i = layers.length - 1; i >= 0; i--) {
      const [, type, body] = layers[i];
      const [w, h] = sizes[i % sizes.length].split(" ").map(parseFloat);
      if (w && h) {
        const tile = document.createElement("canvas");
        tile.width = w;
        tile.height = h;
        paintGradient(tile.getContext("2d"), type, body, w, h);
        rect(ctx, 0, 0, width, height, ctx.createPattern(tile, "repeat"));
      } else paintGradient(ctx, type, body, width, height);
    }
  }

  // Cache the static card and composite the enabled canvases at their CSS positions.
  function cardPainter(view, layers) {
    const card = view.document.getElementById("recCard");
    const layer = document.createElement("canvas");
    layer.width = card.clientWidth;
    layer.height = card.clientHeight;
    const ctx = layer.getContext("2d", { alpha: false });
    const box = node => node.getBoundingClientRect();
    const find = selector => card.querySelector(selector);
    const style = node => view.getComputedStyle(node);
    const color = name => style(card).getPropertyValue(name).trim();
    const memoColors = {
      bg: color("--cabinet"), edge: color("--line"), note: `color-mix(in srgb, ${color("--amber")} 18%, ${color("--cabinet")})`,
      text: color("--ink"), muted: color("--muted"), accent: color("--amber"),
    };

    function surface(node) {
      const { x, y, width, height } = box(node);
      const css = style(node);
      const radius = parseFloat(css.borderTopLeftRadius) || 0;
      const border = parseFloat(css.borderTopWidth) || 0;
      rect(ctx, x, y, width, height, css.backgroundColor, radius);
      if (css.backgroundImage.startsWith("linear-gradient(")) {
        // The cabinet and keycaps use vertical two-stop gradients.
        const stops = [...css.backgroundImage.matchAll(/(rgba?\([^)]*\)|transparent)(?: ([\d.]+)%)?/g)];
        if (stops.length === 2) {
          const gradient = ctx.createLinearGradient(0, y, 0, y + height);
          stops.forEach(([, value, position], index) => gradient.addColorStop(position === undefined ? index : Number(position) / 100, value));
          rect(ctx, x, y, width, height, gradient, radius);
        }
      }
      if (border) {
        ctx.beginPath();
        ctx.roundRect(x + border / 2, y + border / 2, width - border, height - border, Math.max(0, radius - border / 2));
        ctx.lineWidth = border;
        ctx.strokeStyle = css.borderTopColor;
        ctx.stroke();
      }
      return { x, y, width, height };
    }

    function cover() {
      const wrap = find(".cover-wrap");
      const { x, y, width, height } = surface(wrap);
      const art = view.__recVideo?.cover ?? find("#cover");
      if (!art.naturalWidth) {
        text(find("#coverFallback"));
        return;
      }
      const scale = Math.max(width / art.naturalWidth, height / art.naturalHeight);
      const w = art.naturalWidth * scale, h = art.naturalHeight * scale;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x + 1, y + 1, width - 2, height - 2, parseFloat(style(wrap).borderRadius));
      ctx.clip();
      ctx.drawImage(art, x + (width - w) / 2, y + (height - h) / 2, w, h);
      ctx.restore();
    }

    function text(node, textNode = node.firstChild) {
      if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
      const range = view.document.createRange();
      range.selectNode(textNode);
      const css = style(node);
      ctx.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
      ctx.fillStyle = css.color;
      ctx.globalAlpha = Number(css.opacity);
      ctx.letterSpacing = css.letterSpacing === "normal" ? "0px" : css.letterSpacing;
      ctx.textBaseline = "middle";
      const value = textNode.textContent;
      const lines = range.getClientRects();
      if (lines.length === 1) {
        const { x, y, height } = lines[0];
        ctx.fillText(value, x, y + height / 2);
      } else {
        // Use the browser's actual line breaks, including a title wrapped
        // inside a word or text containing CJK characters.
        let start = 0, line;
        for (const char of value) {
          range.setStart(textNode, start);
          start += char.length;
          range.setEnd(textNode, start);
          const { x, y, height } = range.getBoundingClientRect();
          if (!line || line.y !== y) {
            if (line) ctx.fillText(line.text.trimEnd(), line.x, line.y + line.height / 2);
            line = { x, y, height, text: "" };
          }
          line.text += char;
        }
        if (line) ctx.fillText(line.text.trimEnd(), line.x, line.y + line.height / 2);
      }
      ctx.globalAlpha = 1;
    }

    paintStageBackground(ctx, style(card), color("--void"), layer.width, layer.height);
    cover();
    const bezel = surface(find(".panel-bezel"));
    surface(find(".panel-inner"));
    for (const pad of card.querySelectorAll(".pad")) surface(pad);
    const difficulty = find(".diff-btn.active");
    surface(difficulty);
    for (const node of card.querySelectorAll(".np-kicker, #npTitle, .np-artist, .diff-btn.active, .diff-btn.active .lv, .stat label, .stat-value, .pad .idx")) text(node);
    const canvases = [find("#markerCanvas")];
    if (layers.density) {
      surface(find(".density-wrap"));
      canvases.push(find("#densityCanvas"));
    }
    if (layers.timeline) {
      surface(find(".timeline-wrap"));
      canvases.push(find("#timelineCanvas"));
    }
    const animated = canvases.map(source => ({ source, bounds: box(source) }));
    const scale = Number(style(card).getPropertyValue("--rec-scale"));
    const memoX = Math.round(layer.width / 2 + 525 * scale);
    return {
      layer,
      memoBounds: {
        x: memoX, y: Math.round(bezel.y), width: Math.floor(layer.width - memoX - 20 * scale),
        maxHeight: Math.floor(bezel.height - 148 * scale),
      },
      memoColors,
      draw(ctx) {
        ctx.drawImage(layer, 0, 0);
        for (const { source, bounds: { x, y, width, height } } of animated) {
          if (source.width && source.height) ctx.drawImage(source, x, y, width, height);
        }
      },
    };
  }

  function memoPainter(memo, { x, y, width, maxHeight }, colors) {
    const sheet = document.createElement("canvas");
    sheet.width = width;
    sheet.height = maxHeight;
    const ctx = sheet.getContext("2d");
    const { measures } = memo;
    const times = measures.map(measure => measure.startSeconds);
    const memoCore = window.JubeatMemo;
    const inset = 12, gap = 4, top = 44;
    let index = -1, active = -1, cells, height, cell, groupTimes, groups, boards, groupByLabel;
    const gridBounds = pad => [inset + (pad % 4) * (cell + gap), top + (pad >> 2) * (cell + gap)];

    function prepare(measure) {
      groups = measure?.groups || [];
      groupTimes = groups.map(group => group.chartSeconds);
      groupByLabel = new Map(groups.map(group => [group.label, { board: 0, actions: group.actions }]));
      boards = measure?.frames || [];
      boards.forEach((board, i) => {
        for (const token of board) if (token) groupByLabel.get(token).board = i;
      });
    }

    function render(measure) {
      const board = boards[active] || [];
      const rhythm = measure?.rhythm.map(row => memoCore.rhythmPositions(row)) || [];
      const typeSize = rhythm.some(row => row.length > 16) ? 17 : 22;
      const perLine = Math.floor((width - 2 * inset - 20) / typeSize);
      const lines = rhythm.reduce((count, row) => count + Math.max(1, Math.ceil(row.length / perLine)), 0);
      const rowHeight = Math.min(30, Math.floor(250 / Math.max(lines, 1)));
      cell = Math.floor(Math.min((width - 2 * inset - 3 * gap) / 4, (maxHeight - top - 2 * inset - lines * rowHeight - 3 * gap) / 4));
      const rhythmY = top + 4 * cell + 3 * gap + 10;
      height = Math.min(maxHeight, rhythmY + lines * rowHeight + inset);
      ctx.clearRect(0, 0, width, sheet.height);
      rect(ctx, 0, 0, width, height, colors.accent, 13);
      rect(ctx, 1, 1, width - 2, height - 2, colors.bg, 12);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      label(ctx, measure ? `第 ${measure.number} 小节` : "数字谱", width / 2, 22, 19, colors.accent, 700);
      cells = new Map();
      board.forEach((token, pad) => {
        const [left, top] = gridBounds(pad);
        rect(ctx, left, top, cell, cell, colors.edge, 4);
        const kind = groupByLabel.get(token)?.actions.find(action => action.index === pad)?.kind;
        const fill = kind === "hold-start" ? "#14583d" : kind === "hold-end" ? "#842f40" : token ? colors.note : colors.bg;
        rect(ctx, left + 1, top + 1, cell - 2, cell - 2, fill, 3);
        if (!token) return;
        const abbreviated = String(token).startsWith("[");
        const number = abbreviated ? String(token).slice(1, -1) : token;
        label(ctx, number, left + cell / 2, top + cell / 2, cell * (abbreviated ? .51 : .83), kind?.startsWith("hold-") ? "#fff" : colors.text, 600, cell - 2);
        if (!cells.has(token)) cells.set(token, []);
        cells.get(token).push({ pad, kind });
      });
      let line = 0;
      const rhythmSize = Math.min(typeSize, rowHeight - 1);
      rhythm.forEach((positions, beat) => {
        ctx.textAlign = "left";
        label(ctx, String(beat + 1), inset, rhythmY + (line + .5) * rowHeight, rhythmSize, colors.muted);
        ctx.textAlign = "center";
        positions.forEach((tokens, pos) => {
          const current = tokens.filter(token => groupByLabel.get(token)?.board === active);
          const cx = inset + 19 + (pos % perLine + .5) * typeSize;
          const cy = rhythmY + (line + Math.floor(pos / perLine) + .5) * rowHeight;
          label(ctx, current.join("") || "－", cx, cy, rhythmSize, current.length ? colors.text : colors.muted, 550, typeSize);
        });
        line += Math.max(1, Math.ceil(positions.length / perLine));
      });
    }

    return (target, second) => {
      const next = Math.max(0, A.Core.countAtMost(times, Math.max(0, second) + .001) - 1);
      const changed = next !== index;
      if (changed) {
        index = next;
        prepare(measures[index]);
      }
      const hit = A.Core.countAtMost(groupTimes, second);
      const nextBoard = groupByLabel.get(groups[hit - 1]?.label)?.board ?? 0;
      if (changed || nextBoard !== active) {
        active = nextBoard;
        render(measures[index]);
      }
      target.drawImage(sheet, 0, 0, width, height, x, y, width, height);
      const from = A.Core.countAtMost(groupTimes, second - .14);
      const end = A.Core.countAtMost(groupTimes, second + .12);
      for (let i = from; i < end; i++) {
        const played = i < hit;
        for (const { pad, kind } of cells.get(groups[i].label) || []) {
          const [left, top] = gridBounds(pad);
          target.beginPath();
          target.roundRect(x + left + 2, y + top + 2, cell - 4, cell - 4, 3);
          target.lineWidth = played ? 2 : 1;
          target.strokeStyle = played
            ? kind === "hold-start" ? "#86f2bd" : kind === "hold-end" ? "#ff9aa9" : colors.accent
            : colors.muted;
          target.stroke();
        }
      }
    };
  }

  function createRecorder(stream, bitrate) {
    for (const mimeType of formats) {
      try {
        return new MediaRecorder(stream, { mimeType, videoBitsPerSecond: bitrate, audioBitsPerSecond: audioBitrate });
      } catch {
        // The browser may support a MIME type yet reject the requested track combination.
      }
    }
    throw new Error("浏览器无法启动视频编码器");
  }

  function videoScene(selected, notation, { view, renderer }, music, plan, settings) {
    const { frameRate, layers, rate, visualOffset, appearance } = settings;
    if (notation?.numbers) {
      const byNote = new Map(renderer.state.notes.map((note, i) => [note, notation.numbers.get(selected.parsed.notes[i])]));
      renderer.recordingNumberFor = (note, at) => {
        const number = byNote.get(note);
        return note.endT != null && at >= note.endT ? number?.end : number?.start;
      };
    }
    const canvas = document.createElement("canvas");
    const card = cardPainter(view, layers);
    canvas.width = card.layer.width;
    canvas.height = card.layer.height;
    const ctx = canvas.getContext("2d", { alpha: false });
    const paintMemo = notation ? memoPainter(notation.memo, card.memoBounds, card.memoColors) : null;
    const baseOffset = renderer.state.baseOffset || 0;
    const timing = window.JubeatRuntime.markerTiming(renderer.markerCfg.design, renderer.markerCfg);
    const first = selected.parsed.notes[0]?.t ?? 0;
    const animationRate = window.JubeatRuntime.markerRate(rate, appearance.markerNormalSpeed === "1");
    const lead = Math.max(0, (-first - baseOffset + visualOffset - timing.earlyMs * animationRate / 1000) / rate);
    const lastSound = Math.max(0, selected.parsed.maxSec + baseOffset) / rate;
    const lastVisual = Math.max(0, lastSound - visualOffset / rate);
    const duration = Math.max(1, lastVisual + Math.max(.2, timing.lateMs * animationRate / 1000 / rate),
      Math.min(music.duration, lastSound + 1.2));
    const hits = plan.hits.flatMap(({ t, kind }) => {
      const time = t + baseOffset;
      return time < 0 ? [] : [{ time: lead + time / rate, kind }];
    });
    return {
      canvas, ctx, lead, hits, frameRate, total: lead + duration,
      render(elapsed) {
        const audioTime = (elapsed - lead) * rate + visualOffset;
        const chartTime = audioTime - baseOffset;
        renderer.firstMarkerClock = { sourceAudioT: audioTime, from: visualOffset - lead * rate };
        renderer.rebuildVisualState(chartTime, true);
        renderer.paintFrame(chartTime);
        card.draw(ctx);
        paintMemo?.(ctx, chartTime);
      },
    };
  }

  async function encodingProfile({ canvas, total, frameRate }, music, signal) {
    const budget = window.JubeatServices.pcmBudget(navigator.deviceMemory);
    if (!canEncodeFrames || (music.length * music.numberOfChannels + total * sampleRate * 2) * 4 > budget) return null;
    await untilAbort(window.JubeatLoadScript("video-media-code"), signal);
    const { canEncodeVideo, canEncodeAudio, Mp4OutputFormat, WebMOutputFormat } = window.JubeatVideoMedia;
    const size = { width: canvas.width, height: canvas.height, frameRate };
    const rate = { sampleRate, numberOfChannels: 2, bitrate: audioBitrate };
    const avc = { codec: "avc", fullCodecString: "avc1.42002a", bitrate: videoBitrate, hardwareAcceleration: "prefer-hardware" };
    const vp8 = { codec: "vp8", bitrate: videoBitrate };
    const softwareAac = mobile && !!(window.Worker && window.WebAssembly);
    if (softwareAac || await canEncodeAudio("aac", rate)) {
      for (const hardwareAcceleration of ["prefer-hardware", "no-preference"]) {
        const video = { ...avc, hardwareAcceleration };
        if (!await canEncodeVideo("avc", { ...size, ...video })) continue;
        if (softwareAac) {
          await untilAbort(window.JubeatLoadScript("video-aac-code"), signal);
          const worker = document.getElementById("video-aac-worker").content.querySelector("script");
          globalThis[Symbol.for("@mediabunny/aac-encoder:workerUrl")] = new URL(worker.getAttribute("src"), document.baseURI);
          window.MediabunnyAacEncoder.registerAacEncoder();
        }
        return { video, audio: { codec: "aac", bitrate: audioBitrate }, format: new Mp4OutputFormat({ fastStart: "fragmented" }) };
      }
    }
    if (await canEncodeAudio("opus", rate) && await canEncodeVideo("vp8", { ...size, ...vp8 })) {
      return { video: vp8, audio: { codec: "opus", bitrate: audioBitrate }, format: new WebMOutputFormat({ appendOnly: true }) };
    }
    return null;
  }

  const aacFrameSamples = 1024;
  // Keep each input block on an AAC frame boundary. Safari anchors output
  // timestamps to each input block, so a partial frame creates a gap that
  // the MP4 muxer can propagate into every subsequent decode timestamp.
  async function writeAudioBuffer(audio, buffer, codec, signal) {
    if (codec !== "aac") {
      await audio.add(buffer);
      return;
    }
    const { sampleRate, numberOfChannels } = buffer;
    const blockSize = 64 * aacFrameSamples;
    const channels = Array.from({ length: numberOfChannels }, (_, i) => buffer.getChannelData(i));
    let block = new AudioBuffer({ length: blockSize, sampleRate, numberOfChannels });
    for (let start = 0; start < buffer.length; start += blockSize) {
      signal.throwIfAborted();
      const end = Math.min(start + blockSize, buffer.length);
      if (end - start !== blockSize) block = new AudioBuffer({ length: end - start, sampleRate, numberOfChannels });
      channels.forEach((channel, i) => block.copyToChannel(channel.subarray(start, end), i));
      await audio.add(block);
    }
  }

  async function encodeFrames(scene, profile, music, plan, musicVolume, signal) {
    const { AppendOnlyStreamTarget, AudioBufferSource, CanvasSource, Output } = window.JubeatVideoMedia;
    const { format, video: videoConfig, audio: audioConfig } = profile;
    const { canvas, hits, lead, total, render, frameRate } = scene;
    const frameCount = Math.ceil(total * frameRate);
    const frameDuration = 1 / frameRate;
    const parts = [];
    const target = new AppendOnlyStreamTarget(new WritableStream({
      write(bytes) { parts.push(new Blob([bytes])); },
    }));
    const output = new Output({ format, target });
    const encoded = new Uint8Array(frameCount);
    let encodedFrames = 0;
    const video = new CanvasSource(canvas, {
      ...videoConfig,
      keyFrameInterval: 2,
      onEncodedPacket({ timestamp }) {
        const i = Math.round(timestamp * frameRate);
        // Encoders may deliver frames out of order. Check each presentation timestamp once.
        if (i >= 0 && i < frameCount && Math.abs(timestamp - i / frameRate) < .001 && !encoded[i]) {
          encoded[i] = 1;
          encodedFrames++;
        }
      },
    });
    let nextAudioSample;
    const audio = new AudioBufferSource({
      ...audioConfig,
      onEncodedPacket({ timestamp }) {
        if (audioConfig.codec !== "aac") return;
        const at = Math.round(timestamp * sampleRate);
        if (nextAudioSample !== undefined && at !== nextAudioSample) throw new Error("浏览器返回了不连续的 AAC 音轨");
        nextAudioSample = at + aacFrameSamples;
      },
    });
    output.addVideoTrack(video, { frameRate });
    output.addAudioTrack(audio);
    await untilAbort(output.start(), signal).catch(error => {
      void output.cancel().catch(() => {});
      throw error;
    });
    try {
      const mix = new OfflineAudio(2, Math.ceil(frameCount / frameRate * sampleRate), sampleRate);
      const { source, hit } = recordingAudio(mix, mix.destination, music, plan, musicVolume);
      source.start(lead);
      for (const { time, kind } of hits) hit(time, kind);
      let audioReady = false;
      const writeAudio = untilAbort(mix.startRendering(), signal).then(async buffer => {
        await writeAudioBuffer(audio, buffer, audioConfig.codec, signal);
        audio.close();
        audioReady = true;
      });
      const writeVideo = (async () => {
        const batchSize = mobile ? 2 : 6;
        let sliceStart = performance.now();
        for (let first = 0; first < frameCount; first += batchSize) {
          signal.throwIfAborted();
          const end = Math.min(frameCount, first + batchSize);
          const batch = [];
          for (let i = first; i < end; i++) {
            const time = i / frameRate;
            render(time);
            // CanvasSource snapshots the canvas synchronously, then queues it in timestamp order.
            const submitted = video.add(time, frameDuration);
            // A later paint can throw before the whole batch enters Promise.all.
            submitted.catch(() => {});
            batch.push(submitted);
          }
          await untilAbort(Promise.all(batch), signal);
          if (end === frameCount || performance.now() - sliceStart >= 32) {
            const percent = Math.floor(end * 100 / frameCount);
            if (percent < 99) update(`正在逐帧生成画面 ${percent}%`, percent);
            else update("正在处理最后一段画面…", null);
            // Give the browser time for progress and cancellation.
            await yieldToPage();
            sliceStart = performance.now();
          }
        }
        video.close();
        if (!audioReady) update("画面已生成，正在处理歌曲和节拍音…", null);
      })();
      await untilAbort(Promise.all([writeAudio, writeVideo]), signal);
      update(finishingMessage, null);
      await untilAbort(output.finalize(), signal);
      if (encodedFrames !== frameCount) throw new Error(`编码器仅输出了 ${encodedFrames}/${frameCount} 帧`);
      return new Blob(parts, { type: format.mimeType });
    } finally {
      if (output.state !== "finalized") void output.cancel().catch(() => {});
    }
  }

  async function recordRealtime(scene, context, music, plan, musicVolume, signal) {
    const { canvas, ctx, hits, lead, total, render } = scene;
    const frameRate = mobile ? 30 : scene.frameRate;
    const bitrate = mobile ? 4_000_000 : videoBitrate;
    if (mobile) {
      const width = canvas.width, height = canvas.height;
      canvas.width = Math.round(width * 2 / 3);
      canvas.height = Math.round(height * 2 / 3);
      ctx.scale(canvas.width / width, canvas.height / height);
    }
    update(`正在兼容录制 · ${canvas.width}×${canvas.height} · ${frameRate} FPS`, null);
    const destination = context.createMediaStreamDestination();
    const audio = recordingAudio(context, destination, music, plan, musicVolume);
    const manual = typeof window.CanvasCaptureMediaStreamTrack?.prototype?.requestFrame === "function";
    const [videoTrack] = canvas.captureStream(manual ? 0 : frameRate).getVideoTracks();
    const stream = new MediaStream([videoTrack, ...destination.stream.getAudioTracks()]);
    let recorder;
    let sourceStarted = false;
    let animation;
    try {
      recorder = createRecorder(stream, bitrate);
      const chunks = [];
      const done = new Promise((resolve, reject) => {
        recorder.addEventListener("dataavailable", event => { if (event.data.size) chunks.push(event.data); });
        recorder.addEventListener("error", event => reject(event.error ?? new Error("编码失败")), { once: true });
        recorder.addEventListener("stop", () => resolve(new Blob(chunks, { type: recorder.mimeType })), { once: true });
      });
      render(0);
      if (manual) videoTrack.requestFrame();
      recorder.start(1000);
      const started = context.currentTime + .05;
      audio.source.start(started + lead);
      sourceStarted = true;
      // The recording contract groups simultaneous notes into one hit. Queue
      // only the next fraction of a second to keep long charts inexpensive.
      let hitIndex = 0;
      let lastFrame = -1;
      const rendered = new Promise((resolve, reject) => {
        function frame() {
          try {
            signal.throwIfAborted();
            const now = context.currentTime;
            const elapsed = Math.max(0, now - started);
            while (hitIndex < hits.length) {
              const { time, kind } = hits[hitIndex];
              if (started + time > now + .25) break;
              audio.hit(Math.max(now, started + time), kind);
              hitIndex++;
            }
            const frameNumber = Math.min(Math.floor(total * frameRate), Math.floor(elapsed * frameRate));
            if (lastFrame !== frameNumber) {
              lastFrame = frameNumber;
              render(frameNumber / frameRate);
              if (manual) videoTrack.requestFrame();
              const percent = Math.min(99, Math.floor(elapsed * 100 / total));
              if (percent < 99) update(`正在兼容录制视频 ${percent}%`, percent);
              else update("正在录制最后一段画面…", null);
            }
            if (elapsed >= total) {
              update(finishingMessage, null);
              recorder.stop();
              resolve();
            } else animation = requestAnimationFrame(frame);
          } catch (error) { reject(error); }
        }
        animation = requestAnimationFrame(frame);
      });
      const [file] = await untilAbort(Promise.all([done, rendered]), signal);
      return { file, frameRate };
    } finally {
      cancelAnimationFrame(animation);
      if (recorder && recorder.state !== "inactive") recorder.stop();
      if (sourceStarted) audio.source.stop();
      audio.source.disconnect();
      stream.getTracks().forEach(track => track.stop());
    }
  }

  async function capture(selected, notation, card, context, music, plan, settings, signal) {
    const scene = videoScene(selected, notation, card, music, plan, settings);
    try {
      let profile;
      try {
        profile = await untilAbort(encodingProfile(scene, music, signal), signal);
      } catch (error) {
        signal.throwIfAborted();
        if (mobile || !formats.length) throw error;
      }
      if (!profile && !formats.length) throw new Error("当前浏览器无法使用此分辨率的编码器");
      const result = profile
        ? { file: await encodeFrames(scene, profile, music, plan, settings.musicVolume, signal), frameRate: scene.frameRate }
        : await recordRealtime(scene, context, music, plan, settings.musicVolume, signal);
      if (!result.file.size) throw new Error("编码器没有返回视频数据");
      return result;
    } finally {
      scene.canvas.width = scene.canvas.height = 1;
    }
  }

  function download(file, selected) {
    const extension = file.type.startsWith("video/mp4") ? "mp4" : "webm";
    const name = `${[...selected.song.title].slice(0, 70).join("")} - ${selected.difficulty.code}`
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_");
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name}.${extension}`;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  async function generate() {
    if (job || !supported || A.mode?.ownsFrame) return;
    const selected = selection;
    const layers = { density: densityToggle.checked, memo: memoToggle.checked, timeline: timelineToggle.checked };
    const settings = { ...viewerSettings(), frameRate: rateSelect.value === "30" ? 30 : 60, layers };
    const controller = new AbortController();
    const { signal } = controller;
    const markerAssets = A.borrowVideoMarkers?.(settings.appearance.marker);
    settings.markerAssets = markerAssets;
    const wasPlaying = A.state.playing;
    const frame = document.createElement("iframe");
    let context;
    const hidden = () => {
      if (document.hidden) controller.abort(new Error("页面离开前台，视频生成已停止"));
    };
    job = controller;
    start.disabled = options.disabled = true;
    close.textContent = "取消";
    document.addEventListener("visibilitychange", hidden);
    try {
      update(layers.memo ? "正在准备音源、数字谱和 Marker…" : "正在准备音源和 Marker…", null);
      context = new Audio({ sampleRate });
      const resume = context.resume();
      if (wasPlaying) A.pause();
      // Start loading the encoder while the chart, artwork and music are being prepared.
      if (canEncodeFrames) void window.JubeatLoadScript("video-media-code").catch(() => {});
      const [music, plan, notation, card] = await untilAbort(Promise.all([
        loadMusic(selected, context, signal).then(buffer => stretchMusic(buffer, settings.rate, signal)),
        A.prepareRecordingSfx(settings.sound, A.state.notes, selected.parsed),
        layers.memo ? A.memo.videoData(selected, signal) : null, openCard(frame, selected, settings, signal), resume,
      ]), signal);
      if (A.state.chart !== selected.chart || (layers.memo && !notation)) throw new Error("所选难度已变更，请重新生成");
      const { file, frameRate } = await capture(selected, notation, card, context, music, plan, settings, signal);
      signal.throwIfAborted();
      download(file, selected);
      const details = frameRate !== settings.frameRate ? `（兼容录制 ${frameRate} FPS）` : "";
      update(`生成完成，已触发下载${details}`, 100);
    } catch (error) {
      if (error?.name === "AbortError") update("已取消生成");
      else update(`生成失败：${error?.message || "浏览器未能完成编码"}`);
    } finally {
      controller.abort();
      document.removeEventListener("visibilitychange", hidden);
      if (context && context.state !== "closed") void context.close().catch(() => {});
      frame.remove();
      markerAssets?.release();
      if (wasPlaying && A.state.chart === selected.chart) void A.play();
      job = null;
      start.disabled = options.disabled = false;
      close.textContent = "关闭";
    }
  }

  function dismiss() {
    if (job) job.abort();
    else dialog.close();
  }

  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  close.addEventListener("click", dismiss);
  start.addEventListener("click", generate);
  A.videoExport = { open(selected) {
    selection = selected;
    title.textContent = `${selected.song.title} · ${selected.difficulty.code} Lv.${selected.difficulty.level}`;
    update(supported ? initial : "当前浏览器不支持视频导出");
    start.disabled = options.disabled = !supported;
    dialog.showModal();
  } };
})();
