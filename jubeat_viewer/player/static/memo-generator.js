/* Convert a viewer chart into 4×4 button diagrams and per-beat rhythm rows. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./core.js"));
  } else {
    root.JubeatMemo = factory(root.JubeatCore);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Core) {
  "use strict";

  const STANDARD_DIVISIONS = [4, 6, 8, 12];
  const COMMON_DIVISIONS = [1, 2, 3, ...STANDARD_DIVISIONS];
  const DENSE_DIVISIONS = [16, 24, 32, 48];
  const BARLINE_DIVISIONS = [...STANDARD_DIVISIONS, ...DENSE_DIVISIONS];
  const BINARY_DISPLAY_DIVISIONS = 4;
  const TERNARY_DISPLAY_DIVISIONS = 3;
  const RHYTHM_REST = "－";
  const TRANSCRIPTION_GRID_SECONDS = 0.015;
  const TRANSCRIPTION_GRID_BEATS = 1 / 24;
  const EPS = 1e-8;
  const MAX_BEATS = 100000;

  function symbol(number) {
    return number <= 20 ? String.fromCodePoint(0x245f + number) : `[${number}]`;
  }

  function gridOrigin(chart, map) {
    const grid = chart.meta?.rhythm_grid;
    const seconds = grid?.origin_chart_seconds;
    return grid?.version === 1 && Number.isFinite(seconds) && Math.abs(seconds) <= 60
      ? { beat: map.secToBeat(seconds), status: grid.status || "calibrated" }
      : { beat: 0, status: "chart-origin" };
  }

  function pulseClock(ticks, rate, increments) {
    const beats = [0];
    for (let i = 0; i < increments.length; i++) beats.push(beats[i] + increments[i]);
    function locate(value, values) {
      let low = 0;
      let high = values.length - 2;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (values[middle] <= value) low = middle;
        else high = middle - 1;
      }
      return low;
    }
    return {
      secToBeat(seconds) {
        const tick = seconds * rate;
        const i = locate(tick, ticks);
        return beats[i] + (tick - ticks[i]) * increments[i] / (ticks[i + 1] - ticks[i]);
      },
      beatToSec(beat) {
        const i = locate(beat, beats);
        return (ticks[i] + (beat - beats[i]) * (ticks[i + 1] - ticks[i]) / increments[i]) / rate;
      },
    };
  }

  function eventTicks(events, commands) {
    return [...new Set(events.filter(e => commands.includes(e.command) && Number.isSafeInteger(e.tick))
      .map(e => e.tick))].sort((a, b) => a - b);
  }

  function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const half = sorted.length >> 1;
    return (sorted[half] + sorted[(sorted.length - 1) >> 1]) / 2;
  }

  function fitStrikePeriod(strikes, start, end, nativePeriod, rate) {
    const offsets = strikes.map(tick => tick - start);
    const train = offsets.filter((_, i) => i % 3 !== 2);
    const test = offsets.filter((_, i) => i % 3 === 2);
    const tolerance = Math.max(1.5, rate * 0.012);
    const candidates = [];
    for (const division of [4, 6, 8]) {
      const min = nativePeriod * 0.7;
      const max = nativePeriod * 1.45;
      const periods = new Set();
      for (const offset of train) {
        if (offset < nativePeriod * 2) continue;
        for (let slot = Math.ceil(offset * division / max); slot <= Math.floor(offset * division / min); slot++) {
          periods.add(Math.round(100 * offset * division / slot) / 100);
        }
      }
      const error = (offset, period) => Math.abs(offset - Math.round(offset * division / period) * period / division);
      const inliers = (points, period) => points.filter(t => error(t, period) <= tolerance);
      const baseline = inliers(test, nativePeriod).length;
      for (const period of periods) {
        if (Math.abs(period / nativePeriod - 1) < 0.12) continue;
        const complete = Math.floor((end - start) / (4 * period));
        const breakTick = start + complete * 4 * period;
        const tail = end - breakTick;
        if (complete < 3 || tail < period * 0.33 || tail > period * 1.25 || strikes.at(-1) >= breakTick) continue;
        const support = inliers(train, period);
        if (support.length < train.length * 0.88) continue;
        const heldOut = inliers(test, period).length;
        if (heldOut < test.length * 0.88 || heldOut < baseline + 2) continue;
        const residual = support.reduce((total, t) => total + error(t, period), 0) / support.length;
        candidates.push({ period, complete, breakTick, score: support.length + heldOut - residual - (division - 4) / 4 });
      }
    }
    return candidates.reduce((best, candidate) => !best || candidate.score > best.score ? candidate : best, null);
  }

  function measuredArcadeTiming(sidecar, rate) {
    const pulses = eventTicks(sidecar.events, ["HAKU"]);
    if (pulses.length < 3) return null;
    const measures = eventTicks(sidecar.events, ["MEASURE"]);
    const strikes = eventTicks(sidecar.events, ["PLAY", "LONG"]);
    const pulseIndex = new Map(pulses.map((tick, i) => [tick, i]));
    const increments = pulses.slice(1).map(() => 1);
    const bars = measures.slice(1).map((end, i) => {
      const start = measures[i];
      const first = pulseIndex.get(start);
      const last = pulseIndex.get(end);
      const count = last - first;
      return { start, end, first, last, count, period: (end - start) / count };
    });
    const playbackBars = [...measures];
    const nominal = new Map();
    for (const [i, bar] of bars.entries()) {
      const { count, period, first, last } = bar;
      if (![6, 8, 9, 12].includes(count) || period / rate >= 0.29) continue;
      const factor = count === 9 ? 3 : 2;
      const neighboring = bars.slice(Math.max(0, i - 4), i + 5)
        .filter(b => Math.abs(b.period - period) <= period / 10 && b.count >= 6 && b.count % factor === 0);
      if (neighboring.length < 2) continue;
      increments.fill(1 / factor, first, last);
      nominal.set(i, period * factor);
      if (count === 12 && bars.slice(Math.max(0, i - 8), i + 9)
        .filter(b => b.count === 6 && Math.abs(b.period - period) <= period / 10).length >= 2) {
        playbackBars.push(pulses[first + 6]);
      }
    }
    for (const [i, bar] of bars.entries()) {
      if (nominal.has(i)) continue;
      const surrounding = [i - 4, i - 3, i - 2, i - 1, i + 1, i + 2, i + 3, i + 4]
        .map(j => nominal.get(j)).filter(Boolean);
      if (!surrounding.length) continue;
      const nominalPeriod = median(surrounding);
      const factor = Math.round(nominalPeriod / bar.period);
      if (factor >= 2 && factor <= 4 && Math.abs(nominalPeriod / bar.period - factor) < 0.12) {
        increments.fill(1 / factor, bar.first, bar.last);
      }
    }

    const replacements = [];
    for (let i = 0, cursor = 0; i + 2 < bars.length; i++) {
      const section = bars.slice(i, i + 3);
      const { start, first } = section[0];
      const { end, last } = section.at(-1);
      while (cursor < strikes.length && strikes[cursor] < start - 1) cursor++;
      if (cursor === strikes.length || section.some(bar => bar.count !== 4) ||
          Math.abs(strikes[cursor] - start) > 1) continue;
      const nativePeriod = median(section.map(bar => bar.period));
      if (section.some(bar => Math.abs(bar.period - nativePeriod) > 1)) continue;
      const hits = [];
      for (let j = cursor; j < strikes.length && strikes[j] < end - 1; j++) hits.push(strikes[j]);
      if (hits.length < 6 || hits.length > 96) continue;
      const nativeFits = STANDARD_DIVISIONS.some(division => {
        const unit = nativePeriod / division;
        return hits.filter(tick => {
          const offset = tick - start;
          return Math.abs(offset - Math.round(offset / unit) * unit) <= rate * 0.012;
        }).length >= Math.ceil(hits.length * 0.88);
      });
      if (nativeFits) continue;
      const fitted = fitStrikePeriod(hits, start, end, nativePeriod, rate);
      if (!fitted) continue;
      replacements.push({ first, last, start, end, ...fitted });
      i += 2;
    }
    playbackBars.sort((a, b) => a - b);
    for (const { start, end, period, complete } of replacements) {
      const begin = playbackBars.indexOf(start);
      const finish = playbackBars.indexOf(end);
      playbackBars.splice(begin + 1, finish - begin - 1,
        ...Array.from({ length: complete }, (_, i) => start + (i + 1) * 4 * period));
    }
    for (const { first, last, start, end, complete, breakTick } of replacements.reverse()) {
      pulses.splice(first, last - first + 1, start, breakTick, end);
      increments.splice(first, last - first, complete * 4, 1);
    }
    return { clock: pulseClock(pulses, rate, increments), measureTicks: playbackBars };
  }

  function arcadeSource(sidecar, metadataClock) {
    const rate = sidecar?.tick_hz;
    if (!Number.isFinite(rate) || rate <= 0 || !Array.isArray(sidecar.events)) return null;
    const measured = measuredArcadeTiming(sidecar, rate);
    if (measured) return { rate, events: sidecar.events, ...measured, measured: true };
    const map = metadataClock();
    const tempos = sidecar.events.filter(e => e.command === "TEMPO" && Number.isFinite(e.value) && e.value > 0)
      .sort((a, b) => a.tick - b.tick);
    if (!tempos.length) return { rate, clock: map, events: sidecar.events };

    // The playback decoder already resolves the chart's BPM and beat anchors.
    // Use the original tempo ticks to avoid accumulating rounding across changes.
    const anchors = [];
    const tolerance = 2 / rate;
    let segment = 0;
    for (const tempo of tempos) {
      if (!Number.isSafeInteger(tempo.tick)) throw new Error("原始谱面的 BPM tick 无效");
      const start = tempo.tick / rate;
      const previous = anchors.at(-1);
      // Both sequences are chronological. Keep the earliest segment within tolerance.
      while (map.segments[segment]?.startSec < start &&
          start - map.segments[segment].startSec > tolerance) segment++;
      const candidate = map.segments[segment];
      const chartSegment = Math.abs(candidate?.startSec - start) <= tolerance ? candidate : undefined;
      const beat = chartSegment?.startBeat ??
        (previous ? previous.beat + (start - previous.start) * previous.bpm / 60 : map.secToBeat(start));
      const bpm = chartSegment?.bpm ?? 60000000 / tempo.value;
      if (previous?.start === start) anchors.pop();
      anchors.push({ start, beat, bpm });
    }
    function anchorAt(value, key) {
      let lo = 0;
      let hi = anchors.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (anchors[mid][key] <= value) lo = mid;
        else hi = mid - 1;
      }
      return anchors[lo];
    }
    const clock = {
      secToBeat(seconds) {
        const a = anchorAt(seconds, "start");
        return a.beat + (seconds - a.start) * a.bpm / 60;
      },
      beatToSec(beat) {
        const a = anchorAt(beat, "beat");
        return a.start + (beat - a.beat) * 60 / a.bpm;
      },
    };
    return { rate, clock, events: sidecar.events };
  }

  function collectActions(chart, arcade, clock) {
    const actions = [];
    let id = 0;
    function add(index, kind, beat, seconds, holdId = null, tailTip = null) {
      if (!Number.isInteger(index) || index < 0 || index > 15 ||
          !Number.isFinite(beat) || Math.abs(beat) > MAX_BEATS ||
          !Number.isFinite(seconds) || Math.abs(seconds) > Core.MAX_CHART_SECONDS) {
        throw new Error("数字谱包含无效的键位或时间");
      }
      actions.push({ index, kind, beat, chartSeconds: seconds, holdId, tailTip });
    }

    if (arcade) {
      for (const event of arcade.events) {
        if (event.command !== "PLAY" && event.command !== "LONG") continue;
        const { tick, value } = event;
        if (!Number.isSafeInteger(tick) || !Number.isSafeInteger(value) || value < 0) {
          throw new Error("原始谱面的击打事件无效");
        }
        const seconds = tick / arcade.rate;
        const beat = clock.secToBeat(seconds);
        if (event.command === "PLAY") {
          add(value, "tap", beat, seconds);
          continue;
        }
        const pad = value % 16;
        const direction = Math.floor(value / 16) % 4;
        const distance = Math.floor(value / 64) % 4;
        const duration = Math.floor(value / 256);
        if (duration <= (arcade.sourceFormat === "eve" ? 1 : 0)) {
          add(pad, "tap", beat, seconds);
          continue;
        }
        const end = (tick + duration) / arcade.rate;
        const tip = pad + [-4, 4, -1, 1][direction] * distance;
        add(pad, "hold-start", beat, seconds, ++id, tip);
        add(pad, "hold-end", clock.secToBeat(end), end, id);
      }
    } else {
      for (const note of chart.note || []) {
        if (note.type === 1 || note.index == null) continue;
        const beat = Core.beatToFloat(note.beat);
        const seconds = clock.beatToSec(beat);
        if (note.endbeat == null) {
          add(note.index, "tap", beat, seconds);
          continue;
        }
        const endBeat = Core.beatToFloat(note.endbeat);
        if (endBeat < beat - EPS) throw new Error("长押结束早于开始");
        add(note.index, "hold-start", beat, seconds, ++id, note.endindex ?? null);
        add(note.index, "hold-end", endBeat, clock.beatToSec(endBeat), id);
      }
    }

    actions.sort((a, b) => a.chartSeconds - b.chartSeconds || a.index - b.index);
    const groups = [];
    for (const action of actions) {
      let group = groups.at(-1);
      if (!group || Math.abs(action.chartSeconds - group.chartSeconds) > EPS) {
        group = { beat: action.beat, chartSeconds: action.chartSeconds, actions: [] };
        groups.push(group);
      }
      group.actions.push(action);
    }
    return groups;
  }

  // Arcade MC conversion can round a sixteenth one 1/48-beat tick
  // early or late. Correct notation before splitting beats and measures.
  function alignArcadeMC(groups, clock) {
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      const target = Math.round(group.beat * 4) / 4;
      if (Math.abs(Math.abs(group.beat - target) - 1 / 48) > EPS) continue;
      // Leave distinct nearby attacks in place, including pairs straddling a grid line.
      if (groups[i - 1]?.beat >= target - 1 / 48 - EPS ||
          groups[i + 1]?.beat <= target + 1 / 48 + EPS) continue;
      group.beat = target;
      group.notationSeconds = clock.beatToSec(target);
    }
  }

  function beforeBoundary(group, boundary, clock, origin, tolerance) {
    // EVE commonly truncates beat heads to the preceding tick.
    return (group.notationSeconds ?? group.chartSeconds) < clock.beatToSec(origin + boundary) - tolerance - EPS;
  }

  function measureStarts(arcade, clock, origin, first, last, explicit, tolerance) {
    let markers = explicit;
    let source = "provided";
    if (!markers && arcade) {
      source = "arcade";
      markers = (arcade.measureTicks || eventTicks(arcade.events, ["MEASURE"]))
        .map(tick => {
          const seconds = tick / arcade.rate;
          const beat = clock.secToBeat(seconds) - origin;
          // Retain meter changes and pickup bars. Only remove the EVE tick rounding.
          for (const division of BARLINE_DIVISIONS) {
            const rounded = Math.round(beat * division) / division;
            if (Math.abs(clock.beatToSec(origin + rounded) - seconds) <= tolerance + EPS) return rounded;
          }
          return beat;
        });
    }
    if (markers && (!Array.isArray(markers) || markers.some(b => !Number.isFinite(b) || Math.abs(b) > MAX_BEATS))) {
      throw new Error("数字谱小节线无效");
    }
    const starts = [...new Set(markers || [])].sort((a, b) => a - b);
    if (!starts.length) {
      source = "four-beat";
      starts.push(Math.min(0, Math.floor((first.beat - origin) / 4) * 4));
    }
    while (beforeBoundary(first, starts[0], clock, origin, tolerance)) {
      starts.unshift(starts[0] - 4);
    }
    while (!beforeBoundary(last, starts.at(-1), clock, origin, tolerance)) {
      starts.push(starts.at(-1) + 4);
    }
    return { starts, source };
  }

  function fitRhythmGrid(length, groups, clock, startBeat, divisions, tolerance,
    maxOffsetBeats = Infinity, separateCloseHits = false) {
    for (const division of divisions) {
      const size = Math.round(length * division);
      if (!size || Math.abs(size / division - length) > EPS) continue;
      const slots = Array(size).fill(null);
      let fits = true;
      let previousOffset = -Infinity;
      for (const group of groups) {
        const offset = group.beat - startBeat;
        const slot = Math.round(offset * division);
        const offsetBeats = Math.abs(offset - slot / division);
        if (slot < 0 || slot >= size || slots[slot] ||
            offsetBeats > maxOffsetBeats + EPS ||
            (separateCloseHits && offset - previousOffset < 0.5 / division - EPS) ||
            Math.abs(clock.beatToSec(startBeat + slot / division) - (group.notationSeconds ?? group.chartSeconds)) > tolerance + EPS) {
          fits = false;
          break;
        }
        slots[slot] = group.label;
        previousOffset = offset;
      }
      if (fits) return { division, slots };
    }
    return null;
  }

  function rhythmRow(start, end, groups, clock, origin, tolerance, estimatedVideo) {
    const length = end - start;
    const labels = groups.map(g => g.label);
    const startBeat = origin + start;
    let grid = fitRhythmGrid(length, groups, clock, startBeat, COMMON_DIVISIONS, tolerance);
    if (!grid && estimatedVideo) {
      // Protect nearly exact fine subdivisions before trying a wider fit on the common grids.
      grid = fitRhythmGrid(length, groups, clock, startBeat, DENSE_DIVISIONS, 0.001, Infinity, true);
      grid ??= fitRhythmGrid(length, groups, clock, startBeat, COMMON_DIVISIONS,
        TRANSCRIPTION_GRID_SECONDS, TRANSCRIPTION_GRID_BEATS, true);
    }
    grid ??= fitRhythmGrid(length, groups, clock, startBeat, DENSE_DIVISIONS, tolerance,
      Infinity, estimatedVideo);
    if (grid) return { start, length, ...grid, labels };
    return {
      start, length, division: null, slots: null, labels,
      offsets: groups.map(g => ({ label: g.label, beat: g.beat - origin - start })),
    };
  }

  function makeMeasure(index, start, end, groups, clock, origin, tolerance, estimatedVideo, measured) {
    const frames = [Array(16).fill(null)];
    let cells = frames[0];
    const labeled = groups.map((group, i) => {
      const number = i + 1;
      const label = symbol(number);
      if (group.actions.some(a => cells[a.index])) {
        cells = Array(16).fill(null);
        frames.push(cells);
      }
      for (const { index } of group.actions) cells[index] = label;
      return { ...group, number, label };
    });
    const rhythm = [];
    let cursor = 0;
    for (let rowStart = start; rowStart < end - EPS; rowStart++) {
      const rowEnd = Math.min(rowStart + 1, end);
      const first = cursor;
      while (cursor < labeled.length && beforeBoundary(labeled[cursor], rowEnd, clock, origin, tolerance)) cursor++;
      const row = rhythmRow(rowStart, rowEnd, labeled.slice(first, cursor), clock, origin, tolerance, estimatedVideo);
      rhythm.push(measured ? { ...row, preserveSlots: true } : row);
    }
    const startSeconds = Math.min(clock.beatToSec(origin + start), labeled[0]?.chartSeconds ?? Infinity);
    return { number: index + 1, start, startSeconds, length: end - start, frames, rhythm, groups: labeled };
  }

  /**
   * chart is the viewer's .mc JSON. options.events is its optional EVE/JBSQ
   * event sidecar. options.measureBeats overrides inferred barlines, relative
   * to the visual grid origin. The output keeps original chart seconds.
   */
  function create(chart, options = {}) {
    function metadataClock() {
      const timing = chart.time || [];
      if (timing.some(e => e.bpm != null && (!Number.isFinite(e.bpm) || e.bpm <= 0))) {
        throw new Error("数字谱包含无效的 BPM");
      }
      return Core.buildTimeMap(timing);
    }
    const arcade = arcadeSource(options.events, metadataClock);
    if (arcade) arcade.sourceFormat = options.events.source_format;
    const clock = arcade?.clock || metadataClock();
    const origin = arcade ? { beat: 0, status: "arcade" } : gridOrigin(chart, clock);
    const tolerance = arcade ? 1.25 / arcade.rate : origin.status === "estimated" ? 0.008 : 0;
    const estimatedVideo = origin.status === "estimated" && chart.meta?.source_format === "video_transcription";
    const groups = collectActions(chart, arcade, clock);
    const format = chart.meta?.source_format;
    if (!arcade && origin.beat === 0 &&
        (format === "eve" || format === "jbsq" || (!format && chart.meta?.creator === "jubeat"))) {
      alignArcadeMC(groups, clock);
    }
    const result = { measures: [], originBeat: origin.beat, originStatus: origin.status, barlineSource: null };
    if (!groups.length) return result;

    const { starts, source } = measureStarts(
      arcade, clock, origin.beat, groups[0], groups.at(-1),
      options.measureBeats, tolerance,
    );
    result.barlineSource = source;
    if (starts.at(-1) - starts[0] > MAX_BEATS) throw new Error("数字谱拍数超出允许范围");
    let cursor = 0;
    for (let i = 0; i + 1 < starts.length && cursor < groups.length; i++) {
      const start = starts[i];
      const end = starts[i + 1];
      const first = cursor;
      while (cursor < groups.length && beforeBoundary(groups[cursor], end, clock, origin.beat, tolerance)) cursor++;
      result.measures.push(makeMeasure(i, start, end, groups.slice(first, cursor), clock, origin.beat, tolerance,
        estimatedVideo, arcade?.measured));
    }
    return result;
  }

  // The optional arcade source can round event times to whole ticks.
  function playbackNumbers(memo, notes, tolerance = EPS) {
    const pads = Array.from({ length: 16 }, () => ({ tap: [], "hold-start": [], "hold-end": [] }));
    const numbers = new WeakMap();
    for (const note of notes) {
      const hold = note.endT != null;
      const pad = pads[note.index];
      pad[hold ? "hold-start" : "tap"].push({ note, time: note.t });
      if (hold) pad["hold-end"].push({ note, time: note.endT });
      numbers.set(note, {});
    }
    for (const pad of pads) {
      for (const events of Object.values(pad)) events.sort((a, b) => b.time - a.time);
    }
    for (const measure of memo.measures) {
      for (const { number, actions } of measure.groups) {
        for (const { index, kind, chartSeconds } of actions) {
          const event = pads[index][kind].pop();
          if (!event || Math.abs(event.time - chartSeconds) > tolerance) return null;
          const key = kind === "hold-end" ? "end" : "start";
          numbers.get(event.note)[key] = number;
        }
      }
    }
    return pads.some(pad => Object.values(pad).some(events => events.length)) ? null : numbers;
  }

  function formatNumber(value) {
    return String(Number(value.toFixed(6)));
  }

  function rhythmPositions(row) {
    if (row.preserveSlots && row.slots) {
      const minimum = row.division % 3 === 0 ? 6 : 4;
      const divisor = Math.max(minimum, row.division);
      const size = Math.max(1, Math.round(row.length * divisor));
      const positions = Array.from({ length: size }, () => [RHYTHM_REST]);
      row.slots.forEach((label, index) => {
        if (label !== null) positions[Math.round(index * divisor / row.division)] = [label];
      });
      return positions;
    }
    // Use thirds for triplet-family grids so a full triplet has no phantom rest.
    const division = row.division && row.division % 3 === 0
      ? TERNARY_DISPLAY_DIVISIONS : BINARY_DISPLAY_DIVISIONS;
    const size = Math.max(1, Math.ceil(row.length * division - EPS));
    const positions = Array.from({ length: size }, () => []);
    const addHit = (label, beat) => {
      const index = Math.floor(beat * division + EPS);
      positions[Math.max(0, Math.min(size - 1, index))].push(label);
    };
    if (row.slots) {
      row.slots.forEach((label, index) => {
        if (label !== null) addHit(label, index / row.division);
      });
    } else {
      for (const { label, beat } of row.offsets) addHit(label, beat);
    }
    return positions.map(hits => hits.length ? hits : [RHYTHM_REST]);
  }

  function formatMeasure(measure) {
    const lines = [];
    const bars = measure.rhythm.map(row => {
      const bar = `|${rhythmPositions(row).flat().join("")}|`;
      return row.length === 1 ? bar : `${bar}  (${formatNumber(row.length)} 拍)`;
    });
    for (let row = 0; row < Math.max(4, bars.length); row++) {
      const boards = row < 4
        ? measure.frames.map(cells => cells.slice(row * 4, row * 4 + 4).map(s => s ?? "口").join("")).join("　")
        : "";
      lines.push([boards, bars[row]].filter(Boolean).join("  "));
    }
    for (const group of measure.groups) {
      for (const a of group.actions) {
        if (a.kind === "tap") continue;
        const pad = `(${Math.floor(a.index / 4) + 1},${a.index % 4 + 1})`;
        lines.push(`${group.label} ${pad} ${a.kind === "hold-start" ? "长押开始" : "长押结束"} #${a.holdId}`);
      }
    }
    return lines.join("\n");
  }

  return { create, playbackNumbers, rhythmPositions, RHYTHM_REST, formatMeasure };
});
