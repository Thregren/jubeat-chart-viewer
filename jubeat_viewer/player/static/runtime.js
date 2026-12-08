/* Shared resource lifetimes, bounded reads and input validation. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.JubeatRuntime = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  class RequestScope {
    constructor() { this.active = null; }
    start(timeoutMs = 30000) {
      this.cancel();
      const request = { controller: new AbortController(), timer: null };
      request.signal = request.controller.signal;
      request.timer = setTimeout(() => request.controller.abort(new DOMException("加载超时，请重试", "TimeoutError")), timeoutMs);
      this.active = request;
      return request;
    }
    current(request) { return this.active === request && !request.signal.aborted; }
    finish(request) { clearTimeout(request.timer); }
    cancel() {
      if (this.active) { this.finish(this.active); this.active.controller.abort(); }
      this.active = null;
    }
  }
  // Owns asynchronous transport work, independently of DOM and AudioContext.
  // Decode results belong to callers; the serialization tail only retains completion.
  class AudioSession {
    constructor(timers = { setTimeout: (...args) => setTimeout(...args), clearTimeout: id => clearTimeout(id) }) {
      this.timers = timers; this.generation = 0; this.recovery = null;
      this.decodeTail = Promise.resolve(); this.activeDecode = null;
    }
    invalidate() { this.cancelRecovery(); return ++this.generation; }
    current(token) { return token === this.generation; }
    get decodeBlocked() { return !!this.activeDecode?.cancelled; }
    decode(job, { signal } = {}) {
      // decodeAudioData itself cannot be cancelled. Keep that one decoder
      // serialized, but release queued jobs (and their encoded audio) as soon
      // as their selection is cancelled or times out.
      let pendingJob = job;
      job = null;
      const task = { cancelled: false };
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (success, value) => {
          if (settled) return;
          settled = true;
          pendingJob = null;
          signal?.removeEventListener('abort', abort);
          if (success) resolve(value); else reject(value);
        };
        const abort = () => {
          task.cancelled = true;
          finish(false, signal.reason || new DOMException('加载已取消', 'AbortError'));
        };
        if (signal?.aborted) { abort(); return; }
        signal?.addEventListener('abort', abort, { once: true });
        const work = this.decodeTail.then(() => {
          if (settled) return;
          const run = pendingJob;
          pendingJob = null;
          this.activeDecode = task;
          return run();
        });
        const complete = (success, value) => {
          if (this.activeDecode === task) this.activeDecode = null;
          finish(success, value);
        };
        this.decodeTail = work.then(value => complete(true, value), error => complete(false, error));
      });
    }
    cancelRecovery() {
      if (this.recovery) this.timers.clearTimeout(this.recovery.timer);
      this.recovery = null;
    }
    recover({ running, resume, restore, current = () => true }, tries = 12) {
      const nudge = () => { try { Promise.resolve(resume()).catch(() => {}); } catch (_) {} };
      // A fresh gesture must still unlock audio, but must not add another retry loop.
      if (this.recovery) { nudge(); return; }
      const task = { generation: this.generation, timer: null };
      this.recovery = task;
      const tick = () => {
        if (this.recovery !== task) return;
        if (!this.current(task.generation) || !current()) { this.cancelRecovery(); return; }
        if (running() || tries-- <= 0) { this.cancelRecovery(); restore(); return; }
        nudge(); task.timer = this.timers.setTimeout(tick, 120);
      };
      tick();
    }
  }
  class ByteBudget {
    constructor(limit) { this.limit = limit; this.used = 0; this.exceeded = false; }
    add(bytes) {
      this.used += bytes;
      if (this.exceeded || this.used > this.limit) { this.exceeded = true; throw Error('曲库累计资源超过允许大小'); }
    }
  }
  async function readBytes(res, maxBytes, onProgress = () => {}, budget = null) {
    if (!res.ok) throw new Error(`读取失败（${res.status}）`);
    const total = Number(res.headers.get("Content-Length")) || 0;
    if (total > maxBytes) { await res.body?.cancel().catch(() => {}); throw new Error("资源超过允许大小"); }
    if (!res.body || !res.body.getReader) {
      const bytes = await res.arrayBuffer();
      if (bytes.byteLength > maxBytes) throw new Error("资源超过允许大小");
      budget?.add(bytes.byteLength);
      onProgress(bytes.byteLength, total || bytes.byteLength);
      return bytes;
    }
    const reader = res.body.getReader();
    // Compressed lengths describe the wire response. Shared budgets must count
    // actual bytes without reserving each concurrent response's declared size.
    const canPreallocate = !budget && Number.isSafeInteger(total) && total > 0
      && !res.headers.get("Content-Encoding");
    const chunks = [];
    let fixed = null, length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const nextLength = length + value.byteLength;
        if (nextLength > maxBytes) throw new Error("资源超过允许大小");
        budget?.add(value.byteLength);
        if (!fixed && !length && canPreallocate && nextLength < total) fixed = new Uint8Array(total);
        if (fixed && nextLength <= fixed.byteLength) {
          fixed.set(value, length);
        } else {
          if (fixed) {
            chunks.push(fixed.subarray(0, length));
            fixed = null;
          }
          chunks.push(value);
        }
        length = nextLength;
        onProgress(length, total);
      }
    } catch (err) { await reader.cancel().catch(() => {}); throw err; }
    finally { reader.releaseLock(); }
    if (fixed) return length === fixed.byteLength ? fixed.buffer : fixed.buffer.slice(0, length);
    const first = chunks[0];
    if (chunks.length === 1 && first.byteLength === first.buffer.byteLength) return first.buffer;
    const bytes = new Uint8Array(length); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return bytes.buffer;
  }
  async function readJSON(res, {budget = null, maxBytes = 8 * 1024 * 1024} = {}) {
    const bytes = await readBytes(res, maxBytes, () => {}, budget);
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  function object(value) { return !!value && typeof value === "object" && !Array.isArray(value); }
  function safePath(value) {
    return typeof value === "string" && value.length > 0 && value.length < 2048
      && !/[\\:\x00-\x1f]|^\/|\/$|\/\/|(?:^|\/)\.\.?(?:\/|$)/.test(value);
  }
  function validateLibrary(data, {seen = new Set(), rowsChecked = false} = {}) {
    if (!object(data) || !Array.isArray(data.songs) || data.songs.length > 50000
      || !Array.isArray(data.versions) || data.versions.length > 512
      || data.versions.some(v => typeof v !== "string" || v.length > 256)) throw new Error("曲库索引格式无效");
    if (rowsChecked) return data;
    for (const song of data.songs) {
      if (!object(song) || !safePath(song.id) || seen.has(song.id)
        || typeof song.title !== "string" || song.title.length > 4096 || typeof song.version !== "string" || song.version.length > 256
        || !Array.isArray(song.charts) || (!song.charts.length && song.resourceOnly !== true) || song.charts.length > 32
        || song.charts.some((c) => !object(c) || !safePath(c.code) || c.code.includes("/")))
        throw new Error("曲库中存在无效或重复曲目");
      if (song.assets && (!object(song.assets) || Object.values(song.assets).some((value) => !safePath(value))))
        throw new Error("曲目资源路径无效");
      if (song.missing && (!Array.isArray(song.missing) || song.missing.some(x => typeof x !== 'string')))
        throw new Error('缺失素材清单无效');
      seen.add(song.id);
    }
    return data;
  }
  function validateChart(data) {
    if (!object(data) || !object(data.meta) || !Array.isArray(data.note) || !Array.isArray(data.time)
      || data.note.length > 200000 || data.time.length > 20000) throw new Error("谱面格式无效");
    const validBeat = (beat) => Array.isArray(beat) && beat.length === 3
      && beat.every(Number.isFinite) && beat[2] > 0 && Number.isFinite(beat[0] + beat[1] / beat[2]);
    for (const events of [data.time, data.note]) {
      for (const event of events) {
        if (!object(event) || !validBeat(event.beat)
          || (event.endbeat != null && !validBeat(event.endbeat))
          || (event.bpm != null && (!Number.isFinite(event.bpm) || event.bpm <= 0))
          || (event.offset != null && (!Number.isFinite(event.offset) || Math.abs(event.offset) > 21600 * 1000))
          || (event.index != null && (!Number.isInteger(event.index) || event.index < 0 || event.index > 15)))
          throw new Error("谱面拍点、速度或按键无效");
      }
    }
    return data;
  }
  function pngSize(bytes) {
    const view = new DataView(bytes);
    if (bytes.byteLength < 24 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
        || view.getUint32(12) !== 0x49484452) throw Error('无效 marker PNG');
    const width=view.getUint32(16),height=view.getUint32(20);
    if (!width || !height || width>4096 || height>4096 || width*height>4*1024*1024) throw Error('Marker 图片超过像素预算');
    return {width,height};
  }
  // The builder emits a single lossless VP8L image without metadata or animation.
  function losslessWebpSize(bytes) {
    const v = new DataView(bytes);
    if (v.byteLength < 25 || v.getUint32(0) !== 0x52494646 || v.getUint32(8) !== 0x57454250
        || v.getUint32(12) !== 0x5650384c || v.getUint32(4, true) !== v.byteLength - 8
        || v.getUint8(20) !== 0x2f) throw Error('无效 marker WebP');
    const size = v.getUint32(16, true), bits = v.getUint32(21, true);
    if (size < 5 || size + (size % 2) !== v.byteLength - 20 || bits >>> 29) throw Error('无效 marker WebP');
    const width = (bits & 0x3fff) + 1, height = ((bits >>> 14) & 0x3fff) + 1;
    if (width > 4096 || height > 4096 || width * height > 4*1024*1024) throw Error('Marker 图片超过像素预算');
    return {width, height};
  }
  // Each 4×4 block has separate RGB and alpha palettes. JBP1 stores all entries.
  // JBP2 reserves counts of 4 colors and 8 opacities for exact endpoint interpolation.
  function unpackMarkerBlocks(buffer, width, height) {
    const invalid = () => { throw Error('无效 Marker 色表图集'); };
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
        || width > 4096 || height > 4096 || width * height > 1024 * 1024 || buffer.byteLength < 28) invalid();
    const header = new DataView(buffer), bytes = new Uint8Array(buffer);
    const format = header.getUint32(0);
    const interpolated = format === 0x4a425032; // JBP2
    if ((!interpolated && format !== 0x4a425031) || header.getUint32(4,true) !== width || header.getUint32(8,true) !== height) invalid();
    const rgbSize = header.getUint32(12,true), alphaSize = header.getUint32(16,true);
    const rgbBytes = header.getUint32(20,true), alphaBytes = header.getUint32(24,true);
    const columns = Math.ceil((width+2)/4), rows = Math.ceil((height+2)/4);
    // The header is followed by block counts, planar RGB, alpha, and two index streams.
    const red = 28 + columns*rows, alpha = red + 3*rgbSize, indices = alpha + alphaSize;
    const alphaIndices = indices + rgbBytes;
    if (alphaIndices + alphaBytes !== bytes.length) invalid();
    const pixels = new Uint8ClampedArray(width * height * 4);
    let rgbOffset = 0, alphaOffset = 0, rgbIndex = indices, alphaIndex = alphaIndices, block = 28;
    // A one-entry palette consumes no index bits. Sixteen indices occupy 2 × bits bytes.
    const bitsFor = n => 32 - Math.clz32(n - 1);
    function entry(start, bits, pixel) {
      const bit = pixel * bits, pos = start + (bit >>> 3);
      return ((bytes[pos] | bytes[pos+1] << 8) >>> (bit & 7)) & ((1 << bits)-1);
    }
    // Reuse the decoded palette across all sixteen pixels in this block.
    const palette = new Uint8Array(16 * 3), opacityTable = new Uint8Array(16);
    for (let y=-2; y<height; y+=4) {
      for (let x=-2; x<width; x+=4) {
        const sizes=bytes[block++], colors=(sizes >>> 4)+1, alphas=(sizes & 15)+1;
        const rb=bitsFor(colors), ab=bitsFor(alphas);
        const colorPair = interpolated && colors === 4, alphaPair = interpolated && alphas === 8;
        const rgbEntries = colorPair ? 2 : colors, alphaEntries = alphaPair ? 2 : alphas;
        if (rgbOffset+rgbEntries>rgbSize || alphaOffset+alphaEntries>alphaSize || rgbIndex+2*rb>alphaIndices || alphaIndex+2*ab>bytes.length) invalid();
        for (let channel = 0; channel < 3; channel++) {
          const start = red + rgbOffset + channel * rgbSize;
          for (let i = 0; i < rgbEntries; i++) palette[i*3+channel] = bytes[start+i];
          if (colorPair) {
            const low = bytes[start], high = bytes[start+1];
            palette[6+channel] = (2*low+high)/3;
            palette[9+channel] = (low+2*high)/3;
          }
        }
        for (let i = 0; i < alphaEntries; i++) opacityTable[i] = bytes[alpha+alphaOffset+i];
        if (alphaPair) {
          const a = opacityTable[0], b = opacityTable[1], steps = a > b ? 7 : 5;
          for (let i = 1; i < steps; i++) opacityTable[i+1] = ((steps-i)*a+i*b)/steps;
          if (steps === 5) { opacityTable[6] = 0; opacityTable[7] = 255; }
        }
        for (let i=0; i<16; i++) {
          const px=x+(i & 3), py=y+(i >>> 2);
          if (px<0 || py<0 || px>=width || py>=height) continue;
          const color=entry(rgbIndex,rb,i), opacity=entry(alphaIndex,ab,i);
          if (color>=colors || opacity>=alphas) invalid();
          const dst=(py*width+px)*4, src=color*3;
          pixels[dst]=palette[src]; pixels[dst+1]=palette[src+1]; pixels[dst+2]=palette[src+2];
          pixels[dst+3]=opacityTable[opacity];
        }
        rgbOffset+=rgbEntries; alphaOffset+=alphaEntries; rgbIndex+=2*rb; alphaIndex+=2*ab;
      }
    }
    if (rgbOffset!==rgbSize || alphaOffset!==alphaSize || rgbIndex!==alphaIndices || alphaIndex!==bytes.length) invalid();
    return pixels;
  }

  function validateMarkers(data) {
    if(!object(data) || !Array.isArray(data.designs) || data.designs.length>128)throw Error('无效 marker 清单');
    const seen=new Set();
    for(const design of data.designs) {
      if(!object(design)||!safePath(design.dir)||!safePath(design.prefix)||design.prefix.includes('/')
          ||typeof design.id!=='string'||design.id.length>128||seen.has(design.id)||!object(design.h))throw Error('无效 marker 路径');
      seen.add(design.id);
      const counts=[design.ma??0,design.fr??0,...Object.values(design.h)];
      if(counts.some(n=>!Number.isInteger(n)||n<0||n>256)||counts.reduce((a,b)=>a+b,0)>512)throw Error('Marker 帧数超出限制');
      if (design.timing != null) {
        const t=design.timing;
        if(!object(t)||!Number.isFinite(t.approach_ms)||t.approach_ms<50||t.approach_ms>3000
            ||!Number.isFinite(t.burst_ms)||t.burst_ms<50||t.burst_ms>3000
            ||!Number.isInteger(t.ma_hit_frame)||t.ma_hit_frame<0||t.ma_hit_frame>=design.ma)
          throw Error('无效 marker 独立时间参数');
      }
      for(const [channel,atlas] of Object.entries(design.atlases||{})) {
        const count=channel==='MA'?design.ma:design.h[channel.slice(1)];
        if(!/^(MA|H[1-4])$/.test(channel)||!object(atlas)||!safePath(atlas.file)||!atlas.file.startsWith(design.dir+'/')
            ||!Number.isInteger(atlas.width)||!Number.isInteger(atlas.height)||atlas.width<1||atlas.height<1
            ||atlas.width>4096||atlas.height>4096||atlas.width*atlas.height>4*1024*1024
            ||!Array.isArray(atlas.rects)||atlas.rects.length!==count)throw Error('无效 marker 图集');
        const alternate = atlas.playbackSheet;
        if (alternate != null && (!object(alternate) || !safePath(alternate.file)
            || !alternate.file.startsWith(design.dir + '/') || alternate.file === atlas.file || !/\.(png|webp)$/.test(alternate.file)
            || !Number.isInteger(alternate.height) || alternate.height < 1 || alternate.height > atlas.height
            || (channel !== 'MA' && alternate.height !== atlas.height)))
          throw Error('无效 marker 播放图集');
        if (alternate?.blocks != null && (!safePath(alternate.blocks) || !alternate.blocks.startsWith(design.dir + '/')
            || !alternate.blocks.endsWith('.bin') || atlas.width * alternate.height > 1024*1024))
          throw Error('无效 marker 色表路径');
        let pixels=0;
        for(const rect of atlas.rects) {
          if(!Array.isArray(rect)||rect.length!==5||!rect.every(Number.isFinite)
              ||rect.slice(0,4).some(x=>!Number.isInteger(x))||rect[0]<0||rect[1]<0||rect[2]<1||rect[3]<1
              ||rect[2]>512||rect[3]>512||rect[0]+rect[2]>atlas.width||rect[1]+rect[3]>atlas.height
              ||rect[4]<0||rect[4]>1)throw Error('无效 marker 图集帧');
          pixels+=rect[2]*rect[3];if(pixels>4*1024*1024)throw Error('Marker 图集帧超过累计预算');
        }
      }
    }
    for(const [value,min,max] of [[data.unit_ms??3.3333,.1,100],[data.units_per_frame??10,1,120],
      [data.hit_window_units?.early??-155,-4096,-1],[data.hit_window_units?.late??160,1,4096]])
      if(!Number.isFinite(value)||value<min||value>max)throw Error('Marker 时间参数超出限制');
    return data;
  }
  class Semaphore {
    constructor(limit) { this.limit = limit; this.active = 0; this.queue = []; }
    run(job) { return new Promise((resolve, reject) => { this.queue.push({ job, resolve, reject }); this.drain(); }); }
    drain() {
      while (this.active < this.limit && this.queue.length) {
        const item = this.queue.shift(); this.active++;
        Promise.resolve().then(item.job).then(item.resolve, item.reject).finally(() => { this.active--; this.drain(); });
      }
    }
  }
  // Canvas backing stores live outside the JS heap. Bound their pixel bytes,
  // and release them on eviction instead of waiting for garbage collection.
  // Each value exclusively owns the canvases returned by canvasesOf.
  class CanvasCache {
    constructor(limit, byteLimit, canvasesOf = value => [value]) {
      this.limit = limit; this.byteLimit = byteLimit; this.canvasesOf = canvasesOf;
      this.entries = new Map(); this.bytes = 0;
    }
    get size() { return this.entries.size; }
    get(key) {
      const entry = this.entries.get(key);
      if (!entry) return undefined;
      this.entries.delete(key); this.entries.set(key, entry);
      return entry.value;
    }
    delete(key) {
      const entry = this.entries.get(key);
      if (!entry) return;
      this.entries.delete(key); this.bytes -= entry.bytes;
      for (const canvas of this.canvasesOf(entry.value)) canvas.width = canvas.height = 0;
    }
    set(key, value) {
      const old = this.entries.get(key);
      if (old?.value === value) {
        // A glyph set can gain another layer. Recount without releasing it.
        this.entries.delete(key); this.bytes -= old.bytes;
      } else this.delete(key);
      const canvases = this.canvasesOf(value);
      const bytes = canvases.reduce((sum, canvas) => sum + canvas.width * canvas.height * 4, 0);
      if (bytes > this.byteLimit) {
        for (const canvas of canvases) canvas.width = canvas.height = 0;
        return false;
      }
      while (this.entries.size >= this.limit || this.bytes + bytes > this.byteLimit) {
        this.delete(this.entries.keys().next().value);
      }
      this.entries.set(key, {value, bytes}); this.bytes += bytes;
      return true;
    }
    clear() { for (const key of this.entries.keys()) this.delete(key); }
  }
  function markerRate(rate, normal) {
    return normal && Number.isFinite(rate) && rate > 0 ? rate : 1;
  }
  function markerTiming(design, config = {}) {
    const custom=design?.timing;
    if(custom) return {earlyMs:-custom.approach_ms, lateMs:custom.burst_ms,
      maFrameMs:custom.approach_ms/(custom.ma_hit_frame+.5), burstMs:custom.burst_ms,
      hitFrame:custom.ma_hit_frame,
      // Dessert Station: approximate the closing motion in BV1e1sG64EZt
      // (9.90–10.43s, 30fps). These are source-frame positions, not image widths.
      // The panels advance quickly initially, then spend longer near closure.
      approachCurve: design.id === 'tm1001' ? [0, 12, 19, 22, 24, 25, 26, 28, 30] : null};
    const unit=Number(config.unitMs)>0?Number(config.unitMs):3.3333;
    const per=Number(config.unitsPerFrame)>0?Number(config.unitsPerFrame):10;
    const early=Number.isFinite(config.window?.early)?config.window.early:-155;
    const late=Number.isFinite(config.window?.late)?config.window.late:160;
    return {earlyMs:early*unit, lateMs:late*unit, maFrameMs:per*unit,
      hFrameMs:per*unit, hitFrame:Math.floor(-early/per)};
  }
  function markerApproachFrame(timing, elapsedMs) {
    const curve = timing.approachCurve;
    if (!curve) return Math.floor(elapsedMs / timing.maFrameMs);
    const position = Math.max(0, Math.min(1, elapsedMs / -timing.earlyMs)) * (curve.length - 1);
    const index = Math.min(curve.length - 2, Math.floor(position));
    return Math.min(timing.hitFrame, Math.round(curve[index] + (curve[index + 1] - curve[index]) * (position - index)));
  }
  return { CanvasCache, ByteBudget, pngSize, losslessWebpSize, unpackMarkerBlocks, validateMarkers, markerRate, markerTiming, markerApproachFrame, RequestScope, AudioSession, readBytes, readJSON, validateLibrary, validateChart, safePath, Semaphore };
});
